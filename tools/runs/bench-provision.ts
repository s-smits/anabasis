export const PROVISION_REBUILT_SCRIPT = `import base64, hashlib, json, os, posixpath, re, shutil, stat, struct, subprocess, sys, tempfile
meta_path, py_fallback, place, py_versions_rel, expected_harness = sys.argv[1:6]
if not os.path.isfile(meta_path):
    sys.exit(0)
with open(meta_path, encoding="utf-8") as fh:
    data = json.load(fh)
if not isinstance(data, dict):
    sys.exit("invalid export.json")
if data.get("mode") != "pi":
    sys.exit(f"export.json mode is {data.get('mode')!r}, not 'pi'")
sha_re = re.compile(r"^[0-9a-f]{64}$")
if expected_harness.startswith("programs-of:"):
    parent = expected_harness[len("programs-of:"):]
    actual = data.get("harness")
    if data.get("programsOf") != parent or not isinstance(actual, str) or not sha_re.match(actual):
        sys.exit(f"export.json programsOf/harness disagrees with expected {expected_harness[:20]}")
    guide_file = os.path.join(os.path.dirname(meta_path), "harness", "agent", "BUILT_AGENTS.md")
    if os.path.lexists(guide_file):
        sys.exit("export.json programs-of control cannot include a guide file")
elif expected_harness and data.get("harness") != expected_harness:
    sys.exit(f"export.json harness {str(data.get('harness'))[:8]} disagrees with expected {expected_harness[:8]}")
rebuilt = data.get("rebuilt")
if rebuilt is None:
    sys.exit(0)
if not isinstance(rebuilt, dict):
    sys.exit("invalid rebuilt metadata in export.json")
raw_for = rebuilt.get("for")
legacy_m = re.match(r"^this machine \\((darwin|linux) (arm64|x64)\\)$", raw_for) if isinstance(raw_for, str) else None
canon_for = f"{legacy_m.group(1)}-{legacy_m.group(2)}" if legacy_m else raw_for
if canon_for != place:
    sys.exit(f"rebuilt.for {raw_for!r} disagrees with target {place!r}")
interps = rebuilt.get("interpreters")
dists = rebuilt.get("distributions")
if not isinstance(interps, list) or not isinstance(dists, list):
    sys.exit("rebuilt interpreters/distributions must be lists")
raw_targets = rebuilt.get("distributionTargets")
if not dists and raw_targets is not None:
    if not isinstance(raw_targets, list) or len(raw_targets) > 0:
        sys.exit("rebuilt distributionTargets must be empty when distributions is empty")
if not interps and not dists:
    sys.exit(0)
interp_re = re.compile(r"^(.+?)\\s+\\(CPython\\s+((\\d+\\.\\d+)(?:\\.\\d+)*)\\)$")
dist_re = re.compile(r"^([A-Za-z0-9][A-Za-z0-9._-]*)==((?:[0-9]+!)?[A-Za-z0-9.+_-]+)$")
py_minor_re = re.compile(r"^3\\.\\d+$")
site_py_re = re.compile(r"python(\\d)\\.(\\d+)")
wheel_py_re = re.compile(r"^Tag:\\s*cp(\\d)(\\d+)-", re.M)
record_row_re = re.compile(r'^(?:"((?:[^"]|"")+)"|([^,]*)),([^,]*),([^,]*)\\r?$')
record_sha_re = re.compile(r"^sha256=[A-Za-z0-9_-]{43}$")
bytecode_re = re.compile(r"(^|/)__pycache__(/|$)")
NO_TOOLS_MODULE = "// @bun\\n\\nvar createDomainHarness = () => ({\\n  tools: []\\n});\\nexport {\\n  createDomainHarness\\n};\\n"
DEFAULT_SPEC = {"presets": ["read", "bash", "edit", "write"], "tools": []}
def is_safe_site(val):
    if not isinstance(val, str) or val == "":
        return False
    if val == ".":
        return True
    if val.startswith("/") or "\\\\" in val:
        return False
    return not any(p in ("", ".", "..") for p in val.split("/"))
def is_safe_rel(val):
    return is_safe_site(val) and val != "."
def is_tree_entry(val):
    return (
        isinstance(val, dict)
        and is_safe_rel(val.get("path"))
        and type(val.get("mode")) is int
        and (val.get("content") is None or isinstance(val.get("content"), str))
    )
def utf16_key(s):
    return s.encode("utf-16-be")
def stable_json(val):
    if isinstance(val, list):
        return "[" + ",".join(stable_json(x) for x in val) + "]"
    if isinstance(val, dict):
        parts = []
        for k in sorted(val.keys(), key=utf16_key):
            parts.append(json.dumps(k, ensure_ascii=False) + ":" + stable_json(val[k]))
        return "{" + ",".join(parts) + "}"
    return json.dumps(val, ensure_ascii=False)
def hash_json(val):
    return hashlib.sha256(stable_json(val).encode("utf-8")).hexdigest()
def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        while True:
            chunk = fh.read(1 << 20)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()
def scan_tree(root):
    entries = {}
    for cur, dirs, files in os.walk(root, followlinks=False):
        rel_cur = "" if cur == root else os.path.relpath(cur, root).replace(os.sep, "/")
        for name in sorted(dirs + files):
            rel = name if rel_cur == "" else f"{rel_cur}/{name}"
            if bytecode_re.search(rel):
                continue
            full = os.path.join(cur, name)
            st = os.lstat(full)
            if stat.S_ISLNK(st.st_mode):
                content = os.readlink(full)
            elif stat.S_ISREG(st.st_mode):
                content = sha256_file(full)
            else:
                content = None
            entries[rel] = {"path": rel, "mode": st.st_mode, "content": content}
        dirs[:] = [d for d in dirs if d != "__pycache__" and not os.path.islink(os.path.join(cur, d))]
    return entries
def under_prefix(path, prefix):
    return path if prefix == "." else (path[len(prefix) + 1:] if path.startswith(prefix + "/") else None)
proof = data.get("transformProof")
if not isinstance(proof, dict):
    sys.exit("rebuilt export lacks committed transformProof")
harness_root = os.path.join(os.path.dirname(meta_path), "harness")
tool_root = os.path.join(harness_root, ".toolchain")
if not os.path.isdir(tool_root) or os.path.islink(tool_root):
    sys.exit("rebuilt export lacks physical harness/.toolchain directory")
removed_raw = proof.get("rebuiltRemoved", [])
added_raw = proof.get("rebuiltAdded", [])
if not isinstance(removed_raw, list) or not isinstance(added_raw, list):
    sys.exit("invalid rebuiltRemoved/rebuiltAdded in transformProof")
removed_by_path = {}
for item in removed_raw:
    if not is_tree_entry(item) or item["path"] in removed_by_path:
        sys.exit("invalid rebuiltRemoved entry in transformProof")
    removed_by_path[item["path"]] = item
added_set = set()
for p in added_raw:
    if not is_safe_rel(p) or p in added_set:
        sys.exit("invalid rebuiltAdded entry in transformProof")
    added_set.add(p)
cpy_exe_re = re.compile(r"^python(?:3(?:\\.(\\d+))?t?)?$")
cpy_aux_re = re.compile(r"^(?:python[\\d.]*t?-config|pydoc[\\d.]*|idle[\\d.]*|2to3(?:-[\\d.]+)?|pip[\\d.]*)$")
shared_lib_re = re.compile(r"\\.(?:so(?:\\.\\d+)*|dylib|dll|pyd)$")
OPT_DYNLOAD_STEMS = frozenset({
    "_bz2", "_crypt", "_ctypes_test", "_curses", "_curses_panel", "_dbm", "_gdbm", "_hashlib",
    "_interpchannels", "_interpreters", "_interpqueues", "_lzma", "_posixshmem", "_posixsubprocess",
    "_scproxy", "_sqlite3", "_ssl", "_testbuffer", "_testcapi", "_testclinic", "_testclinic_limited",
    "_testexternalinspection", "_testimportmultiple", "_testinternalcapi", "_testlimitedcapi",
    "_testmultiphase", "_testsinglephase", "_tkinter", "_uuid", "_xxinterpchannels",
    "_xxsubinterpreters", "_xxtestfuzz", "audioop", "crypt", "fcntl", "grp", "mmap", "nis",
    "ossaudiodev", "pwd", "readline", "resource", "select", "spwd", "syslog", "termios",
    "xxlimited", "xxlimited_35", "zlib",
})
def shared_lib_stem(name):
    if not shared_lib_re.search(name): return None
    return name.split(".", 1)[0] or None
added_lib_stems_by_dir = {}
for p in added_set:
    st_s = shared_lib_stem(os.path.basename(p))
    if st_s: added_lib_stems_by_dir.setdefault(os.path.dirname(p), set()).add(st_s)
libpython_re = re.compile(r"^lib/libpython(\\d+\\.\\d+)t?\\.(?:so(?:\\.\\d+)*|dylib)$")
site_packages_re = re.compile(r"(?:^|/)(?:site|dist)-packages(?:/|$)")
pyvenv_ver_re = re.compile(r"^version(?:_info)?\\s*=\\s*(\\d+\\.\\d+(?:\\.\\d+)?)(?![0-9])", re.MULTILINE)
patchlevel_re = re.compile(r'PY_VERSION\\s+"([^"]+)"')
def primary_exe_ok(name, minor):
    m = cpy_exe_re.match(name)
    return bool(m) and (m.group(1) is None or f"3.{m.group(1)}" == minor)
def libpython_ok(rel, minor):
    m = libpython_re.match(rel)
    return bool(m) and m.group(1) == minor
def is_foreign_bin_head(buf, target_place):
    if len(buf) < 20:
        return False
    magic = struct.unpack(">I", buf[:4])[0]
    mac_target = bool(re.search(r"darwin|mac", target_place, re.I))
    arm_target = bool(re.search(r"arm64|aarch64", target_place, re.I))
    want_cpu = 0x0100000C if arm_target else 0x01000007
    want_elf = 183 if arm_target else 62
    if magic in (0xFEEDFACE, 0xCEFAEDFE):
        return len(buf) >= 28
    if magic in (0xFEEDFACF, 0xCFFAEDFE):
        if len(buf) < 32:
            return False
        if not mac_target:
            return True
        cpu = struct.unpack("<I" if magic == 0xCFFAEDFE else ">I", buf[4:8])[0]
        return cpu != want_cpu
    if magic in (0xCAFEBABE, 0xCAFEBABF):
        count = struct.unpack(">I", buf[4:8])[0]
        stride = 32 if magic == 0xCAFEBABF else 20
        if count == 0 or count > 32 or len(buf) < 8 + count * stride:
            return False
        if not mac_target:
            return True
        return all(struct.unpack(">I", buf[8 + i * stride:12 + i * stride])[0] != want_cpu for i in range(count))
    if magic == 0x7F454C46:
        ei_class, ei_data = buf[4], buf[5]
        if ei_class not in (1, 2) or ei_data not in (1, 2):
            return False
        machine = struct.unpack(">H" if ei_data == 2 else "<H", buf[18:20])[0]
        return mac_target or machine != want_elf
    return False
parsed_interps = []
interp_specs = []
for raw in interps:
    if not isinstance(raw, str):
        sys.exit(f"invalid interpreter spec: {raw!r}")
    m = interp_re.match(raw)
    if not m:
        sys.exit(f"invalid interpreter spec: {raw!r}")
    prefix, ver, minor = m.group(1), m.group(2), m.group(3)
    if not is_safe_site(prefix):
        sys.exit(f"invalid interpreter prefix: {prefix!r}")
    has_removed = any(under_prefix(p, prefix) is not None for p in removed_by_path)
    has_added = any(under_prefix(p, prefix) is not None for p in added_set)
    if not has_removed or not has_added:
        sys.exit(f"rebuilt interpreter {raw!r} lacks committed transformProof entries")
    interp_root = tool_root if prefix == "." else os.path.join(tool_root, prefix)
    if not os.path.isfile(os.path.join(interp_root, "lib", f"python{minor}", "os.py")):
        sys.exit(f"rebuilt interpreter {raw!r} lacks CPython {minor} stdlib in exported tree")
    interp_specs.append((raw, prefix, ver, minor))
    parsed_interps.append(ver)
def norm_key(req):
    m = dist_re.match(req)
    if not m:
        sys.exit(f"invalid distribution requirement: {req!r}")
    name = re.sub(r"[-_.]+", "-", m.group(1).lower())
    return f"{name}=={m.group(2).strip().lower()}"
want_keys = {}
for raw in dists:
    if not isinstance(raw, str):
        sys.exit(f"invalid distribution requirement: {raw!r}")
    want_keys[norm_key(raw)] = raw
proven_sites = {}
dist_owned_removed = set()
if want_keys:
    orig_recs = proof.get("rebuiltOrigRecords")
    if not isinstance(orig_recs, dict):
        sys.exit("rebuilt distributions lack committed transformProof.rebuiltOrigRecords")
    for rec_path, rec_text in orig_recs.items():
        if not isinstance(rec_path, str) or not isinstance(rec_text, str) or not rec_path.endswith(".dist-info/RECORD"):
            continue
        info_dir = os.path.dirname(rec_path)
        site_dir = os.path.dirname(info_dir) or "."
        if not is_safe_site(site_dir):
            continue
        folder = os.path.basename(info_dir)[:-len(".dist-info")]
        cut = folder.rfind("-")
        if cut <= 0:
            continue
        k = f"{re.sub(r'[-_.]+', '-', folder[:cut].lower())}=={folder[cut+1:].strip().lower()}"
        if k not in want_keys:
            continue
        text_sha = hashlib.sha256(rec_text.encode("utf-8")).hexdigest()
        rem_entry = removed_by_path.get(rec_path)
        if rem_entry is not None:
            if rem_entry.get("content") != text_sha:
                sys.exit(f"rebuilt original RECORD {rec_path} disagrees with committed rebuiltRemoved digest")
        elif rec_path not in added_set and os.path.isfile(os.path.join(tool_root, rec_path)):
            with open(os.path.join(tool_root, rec_path), "rb") as rf:
                if hashlib.sha256(rf.read()).hexdigest() != text_sha:
                    sys.exit(f"rebuilt original RECORD {rec_path} disagrees with committed harness file")
        else:
            sys.exit(f"rebuilt original RECORD {rec_path} lacks committed original harness entry")
        rows = [ln for ln in rec_text.splitlines() if ln.strip()]
        if not rows:
            sys.exit(f"rebuilt original RECORD {rec_path} is empty")
        hashed_rows = 0
        rec_owned = {rec_path}
        for ln in rows:
            rm = record_row_re.match(ln)
            if not rm:
                sys.exit(f"rebuilt original RECORD {rec_path} has malformed row")
            listed = (rm.group(1).replace('""', '"') if rm.group(1) is not None else rm.group(2) or "").strip()
            if listed:
                joined = listed if site_dir == "." else f"{site_dir}/{listed}"
                normed = posixpath.normpath(joined)
                inside = normed if site_dir == "." else posixpath.relpath(normed, site_dir)
                if is_safe_rel(normed) and not inside.startswith("../") and inside != ".." and not inside.startswith("bin/"):
                    rec_owned.add(normed)
            hcol = rm.group(3).strip()
            if hcol != "":
                if not record_sha_re.match(hcol):
                    sys.exit(f"rebuilt original RECORD {rec_path} has invalid sha256 proof")
                hashed_rows += 1
        if hashed_rows == 0:
            sys.exit(f"rebuilt original RECORD {rec_path} lacks sha256 entry proofs")
        installed_rec = os.path.join(tool_root, info_dir, "RECORD")
        if not os.path.isfile(installed_rec):
            sys.exit(f"rebuilt distribution {want_keys[k]} missing installed {info_dir}/RECORD")
        proven_sites.setdefault(k, {})[site_dir] = info_dir
        dist_owned_removed.update(rec_owned)
    missing = [req for k, req in want_keys.items() if k not in proven_sites]
    if missing:
        sys.exit(f"rebuilt distributions missing committed RECORD proof: {', '.join(missing)}")
guide_path = os.path.join(harness_root, "agent", "BUILT_AGENTS.md")
spec_path = os.path.join(harness_root, "agent", "tools-spec.json")
real_harness = os.path.realpath(harness_root)
def read_contained_file(path):
    if not os.path.lexists(path):
        return None
    if os.path.islink(path) or os.path.islink(os.path.dirname(path)):
        sys.exit(f"{path} is symlinked")
    rp = os.path.realpath(path)
    if rp != real_harness and not rp.startswith(real_harness + os.sep):
        sys.exit(f"{path} links outside harness")
    if not os.path.isfile(rp):
        sys.exit(f"{path} is not a regular file")
    with open(rp, "rb") as fh:
        return fh.read().decode("utf-8")
after_guide = read_contained_file(guide_path)
spec_text = read_contained_file(spec_path)
after_spec = json.loads(spec_text) if spec_text is not None else DEFAULT_SPEC
if data.get("guideStripped") is True:
    if not isinstance(proof.get("guide"), str):
        sys.exit("rebuilt export guideStripped lacks original guide proof")
    orig_guide = proof["guide"]
else:
    orig_guide = after_guide
entries = scan_tree(tool_root)
removed_noise = proof.get("removedNoise", [])
if not isinstance(removed_noise, list) or not all(is_tree_entry(e) and (e["path"] == ".DS_Store" or e["path"].endswith("/.DS_Store")) for e in removed_noise):
    sys.exit("invalid removedNoise in transformProof")
for e in removed_noise:
    if e["path"] in entries:
        sys.exit(f"removedNoise path {e['path']} still exists in harness")
    entries[e["path"]] = e
for p in added_set:
    if p not in entries:
        sys.exit(f"rebuiltAdded path {p} missing from exported toolchain")
    del entries[p]
for p, e in removed_by_path.items():
    if p in entries:
        sys.exit(f"rebuiltRemoved path {p} still exists without matching rebuiltAdded")
    entries[p] = e
removed_tree = proof.get("removedTree", [])
if not isinstance(removed_tree, list) or not all(is_tree_entry(e) for e in removed_tree):
    sys.exit("invalid removedTree in transformProof")
for e in removed_tree:
    if e["path"] in entries:
        sys.exit(f"removedTree path {e['path']} still exists in harness")
    entries[e["path"]] = e
orig_tree = [entries[k] for k in sorted(entries.keys(), key=utf16_key)]
declared_harness = data.get("harness")
if not isinstance(declared_harness, str) or not sha_re.match(declared_harness):
    sys.exit("rebuilt export lacks valid harness digest")
reconstructed = hash_json({"guide": orig_guide, "module": NO_TOOLS_MODULE, "spec": after_spec, "tree": orig_tree})
if reconstructed != declared_harness:
    sys.exit(f"rebuilt transformProof reconstructs {reconstructed[:8]}, not declared {declared_harness[:8]}")
orig_pyvenv = proof.get("rebuiltOrigPyvenvCfg")
orig_pyvenv_map = orig_pyvenv if isinstance(orig_pyvenv, dict) else {}
orig_venv_bin = proof.get("rebuiltOrigVenvBin")
orig_venv_bin_map = orig_venv_bin if isinstance(orig_venv_bin, dict) else {}
orig_bin_files = proof.get("rebuiltOrigBinFiles")
orig_bin_files_map = orig_bin_files if isinstance(orig_bin_files, dict) else {}
export_root = os.path.realpath(os.path.dirname(meta_path))
MAX_BIN_PROOF_BYTES = 64 * 1024 * 1024
def orig_venv_bin_ok(p, content):
    if not isinstance(content, str) or not sha_re.match(content):
        return False
    b64 = orig_venv_bin_map.get(p)
    if isinstance(b64, str) and 0 < len(b64) <= 256 * 1024 * 2 and len(b64) % 4 == 0:
        try:
            raw_bin = base64.b64decode(b64, validate=True)
        except Exception:
            raw_bin = b""
        if 0 < len(raw_bin) <= 256 * 1024 and hashlib.sha256(raw_bin).hexdigest() == content and is_foreign_bin_head(raw_bin, place):
            return True
    fname = orig_bin_files_map.get(p)
    if isinstance(fname, str) and fname == f"{content}.bin":
        proof_dir = os.path.join(os.path.dirname(meta_path), "proof-bins")
        if os.path.islink(proof_dir) or not os.path.isdir(proof_dir):
            return False
        rp_dir = os.path.realpath(proof_dir)
        if rp_dir != export_root and not rp_dir.startswith(export_root + os.sep):
            return False
        bin_path = os.path.join(proof_dir, fname)
        try:
            st = os.lstat(bin_path)
        except OSError:
            return False
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode) or st.st_size <= 0 or st.st_size > MAX_BIN_PROOF_BYTES:
            return False
        rp_bin = os.path.realpath(bin_path)
        if rp_bin != export_root and not rp_bin.startswith(export_root + os.sep):
            return False
        if sha256_file(bin_path) != content:
            return False
        with open(bin_path, "rb") as bf:
            head = bf.read(2048)
        return is_foreign_bin_head(head, place)
    return False
def is_escaping_symlink(entry_path, target):
    if not isinstance(target, str) or not target:
        return False
    if target.startswith("/"):
        return True
    parent = posixpath.dirname(entry_path)
    norm = posixpath.normpath(posixpath.join(parent, target) if parent else target)
    return norm == ".." or norm.startswith("../")
for raw, prefix, ver, minor in interp_specs:
    py_lib_prefix = f"lib/python{minor}/"
    os_path = f"{py_lib_prefix}os.py" if prefix == "." else f"{prefix}/{py_lib_prefix}os.py"
    os_entry = entries.get(os_path)
    os_disk = os.path.join(tool_root, os_path)
    has_orig_stdlib = False
    if (
        os_entry is not None
        and isinstance(os_entry.get("content"), str)
        and bool(sha_re.match(os_entry["content"]))
        and os.path.isfile(os_disk)
    ):
        with open(os_disk, "rb") as osf:
            os_bytes = osf.read()
        if hashlib.sha256(os_bytes).hexdigest() == os_entry["content"] and len(os_bytes) >= 10000:
            os_txt = os_bytes.decode("utf-8", errors="ignore")
            has_orig_stdlib = ("import sys" in os_txt and "environ" in os_txt)
    patch_path = f"include/python{minor}/patchlevel.h" if prefix == "." else f"{prefix}/include/python{minor}/patchlevel.h"
    patch_entry = entries.get(patch_path)
    patch_disk = os.path.join(tool_root, patch_path)
    if (
        patch_entry is not None
        and isinstance(patch_entry.get("content"), str)
        and bool(sha_re.match(patch_entry["content"]))
        and os.path.isfile(patch_disk)
    ):
        with open(patch_disk, "rb") as pf:
            pbytes = pf.read()
        if hashlib.sha256(pbytes).hexdigest() == patch_entry["content"]:
            pm = patchlevel_re.search(pbytes.decode("utf-8", errors="ignore"))
            if pm and pm.group(1) != ver:
                sys.exit(f"rebuilt interpreter {raw!r} patchlevel.h version {pm.group(1)} disagrees with {ver}")
    rem_under = [
        (p, rel) for p in removed_by_path
        if (rel := under_prefix(p, prefix)) is not None
        and not site_packages_re.search(p)
        and p not in dist_owned_removed
    ]
    if not rem_under:
        sys.exit(f"rebuilt interpreter {raw!r} lacks removed interpreter files in original harness")
    has_orig_cpython_binary = False
    has_orig_pyvenv = False
    for p, rel in rem_under:
        entry = removed_by_path[p]
        content = entry.get("content")
        mode = entry.get("mode", 0)
        if rel == "pyvenv.cfg":
            raw_cfg = orig_pyvenv_map.get(p)
            if (
                not isinstance(content, str)
                or not sha_re.match(content)
                or not isinstance(raw_cfg, str)
                or hashlib.sha256(raw_cfg.encode("utf-8")).hexdigest() != content
            ):
                sys.exit(f"rebuilt interpreter {raw!r} pyvenv.cfg lacks authenticated original text")
            vm = pyvenv_ver_re.search(raw_cfg)
            cfg_ver = vm.group(1) if vm else None
            ver_ok = (cfg_ver == ver) if (cfg_ver and len(cfg_ver.split(".")) >= 3) else (cfg_ver == minor)
            if not ver_ok:
                sys.exit(f"rebuilt interpreter {raw!r} pyvenv.cfg version {cfg_ver!r} does not match {ver}")
            has_orig_pyvenv = True
            continue
        exe_base = os.path.basename(rel)
        if primary_exe_ok(exe_base, minor) and p in added_set:
            if isinstance(content, str) and not sha_re.match(content):
                if is_escaping_symlink(p, content) and primary_exe_ok(os.path.basename(content), minor):
                    has_orig_cpython_binary = True
                    continue
                sys.exit(f"rebuilt interpreter {raw!r} symlink {p} is not an escaping CPython {minor} link")
            if isinstance(content, str) and (mode & 0o111) != 0 and orig_venv_bin_ok(p, content):
                has_orig_cpython_binary = True
                continue
            sys.exit(f"rebuilt interpreter {raw!r} removes unauthenticated executable {p} from original harness")
        if cpy_aux_re.match(exe_base) and p in added_set:
            if isinstance(content, str) and not sha_re.match(content):
                if is_escaping_symlink(p, content) and cpy_aux_re.match(os.path.basename(content)):
                    continue
                sys.exit(f"rebuilt interpreter {raw!r} symlink {p} is not an escaping auxiliary CPython helper link")
            if isinstance(content, str) and (mode & 0o111) != 0 and orig_venv_bin_ok(p, content):
                continue
            sys.exit(f"rebuilt interpreter {raw!r} removes unauthenticated helper {p} from original harness")
        if isinstance(content, str) and rel.startswith("lib/") and shared_lib_re.search(rel) and (not rel.startswith(py_lib_prefix) or rel.startswith(f"{py_lib_prefix}lib-dynload/")):
            stem = shared_lib_stem(os.path.basename(rel))
            has_rep = any(under_prefix(ap, prefix) is not None for ap in added_set)
            matched_added = stem is not None and stem in added_lib_stems_by_dir.get(os.path.dirname(p), ())
            opt_dynload = has_rep and stem in OPT_DYNLOAD_STEMS and rel.startswith(f"{py_lib_prefix}lib-dynload/")
            if matched_added or opt_dynload or (has_rep and libpython_ok(rel, minor)):
                if libpython_ok(rel, minor) or rel.startswith(f"{py_lib_prefix}lib-dynload/"):
                    has_orig_cpython_binary = True
                continue
        sys.exit(f"rebuilt interpreter {raw!r} removes non-interpreter file {p} from original harness")
    if not has_orig_cpython_binary or not (has_orig_stdlib or has_orig_pyvenv):
        sys.exit(f"rebuilt interpreter {raw!r} is not authenticated in original harness")
programs_of = data.get("programsOf")
if isinstance(programs_of, str) and sha_re.match(programs_of):
    p_guide = proof.get("programsOfGuide")
    p_spec = proof.get("programsOfSpec", after_spec)
    if p_guide is not None and not isinstance(p_guide, str):
        sys.exit("invalid programsOfGuide in transformProof")
    parent_digest = hash_json({"guide": p_guide, "module": NO_TOOLS_MODULE, "spec": p_spec, "tree": orig_tree})
    if parent_digest != programs_of:
        sys.exit(f"rebuilt programsOf proof reconstructs {parent_digest[:8]}, not declared {programs_of[:8]}")
targets_raw = rebuilt.get("distributionTargets")
target_py_by_key_site = {}
if targets_raw is not None:
    if not isinstance(targets_raw, list):
        sys.exit("rebuilt distributionTargets must be a list")
    for item in targets_raw:
        if not isinstance(item, dict) or not isinstance(item.get("requirement"), str) or not isinstance(item.get("python"), str):
            sys.exit("invalid distributionTargets entry")
        if not is_safe_site(item.get("site")):
            sys.exit(f"invalid distributionTargets site: {item!r}")
        k = norm_key(item["requirement"])
        if k not in want_keys or not py_minor_re.match(item["python"]) or item["site"] not in proven_sites.get(k, {}):
            sys.exit(f"invalid distributionTargets entry: {item!r}")
        sm_target = site_py_re.search(item["site"])
        if sm_target and f"{sm_target.group(1)}.{sm_target.group(2)}" != item["python"]:
            sys.exit(f"distributionTargets python {item['python']!r} contradicts site {item['site']!r}")
        target_py_by_key_site[(k, item["site"])] = item["python"]
fallback_py = rebuilt.get("python") or py_fallback or "3.12"
if not isinstance(fallback_py, str) or not py_minor_re.match(fallback_py):
    sys.exit(f"invalid python minor: {fallback_py!r}")
provision_pairs = []
for k, req in want_keys.items():
    for site_dir, info_dir in sorted(proven_sites.get(k, {}).items()):
        sm = site_py_re.search(site_dir)
        site_minor = f"{sm.group(1)}.{sm.group(2)}" if sm else None
        declared_py = target_py_by_key_site.get((k, site_dir))
        if site_minor is not None and declared_py is not None and declared_py != site_minor:
            sys.exit(f"distributionTargets python {declared_py!r} contradicts site {site_dir!r}")
        py_ver = site_minor or declared_py
        if py_ver is None:
            wheel_file = os.path.join(tool_root, info_dir, "WHEEL")
            wm = None
            if os.path.isfile(wheel_file):
                with open(wheel_file, encoding="utf-8", errors="ignore") as wf:
                    wm = wheel_py_re.search(wf.read())
            py_ver = f"{wm.group(1)}.{wm.group(2)}" if wm else fallback_py
        provision_pairs.append((req, py_ver))
uv = shutil.which("uv") or os.path.expanduser("~/.local/bin/uv")
mac = bool(re.search(r"darwin|mac", place, re.I))
arm = bool(re.search(r"arm64|aarch64", place, re.I))
arch = "aarch64" if arm else "x86_64"
py_store = os.path.join(os.path.expanduser("~"), py_versions_rel)
for ver in parsed_interps:
    key = f"cpython-{ver}-{'macos' if mac else 'linux'}-{arch}-{'none' if mac else 'gnu'}"
    env = {**os.environ, "UV_PYTHON_INSTALL_DIR": py_store}
    subprocess.run([uv, "--no-config", "python", "install", "--no-bin", key], env=env, check=True)
if provision_pairs:
    plat = f"{arch}-{'apple-darwin' if mac else 'unknown-linux-gnu'}"
    seen_pairs = []
    for pair in provision_pairs:
        if pair not in seen_pairs:
            seen_pairs.append(pair)
    with tempfile.TemporaryDirectory(prefix="ana-uv-warm-") as td:
        for req, py_ver in seen_pairs:
            subprocess.run(
                [uv, "--no-config", "pip", "install", "--quiet", "--no-deps", "--only-binary", ":all:",
                 "--target", td, "--python-version", py_ver, "--python-platform", plat, "--", req],
                check=True,
            )
`;
