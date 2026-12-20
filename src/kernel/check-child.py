import importlib.util
import inspect
import json
import math
import os
import re
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import types

_SHELL_LAUNCH = re.compile(
    r"^(?:.*?: (?:line )?\d+: |.*?:\d+: |env: ).*(?:cannot execute|command not found|not found|[Pp]ermission denied|Operation not permitted|No such file or directory|bad interpreter)"
)
_PY_START = re.compile(r"^Fatal Python error: init", re.M)
_SAFE_FILE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
_UNIT_EPS = 1e-9
_DETAIL_MAX = 2000


def _never_ran(code, out, err):
    if code == 0 or out != "":
        return False
    tail = err.rstrip()
    if _PY_START.search(tail):
        return True
    return code in (126, 127) and bool(
        _SHELL_LAUNCH.search(tail.split("\n")[-1] if tail else "")
    )


def _norm(val):
    if hasattr(val, "item") and callable(val.item):
        try:
            val = val.item()
        except Exception:
            pass
    if isinstance(val, dict):
        return {k: _norm(v) for k, v in val.items()}
    if isinstance(val, list):
        return [_norm(v) for v in val]
    return val


def _type_name(val):
    if val is None:
        return "null"
    if isinstance(val, bool):
        return "boolean"
    if isinstance(val, (int, float)):
        return "number"
    if isinstance(val, str):
        return "string"
    if isinstance(val, list):
        return "array"
    if isinstance(val, dict):
        return "object"
    return type(val).__name__


def _target_name(kind, check_id):
    if kind == "objective":
        return "the objective"
    if kind == "score":
        return f"score {check_id}"
    return "the check"


def _parse_check(val):
    val = _norm(val)
    if isinstance(val, bool):
        return {"passed": val}
    if isinstance(val, dict) and isinstance(val.get("pass"), bool):
        raw = val.get("detail")
        detail = raw.strip()[:_DETAIL_MAX] if isinstance(raw, str) else ""
        return {"passed": val["pass"], "detail": detail} if detail else {"passed": val["pass"]}
    return {"faulty": f"the check returned {_type_name(val)}"}


def _parse_measure(named, kind, objective_scale, val):
    val = _norm(val)
    unit = kind == "score" or objective_scale == "unit"
    if not isinstance(val, bool) and isinstance(val, (int, float)) and math.isfinite(val):
        num = float(val)
        if not unit:
            return {"value": 0.0 if num == 0.0 else num}
        if -_UNIT_EPS <= num <= 1.0 + _UNIT_EPS:
            return {"value": 0.0 if num <= 0.0 else (1.0 if num >= 1.0 else num)}
    shown = str(val) if (not isinstance(val, bool) and isinstance(val, (int, float))) else _type_name(val)
    suffix = " (expected finite number in [0, 1])" if unit else ""
    return {"faulty": f"{named} returned {shown}{suffix}"}


def _call_fn(fn, *args):
    params = list(inspect.signature(fn).parameters.values())
    pos = [
        p
        for p in params
        if p.kind in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD)
    ]
    n = len(args) if any(p.kind == inspect.Parameter.VAR_POSITIONAL for p in params) else min(len(args), len(pos))
    return fn(*args[:n])


def _write_all(fd, data):
    off = 0
    while off < len(data):
        off += os.write(fd, data[off:])


def _run_child(program, check, kind, tools_map, tool_ceiling_ms, objective_scale, all_files, pipe_w):
    _dumps, _loads, _close, _exit = json.dumps, json.loads, os.close, os._exit
    cid = check["checkId"]
    named = _target_name(kind, cid)
    allowed_tools = set(check["tools"])
    lapses = []
    active_tool = [None]

    def _kill_tool(proc):
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            try:
                proc.kill()
            except OSError:
                pass
        for stream in (proc.stdin, proc.stdout, proc.stderr):
            if stream is not None:
                try:
                    stream.close()
                except OSError:
                    pass
        try:
            proc.wait(timeout=0.2)
        except subprocess.TimeoutExpired:
            pass

    def _on_term(_signum, _frame):
        proc = active_tool[0]
        if proc is not None:
            _kill_tool(proc)
        _exit(143)

    signal.signal(signal.SIGTERM, _on_term)

    def send(obj):
        _write_all(pipe_w, _dumps(obj, allow_nan=False).encode("utf-8"))
        _close(pipe_w)
        _exit(0)

    def _lapse(lkind, msg):
        lapses.append(msg)
        return {"nonResult": {"kind": lkind, "message": msg}, "exitCode": None, "stdout": "", "stderr": ""}

    def run_tool(call):
        tid = call.get("toolId", "")
        if tid not in allowed_tools:
            raise RuntimeError(f"check {cid} ran {tid}, which it does not declare")
        cmd = tools_map.get(tid)
        if not cmd:
            return _lapse("verifierUnavailable", f"{tid} is not on the verifier tool path")
        if "timeoutMs" in call and (
            isinstance(call["timeoutMs"], bool)
            or not isinstance(call["timeoutMs"], (int, float))
            or not math.isfinite(call["timeoutMs"])
        ):
            raise RuntimeError(f"check {cid} passed a non-finite tool timeoutMs")
        t_ms = call.get("timeoutMs")
        if "files" not in call or call["files"] == []:
            files = {}
        elif isinstance(call["files"], dict):
            files = call["files"]
        else:
            raise RuntimeError(
                f"check {cid} passed tool files as {type(call['files']).__name__}; pass an object {{ [filename]: text }}"
            )
        tmp = tempfile.mkdtemp(prefix="tool-")
        try:
            for k, v in files.items():
                if not isinstance(k, str) or not _SAFE_FILE.fullmatch(k) or ".." in k:
                    raise RuntimeError(f"unsafe tool file {k}")
                if not isinstance(v, str):
                    raise RuntimeError(f"check {cid} passed non-string content for tool file {k}")
                with open(os.path.join(tmp, k), "w", encoding="utf-8") as f:
                    f.write(v)
            timeout = None if t_ms is None else max(0.001, min(float(t_ms), tool_ceiling_ms) / 1000.0)
            stdin_raw = call.get("stdin")
            stdin_bytes = None if stdin_raw is None else str(stdin_raw).encode("utf-8")
            proc = subprocess.Popen(
                [cmd, *(call.get("args") or [])],
                cwd=tmp,
                stdin=subprocess.PIPE if stdin_bytes is not None else subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                close_fds=True,
                start_new_session=True,
            )
            active_tool[0] = proc
            try:
                raw_out, raw_err = proc.communicate(input=stdin_bytes, timeout=timeout)
            except subprocess.TimeoutExpired:
                _kill_tool(proc)
                return _lapse("timeout", f"{tid} timed out")
            finally:
                active_tool[0] = None
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except OSError:
                    pass
            out_s = raw_out.decode("utf-8", "replace").removeprefix("\ufeff")
            err_s = raw_err.decode("utf-8", "replace").removeprefix("\ufeff")
            if proc.returncode < 0:
                return _lapse("crash", f"{tid} was ended by signal {-proc.returncode}")
            if _never_ran(proc.returncode, out_s, err_s):
                return _lapse("protocol", f"{tid} exited {proc.returncode} before its program ran: {err_s[-500:]}")
            return {"nonResult": None, "exitCode": proc.returncode, "stdout": out_s, "stderr": err_s}
        except OSError as exc:
            return _lapse("protocol", f"{tid} failed to start: {exc}")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    runtime = types.SimpleNamespace(tools=types.SimpleNamespace(run=run_tool))

    def read_json(path):
        with open(path, "r", encoding="utf-8") as handle:
            return _loads(handle.read())

    def dispatch(mod, table_names, fn_name, req, missing):
        for name in table_names:
            table = getattr(mod, name, None)
            if isinstance(table, dict) and cid in table:
                return (True, _call_fn(table[cid], req, runtime))
        fn = getattr(mod, fn_name, None)
        if callable(fn):
            return (True, _call_fn(fn, cid, req, runtime))
        return (False, missing)

    try:
        spec = importlib.util.spec_from_file_location("ana_evaluator", program)
        if spec is None or spec.loader is None:
            raise RuntimeError(f"could not load {program}")
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        d = check["dir"]
        req = {
            "publicTask": read_json(os.path.join(d, "input.json")),
            "artifact": read_json(os.path.join(d, "answer.json")),
            "hidden": read_json(os.path.join(d, "hidden.json")),
            "dir": d,
        }
        indices = check.get("fileIndices")
        if indices is not None:
            req["files"] = [dict(all_files[i]) for i in indices if 0 <= i < len(all_files)]
        if kind == "check":
            ok, val = dispatch(mod, ("CHECKS", "checks"), "check", req, f"the check program has no check {cid}")
            if not ok:
                send({"faulty": val})
        elif kind == "score":
            ok, val = dispatch(mod, ("SCORES", "scores"), "score", req, f"score {cid} is missing from the check program")
            if not ok:
                send({"faulty": val})
        else:
            fn = getattr(mod, "objective", None)
            if not callable(fn):
                send({"faulty": "the check program has no objective"})
            val = _call_fn(fn, req, runtime)
        if lapses:
            send({"nonResult": "; ".join(lapses)})
        send(_parse_check(val) if kind == "check" else _parse_measure(named, kind, objective_scale, val))
    except SystemExit as exc:
        code = 0 if exc.code is None else exc.code
        send({"nonResult": "; ".join(lapses)} if lapses else {"faulty": f"{named} exited {code} without a result"})
    except Exception as exc:
        send({"nonResult": "; ".join(lapses)} if lapses else {"faulty": f"{named} threw: {type(exc).__name__}: {exc}"})


def _main():
    out_fd = os.dup(1)
    os.dup2(2, 1)
    cell = json.loads(sys.stdin.read())
    devnull = os.open(os.devnull, os.O_RDONLY)
    os.dup2(devnull, 0)
    os.close(devnull)
    secret = [out_fd, cell.pop("sentinel")]
    del out_fd
    program = cell["program"]
    running_dir = cell["running"]
    tools_map = cell["tools"]
    tool_ceiling_ms = float(cell["toolCeilingMs"])
    check_ms = int(cell["checkMs"])
    width = max(1, int(cell.get("width", 4)))
    objective_scale = cell.get("objectiveScale")
    all_files = cell.get("files") or []
    seq = 0

    def remove_marker(marker):
        try:
            os.unlink(marker)
        except OSError:
            pass

    def kill_pid(pid, sig):
        try:
            os.kill(pid, sig)
        except OSError:
            pass

    def stop_child(pid):
        kill_pid(pid, signal.SIGTERM)
        end = time.monotonic() + 0.05
        while time.monotonic() < end:
            try:
                done, status = os.waitpid(pid, os.WNOHANG)
                if done == pid:
                    return status
            except ChildProcessError:
                return 0
            time.sleep(0.005)
        kill_pid(pid, signal.SIGKILL)
        try:
            _, status = os.waitpid(pid, 0)
            return status
        except ChildProcessError:
            return 0

    def run_batch(items, kind):
        nonlocal seq
        if not items:
            return []
        results = [None] * len(items)
        pending = list(enumerate(items))
        active = {}

        def cleanup_active():
            for r_fd, slot in list(active.items()):
                active.pop(r_fd, None)
                try:
                    os.close(r_fd)
                except OSError:
                    pass
                stop_child(slot["pid"])
                remove_marker(slot["marker"])

        def _on_parent_term(_signum, _frame):
            cleanup_active()
            os._exit(143)

        prev_term = signal.signal(signal.SIGTERM, _on_parent_term)

        def launch_next():
            nonlocal seq
            while pending and len(active) < width:
                idx, item = pending.pop(0)
                seq += 1
                marker = os.path.join(running_dir, f"{seq}.run")
                marker_id = "objective" if kind in ("objective", "score") else item["checkId"]
                r_fd, w_fd = os.pipe()
                try:
                    pid = os.fork()
                except BaseException:
                    os.close(r_fd)
                    os.close(w_fd)
                    raise
                if pid == 0:
                    os.close(secret[0])
                    secret.clear()
                    os.close(r_fd)
                    for open_fd in active:
                        try:
                            os.close(open_fd)
                        except OSError:
                            pass
                    _run_child(program, item, kind, tools_map, tool_ceiling_ms, objective_scale, all_files, w_fd)
                os.close(w_fd)
                try:
                    os.set_blocking(r_fd, False)
                    with open(marker, "w", encoding="utf-8") as handle:
                        handle.write(f"{seq}\n{marker_id}")
                except BaseException:
                    os.close(r_fd)
                    stop_child(pid)
                    remove_marker(marker)
                    raise
                active[r_fd] = {
                    "idx": idx,
                    "pid": pid,
                    "chunks": [],
                    "deadline": time.monotonic() + check_ms / 1000.0,
                    "marker": marker,
                    "named": _target_name(kind, item["checkId"]),
                }

        def finish_slot(r_fd, timed_out):
            slot = active.pop(r_fd)
            os.close(r_fd)
            if timed_out:
                stop_child(slot["pid"])
                remove_marker(slot["marker"])
                results[slot["idx"]] = {"faulty": f"{slot['named']} timed out after {check_ms} ms"}
                return
            try:
                _, status = os.waitpid(slot["pid"], 0)
            except ChildProcessError:
                status = 0
            remove_marker(slot["marker"])
            raw = b"".join(slot["chunks"]).decode("utf-8", "replace").strip()
            if raw:
                try:
                    results[slot["idx"]] = json.loads(raw)
                    return
                except ValueError:
                    pass
            code = os.waitstatus_to_exitcode(status)
            results[slot["idx"]] = {"faulty": f"{slot['named']} exited {code} without a result"}

        try:
            launch_next()
            while active:
                now = time.monotonic()
                expired = [fd for fd, slot in active.items() if now >= slot["deadline"]]
                for fd in expired:
                    finish_slot(fd, True)
                if not active:
                    launch_next()
                    continue
                wait_s = max(0.0, min(slot["deadline"] for slot in active.values()) - time.monotonic())
                ready, _, _ = select.select(list(active.keys()), [], [], wait_s)
                for fd in ready:
                    if fd not in active:
                        continue
                    eof = False
                    while True:
                        try:
                            chunk = os.read(fd, 65536)
                            if not chunk:
                                eof = True
                                break
                            active[fd]["chunks"].append(chunk)
                        except BlockingIOError:
                            break
                        except OSError:
                            eof = True
                            break
                    if eof:
                        finish_slot(fd, False)
                launch_next()
            return results
        except BaseException:
            cleanup_active()
            raise
        finally:
            signal.signal(signal.SIGTERM, prev_term)

    results = run_batch(cell["checks"], "check")
    measured = None
    valid = all(isinstance(res, dict) and res.get("passed") is True for res in results)
    objective = cell.get("objective")
    if valid and objective is not None:
        items = cell.get("rubricItems")
        if items:
            ran = run_batch([{**objective, "checkId": item["id"]} for item in items], "score")
            scores = {}
            failed = None
            for item, outcome in zip(items, ran):
                if not isinstance(outcome, dict) or "value" not in outcome:
                    failed = outcome if isinstance(outcome, dict) else {"faulty": f"score {item['id']} produced no result"}
                    break
                scores[item["id"]] = outcome["value"]
            measured = failed if failed is not None else {"value": 0, "scores": scores}
        else:
            measured = run_batch([objective], "objective")[0]

    payload = ("\n" + secret[1] + "\n" + json.dumps({"results": results, "measured": measured}, allow_nan=False) + "\n").encode("utf-8")
    _write_all(secret[0], payload)
    os.close(secret[0])
    os._exit(0)


if __name__ == "__main__":
    _main()
