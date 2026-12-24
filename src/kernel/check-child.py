import importlib.util, json, math, os, re, select, signal, sys, time, types

_UNIT_EPS, _DETAIL_MAX = 1e-9, 2000
_TYPES = {bool: "boolean", int: "number", float: "number", str: "string", list: "array", dict: "object"}
_SAFE_FILE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
_LAUNCH_ERR = re.compile(
    r"^(?:.*?: (?:line )?\d+: |.*?:\d+: |env: ).*(?:cannot execute|command not found|not found|[Pp]ermission denied|Operation not permitted|No such file or directory|bad interpreter)"
)
_FATAL_PY = re.compile(r"^Fatal Python error: init", re.M)
_tname = lambda v: "null" if v is None else _TYPES.get(type(v), type(v).__name__)
_named = lambda kind, cid: {"objective": "the objective", "score": f"score {cid}"}.get(kind, "the check")
_is_num = lambda v: not isinstance(v, bool) and isinstance(v, (int, float))

def _norm(v):
    if callable(getattr(v, "item", None)):
        try: v = v.item()
        except Exception: pass
    return {k: _norm(x) for k, x in v.items()} if isinstance(v, dict) else ([_norm(x) for x in v] if isinstance(v, list) else v)

def _parse_outcome(named, kind, scale, val):
    v = _norm(val)
    if kind == "check":
        if isinstance(v, bool): return {"passed": v}
        if isinstance(v, dict) and isinstance(v.get("pass"), bool):
            d = v["detail"].strip()[:_DETAIL_MAX] if isinstance(v.get("detail"), str) else ""
            return {"passed": v["pass"], **({"detail": d} if d else {})}
        return {"faulty": f"the check returned {_tname(v)}"}
    unit = kind == "score" or scale == "unit"
    if _is_num(v) and math.isfinite(v):
        n = float(v)
        if not unit: return {"value": 0.0 if n == 0.0 else n}
        if -_UNIT_EPS <= n <= 1.0 + _UNIT_EPS: return {"value": min(1.0, max(0.0, n))}
    return {"faulty": f"{named} returned {str(v) if _is_num(v) else _tname(v)}{' (expected finite number in [0, 1])' if unit else ''}"}

def _call_fn(fn, *args):
    if type(fn) is types.FunctionType and not hasattr(fn, "__wrapped__") and not hasattr(fn, "__signature__"):
        c = fn.__code__
        return fn(*args if (c.co_flags & 4) else args[:min(len(args), c.co_argcount)])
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
    cid, named, allowed, lapses, active = item["checkId"], _named(kind, item["checkId"]), set(item["tools"]), [], [None]
    send = lambda obj: (_write_all(pipe_w, _dumps(obj, allow_nan=False).encode("utf-8")), _close(pipe_w), _exit(0))
    def kill_tool(proc):
        if proc is None: return
        try: os.killpg(proc.pid, signal.SIGKILL)
        except OSError: _try(proc.kill)
        for s in filter(None, (proc.stdin, proc.stdout, proc.stderr)): _try(s.close)
        _try(proc.wait, 0.2)
    signal.signal(signal.SIGTERM, lambda _s, _f: (kill_tool(active[0]), _exit(143)))
    signal.pthread_sigmask(signal.SIG_UNBLOCK, {signal.SIGTERM})
    def lapse(lk, msg):
        lapses.append(msg)
        return {"nonResult": {"kind": lk, "message": msg}, "exitCode": None, "stdout": "", "stderr": ""}
    def run_tool(call):
        import shutil, subprocess, tempfile
        tid = call.get("toolId", "")
        if tid not in allowed: raise RuntimeError(f"check {cid} ran {tid}, which it does not declare")
        if not (cmd := tools_map.get(tid)): return lapse("verifierUnavailable", f"{tid} is not on the verifier tool path")
        t_ms = call.get("timeoutMs")
        if "timeoutMs" in call and not (_is_num(t_ms) and math.isfinite(t_ms)): raise RuntimeError(f"check {cid} passed a non-finite tool timeoutMs")
        files = {} if ("files" not in call or call["files"] == []) else call["files"]
        if not isinstance(files, dict): raise RuntimeError(f"check {cid} passed tool files as {type(files).__name__}; pass an object {{ [filename]: text }}")
        tmp = tempfile.mkdtemp(prefix="tool-")
        try:
            for k, v in files.items():
                if not (isinstance(k, str) and _SAFE_FILE.fullmatch(k) and ".." not in k): raise RuntimeError(f"unsafe tool file {k}")
                if not isinstance(v, str): raise RuntimeError(f"check {cid} passed non-string content for tool file {k}")
                with open(os.path.join(tmp, k), "w", encoding="utf-8") as f: f.write(v)
            timeout = None if t_ms is None else max(0.001, min(float(t_ms), ceil_ms) / 1000.0)
            sb = None if call.get("stdin") is None else str(call["stdin"]).encode("utf-8")
            signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM})
            try:
                proc = subprocess.Popen(
                    [cmd, *(call.get("args") or [])], cwd=tmp,
                    stdin=subprocess.PIPE if sb is not None else subprocess.DEVNULL,
                    stdout=subprocess.PIPE, stderr=subprocess.PIPE, close_fds=True, start_new_session=True,
                    preexec_fn=lambda: signal.pthread_sigmask(signal.SIG_UNBLOCK, {signal.SIGTERM}),
                )
                active[0] = proc
            finally: signal.pthread_sigmask(signal.SIG_UNBLOCK, {signal.SIGTERM})
            try: raw_out, raw_err = proc.communicate(input=sb, timeout=timeout)
            except subprocess.TimeoutExpired: kill_tool(proc); return lapse("timeout", f"{tid} timed out")
            finally:
                signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM})
                try: _try(os.killpg, proc.pid, signal.SIGKILL); active[0] = None
                finally: signal.pthread_sigmask(signal.SIG_UNBLOCK, {signal.SIGTERM})
            out_s, err_s = raw_out.decode("utf-8", "replace").removeprefix("\ufeff"), raw_err.decode("utf-8", "replace").removeprefix("\ufeff")
            if proc.returncode < 0: return lapse("crash", f"{tid} was ended by signal {-proc.returncode}")
            tail = err_s.rstrip()
            if proc.returncode != 0 and out_s == "" and (_FATAL_PY.search(tail) or (proc.returncode in (126, 127) and tail and _LAUNCH_ERR.search(tail.rsplit("\n", 1)[-1]))):
                return lapse("protocol", f"{tid} exited {proc.returncode} before its program ran: {err_s[-500:]}")
            return {"nonResult": None, "exitCode": proc.returncode, "stdout": out_s, "stderr": err_s}
        except OSError as exc: return lapse("protocol", f"{tid} failed to start: {exc}")
        finally: shutil.rmtree(tmp, ignore_errors=True)
    rt = types.SimpleNamespace(tools=types.SimpleNamespace(run=run_tool))
    def dispatch(mod, tables, fn_name, req, missing):
        for name in tables:
            if isinstance(t := getattr(mod, name, None), dict) and cid in t: return True, _call_fn(t[cid], req, rt)
        return (True, _call_fn(fn, cid, req, rt)) if callable(fn := getattr(mod, fn_name, None)) else (False, missing)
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
        else: ok, val = (True, _call_fn(fn, req, rt)) if callable(fn := getattr(mod, "objective", None)) else (False, "the check program has no objective")
        send({"nonResult": "; ".join(lapses)} if lapses else ({"faulty": val} if not ok else _parse_outcome(named, kind, scale, val)))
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

    def sig_child(pid, sig):
        try: os.killpg(pid, sig)
        except OSError: _try(os.kill, pid, sig)

    def stop_child(pid):
        sig_child(pid, signal.SIGTERM); end = time.monotonic() + 0.05
        while time.monotonic() < end:
            try:
                if os.waitpid(pid, os.WNOHANG)[0] == pid: break
            except ChildProcessError: break
            time.sleep(0.005)
        sig_child(pid, signal.SIGKILL); _try(os.waitpid, pid, 0)

    def run_batch(items, kind):
        nonlocal seq
        if not items: return []
        results, pending, active, reaping = [None] * len(items), list(enumerate(items)), {}, []
        def cleanup():
            signal.signal(signal.SIGTERM, signal.SIG_IGN)
            slots = [*active.values(), *(s for s, _ in reaping)]
            for fd in list(active): _try(os.close, fd)
            active.clear(); reaping.clear()
            for slot in slots: sig_child(slot["pid"], signal.SIGTERM)
            for slot in slots: stop_child(slot["pid"]); _try(os.unlink, slot["m"])
        prev = signal.signal(signal.SIGTERM, lambda _s, _f: (cleanup(), os._exit(143)))

        def launch():
            nonlocal seq
            while pending and len(active) + len(reaping) < width:
                idx, item = pending.pop(0); seq += 1; marker = os.path.join(rdir, f"{seq}.run"); r_fd, w_fd = os.pipe()
                signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM}); pid = None
                try:
                    pid = os.fork()
                    if pid == 0:
                        try:
                            _try(os.setsid); os.close(secret[0]); secret.clear(); os.close(r_fd)
                            for fd in active: _try(os.close, fd)
                            active.clear(); reaping.clear()
                            _run_child(prog, item, kind, tmap, ceil_ms, scale, all_files, shared, w_fd)
                        finally: os._exit(1)
                    os.close(w_fd); w_fd = -1; os.set_blocking(r_fd, False)
                    with open(marker, "w", encoding="utf-8") as h: h.write(f"{seq}\n{'objective' if kind != 'check' else item['checkId']}")
                    active[r_fd] = {"i": idx, "pid": pid, "c": [], "dl": time.monotonic() + check_ms / 1000.0, "m": marker, "n": _named(kind, item["checkId"])}
                except BaseException:
                    if w_fd >= 0: _try(os.close, w_fd)
                    _try(os.close, r_fd)
                    if pid: stop_child(pid)
                    _try(os.unlink, marker); raise
                finally: signal.pthread_sigmask(signal.SIG_UNBLOCK, {signal.SIGTERM})

        def record(slot, st, timed_out):
            sig_child(slot["pid"], signal.SIGKILL); _try(os.unlink, slot["m"])
            if timed_out: results[slot["i"]] = {"faulty": f"{slot['n']} timed out after {check_ms} ms"}; return
            raw = b"".join(slot["c"]).decode("utf-8", "replace").strip()
            try: parsed = json.loads(raw) if raw else None
            except ValueError: parsed = None
            results[slot["i"]] = parsed if parsed is not None else {"faulty": f"{slot['n']} exited {os.waitstatus_to_exitcode(st)} without a result"}

        def wait_nb(pid):
            try: return os.waitpid(pid, os.WNOHANG)
            except ChildProcessError: return pid, 0

        def finish(fd, timed_out):
            slot = active[fd]
            if timed_out: stop_child(slot["pid"]); got, st = slot["pid"], 0
            else: got, st = wait_nb(slot["pid"])
            signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM})
            try:
                active.pop(fd, None); _try(os.close, fd)
                if got == slot["pid"]: record(slot, st, timed_out)
                else: reaping.append((slot, min(slot["dl"], time.monotonic() + 0.25)))
            finally: signal.pthread_sigmask(signal.SIG_UNBLOCK, {signal.SIGTERM})

        try:
            launch()
            while pending or active or reaping:
                now = time.monotonic()
                for entry in list(reaping):
                    slot, dl = entry; got, st = wait_nb(slot["pid"])
                    if got != slot["pid"] and now < dl: continue
                    if got != slot["pid"]: stop_child(slot["pid"])
                    signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM})
                    try:
                        if entry in reaping: reaping.remove(entry)
                        record(slot, st if got == slot["pid"] else 0, False)
                    finally: signal.pthread_sigmask(signal.SIG_UNBLOCK, {signal.SIGTERM})
                launch()
                if not active and not reaping: break
                wait = max(0.0, min([*(s["dl"] for s in active.values()), *(dl for _, dl in reaping)]) - time.monotonic())
                timeout = min(wait, 0.01) if reaping else wait
                ready = select.select(list(active), [], [], timeout)[0] if active else (time.sleep(timeout) or [])
                for fd in ready:
                    if fd not in active: continue
                    while True:
                        try:
                            if not (ch := os.read(fd, 65536)): finish(fd, False); break
                            active[fd]["c"].append(ch)
                        except BlockingIOError: break
                        except OSError: finish(fd, False); break
                now = time.monotonic()
                for fd in [f for f, s in active.items() if now >= s["dl"]]: finish(fd, True)
            return results
        except BaseException: cleanup(); raise
        finally: signal.signal(signal.SIGTERM, prev)

    results, measured = run_batch(cell["checks"], "check"), None
    if all(r.get("passed") is True for r in results) and cell.get("objective") is not None:
        obj, items = cell["objective"], cell.get("rubricItems")
        if items:
            ran = run_batch([{**obj, "checkId": it["id"]} for it in items], "score")
            measured = next((o for o in ran if "value" not in o), None) or {"value": 0, "scores": {it["id"]: o["value"] for it, o in zip(items, ran)}}
        else: measured = run_batch([obj], "objective")[0]
    _write_all(secret[0], ("\n" + secret[1] + "\n" + json.dumps({"results": results, "measured": measured}, allow_nan=False) + "\n").encode("utf-8"))
    os.close(secret[0]); os._exit(0)

if __name__ == "__main__":
    _main()
