import importlib.util, json, math, os, select, signal, sys, time, types

_UNIT_EPS, _DETAIL_MAX = 1e-9, 2000

def _norm(v):
    if hasattr(v, "item") and callable(v.item):
        try: v = v.item()
        except Exception: pass
    return {k: _norm(x) for k, x in v.items()} if isinstance(v, dict) else ([_norm(x) for x in v] if isinstance(v, list) else v)

def _tname(v):
    return "null" if v is None else next((n for t, n in ((bool, "boolean"), ((int, float), "number"), (str, "string"), (list, "array"), (dict, "object")) if isinstance(v, t)), type(v).__name__)

def _named(kind, cid):
    return "the objective" if kind == "objective" else (f"score {cid}" if kind == "score" else "the check")

def _parse_outcome(named, kind, scale, val):
    v = _norm(val)
    if kind == "check":
        if isinstance(v, bool): return {"passed": v}
        if isinstance(v, dict) and isinstance(v.get("pass"), bool):
            d = v["detail"].strip()[:_DETAIL_MAX] if isinstance(v.get("detail"), str) else ""
            return {"passed": v["pass"], "detail": d} if d else {"passed": v["pass"]}
        return {"faulty": f"the check returned {_tname(v)}"}
    unit = kind == "score" or scale == "unit"
    if not isinstance(v, bool) and isinstance(v, (int, float)) and math.isfinite(v):
        n = float(v)
        if not unit: return {"value": 0.0 if n == 0.0 else n}
        if -_UNIT_EPS <= n <= 1.0 + _UNIT_EPS: return {"value": 0.0 if n <= 0.0 else (1.0 if n >= 1.0 else n)}
    shown = str(v) if (not isinstance(v, bool) and isinstance(v, (int, float))) else _tname(v)
    return {"faulty": f"{named} returned {shown}{' (expected finite number in [0, 1])' if unit else ''}"}

def _call_fn(fn, *args):
    if type(fn) is types.FunctionType:
        code = fn.__code__
        return fn(*args if (code.co_flags & 4) else args[:min(len(args), code.co_argcount)])
    import inspect
    ps = list(inspect.signature(fn).parameters.values())
    pos = sum(p.kind in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD) for p in ps)
    return fn(*args[:len(args) if any(p.kind == inspect.Parameter.VAR_POSITIONAL for p in ps) else min(len(args), pos)])

def _write_all(fd, data):
    off = 0
    while off < len(data): off += os.write(fd, data[off:])

def _read_json(path):
    with open(path, "r", encoding="utf-8") as h: return json.loads(h.read())

def _try(fn, *args):
    try: fn(*args)
    except Exception: pass

def _run_child(program, item, kind, tools_map, ceil_ms, scale, all_files, shared, pipe_w):
    _dumps, _close, _exit = json.dumps, os.close, os._exit
    cid, named, allowed, lapses, active_tool = item["checkId"], _named(kind, item["checkId"]), set(item["tools"]), [], [None]

    def send(obj):
        _write_all(pipe_w, _dumps(obj, allow_nan=False).encode("utf-8")); _close(pipe_w); _exit(0)

    def _kill_tool(proc):
        try: os.killpg(proc.pid, signal.SIGKILL)
        except OSError: _try(proc.kill)
        for s in (proc.stdin, proc.stdout, proc.stderr):
            if s is not None: _try(s.close)
        _try(proc.wait, 0.2)

    signal.signal(signal.SIGTERM, lambda _s, _f: (_kill_tool(active_tool[0]) if active_tool[0] is not None else None, _exit(143)))

    def _lapse(lk, msg):
        lapses.append(msg)
        return {"nonResult": {"kind": lk, "message": msg}, "exitCode": None, "stdout": "", "stderr": ""}

    def run_tool(call):
        import re, shutil, subprocess, tempfile
        tid = call.get("toolId", "")
        if tid not in allowed: raise RuntimeError(f"check {cid} ran {tid}, which it does not declare")
        cmd = tools_map.get(tid)
        if not cmd: return _lapse("verifierUnavailable", f"{tid} is not on the verifier tool path")
        t_ms = call.get("timeoutMs")
        if "timeoutMs" in call and (isinstance(t_ms, bool) or not isinstance(t_ms, (int, float)) or not math.isfinite(t_ms)):
            raise RuntimeError(f"check {cid} passed a non-finite tool timeoutMs")
        files = {} if ("files" not in call or call["files"] == []) else call["files"]
        if not isinstance(files, dict): raise RuntimeError(f"check {cid} passed tool files as {type(files).__name__}; pass an object {{ [filename]: text }}")
        tmp = tempfile.mkdtemp(prefix="tool-")
        try:
            for k, v in files.items():
                if not isinstance(k, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", k) or ".." in k: raise RuntimeError(f"unsafe tool file {k}")
                if not isinstance(v, str): raise RuntimeError(f"check {cid} passed non-string content for tool file {k}")
                with open(os.path.join(tmp, k), "w", encoding="utf-8") as f: f.write(v)
            timeout = None if t_ms is None else max(0.001, min(float(t_ms), ceil_ms) / 1000.0)
            sb = None if call.get("stdin") is None else str(call["stdin"]).encode("utf-8")
            proc = subprocess.Popen([cmd, *(call.get("args") or [])], cwd=tmp, stdin=subprocess.PIPE if sb is not None else subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, close_fds=True, start_new_session=True)
            active_tool[0] = proc
            try: raw_out, raw_err = proc.communicate(input=sb, timeout=timeout)
            except subprocess.TimeoutExpired: _kill_tool(proc); return _lapse("timeout", f"{tid} timed out")
            finally: active_tool[0] = None; _try(os.killpg, proc.pid, signal.SIGKILL)
            out_s, err_s = raw_out.decode("utf-8", "replace").removeprefix("\ufeff"), raw_err.decode("utf-8", "replace").removeprefix("\ufeff")
            if proc.returncode < 0: return _lapse("crash", f"{tid} was ended by signal {-proc.returncode}")
            tail = err_s.rstrip()
            if proc.returncode != 0 and out_s == "" and (bool(re.search(r"^Fatal Python error: init", tail, re.M)) or (proc.returncode in (126, 127) and bool(re.search(r"^(?:.*?: (?:line )?\d+: |.*?:\d+: |env: ).*(?:cannot execute|command not found|not found|[Pp]ermission denied|Operation not permitted|No such file or directory|bad interpreter)", tail.split("\n")[-1] if tail else "")))):
                return _lapse("protocol", f"{tid} exited {proc.returncode} before its program ran: {err_s[-500:]}")
            return {"nonResult": None, "exitCode": proc.returncode, "stdout": out_s, "stderr": err_s}
        except OSError as exc: return _lapse("protocol", f"{tid} failed to start: {exc}")
        finally: shutil.rmtree(tmp, ignore_errors=True)

    rt = types.SimpleNamespace(tools=types.SimpleNamespace(run=run_tool))
    def dispatch(mod, tables, fn_name, req, missing):
        for name in tables:
            t = getattr(mod, name, None)
            if isinstance(t, dict) and cid in t: return (True, _call_fn(t[cid], req, rt))
        fn = getattr(mod, fn_name, None)
        return (True, _call_fn(fn, cid, req, rt)) if callable(fn) else (False, missing)

    try:
        spec = importlib.util.spec_from_file_location("ana_evaluator", program)
        if spec is None or spec.loader is None: raise RuntimeError(f"could not load {program}")
        mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
        d, sh = item["dir"], item.get("shared") or (False, False, False)
        load = lambda i, k: shared[k] if sh[i] and k in shared else _read_json(os.path.join(d, f"{k}.json"))
        req = {"publicTask": load(0, "input"), "artifact": load(1, "answer"), "hidden": load(2, "hidden"), "dir": d}
        if item.get("fileIndices") is not None: req["files"] = [dict(all_files[i]) for i in item["fileIndices"] if 0 <= i < len(all_files)]
        if kind == "check": ok, val = dispatch(mod, ("CHECKS", "checks"), "check", req, f"the check program has no check {cid}")
        elif kind == "score": ok, val = dispatch(mod, ("SCORES", "scores"), "score", req, f"score {cid} is missing from the check program")
        else:
            fn = getattr(mod, "objective", None)
            ok, val = (True, _call_fn(fn, req, rt)) if callable(fn) else (False, "the check program has no objective")
        if not ok: send({"faulty": val})
        send({"nonResult": "; ".join(lapses)} if lapses else _parse_outcome(named, kind, scale, val))
    except SystemExit as exc: send({"nonResult": "; ".join(lapses)} if lapses else {"faulty": f"{named} exited {0 if exc.code is None else exc.code} without a result"})
    except Exception as exc: send({"nonResult": "; ".join(lapses)} if lapses else {"faulty": f"{named} threw: {type(exc).__name__}: {exc}"})

def _main():
    out_fd = os.dup(1); os.dup2(2, 1)
    cell = json.loads(sys.stdin.read())
    dn = os.open(os.devnull, os.O_RDONLY); os.dup2(dn, 0); os.close(dn)
    secret = [out_fd, cell.pop("sentinel")]; del out_fd
    prog, rdir, tmap, ceil_ms, check_ms = cell["program"], cell["running"], cell["tools"], float(cell["toolCeilingMs"]), int(cell["checkMs"])
    width, scale, all_files, sh_dir, seq = max(1, int(cell.get("width", 4))), cell.get("objectiveScale"), cell.get("files") or [], cell.get("sharedDir", ""), 0
    shared = {k: _read_json(os.path.join(sh_dir, f"{k}.json")) for k in ("input", "answer", "hidden") if sh_dir and os.path.exists(os.path.join(sh_dir, f"{k}.json"))}

    def stop_child(pid):
        _try(os.kill, pid, signal.SIGTERM)
        end = time.monotonic() + 0.05
        while time.monotonic() < end:
            try:
                if os.waitpid(pid, os.WNOHANG)[0] == pid: return
            except ChildProcessError: return
            time.sleep(0.005)
        _try(os.kill, pid, signal.SIGKILL); _try(os.waitpid, pid, 0)

    def run_batch(items, kind):
        nonlocal seq
        if not items: return []
        results, pending, active = [None] * len(items), list(enumerate(items)), {}
        def cleanup():
            for fd, slot in list(active.items()): active.pop(fd, None); _try(os.close, fd); stop_child(slot["pid"]); _try(os.unlink, slot["m"])
        prev = signal.signal(signal.SIGTERM, lambda _s, _f: (cleanup(), os._exit(143)))

        def launch():
            nonlocal seq
            while pending and len(active) < width:
                idx, item = pending.pop(0); seq += 1; marker = os.path.join(rdir, f"{seq}.run"); r_fd, w_fd = os.pipe()
                try: pid = os.fork()
                except BaseException: os.close(r_fd); os.close(w_fd); raise
                if pid == 0:
                    os.close(secret[0]); secret.clear(); os.close(r_fd)
                    for fd in active: _try(os.close, fd)
                    _run_child(prog, item, kind, tmap, ceil_ms, scale, all_files, shared, w_fd)
                os.close(w_fd)
                try:
                    os.set_blocking(r_fd, False)
                    with open(marker, "w", encoding="utf-8") as h: h.write(f"{seq}\n{'objective' if kind in ('objective', 'score') else item['checkId']}")
                except BaseException: os.close(r_fd); stop_child(pid); _try(os.unlink, marker); raise
                active[r_fd] = {"i": idx, "pid": pid, "c": [], "dl": time.monotonic() + check_ms / 1000.0, "m": marker, "n": _named(kind, item["checkId"])}

        def finish(fd, timed_out):
            slot = active.pop(fd); os.close(fd)
            if timed_out: stop_child(slot["pid"]); _try(os.unlink, slot["m"]); results[slot["i"]] = {"faulty": f"{slot['n']} timed out after {check_ms} ms"}; return
            try: _, st = os.waitpid(slot["pid"], 0)
            except ChildProcessError: st = 0
            _try(os.unlink, slot["m"])
            raw = b"".join(slot["c"]).decode("utf-8", "replace").strip()
            if raw:
                try: results[slot["i"]] = json.loads(raw); return
                except ValueError: pass
            results[slot["i"]] = {"faulty": f"{slot['n']} exited {os.waitstatus_to_exitcode(st)} without a result"}

        try:
            launch()
            while active:
                now = time.monotonic()
                for fd in [f for f, s in active.items() if now >= s["dl"]]: finish(fd, True)
                if not active: launch(); continue
                for fd in select.select(list(active), [], [], max(0.0, min(s["dl"] for s in active.values()) - time.monotonic()))[0]:
                    if fd not in active: continue
                    eof = False
                    while True:
                        try:
                            ch = os.read(fd, 65536)
                            if not ch: eof = True; break
                            active[fd]["c"].append(ch)
                        except BlockingIOError: break
                        except OSError: eof = True; break
                    if eof: finish(fd, False)
                launch()
            return results
        except BaseException: cleanup(); raise
        finally: signal.signal(signal.SIGTERM, prev)

    results, measured = run_batch(cell["checks"], "check"), None
    if all(isinstance(r, dict) and r.get("passed") is True for r in results) and cell.get("objective") is not None:
        obj, items = cell["objective"], cell.get("rubricItems")
        if items:
            ran, scores, failed = run_batch([{**obj, "checkId": it["id"]} for it in items], "score"), {}, None
            for it, out in zip(items, ran):
                if not isinstance(out, dict) or "value" not in out: failed = out if isinstance(out, dict) else {"faulty": f"score {it['id']} produced no result"}; break
                scores[it["id"]] = out["value"]
            measured = failed if failed is not None else {"value": 0, "scores": scores}
        else: measured = run_batch([obj], "objective")[0]
    _write_all(secret[0], ("\n" + secret[1] + "\n" + json.dumps({"results": results, "measured": measured}, allow_nan=False) + "\n").encode("utf-8"))
    os.close(secret[0]); os._exit(0)

if __name__ == "__main__":
    _main()
