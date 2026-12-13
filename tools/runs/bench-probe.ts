import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { asRecord, asString, isBoolean, isString, type JsonObject } from "#src/meta/json-shape.ts";
import {
  exportMetaMatchesRecords,
  type ExportMetaSnapshot,
  isExportSidecarMalformed,
  type PairFilter,
  parseExportMode,
} from "./bench-contract.ts";
import { locksAgreeOnPair, parseConditionLockRaw, type ParsedConditionLock } from "./bench-locks.ts";
import { type BenchRecord, pairedArmsOf, parseBenchRecordFromRaw } from "./bench-store.ts";

export const PROBE_SCRIPT = `import glob, hashlib, json, math, os, re, stat, sys
store = sys.argv[1]
real_store = os.path.realpath(store)
SHA_RE = re.compile(r"^[0-9a-f]{64}$")
TASK_SEG_RE = re.compile(r"^[A-Za-z0-9._-]+$")
ATTEMPT_LINE_RE = re.compile(r"^\\[(\\d\\d):(\\d\\d):(\\d\\d)\\] attempt (\\d+): rc=(-?\\d+) result=(\\S+) turns=(\\d+) tools=(\\d+) cost_usd=(unknown|-?\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)$")
ATTEMPT_ANY_RE = re.compile(r"\\battempt \\d+:")
RUN_START_RE = re.compile(r"^\\[[^\\]]+\\] run\\b.*\\battempt (\\d+) -> (.+)$")
TERMINAL_LINE_RE = re.compile(r"^\\[[\\d:]+\\] (?:output -> |NO OUTPUT for )")
LOG_TAIL_RE = re.compile(r"^\\d{8}_\\d{6}(?:_\\d+)?\\.log$")
PYCACHE_RE = re.compile(r"(?:^|/)__pycache__(?:/|$)")
FAIL_PREFIXES = ("opus judge failed", "claude judge failed", "llm judge failed", "judge failed", "failed to get judge response", "judge raised an exception:")
FAIL_AFTER_RE = re.compile(r"^failed after \\d+\\s+(?:attempt|attempts|retry|retries)(?:$|[.:;])")
NO_TOOLS_MOD = "// @bun\\n\\nvar createDomainHarness = () => ({\\n  tools: []\\n});\\nexport {\\n  createDomainHarness\\n};\\n"
DEFAULT_SPEC = {"presets": ["read", "bash", "edit", "write"], "tools": []}
MODERN_TERMS_FIELDS = ("keyHash", "armDigests", "armDigestsHash", "portableDigests", "answerKeysHashes", "sealedProfessions", "rubricHashes", "inputHashes", "judgeHash")
def reject_const(c): raise ValueError(c)
def reject_nonfinite_float(s):
    v = float(s)
    if not math.isfinite(v): raise ValueError(s)
    return v
def load_json(path):
    with open(path, encoding="utf-8") as fh:
        return json.load(fh, parse_constant=reject_const, parse_float=reject_nonfinite_float)
def dump_json(obj):
    return json.dumps(obj, separators=(",", ":"), allow_nan=False)
def utf16_key(s): return s.encode("utf-16-be")
def stable_json(val):
    if isinstance(val, list): return "[" + ",".join(stable_json(x) for x in val) + "]"
    if isinstance(val, dict):
        return "{" + ",".join(json.dumps(k, ensure_ascii=False, allow_nan=False) + ":" + stable_json(val[k]) for k in sorted(val.keys(), key=utf16_key)) + "}"
    return json.dumps(val, ensure_ascii=False, allow_nan=False)
def hash_json(val): return hashlib.sha256(stable_json(val).encode("utf-8")).hexdigest()
def is_num(v):
    if type(v) not in (int, float): return False
    try:
        return math.isfinite(float(v))
    except OverflowError:
        return False
def is_int(v):
    if type(v) is int: return abs(v) <= 10**15
    if type(v) is float: return math.isfinite(v) and v.is_integer() and abs(v) <= 10**15
    return False
def is_safe_seg(s):
    return isinstance(s, str) and s not in ("", ".", "..") and "/" not in s and "\\\\" not in s and "\\x00" not in s
def valid_task_id(task):
    if not isinstance(task, str): return False
    parts = task.split("/")
    if len(parts) not in (1, 2): return False
    for seg in parts:
        if not seg or seg in (".", "..") or seg.startswith("_") or seg.endswith("_") or "__" in seg or not TASK_SEG_RE.match(seg):
            return False
    return True
def contained_entry(root, parts, leaf_kind):
    cur = root
    for i, seg in enumerate(parts):
        if not is_safe_seg(seg): return False
        cur = os.path.join(cur, seg)
        try: st = os.lstat(cur)
        except OSError: return False
        if stat.S_ISLNK(st.st_mode): return False
        is_last = (i == len(parts) - 1)
        if is_last:
            if leaf_kind == "file" and not stat.S_ISREG(st.st_mode): return False
            if leaf_kind == "dir" and not stat.S_ISDIR(st.st_mode): return False
        elif not stat.S_ISDIR(st.st_mode):
            return False
    rp = os.path.realpath(cur)
    return rp == real_store or rp.startswith(real_store + os.sep)
def eval_chain_state(root, parts):
    cur = root
    for seg in parts:
        if not is_safe_seg(seg): return "bad"
        cur = os.path.join(cur, seg)
        try: st = os.lstat(cur)
        except OSError: return "missing"
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode): return "bad"
    rp = os.path.realpath(cur)
    return "ok" if (rp == real_store or rp.startswith(real_store + os.sep)) else "bad"
def contained_absent_or_empty(root, parts):
    cur = root
    for seg in parts:
        if not is_safe_seg(seg): return False
        cur = os.path.join(cur, seg)
        try: st = os.lstat(cur)
        except OSError: return True
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode): return False
    rp = os.path.realpath(cur)
    if not (rp == real_store or rp.startswith(real_store + os.sep)): return False
    return len(os.listdir(cur)) == 0
def is_fail_text(v):
    if not isinstance(v, str): return False
    norm = v.strip().lower()
    return bool(FAIL_AFTER_RE.match(norm)) or any(norm.startswith(p) for p in FAIL_PREFIXES)
def _walk_err(err): raise err
def tree_digest(root, allow_symlinks=False):
    try:
        entries = []
        for cur, dirs, files in os.walk(root, onerror=_walk_err, followlinks=False):
            dirs.sort(); files.sort()
            for name in dirs + files:
                full = os.path.join(cur, name)
                st = os.lstat(full)
                rel = os.path.relpath(full, root).replace(os.sep, "/")
                if stat.S_ISLNK(st.st_mode):
                    if not allow_symlinks: return None
                    content = os.readlink(full)
                elif stat.S_ISREG(st.st_mode):
                    h = hashlib.sha256()
                    with open(full, "rb") as fh:
                        for chunk in iter(lambda: fh.read(1 << 20), b""): h.update(chunk)
                    content = h.hexdigest()
                else:
                    content = None
                entries.append({"content": content, "mode": st.st_mode, "path": rel})
            dirs[:] = [d for d in dirs if not os.path.islink(os.path.join(cur, d))]
        entries.sort(key=lambda e: utf16_key(e["path"]))
        return hash_json(entries)
    except OSError:
        return None
def is_proof_entry(val):
    if not isinstance(val, dict): return False
    p = val.get("path")
    if not isinstance(p, str) or not p or p.startswith("/") or "\\\\" in p: return False
    if any(seg in ("", ".", "..") for seg in p.split("/")): return False
    return type(val.get("mode")) is int and (val.get("content") is None or isinstance(val.get("content"), str))
def reconstruct_export_proofs(arm_label, row, has_rebuilt, has_stripped, guide_stripped, has_pof, has_noise):
    has_tf = has_rebuilt or has_stripped or guide_stripped or has_noise
    if not has_tf and not has_pof: return (True, True)
    if not contained_entry(store, ["trees", arm_label, "harness"], "dir"): return (False, not has_pof)
    proof = row.get("transformProof")
    if not isinstance(proof, dict): return (False, not has_pof)
    guide_p = os.path.join(store, "trees", arm_label, "harness", "agent", "BUILT_AGENTS.md")
    after_guide = None
    if os.path.lexists(guide_p):
        if not contained_entry(store, ["trees", arm_label, "harness", "agent", "BUILT_AGENTS.md"], "file"): return (False, not has_pof)
        try: after_guide = open(guide_p, encoding="utf-8").read()
        except Exception: return (False, not has_pof)
    spec_p = os.path.join(store, "trees", arm_label, "harness", "agent", "tools-spec.json")
    after_spec = DEFAULT_SPEC
    if os.path.lexists(spec_p):
        if not contained_entry(store, ["trees", arm_label, "harness", "agent", "tools-spec.json"], "file"): return (False, not has_pof)
        try: after_spec = load_json(spec_p)
        except Exception: return (False, not has_pof)
    tool_dir = os.path.join(store, "trees", arm_label, "harness", ".toolchain")
    has_tool = os.path.lexists(tool_dir)
    entries = {}
    if has_tool:
        if not contained_entry(store, ["trees", arm_label, "harness", ".toolchain"], "dir"): return (False, not has_pof)
        for cur, dirs, files in os.walk(tool_dir, onerror=_walk_err, followlinks=False):
            rel_cur = "" if cur == tool_dir else os.path.relpath(cur, tool_dir).replace(os.sep, "/")
            for name in sorted(dirs + files):
                rel = name if rel_cur == "" else f"{rel_cur}/{name}"
                if PYCACHE_RE.search(rel): continue
                full = os.path.join(cur, name)
                st = os.lstat(full)
                if stat.S_ISLNK(st.st_mode): content = os.readlink(full)
                elif stat.S_ISREG(st.st_mode):
                    h = hashlib.sha256()
                    with open(full, "rb") as fh:
                        for chunk in iter(lambda: fh.read(1 << 20), b""): h.update(chunk)
                    content = h.hexdigest()
                else: content = None
                entries[rel] = {"path": rel, "mode": st.st_mode, "content": content}
            dirs[:] = [d for d in dirs if d != "__pycache__" and not os.path.islink(os.path.join(cur, d))]
    rem_noise = proof.get("removedNoise", [])
    reb_added = proof.get("rebuiltAdded", [])
    reb_rem = proof.get("rebuiltRemoved", [])
    rem_tree = proof.get("removedTree", [])
    if (not isinstance(rem_noise, list) or not all(is_proof_entry(e) for e in rem_noise) or
        not isinstance(reb_added, list) or not all(isinstance(p, str) for p in reb_added) or
        not isinstance(reb_rem, list) or not all(is_proof_entry(e) for e in reb_rem) or
        not isinstance(rem_tree, list) or not all(is_proof_entry(e) for e in rem_tree)):
        return (False, not has_pof)
    if has_rebuilt and len(reb_rem) == 0 and len(reb_added) == 0: return (False, not has_pof)
    if has_stripped and len(rem_tree) + len(rem_noise) == 0: return (False, not has_pof)
    orig_guide = after_guide
    if guide_stripped:
        if not isinstance(proof.get("guide"), str) or proof["guide"] == after_guide: return (False, not has_pof)
        orig_guide = proof["guide"]
    for e in rem_noise:
        if e["path"] in entries: return (False, not has_pof)
        entries[e["path"]] = e
    for p in reb_added:
        if p not in entries: return (False, not has_pof)
        del entries[p]
    for e in reb_rem:
        if e["path"] in entries: return (False, not has_pof)
        entries[e["path"]] = e
    for e in rem_tree:
        if e["path"] in entries: return (False, not has_pof)
        entries[e["path"]] = e
    orig_tree = None if (not has_tool and len(entries) == 0) else [entries[k] for k in sorted(entries.keys(), key=utf16_key)]
    h_ok = (not has_tf) or (isinstance(row.get("harness"), str) and bool(SHA_RE.match(row["harness"])) and
                            hash_json({"guide": orig_guide, "module": NO_TOOLS_MOD, "spec": after_spec, "tree": orig_tree}) == row["harness"])
    pof_ok = True
    if has_pof:
        pof = row.get("programsOf")
        p_guide = proof.get("programsOfGuide")
        p_spec = proof.get("programsOfSpec", after_spec)
        pof_ok = (isinstance(pof, str) and bool(SHA_RE.match(pof)) and after_guide is None and
                  (p_guide is None or isinstance(p_guide, str)) and
                  hash_json({"guide": p_guide, "module": NO_TOOLS_MOD, "spec": p_spec, "tree": orig_tree}) == pof)
    return (h_ok and pof_ok, pof_ok)
def parse_rollout_log_usd(text):
    started, open_att, seen_res, bad, has_term, atts, total = 0, None, set(), False, False, 0, 0.0
    for raw_ln in text.split("\\n"):
        ln = raw_ln.rstrip()
        sm = RUN_START_RE.match(ln)
        if sm:
            n = int(sm.group(1))
            if has_term or open_att is not None or n != started + 1: bad = True
            started += 1; open_att = n; continue
        if TERMINAL_LINE_RE.match(ln):
            if has_term or open_att is not None: bad = True
            has_term = True; continue
        am = ATTEMPT_LINE_RE.match(ln)
        if am:
            n = int(am.group(4))
            if has_term or n < 1 or n in seen_res: bad = True
            if started > 0:
                if open_att != n: bad = True
                else: open_att = None
            elif n != atts + 1: bad = True
            seen_res.add(n); atts += 1
            res, craw = am.group(6), am.group(9)
            try: u = float("nan") if craw == "unknown" else float(craw)
            except Exception: u = float("nan")
            if res == "None" or not math.isfinite(u) or u < 0: bad = True
            else: total += u
        elif ATTEMPT_ANY_RE.search(ln): bad = True
    has_open = (not bad) and (not has_term) and (open_att is not None) and (started == atts + 1)
    unk = bad or (started > 0 and started != atts) or has_open
    return (atts > 0 or unk, unk, total)
def cut_norm(v):
    if not isinstance(v, list): return None
    out = []
    for item in v:
        if not isinstance(item, dict) or not isinstance(item.get("file"), str) or not item["file"] or not is_int(item.get("chars")) or int(item["chars"]) <= 0:
            return None
        out.append((item["file"], int(item["chars"])))
    out.sort()
    return out
def spend_ledger_ok(arm_dir, task, label, raw, modern):
    meta_root = os.path.join(store, "judged-meta")
    if os.path.lexists(meta_root):
        if not contained_entry(store, ["judged-meta"], "dir"): return False
        sfile = os.path.join(meta_root, f"{arm_dir}.spend.jsonl")
        if os.path.lexists(sfile):
            if not contained_entry(store, ["judged-meta", f"{arm_dir}.spend.jsonl"], "file"): return False
            seen, known, total = False, True, 0.0
            try:
                with open(sfile, encoding="utf-8") as fh:
                    for ln in fh:
                        ln = ln.strip()
                        if not ln: continue
                        item = json.loads(ln, parse_constant=reject_const, parse_float=reject_nonfinite_float)
                        if not isinstance(item, dict) or not isinstance(item.get("task"), str): return False
                        if item["task"] != task: continue
                        seen = True
                        u = item.get("usd")
                        if not is_num(u) or u < 0: known = False
                        else: total += float(u)
            except Exception:
                return False
            if seen:
                if not known:
                    if raw.get("judgeUsd") is not None: return False
                else:
                    if not is_num(raw.get("judgeUsd")) or float(raw["judgeUsd"]) + 1e-6 < total: return False
    if not modern: return True
    ldir = os.path.join(store, "dataset", ".harness2-logs")
    if os.path.lexists(ldir):
        if not contained_entry(store, ["dataset", ".harness2-logs"], "dir"): return False
        prefix = f"hevo_{task.replace('/', '_')}_{label}_"
        logs = sorted(n for n in os.listdir(ldir) if n.startswith(prefix) and LOG_TAIL_RE.match(n[len(prefix):]))
        if logs:
            seen, unk, total = False, False, 0.0
            for ln in logs:
                if not contained_entry(store, ["dataset", ".harness2-logs", ln], "file"): return False
                with open(os.path.join(ldir, ln), encoding="utf-8", errors="ignore") as fh:
                    f_seen, f_unk, f_tot = parse_rollout_log_usd(fh.read())
                if f_seen: seen = True
                if f_unk: unk = True
                total += f_tot
            if seen:
                if unk:
                    if raw.get("solveUsd") is not None: return False
                else:
                    if not is_num(raw.get("solveUsd")) or float(raw["solveUsd"]) + 1e-6 < total: return False
    return True
def details_ok(raw, arm_dir, has_lock):
    if not isinstance(raw, dict): return ("bad", None)
    task = raw.get("task")
    if not valid_task_id(task) or not is_safe_seg(arm_dir): return ("bad", None)
    tparts = task.split("/")
    eval_label = f"{arm_dir}__{'__'.join(tparts)}"
    eval_parts = ["dataset", *tparts, "eval_result", f"eval_{eval_label}"]
    cstate = eval_chain_state(store, eval_parts)
    if cstate == "bad": return ("bad", None)
    eval_dir = os.path.join(store, *eval_parts)
    mfile = os.path.join(eval_dir, "judge-meta.json")
    has_meta = cstate == "ok" and os.path.lexists(mfile)
    rhash = raw.get("rubricHash")
    modern = isinstance(rhash, str) or has_lock or has_meta
    if modern and (not isinstance(rhash, str) or not SHA_RE.match(rhash)): return ("bad", None)
    has_cp, has_ct = "criteriaPassed" in raw, "criteriaTotal" in raw
    if has_cp != has_ct: return ("bad", None)
    if has_cp:
        cp_s, ct_s = raw.get("criteriaPassed"), raw.get("criteriaTotal")
        if not is_int(cp_s) or not is_int(ct_s) or cp_s < 0 or ct_s < cp_s: return ("bad", None)
    if cstate == "missing": return ("missing", None)
    alts = sorted(n for n in os.listdir(eval_dir) if n.endswith("_judge.json"))
    if len(alts) > 1: return ("bad", None)
    if len(alts) == 0: return ("missing", None)
    if not modern and alts[0] != "claude-opus-5-5_judge.json": return ("missing", None)
    if not contained_entry(store, eval_parts + [alts[0]], "file"): return ("bad", None)
    dfile = os.path.join(eval_dir, alts[0])
    try: d = load_json(dfile)
    except Exception: return ("bad", None)
    if not isinstance(d, dict) or (isinstance(d.get("error"), str) and d["error"].strip()): return ("bad", None)
    for fk in ("overall_reasoning", "reasoning", "error"):
        if is_fail_text(d.get(fk)): return ("bad", None)
    if "rubrics" in d and not isinstance(d["rubrics"], list): return ("bad", None)
    if "details" in d and not isinstance(d["details"], list): return ("bad", None)
    rows = d["rubrics"] if isinstance(d.get("rubrics"), list) else d.get("details")
    if not isinstance(rows, list) or len(rows) == 0: return ("bad", None)
    if "total_count" in d and (not is_int(d["total_count"]) or int(d["total_count"]) != len(rows)): return ("bad", None)
    seen, s_sum, w_sum, c_pass, c_tot = set(), 0.0, 0.0, 0, 0
    for item in rows:
        if not isinstance(item, dict) or not isinstance(item.get("result"), dict): return ("bad", None)
        idx, w, res = item.get("index"), item.get("weight"), item["result"]
        for err in (res.get("error"), item.get("error")):
            if isinstance(err, str) and err.strip(): return ("bad", None)
        for reason in (res.get("overall_reasoning"), item.get("overall_reasoning"), res.get("reasoning"), item.get("reasoning")):
            if is_fail_text(reason): return ("bad", None)
        sc, cp, cc = res.get("score"), res.get("criteria_passed"), res.get("criteria_count")
        if (not is_int(idx) or idx < 0 or idx >= len(rows) or int(idx) in seen or
            not is_num(w) or w < 0 or not is_num(sc) or sc < 0 or sc > w or
            not is_int(cp) or not is_int(cc) or cp < 0 or cc < cp or (sc > 0 and cp == 0)):
            return ("bad", None)
        seen.add(int(idx)); s_sum += float(sc); w_sum += float(w); c_pass += int(cp); c_tot += int(cc)
    pts, tot = raw.get("points"), raw.get("total")
    t_sc, m_sc = d.get("total_score"), d.get("max_score")
    if (not is_num(pts) or not is_num(tot) or not is_num(t_sc) or not is_num(m_sc) or m_sc <= 0 or
        t_sc < 0 or t_sc > m_sc or t_sc != pts or m_sc != tot or abs(s_sum - pts) > 1e-6 or abs(w_sum - tot) > 1e-6):
        return ("bad", None)
    if has_cp and (raw["criteriaPassed"] != c_pass or raw["criteriaTotal"] != c_tot): return ("bad", None)
    label = raw.get("label") if isinstance(raw.get("label"), str) and raw["label"] else eval_label
    if not is_safe_seg(label): return ("bad", None)
    if not spend_ledger_ok(arm_dir, task, label, raw, modern): return ("bad", None)
    if not os.path.lexists(mfile):
        return ("missing" if modern else "ok", None)
    if not contained_entry(store, eval_parts + ["judge-meta.json"], "file"): return ("bad", None)
    try: m = load_json(mfile)
    except Exception: return ("bad", None)
    if not isinstance(m, dict) or not isinstance(m.get("detailsDigest"), str): return ("bad", None)
    if hashlib.sha256(open(dfile, "rb").read()).hexdigest() != m["detailsDigest"]: return ("bad", None)
    cap = raw.get("cap") if is_int(raw.get("cap")) else 200000
    eff = raw.get("judgeEffort") if isinstance(raw.get("judgeEffort"), str) else "medium"
    if not is_int(m.get("cap")) or m.get("cap") != cap: return ("bad", None)
    if "effort" not in m:
        if modern: return ("bad", None)
    elif m.get("effort") != eff:
        return ("bad", None)
    meta_jhash = m.get("judgeHash") if "judgeHash" in m else None
    if "judgeHash" in m and (not isinstance(meta_jhash, str) or not SHA_RE.match(meta_jhash)):
        return ("bad", None)
    meta_usd = m.get("usd")
    if meta_usd is not None:
        if not is_num(meta_usd) or meta_usd < 0 or not is_num(raw.get("judgeUsd")) or float(raw["judgeUsd"]) + 1e-6 < float(meta_usd):
            return ("bad", None)
    if "peeked" in m:
        mp, rp = m.get("peeked"), raw.get("peeked")
        if not (isinstance(mp, list) and all(isinstance(x, str) for x in mp) and isinstance(rp, list) and all(isinstance(x, str) for x in rp) and sorted(mp) == sorted(rp)):
            return ("bad", None)
    elif modern:
        return ("bad", None)
    if "cut" in m:
        mc, rc = m.get("cut"), raw.get("cut")
        if mc is None:
            if rc is not None: return ("bad", None)
        else:
            mc_n, rc_n = cut_norm(mc), cut_norm(rc)
            if mc_n is None or rc_n is None or mc_n != rc_n: return ("bad", None)
    elif modern:
        return ("bad", None)
    if modern and m.get("rubricHash") != rhash: return ("bad", None)
    TERMINAL_OUTCOMES = {
        "success", "no-answer", "wall-ended", "context-ended", "turns-ended",
        "broken-harness", "error_max_turns", "error_max_budget_usd",
        "error_max_structured_output_retries",
    }
    term_undeliv = (
        raw.get("delivered") is False
        and isinstance(raw.get("terminalOutcome"), str)
        and raw.get("terminalOutcome") in TERMINAL_OUTCOMES
        and raw.get("points") == 0
        and raw.get("passed") in (0, None)
    )
    out_parts = ["dataset", *tparts, "model_output", label]
    odir = os.path.join(store, *out_parts)
    if raw.get("delivered") is False:
        if not (term_undeliv and "outputDigest" in m and m["outputDigest"] is None and m.get("terminalOutcome") == raw.get("terminalOutcome")):
            return ("bad", None)
        if not contained_absent_or_empty(store, out_parts): return ("bad", None)
    else:
        if modern and raw.get("delivered") is not True: return ("bad", None)
        if raw.get("terminalOutcome") is not None or m.get("terminalOutcome") is not None: return ("bad", None)
        if modern or isinstance(m.get("outputDigest"), str):
            if not isinstance(m.get("outputDigest"), str): return ("bad", None)
            if not contained_entry(store, out_parts, "dir"): return ("bad", None)
            digest = tree_digest(odir)
            if digest is None or digest != m.get("outputDigest"): return ("bad", None)
    return ("ok", meta_jhash)
trees_root = os.path.join(store, "trees")
dataset_root = os.path.join(store, "dataset")
meta_root = os.path.join(store, "judged-meta")
trees_valid = contained_entry(store, ["trees"], "dir")
dataset_valid = contained_entry(store, ["dataset"], "dir")
meta_valid = contained_entry(store, ["judged-meta"], "dir")
trees_invalid = os.path.lexists(trees_root) and not trees_valid
dataset_invalid = os.path.lexists(dataset_root) and not dataset_valid
meta_invalid = os.path.lexists(meta_root) and not meta_valid
print("STORE " + dump_json({"hasTrees": trees_valid, "hasDataset": dataset_valid, "treesInvalid": trees_invalid, "datasetInvalid": dataset_invalid, "metaInvalid": meta_invalid}))
comp_root = os.path.join(store, "comparisons")
if os.path.lexists(comp_root):
    if not contained_entry(store, ["comparisons"], "dir"):
        print("BLIND_CORRUPT " + dump_json({"reason": "comparisons root invalid"}))
    else:
        for comp_name in sorted(os.listdir(comp_root)):
            if comp_name.startswith("."): continue
            comp_dir = os.path.join(comp_root, comp_name)
            if os.path.islink(comp_dir):
                print("BLIND_CORRUPT " + dump_json({"reason": f"symlinked comparison {comp_name}"}))
                continue
            if not os.path.isdir(comp_dir): continue
            terms_path = os.path.join(comp_dir, "terms.json")
            sha_path = os.path.join(comp_dir, "terms.sha256")
            has_terms = os.path.lexists(terms_path)
            has_sha = os.path.lexists(sha_path)
            has_modern_sidecar = any(os.path.lexists(os.path.join(comp_dir, fn)) for fn in ("blind.json", "seal.json", "arm-digests.json"))
            has_any_sidecar = has_modern_sidecar or os.path.lexists(os.path.join(comp_dir, "key.json"))
            if not has_terms and not has_sha and not has_any_sidecar: continue
            corrupt = False
            terms_doc = None
            if not contained_entry(store, ["comparisons", comp_name, "terms.json"], "file"):
                corrupt = True
            else:
                try: terms_doc = load_json(terms_path)
                except Exception: corrupt = True
                if not isinstance(terms_doc, dict): corrupt = True
                elif has_sha:
                    if not contained_entry(store, ["comparisons", comp_name, "terms.sha256"], "file"): corrupt = True
                    else:
                        try:
                            want_sha = open(sha_path, encoding="utf-8").read().strip()
                            if want_sha != hash_json(terms_doc): corrupt = True
                        except Exception: corrupt = True
                elif has_modern_sidecar or any(k in terms_doc for k in MODERN_TERMS_FIELDS):
                    corrupt = True
            if corrupt:
                print("BLIND_CORRUPT " + dump_json({"reason": f"corrupt comparison {comp_name}"}))
            elif isinstance(terms_doc, dict) and terms_doc.get("confirm") is True and isinstance(terms_doc.get("sides"), list):
                for side in terms_doc["sides"]:
                    if isinstance(side, str) and side:
                        print("BLIND " + dump_json({"side": side}))
if trees_valid:
    for label in sorted(os.listdir(trees_root)):
        if label.startswith("."): continue
        tree = os.path.join(trees_root, label)
        if label.endswith(".build.json"):
            arm_l = label[:-len(".build.json")]
            if arm_l and not os.path.lexists(os.path.join(trees_root, arm_l, "export.json")):
                print("ORPHAN_TREE " + dump_json({"label": arm_l}))
            continue
        path = os.path.join(tree, "export.json")
        if not os.path.lexists(path):
            print("ORPHAN_TREE " + dump_json({"label": label}))
            continue
        if not contained_entry(store, ["trees", label], "dir") or not contained_entry(store, ["trees", label, "export.json"], "file"):
            data = None
        else:
            try: data = load_json(path)
            except Exception: data = None
        row = data if isinstance(data, dict) else {}
        build_path = tree + ".build.json"
        build_exists = os.path.lexists(build_path)
        build_row = None
        if build_exists and contained_entry(store, ["trees", label + ".build.json"], "file"):
            try:
                loaded = load_json(build_path)
                if isinstance(loaded, dict): build_row = loaded
            except Exception: build_row = None
        has_rebuilt = row.get("rebuilt") is not None
        has_stripped = isinstance(row.get("stripped"), list) and len(row["stripped"]) > 0
        guide_stripped = row.get("guideStripped") is True
        has_pof = row.get("programsOf") is not None
        tp_raw = row.get("transformProof")
        has_noise = isinstance(tp_raw, dict) and isinstance(tp_raw.get("removedNoise"), list) and len(tp_raw["removedNoise"]) > 0
        req_tp = has_rebuilt or has_stripped or guide_stripped or has_pof or has_noise
        has_tp = isinstance(tp_raw, dict)
        has_exp_dig = "exportDigest" in row
        exp_dig_ok = True
        if has_exp_dig:
            ed = row["exportDigest"]
            exp_dig_ok = (isinstance(ed, str) and bool(SHA_RE.match(ed)) and
                          contained_entry(store, ["trees", label, "harness"], "dir") and
                          tree_digest(os.path.join(tree, "harness"), allow_symlinks=True) == ed)
        tc_dig_ok = True
        if "toolchainDigest" in row and row["toolchainDigest"] is not None:
            td = row["toolchainDigest"]
            tc_dig_ok = (isinstance(td, str) and bool(SHA_RE.match(td)) and
                         contained_entry(store, ["trees", label, "harness", ".toolchain"], "dir") and
                         tree_digest(os.path.join(tree, "harness", ".toolchain"), allow_symlinks=True) == td)
        tp_ok, pof_ok = reconstruct_export_proofs(label, row, has_rebuilt, has_stripped, guide_stripped, has_pof, has_noise)
        exp_out = {
            "label": label, "harness": row.get("harness"), "mode": row.get("mode"), "programsOf": row.get("programsOf"),
            "hasEmbeddedBuild": "build" in row, "embeddedBuild": row.get("build"),
            "buildJson": build_exists, "buildValidJson": (build_row is not None) if build_exists else None,
            "requiresTransformProof": req_tp, "hasTransformProof": has_tp, "transformProofValid": tp_ok,
            "hasExportDigest": has_exp_dig, "exportDigestValid": exp_dig_ok, "toolchainDigestValid": tc_dig_ok, "programsOfValid": pof_ok,
        }
        if "portableDigest" in row: exp_out["portableDigest"] = row["portableDigest"]
        if "campaign" in row: exp_out["campaign"] = row["campaign"]
        if isinstance(build_row, dict):
            if "of" in build_row: exp_out["buildOf"] = build_row["of"]
            if "usd" in build_row: exp_out["buildUsd"] = build_row["usd"]
        print("EXPORT " + dump_json(exp_out))
if meta_valid:
    for file_name in sorted(os.listdir(meta_root)):
        if not file_name.endswith(".condition.json"): continue
        arm_name = file_name[:-len(".condition.json")]
        lock_path = os.path.join(meta_root, file_name)
        if not contained_entry(store, ["judged-meta", file_name], "file"):
            raw = None
        else:
            try: raw = load_json(lock_path)
            except Exception: raw = None
        print("LOCK " + dump_json({"arm": arm_name, "raw": raw}))
judged_root = os.path.join(store, "judged")
if contained_entry(store, ["judged"], "dir"):
    for arm_dir in sorted(os.listdir(judged_root)):
        if not contained_entry(store, ["judged", arm_dir], "dir"): continue
        arm_path = os.path.join(judged_root, arm_dir)
        for file_name in sorted(os.listdir(arm_path)):
            if not file_name.endswith(".json"): continue
            if not contained_entry(store, ["judged", arm_dir, file_name], "file"):
                raw, d_state, d_jhash = None, "bad", None
            else:
                path = os.path.join(arm_path, file_name)
                try: raw = load_json(path)
                except Exception: raw = None
                try:
                    has_arm_lock = meta_valid and os.path.lexists(os.path.join(meta_root, f"{arm_dir}.condition.json"))
                    d_state, d_jhash = details_ok(raw, arm_dir, has_arm_lock)
                except Exception:
                    d_state, d_jhash = "bad", None
            print("JUDGED " + dump_json({"armDir": arm_dir, "file": file_name, "raw": raw, "detailsState": d_state, "judgeHash": d_jhash}))`;

interface ProbeExportState {
  readonly store: Map<string, string>;
  readonly modes: Map<string, "claude" | "pi">;
  readonly programsOf: Map<string, string>;
  readonly snapshots: Map<string, ExportMetaSnapshot>;
  readonly missingBuildJson: Set<string>;
  readonly badBuildJson: Set<string>;
  hasTrees: boolean;
  hasDataset: boolean;
  treesInvalid: boolean;
  metaInvalid: boolean;
}

function parseProbeExportLine(parsed: JsonObject, state: ProbeExportState): void {
  if (!isString(parsed.label)) return;
  const { label } = parsed;
  if (isString(parsed.harness)) state.store.set(label, parsed.harness);
  const mode = parseExportMode(parsed.mode);
  if (mode === "pi" || mode === "claude") state.modes.set(label, mode);
  if (isString(parsed.programsOf) && parsed.programsOfValid !== false) {
    state.programsOf.set(label, parsed.programsOf);
  }
  const hasBuildJson = parsed.buildJson !== false && (parsed.buildJson === true || "buildOf" in parsed);
  const hasEmbeddedBuild =
    parsed.hasEmbeddedBuild === true ||
    (parsed.hasEmbeddedBuild === undefined &&
      parsed.embeddedBuild !== undefined &&
      parsed.embeddedBuild !== null);
  const snapshot: ExportMetaSnapshot = {
    harness: asString(parsed.harness),
    mode,
    hasPortableDigest: "portableDigest" in parsed,
    portableDigest: parsed.portableDigest,
    hasCampaign: "campaign" in parsed,
    campaign: parsed.campaign,
    hasEmbeddedBuild,
    embeddedBuild: parsed.embeddedBuild,
    hasBuildJson,
    buildJsonValid: isBoolean(parsed.buildValidJson) ? parsed.buildValidJson : true,
    hasBuildOf: "buildOf" in parsed,
    buildOf: parsed.buildOf,
    hasBuildUsd: "buildUsd" in parsed,
    buildUsd: parsed.buildUsd,
    ...(isBoolean(parsed.requiresTransformProof)
      ? { requiresTransformProof: parsed.requiresTransformProof }
      : {}),
    ...(isBoolean(parsed.hasTransformProof) ? { hasTransformProof: parsed.hasTransformProof } : {}),
    ...(isBoolean(parsed.transformProofValid) ? { transformProofValid: parsed.transformProofValid } : {}),
    ...(isBoolean(parsed.hasExportDigest) ? { hasExportDigest: parsed.hasExportDigest } : {}),
    ...(isBoolean(parsed.exportDigestValid) ? { exportDigestValid: parsed.exportDigestValid } : {}),
    ...(isBoolean(parsed.toolchainDigestValid) ? { toolchainDigestValid: parsed.toolchainDigestValid } : {}),
    ...(isBoolean(parsed.programsOfValid) ? { programsOfValid: parsed.programsOfValid } : {}),
  };
  state.snapshots.set(label, snapshot);
  if (isBoolean(parsed.buildJson) && !parsed.buildJson) state.missingBuildJson.add(label);
  if (
    isExportSidecarMalformed(snapshot) ||
    snapshot.exportDigestValid === false ||
    snapshot.toolchainDigestValid === false ||
    snapshot.programsOfValid === false ||
    (snapshot.hasTransformProof === true && snapshot.transformProofValid === false)
  ) {
    state.badBuildJson.add(label);
  }
}

function probeArmExportMatches(
  exp: ProbeExportState,
  armName: string,
  expectedHarness: string,
  armRecs: readonly BenchRecord[],
  opts: { readonly needTree: boolean; readonly isHistoricalPair: boolean },
): boolean {
  const snapshot = exp.snapshots.get(armName) ?? null;
  return exportMetaMatchesRecords(snapshot, expectedHarness, armRecs, {
    isHistorical: opts.isHistoricalPair,
    requireTree: opts.needTree,
    hasTreeOrBuild: exp.badBuildJson.has(armName) || exp.missingBuildJson.has(armName),
  });
}

function stripBlindedProbeExports(exp: ProbeExportState, isBlinded: (name: string) => boolean): void {
  const keys = new Set([
    ...exp.store.keys(),
    ...exp.snapshots.keys(),
    ...exp.missingBuildJson,
    ...exp.badBuildJson,
  ]);
  for (const key of keys) {
    if (!isBlinded(key)) continue;
    exp.store.delete(key);
    exp.modes.delete(key);
    exp.programsOf.delete(key);
    exp.snapshots.delete(key);
    exp.missingBuildJson.delete(key);
    exp.badBuildJson.delete(key);
  }
}

function completedArmsFromProbe(args: {
  readonly exp: ProbeExportState;
  readonly locks: ReadonlyMap<string, ParsedConditionLock | "corrupt">;
  readonly totalFilesByArm: ReadonlyMap<string, number>;
  readonly publicRecords: readonly BenchRecord[];
  readonly filter: PairFilter;
}): Set<string> {
  const { exp, locks, totalFilesByArm, publicRecords, filter } = args;
  const validByArm = Map.groupBy(publicRecords, ({ arm }) => arm);
  return new Set(
    pairedArmsOf(publicRecords, filter)
      .filter((pair) => {
        if (exp.metaInvalid || exp.treesInvalid) return false;
        const exportedDigest = exp.store.get(pair.arm);
        const ownTotal = totalFilesByArm.get(pair.arm) ?? 0;
        const baseTotal = totalFilesByArm.get(pair.baselineArm) ?? 0;
        const ownValid = validByArm.get(pair.arm)?.length ?? 0;
        const baseValid = validByArm.get(pair.baselineArm)?.length ?? 0;
        const ownLock = locks.get(pair.arm) ?? null;
        const baseLock = locks.get(pair.baselineArm) ?? null;
        const locksOk = locksAgreeOnPair(ownLock, baseLock, pair);
        const isHistoricalPair =
          ownLock === null &&
          baseLock === null &&
          [...pair.built, ...pair.baseline].every((rec) => rec.rubricHash === null);
        const needTree =
          filter.requireCleanMetadata === true ||
          !isHistoricalPair ||
          exp.hasTrees ||
          exp.hasDataset ||
          exp.store.size > 0;
        const baseHarness = pair.baseline[0]?.harness ?? "";
        const exportOpts = { needTree, isHistoricalPair };
        const buildProvenanceOk =
          probeArmExportMatches(exp, pair.arm, pair.harness, pair.built, exportOpts) &&
          probeArmExportMatches(exp, pair.baselineArm, baseHarness, pair.baseline, exportOpts);
        return (
          exportedDigest !== undefined &&
          pair.harness !== "" &&
          pair.harness === exportedDigest &&
          buildProvenanceOk &&
          locksOk &&
          ownValid === ownTotal &&
          baseValid === baseTotal &&
          ownValid === pair.sharedTasks.length &&
          baseValid === pair.sharedTasks.length
        );
      })
      .map(({ arm }) => arm),
  );
}

export function parseProbeOutput(said: string, filter: PairFilter = {}) {
  const exp: ProbeExportState = {
    store: new Map<string, string>(),
    modes: new Map<string, "claude" | "pi">(),
    programsOf: new Map<string, string>(),
    snapshots: new Map<string, ExportMetaSnapshot>(),
    missingBuildJson: new Set<string>(),
    badBuildJson: new Set<string>(),
    hasTrees: false,
    hasDataset: false,
    treesInvalid: false,
    metaInvalid: false,
  };
  const locks = new Map<string, ParsedConditionLock | "corrupt">();
  const blindSides = new Set<string>();
  const blindLower = new Set<string>();
  let blindStoreCorrupt = false;
  const totalFilesByArm = new Map<string, number>();
  const records: BenchRecord[] = [];
  for (const line of said.split("\n")) {
    if (line.startsWith("STORE ")) {
      const parsed = asRecord(capturedJsonParse(line.slice("STORE ".length)));
      if (parsed?.hasTrees === true) exp.hasTrees = true;
      if (parsed?.hasDataset === true) exp.hasDataset = true;
      if (parsed?.treesInvalid === true) exp.treesInvalid = true;
      if (parsed?.metaInvalid === true) exp.metaInvalid = true;
    } else if (line.startsWith("BLIND_CORRUPT ")) {
      blindStoreCorrupt = true;
    } else if (line.startsWith("BLIND ")) {
      const parsed = asRecord(capturedJsonParse(line.slice("BLIND ".length)));
      if (parsed !== null && isString(parsed.side)) {
        blindSides.add(parsed.side);
        blindLower.add(parsed.side.toLowerCase());
      }
    } else if (line.startsWith("ORPHAN_TREE ")) {
      const parsed = asRecord(capturedJsonParse(line.slice("ORPHAN_TREE ".length)));
      if (parsed !== null && isString(parsed.label)) exp.badBuildJson.add(parsed.label);
    } else if (line.startsWith("EXPORT ")) {
      const parsed = asRecord(capturedJsonParse(line.slice("EXPORT ".length)));
      if (parsed !== null) parseProbeExportLine(parsed, exp);
    } else if (line.startsWith("LOCK ")) {
      const parsed = asRecord(capturedJsonParse(line.slice("LOCK ".length)));
      if (parsed === null || !isString(parsed.arm)) continue;
      locks.set(parsed.arm, parseConditionLockRaw(parsed.raw) ?? "corrupt");
    } else if (line.startsWith("JUDGED ")) {
      const parsed = asRecord(capturedJsonParse(line.slice("JUDGED ".length)));
      if (parsed === null || !isString(parsed.armDir) || !isString(parsed.file)) continue;
      totalFilesByArm.set(parsed.armDir, (totalFilesByArm.get(parsed.armDir) ?? 0) + 1);
      const st = parsed.detailsState;
      const probeState = st === "ok" || st === "missing" || st === "bad" ? st : undefined;
      const probeJudgeHash = isString(parsed.judgeHash)
        ? parsed.judgeHash
        : parsed.judgeHash === null
          ? null
          : undefined;
      const record = parseBenchRecordFromRaw(parsed.armDir, parsed.file, asRecord(parsed.raw), {
        hasLock: exp.metaInvalid || locks.has(parsed.armDir),
        probeState,
        probeJudgeHash,
      });
      if (record !== null) records.push(record);
    }
  }
  const isBlinded = (name: string): boolean =>
    blindStoreCorrupt ||
    blindLower.has(name.toLowerCase()) ||
    blindLower.has(name.toLowerCase().replace(/(?:(?:-c\d+)?-j\d+)+$/u, ""));
  stripBlindedProbeExports(exp, isBlinded);
  const publicRecords = records.filter((rec) => !isBlinded(rec.arm));
  const completed = completedArmsFromProbe({ exp, locks, totalFilesByArm, publicRecords, filter });
  return {
    store: exp.store,
    modes: exp.modes,
    programsOf: exp.programsOf,
    missingBuildJson: exp.missingBuildJson,
    badBuildJson: exp.badBuildJson,
    completed,
    blindSides,
    blindStoreCorrupt,
    treesInvalid: exp.treesInvalid,
  };
}
