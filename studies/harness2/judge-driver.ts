import { NO_INLINE_IMAGES } from "./jobbench.ts";

export const JUDGE_DRIVER = `import contextvars, http.client, importlib.util, inspect, json, math, os, sys, threading

judge_py, cap = sys.argv[1], int(sys.argv[2])
_rem = os.environ.get("ANA_JUDGE_REMAINING_USD")
_log = os.environ.get("ANA_JUDGE_SHIM_LOG")
_since = os.environ.get("ANA_JUDGE_WINDOW_START")
_call_res_env = os.environ.get("ANA_JUDGE_CALL_RESERVE_USD")
_receipt_path = os.environ.get("ANA_JUDGE_RECEIPT_FILE")
_budget_on = bool(_rem and _log and _since)
if _budget_on:
    class _BudgetRefusal(RuntimeError):
        pass
    _limit, _start, _mu = float(_rem), float(_since), threading.RLock()
    _call_reserve = float(_call_res_env) if _call_res_env else 0.0
    _in_flight = 0.0
    _unresolved_bounds = []
    _claimed_shim_rows = None
    _req_count = 0
    _start_spent = None
    _start_count = None
    _httpx_hooked = False
    _call_frame = contextvars.ContextVar("_ana_call_frame", default=None)
    _IN_PER_MTOK = 15.0
    _OUT_PER_MTOK = 75.0
    _UNBOUNDED_OUT_TOKS = 65536
    _OUT_CAP_KEYS = ("max_output_tokens", "max_completion_tokens", "max_tokens", "maxOutputTokens", "max_new_tokens")
    def _is_num(v):
        return type(v) in (int, float) and math.isfinite(v)
    def _spent_info():
        if not os.path.exists(_log):
            return 0.0, 0
        total = 0.0
        count = 0
        with open(_log, encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                row = json.loads(line)
                t = row.get("t")
                usd = (row.get("usage") or {}).get("total_cost_usd")
                if not _is_num(t):
                    raise RuntimeError("judge shim log missing timestamp")
                if t >= _start:
                    if not _is_num(usd) or usd < 0:
                        raise RuntimeError("judge shim log missing cost")
                    total += float(usd)
                    count += 1
        return total, count
    def _ensure_start_locked(now_usd, now_count):
        global _start_spent, _start_count, _claimed_shim_rows
        if _start_spent is None:
            _start_spent, _start_count = now_usd, now_count
        if _claimed_shim_rows is None:
            _claimed_shim_rows = now_count
    def _settle_unlogged_locked(now_count):
        global _claimed_shim_rows
        while _unresolved_bounds and _claimed_shim_rows is not None and now_count > _claimed_shim_rows:
            _claimed_shim_rows += 1
            _unresolved_bounds.pop(0)
    def _extract_request_payload(req):
        if req is None:
            return None
        if isinstance(req, (bytes, bytearray, str, dict)):
            return req
        content = None
        read_failed = False
        try:
            content = getattr(req, "content", None)
        except Exception:
            read_failed = True
        if isinstance(content, (bytes, bytearray, str)):
            return content
        if read_failed or getattr(req, "stream", None) is not None:
            raise _BudgetRefusal("judge request body has unbounded streaming length")
        if hasattr(req, "read") or hasattr(req, "__iter__"):
            raise _BudgetRefusal("judge request body has unbounded streaming length")
        raise _BudgetRefusal("judge request payload type cannot be bounded before dispatch")
    def _payload_bound(args, kw, is_transport=False, transport_body=None, require_cap=False):
        payloads = []
        if is_transport:
            payloads.append(_extract_request_payload(transport_body))
        else:
            if isinstance(kw, dict):
                if "body" in kw and kw["body"] is not None:
                    payloads.append(kw["body"])
                if any(k in kw for k in ("messages", "input", "prompt", "contents", *_OUT_CAP_KEYS, "n", "best_of", "candidate_count")):
                    payloads.append({k: v for k, v in kw.items() if k != "body"})
            for arg in args:
                if isinstance(arg, dict) and len(arg) > 0:
                    payloads.append(arg)
                elif isinstance(arg, (bytes, bytearray, str)) and len(arg) > 2 and (
                    (isinstance(arg, str) and arg.lstrip().startswith("{")) or
                    (isinstance(arg, (bytes, bytearray)) and arg.lstrip().startswith(b"{"))
                ):
                    payloads.append(arg)
                elif not callable(getattr(arg, "send", None)) and ("content" in dir(arg) or "stream" in dir(arg)):
                    payloads.append(_extract_request_payload(arg))
        non_empty = [p for p in payloads if p is not None and not (isinstance(p, (bytes, bytearray, str)) and len(p) == 0)]
        if not non_empty:
            if _call_reserve <= 0.0:
                raise _BudgetRefusal("judge request lacks recognizable payload and call reserve")
            return 0.0, 0.0, False, 1
        parsed_dicts = []
        raw_len = 0
        for payload in non_empty:
            if isinstance(payload, dict):
                parsed_dicts.append(payload)
                try:
                    raw_len += len(json.dumps(payload, default=str).encode("utf-8"))
                except Exception:
                    raw_len += len(str(payload))
            elif isinstance(payload, (str, bytes, bytearray)):
                raw_bytes = payload.encode("utf-8") if isinstance(payload, str) else bytes(payload)
                raw_len += len(raw_bytes)
                try:
                    obj = json.loads(raw_bytes.decode("utf-8", errors="ignore"))
                    if isinstance(obj, dict):
                        parsed_dicts.append(obj)
                except Exception:
                    pass
            else:
                raise _BudgetRefusal("judge request payload type cannot be bounded before dispatch")
        out_toks = _UNBOUNDED_OUT_TOKS
        has_cap = False
        mult = 1
        is_llm_body = False
        all_caps = []
        for parsed in parsed_dicts:
            if any(k in parsed for k in ("messages", "input", "prompt", "contents")):
                is_llm_body = True
            cap_vals = []
            for key in _OUT_CAP_KEYS:
                if key in parsed and parsed[key] is not None:
                    mt = parsed.get(key)
                    if not _is_num(mt) or mt <= 0:
                        raise _BudgetRefusal("judge request has invalid output token limit")
                    cap_vals.append(int(mt))
            if len(cap_vals) > 1:
                raise _BudgetRefusal("judge request has conflicting output token limit fields")
            if len(cap_vals) == 1:
                all_caps.append(cap_vals[0])
            for key in ("n", "best_of", "candidate_count"):
                if key in parsed and parsed[key] is not None:
                    mv = parsed[key]
                    if not _is_num(mv) or mv < 1:
                        raise _BudgetRefusal("judge request has invalid completion multiplicity")
                    mult = max(mult, int(math.ceil(mv)))
        if len(set(all_caps)) > 1:
            raise _BudgetRefusal("judge request has conflicting output token limit fields")
        if len(all_caps) >= 1:
            out_toks = max(all_caps)
            has_cap = True
        if (is_transport or require_cap) and is_llm_body and not has_cap:
            raise _BudgetRefusal("judge request lacks explicit output token cap")
        in_toks = max(1, raw_len)
        in_cost = (in_toks * _IN_PER_MTOK) / 1_000_000.0
        return in_cost + (out_toks * mult * _OUT_PER_MTOK) / 1_000_000.0, in_cost, has_cap, mult
    def _reconcile_unlogged_locked(now_count):
        _settle_unlogged_locked(now_count)
        if _unresolved_bounds:
            raise _BudgetRefusal("judge remaining budget exhausted: preceding expenditure not recorded")
    def _admit(req_bound=0.0, reserve_slot=True):
        global _in_flight, _req_count
        with _mu:
            before, before_count = _spent_info()
            _ensure_start_locked(before, before_count)
            _reconcile_unlogged_locked(before_count)
            res = max(_call_reserve, req_bound)
            unresolved = sum(_unresolved_bounds)
            if before >= _limit or before + _in_flight + unresolved + res > _limit:
                raise _BudgetRefusal("judge remaining budget exhausted")
            if reserve_slot:
                _in_flight += res
                _req_count += 1
            remaining_after = max(0.0, _limit - before - _in_flight - unresolved + res)
            return before, before_count, res, remaining_after
    def _claim_parent_or_admit(frame, req_bound):
        global _in_flight
        with _mu:
            if frame is not None and not frame["claimed"] and not frame["closed"]:
                delta = req_bound - frame["reserved"]
                if delta > 0.0:
                    before, before_count = _spent_info()
                    _ensure_start_locked(before, before_count)
                    _reconcile_unlogged_locked(before_count)
                    unresolved = sum(_unresolved_bounds)
                    if before >= _limit or before + _in_flight + unresolved + delta > _limit:
                        raise _BudgetRefusal("judge remaining budget exhausted")
                    _in_flight += delta
                    frame["reserved"] += delta
                frame["claimed"] = True
                return frame["before"], frame["before_count"], frame["reserved"], frame["remaining"]
        return _admit(req_bound, True)
    def _cancel_admit(res):
        global _in_flight, _req_count
        with _mu:
            _in_flight = max(0.0, _in_flight - res)
            _req_count = max(0, _req_count - 1)
    def _finish(before, before_count, res, dispatched):
        global _call_reserve, _in_flight, _claimed_shim_rows
        with _mu:
            _in_flight = max(0.0, _in_flight - res)
            after, after_count = _spent_info()
            _ensure_start_locked(after, after_count)
            delta = max(0.0, after - before)
            if delta > _call_reserve:
                _call_reserve = delta
            if dispatched:
                if after_count > _claimed_shim_rows:
                    _claimed_shim_rows += 1
                    _settle_unlogged_locked(after_count)
                else:
                    _unresolved_bounds.append(res)
    def _reconcile_final():
        with _mu:
            if _req_count == 0:
                try:
                    after, after_count = _spent_info()
                except Exception:
                    return
                base_spent = after if _start_spent is None else _start_spent
                base_count = after_count if _start_count is None else _start_count
                if _receipt_path:
                    with open(_receipt_path, "w", encoding="utf-8") as rf:
                        json.dump({"dispatched": 0, "logged": max(0, after_count - base_count), "usd": max(0.0, after - base_spent)}, rf)
                return
            after, after_count = _spent_info()
            _ensure_start_locked(after, after_count)
            _settle_unlogged_locked(after_count)
            base_spent = 0.0 if _start_spent is None else _start_spent
            base_count = 0 if _start_count is None else _start_count
            logged = max(0, after_count - base_count)
            if _unresolved_bounds or logged < _req_count:
                raise RuntimeError("judge completed with unlogged billable requests")
            if _receipt_path:
                with open(_receipt_path, "w", encoding="utf-8") as rf:
                    json.dump(
                        {
                            "dispatched": _req_count,
                            "logged": logged,
                            "usd": max(0.0, after - base_spent),
                        },
                        rf,
                    )
    def _clamp_sdk_args_kw(a, kw, cap_field, in_cost, has_cap, mult, remaining_for_call):
        if cap_field is None or has_cap:
            return a, kw
        affordable_out = int(max(0.0, remaining_for_call - in_cost) * 1_000_000.0 / (_OUT_PER_MTOK * mult))
        capped = min(_UNBOUNDED_OUT_TOKS, affordable_out)
        out_a = list(a)
        out_kw = dict(kw) if isinstance(kw, dict) else kw
        changed_a = False
        if isinstance(out_kw, dict) and any(k in out_kw for k in ("messages", "input", "prompt", "contents")):
            if capped < 1:
                raise _BudgetRefusal("judge remaining budget exhausted")
            out_kw[cap_field] = capped
        if isinstance(out_kw, dict) and isinstance(out_kw.get("body"), dict) and any(k in out_kw["body"] for k in ("messages", "input", "prompt", "contents")):
            if capped < 1:
                raise _BudgetRefusal("judge remaining budget exhausted")
            out_body = dict(out_kw["body"])
            out_body[cap_field] = capped
            out_kw["body"] = out_body
        for idx, arg in enumerate(out_a):
            if isinstance(arg, dict) and any(k in arg for k in ("messages", "input", "prompt", "contents")):
                if capped < 1:
                    raise _BudgetRefusal("judge remaining budget exhausted")
                out_d = dict(arg)
                out_d[cap_field] = capped
                out_a[idx] = out_d
                changed_a = True
        return (tuple(out_a) if changed_a else a), out_kw
    def _billable_sdk_call(orig, cap_field, *a, **kw):
        frame = _call_frame.get()
        try:
            bound, in_cost, has_cap, mult = _payload_bound(a, kw, False, None, cap_field is None)
            before, before_count, res, rem_for_call = _claim_parent_or_admit(frame, bound)
        except _BudgetRefusal:
            if frame is not None and not frame["claimed"]:
                frame["transport_refused"] = True
            raise
        if frame is not None:
            frame["dispatched_any"] = True
        try:
            a, kw = _clamp_sdk_args_kw(a, kw, cap_field, in_cost, has_cap, mult, rem_for_call)
        except _BudgetRefusal:
            _cancel_admit(res)
            raise
        own_frame = {"reserved": res, "claimed": False, "closed": False, "transport_refused": False, "dispatched_any": False, "before": before, "before_count": before_count, "remaining": rem_for_call}
        tok = _call_frame.set(own_frame)
        refused_before_dispatch = False
        try:
            return orig(*a, **kw)
        except _BudgetRefusal:
            if not own_frame["claimed"]:
                refused_before_dispatch = True
            raise
        finally:
            _call_frame.reset(tok)
            with _mu:
                own_frame["closed"] = True
                was_claimed = own_frame["claimed"]
            if not was_claimed:
                if refused_before_dispatch or (own_frame["transport_refused"] and not own_frame["dispatched_any"]):
                    _cancel_admit(own_frame["reserved"])
                else:
                    _finish(own_frame["before"], own_frame["before_count"], own_frame["reserved"], True)
    async def _billable_sdk_async_call(orig, cap_field, *a, **kw):
        frame = _call_frame.get()
        try:
            bound, in_cost, has_cap, mult = _payload_bound(a, kw, False, None, cap_field is None)
            before, before_count, res, rem_for_call = _claim_parent_or_admit(frame, bound)
        except _BudgetRefusal:
            if frame is not None and not frame["claimed"]:
                frame["transport_refused"] = True
            raise
        if frame is not None:
            frame["dispatched_any"] = True
        try:
            a, kw = _clamp_sdk_args_kw(a, kw, cap_field, in_cost, has_cap, mult, rem_for_call)
        except _BudgetRefusal:
            _cancel_admit(res)
            raise
        own_frame = {"reserved": res, "claimed": False, "closed": False, "transport_refused": False, "dispatched_any": False, "before": before, "before_count": before_count, "remaining": rem_for_call}
        tok = _call_frame.set(own_frame)
        refused_before_dispatch = False
        try:
            return await orig(*a, **kw)
        except _BudgetRefusal:
            if not own_frame["claimed"]:
                refused_before_dispatch = True
            raise
        finally:
            _call_frame.reset(tok)
            with _mu:
                own_frame["closed"] = True
                was_claimed = own_frame["claimed"]
            if not was_claimed:
                if refused_before_dispatch or (own_frame["transport_refused"] and not own_frame["dispatched_any"]):
                    _cancel_admit(own_frame["reserved"])
                else:
                    _finish(own_frame["before"], own_frame["before_count"], own_frame["reserved"], True)
    def _billable_transport_call(orig, transport_body, *a, **kw):
        frame = _call_frame.get()
        try:
            bound, _, _, _ = _payload_bound((), {}, True, transport_body, True)
            before, before_count, res, _ = _claim_parent_or_admit(frame, bound)
        except _BudgetRefusal:
            if frame is not None and not frame["claimed"]:
                frame["transport_refused"] = True
            raise
        if frame is not None:
            frame["dispatched_any"] = True
        try:
            return orig(*a, **kw)
        finally:
            _finish(before, before_count, res, True)
    async def _billable_transport_async_call(orig, transport_body, *a, **kw):
        frame = _call_frame.get()
        try:
            bound, _, _, _ = _payload_bound((), {}, True, transport_body, True)
            before, before_count, res, _ = _claim_parent_or_admit(frame, bound)
        except _BudgetRefusal:
            if frame is not None and not frame["claimed"]:
                frame["transport_refused"] = True
            raise
        if frame is not None:
            frame["dispatched_any"] = True
        try:
            return await orig(*a, **kw)
        finally:
            _finish(before, before_count, res, True)
    def _wrap_fn(fn, cap_field=None):
        if getattr(fn, "_ana_guarded", False):
            return fn
        if inspect.iscoroutinefunction(fn):
            async def _wrapped_async(*a, **kw):
                return await _billable_sdk_async_call(fn, cap_field, *a, **kw)
            _wrapped_async._ana_guarded = True
            return _wrapped_async
        def _wrapped(*a, **kw):
            return _billable_sdk_call(fn, cap_field, *a, **kw)
        _wrapped._ana_guarded = True
        return _wrapped
    def _wrap_client(client):
        wrapped = 0
        for path, cap_field in (
            (("chat", "completions", "create"), "max_completion_tokens"),
            (("responses", "create"), "max_output_tokens"),
            (("messages", "create"), "max_tokens"),
            (("completions", "create"), "max_tokens"),
            (("create",), None),
            (("request",), None),
            (("post",), None),
            (("send",), None),
        ):
            obj = client
            for attr in path[:-1]:
                obj = getattr(obj, attr, None)
                if obj is None:
                    break
            if obj is not None:
                leaf = path[-1]
                fn = getattr(obj, leaf, None)
                if callable(fn):
                    try:
                        setattr(obj, leaf, _wrap_fn(fn, cap_field))
                        wrapped += 1
                    except Exception:
                        pass
        if wrapped == 0 and callable(client):
            return _wrap_fn(client, None), 1
        return client, wrapped
    _orig_http_req = http.client.HTTPConnection.request
    def _guarded_http_req(self, *a, **kw):
        body = a[2] if len(a) >= 3 else kw.get("body")
        return _billable_transport_call(_orig_http_req, body, self, *a, **kw)
    http.client.HTTPConnection.request = _guarded_http_req
    try:
        import httpx
        _orig_sync_send = httpx.Client.send
        def _guarded_sync_send(self, *a, **kw):
            req = a[0] if len(a) >= 1 else kw.get("request")
            return _billable_transport_call(_orig_sync_send, req, self, *a, **kw)
        httpx.Client.send = _guarded_sync_send
        if hasattr(httpx, "AsyncClient") and hasattr(httpx.AsyncClient, "send"):
            _orig_async_send = httpx.AsyncClient.send
            async def _guarded_async_send(self, *a, **kw):
                req = a[0] if len(a) >= 1 else kw.get("request")
                return await _billable_transport_async_call(_orig_async_send, req, self, *a, **kw)
            httpx.AsyncClient.send = _guarded_async_send
        _httpx_hooked = True
    except Exception:
        pass
_judge_dir = os.path.dirname(os.path.abspath(judge_py))
_judge_parent = os.path.dirname(_judge_dir)
sys.path = [_judge_dir, _judge_parent] + [p for p in sys.path if p not in ("", _judge_dir, _judge_parent)]
spec = importlib.util.spec_from_file_location("_jb_judge_wider", judge_py)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
${NO_INLINE_IMAGES}mod.MAX_CHARS_PER_FILE = cap
if _budget_on:
    if not hasattr(mod, "judge_rubric") and not hasattr(mod, "get_openai_client"):
        raise RuntimeError("judge.py lacks guarded call hooks for budget enforcement")
    for _k, _v in list(vars(mod).items()):
        if _k.startswith("__") or _v is None or isinstance(_v, (type, str, bytes, int, float, bool)):
            continue
        if any(getattr(_v, _a, None) is not None for _a in ("chat", "responses", "messages", "completions")):
            _wrap_client(_v)
    if hasattr(mod, "get_openai_client"):
        _orig_client = mod.get_openai_client
        def _guarded_client(*a, **kw):
            _admit(0.0, False)
            client = _orig_client(*a, **kw)
            wrapped_client, n = _wrap_client(client)
            if n == 0 and not _httpx_hooked:
                raise RuntimeError("judge client lacks guarded request hooks for budget enforcement")
            return wrapped_client
        mod.get_openai_client = _guarded_client
    if hasattr(mod, "judge_rubric"):
        _orig_jr = mod.judge_rubric
        def _guarded_jr(*a, **kw):
            before, before_count, _, _ = _admit(0.0, False)
            seen_before = _req_count
            try:
                return _orig_jr(*a, **kw)
            finally:
                if _req_count == seen_before:
                    after, after_count = _spent_info()
                    if after_count > before_count or after > before:
                        _finish(before, before_count, 0.0, True)
        mod.judge_rubric = _guarded_jr
sys.argv = [judge_py, *sys.argv[3:]]
_main_err = None
try:
    mod.main()
except BaseException as _e:
    _main_err = _e
    raise
finally:
    if _budget_on:
        try:
            _reconcile_final()
        except Exception:
            if _main_err is None:
                raise
`;
