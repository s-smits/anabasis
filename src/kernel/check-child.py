import importlib.util
import inspect
import json
import math
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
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


def _main():
    _dumps, _loads = json.dumps, json.loads
    _write, _close, _exit, _killpg = os.write, os.close, os._exit, os.killpg
    _unlink, _join = os.unlink, os.path.join
    out_fd = os.dup(1)
    os.dup2(2, 1)

    cell = _loads(sys.stdin.read())
    sentinel = cell["sentinel"]
    running_dir = cell["running"]
    tools_map = cell["tools"]
    tool_ceiling_ms = float(cell["toolCeilingMs"])
    check_ms = int(cell["checkMs"])
    objective_scale = cell.get("objectiveScale")
    all_files = cell.get("files") or []
    seq = 0

    def emit(obj):
        data = ("\n" + sentinel + "\n" + _dumps(obj, allow_nan=False) + "\n").encode("utf-8")
        off = 0
        while off < len(data):
            off += _write(out_fd, data[off:])
        _close(out_fd)
        _exit(0)

    def write_marker(marker, check_id):
        nonlocal seq
        seq += 1
        with open(marker, "w", encoding="utf-8") as handle:
            handle.write(f"{seq}\n{check_id}")

    def remove_marker(marker):
        try:
            _unlink(marker)
        except OSError:
            pass

    def read_json(path):
        with open(path, "r", encoding="utf-8") as handle:
            return _loads(handle.read())

    def build_request(check):
        d = check["dir"]
        req = {
            "publicTask": read_json(_join(d, "input.json")),
            "artifact": read_json(_join(d, "answer.json")),
            "hidden": read_json(_join(d, "hidden.json")),
            "dir": d,
        }
        indices = check.get("fileIndices")
        if indices is not None:
            req["files"] = [dict(all_files[i]) for i in indices if 0 <= i < len(all_files)]
        return req

    def load_module():
        spec = importlib.util.spec_from_file_location("ana_evaluator", cell["program"])
        if spec is None or spec.loader is None:
            raise RuntimeError(f"could not load {cell['program']}")
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod

    checks = cell["checks"]
    first_id = checks[0]["checkId"] if checks else "objective"
    load_marker = _join(running_dir, "0.run")
    write_marker(load_marker, first_id)
    try:
        mod = load_module()
    except SystemExit as exc:
        remove_marker(load_marker)
        reason = f"the check exited {exc.code} without a result"
        emit({"results": [{"faulty": reason} for _ in checks], "measured": None})
        return
    except Exception as exc:
        remove_marker(load_marker)
        reason = f"the check threw: {type(exc).__name__}: {exc}"
        emit({"results": [{"faulty": reason} for _ in checks], "measured": None})
        return
    finally:
        remove_marker(load_marker)

    def run_target(check, kind, slot):
        cid = check["checkId"]
        named = _target_name(kind, cid)
        allowed_tools = set(check["tools"])
        marker = _join(running_dir, f"{slot}.run")
        marker_id = "objective" if kind in ("objective", "score") else cid
        lock = threading.Lock()
        live_pgids = set()
        lapses = []
        aborted = False
        box = {}

        def _lapse(lkind, msg):
            lapses.append(msg)
            return {"nonResult": {"kind": lkind, "message": msg}, "exitCode": None, "stdout": "", "stderr": ""}

        def kill_live():
            with lock:
                pids = list(live_pgids)
            for pid in pids:
                try:
                    _killpg(pid, signal.SIGKILL)
                except OSError:
                    pass

        def run_tool(call):
            tid = call.get("toolId", "")
            if aborted:
                return _lapse("timeout", f"{tid} could not start after check timeout")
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
            proc = None
            try:
                for k, v in files.items():
                    if not isinstance(k, str) or not _SAFE_FILE.fullmatch(k) or ".." in k:
                        raise RuntimeError(f"unsafe tool file {k}")
                    if not isinstance(v, str):
                        raise RuntimeError(f"check {cid} passed non-string content for tool file {k}")
                    with open(_join(tmp, k), "w", encoding="utf-8") as f:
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
                    start_new_session=True,
                    close_fds=True,
                )
                with lock:
                    if aborted:
                        try:
                            _killpg(proc.pid, signal.SIGKILL)
                        except OSError:
                            pass
                        return _lapse("timeout", f"{tid} could not start after check timeout")
                    live_pgids.add(proc.pid)
                try:
                    raw_out, raw_err = proc.communicate(input=stdin_bytes, timeout=timeout)
                except subprocess.TimeoutExpired:
                    try:
                        _killpg(proc.pid, signal.SIGKILL)
                    except OSError:
                        pass
                    proc.communicate()
                    return _lapse("timeout", f"{tid} timed out")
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
                if proc is not None:
                    with lock:
                        live_pgids.discard(proc.pid)
                    try:
                        _killpg(proc.pid, signal.SIGKILL)
                    except OSError:
                        pass
                shutil.rmtree(tmp, ignore_errors=True)

        runtime = types.SimpleNamespace(tools=types.SimpleNamespace(run=run_tool))

        def dispatch(table_names, fn_name, req, missing):
            for name in table_names:
                table = getattr(mod, name, None)
                if isinstance(table, dict) and cid in table:
                    return (True, _call_fn(table[cid], req, runtime))
            fn = getattr(mod, fn_name, None)
            if callable(fn):
                return (True, _call_fn(fn, cid, req, runtime))
            return (False, missing)

        def worker():
            try:
                req = build_request(check)
                if kind == "check":
                    ok, val = dispatch(("CHECKS", "checks"), "check", req, f"the check program has no check {cid}")
                    if not ok:
                        box["res"] = {"faulty": val}
                        return
                elif kind == "score":
                    ok, val = dispatch(("SCORES", "scores"), "score", req, f"score {cid} is missing from the check program")
                    if not ok:
                        box["res"] = {"faulty": val}
                        return
                else:
                    fn = getattr(mod, "objective", None)
                    if not callable(fn):
                        box["res"] = {"faulty": "the check program has no objective"}
                        return
                    val = _call_fn(fn, req, runtime)
                if lapses:
                    box["res"] = {"nonResult": "; ".join(lapses)}
                elif kind == "check":
                    box["res"] = _parse_check(val)
                else:
                    box["res"] = _parse_measure(named, kind, objective_scale, val)
            except SystemExit as exc:
                box["res"] = (
                    {"nonResult": "; ".join(lapses)}
                    if lapses
                    else {"faulty": f"{named} exited {exc.code} without a result"}
                )
            except Exception as exc:
                box["res"] = (
                    {"nonResult": "; ".join(lapses)}
                    if lapses
                    else {"faulty": f"{named} threw: {type(exc).__name__}: {exc}"}
                )

        write_marker(marker, marker_id)
        t = threading.Thread(target=worker, daemon=True)
        t.start()
        t.join(check_ms / 1000.0)
        if t.is_alive():
            aborted = True
            kill_live()
            remove_marker(marker)
            return True, {"faulty": f"{named} timed out after {check_ms} ms"}
        remove_marker(marker)
        return False, box.get("res", {"faulty": f"{named} produced no result"})

    slot = 0
    results = []
    timed_out = False
    for check in checks:
        if timed_out:
            results.append({"passed": False})
            continue
        slot += 1
        did_timeout, res = run_target(check, "check", slot)
        results.append(res)
        if did_timeout:
            timed_out = True

    measured = None
    valid = (not timed_out) and all(res.get("passed") is True for res in results)
    objective = cell.get("objective")
    if valid and objective is not None:
        items = cell.get("rubricItems")
        if items:
            scores = {}
            failed = None
            for item in items:
                slot += 1
                sub = {**objective, "checkId": item["id"]}
                did_timeout, outcome = run_target(sub, "score", slot)
                if "value" not in outcome:
                    failed = outcome
                    break
                scores[item["id"]] = outcome["value"]
            measured = failed if failed is not None else {"value": 0, "scores": scores}
        else:
            slot += 1
            _, measured = run_target(objective, "objective", slot)

    emit({"results": results, "measured": measured})


if __name__ == "__main__":
    _main()
