import { CAMPAIGN_FILE_RE, isBinPath, isLibraryPath, ownFiles } from "#src/harness/files.ts";
import { harnessDigestFromSnapshot, readHarnessSnapshot } from "#src/harness/open.ts";
import { isAuthenticForeignBinaryHead, type Place, placeOf } from "#src/harness/place.ts";
import { EXAMPLE, portableGuide } from "#src/harness/starter.ts";
import { BYTECODE, TOOL_HOST_DIR, TOOL_TREE_DIR } from "#src/meta/bundle-layout.ts";
import { sha256, sha256OfFile, treeContent } from "#src/meta/digest.ts";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readHeadSync,
  readlinkSync,
  rmSync,
  statSync,
} from "#src/meta/filesystem.ts";
import { hostTool } from "#src/meta/host-tool.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import {
  asRecord,
  isNumber,
  isRecord,
  isString,
  type JsonObject,
  type JsonValue,
} from "#src/meta/json-shape.ts";
import { homedir, tmpdir } from "#src/meta/os.ts";
import { basename, dirname, isAbsolute, join, normalize, relative } from "#src/meta/path.ts";
import { hashJsonValue } from "#src/meta/stable-json.ts";
import { decodeOutput, runSync } from "#src/meta/subprocess.ts";
import { hasWholeToken } from "#src/meta/text.ts";
import { pinnedPythonDir } from "#src/sandbox/policy.ts";
import { CODING_TOOLS } from "#src/tools/coding.ts";
import { isContainedRealDir, isContainedRegularFile } from "#tools/runs/bench-contract.ts";
import { CANONICAL_HARNESS_DIGEST } from "#tools/runs/bench-store.ts";
import { answerKeysOfSource, HERE } from "../shared/bundle.ts";
import { MAX_ORIG_BIN_PROOF_BYTES } from "../shared/foreign-python.ts";

export interface RebuiltDistributionTarget {
  readonly requirement: string;
  readonly python: string;
  readonly site: string;
}

export interface RebuiltMeta {
  readonly for: string;
  readonly python?: string | undefined;
  readonly interpreters: readonly string[];
  readonly distributions: readonly string[];
  readonly distributionTargets?: readonly RebuiltDistributionTarget[] | undefined;
}

type TreeEntry = { readonly path: string; readonly mode: number; readonly content: string | null };

interface InterpreterSpec {
  readonly prefix: string;
  readonly version: string;
  readonly minor: string;
  readonly trustedRoots: readonly string[];
}

interface DistributionOwnership {
  readonly ownedAdded: ReadonlySet<string>;
  readonly origOwnedRemoved: ReadonlySet<string>;
}

const CPYTHON_INTERPRETER_RE = /^(.+?)\s+\(CPython\s+((\d+\.\d+)(?:\.\d+)*)\)$/u;
const CPYTHON_PRIMARY_EXE_RE = /^python(?:3(?:\.(\d+))?t?)?$/u;
const CPYTHON_AUX_EXE_RE = /^(?:python[\d.]*t?-config|pydoc[\d.]*|idle[\d.]*|2to3(?:-[\d.]+)?|pip[\d.]*)$/u;
const LIBPYTHON_RE = /^lib\/libpython(\d+\.\d+)t?\.(?:so(?:\.\d+)*|dylib)$/u;
const PYVENV_VERSION_RE = /^version(?:_info)?\s*=\s*(\d+\.\d+(?:\.\d+)?)(?![0-9])/mu;
const MAX_ORIG_VENV_BIN_BYTES = 256 * 1024;
export const PROOF_BINS_DIR = "proof-bins";
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/u;
const LEGACY_LOCAL_PLACE_RE = /^this machine \((darwin|linux) (arm64|x64)\)$/u;

function canonicalPlaceOf(raw: string): Place {
  const legacy = LEGACY_LOCAL_PLACE_RE.exec(raw);
  return placeOf(legacy === null ? raw : `${legacy[1]}-${legacy[2]}`);
}
const SITE_PACKAGES_RE = /(?:^|\/)(?:site|dist)-packages(?:\/|$)/u;
const RECORD_ROW_RE = /^(?:"((?:[^"]|"")*)"|([^,]*)),([^,]*),([^,\r]*)\r?$/u;
const RECORD_SHA256_RE = /^sha256=([A-Za-z0-9_-]{43})$/u;
const CPYTHON_OPTIONAL_DYNLOAD_STEMS = new Set([
  "_bz2",
  "_crypt",
  "_ctypes_test",
  "_curses",
  "_curses_panel",
  "_dbm",
  "_gdbm",
  "_hashlib",
  "_interpchannels",
  "_interpreters",
  "_interpqueues",
  "_lzma",
  "_posixshmem",
  "_posixsubprocess",
  "_scproxy",
  "_sqlite3",
  "_ssl",
  "_testbuffer",
  "_testcapi",
  "_testclinic",
  "_testclinic_limited",
  "_testexternalinspection",
  "_testimportmultiple",
  "_testinternalcapi",
  "_testlimitedcapi",
  "_testmultiphase",
  "_testsinglephase",
  "_tkinter",
  "_uuid",
  "_xxinterpchannels",
  "_xxsubinterpreters",
  "_xxtestfuzz",
  "audioop",
  "crypt",
  "fcntl",
  "grp",
  "mmap",
  "nis",
  "ossaudiodev",
  "pwd",
  "readline",
  "resource",
  "select",
  "spwd",
  "syslog",
  "termios",
  "xxlimited",
  "xxlimited_35",
  "zlib",
]);
const SHARED_LIB_RE = /\.(?:so(?:\.\d+)*|dylib|dll|pyd)$/u;
const JSON_CLI_RE = /(?:\b(?:json\.loads?|JSON\.parse|answer_format)|--(?:spec|manifest|schema))\b/u;
const GENERIC_KEY_RE =
  /^(?:files?|paths?|outputs?|results?|items?|data|values?|text|name|status|answer|answers|entries|records?|summary|report|deliverables?|notes?)$/iu;
const NESTED_BIN_RE = /(?:^|\/)(?:bin|shims|sbin)\//u;

export const isSafeRelPath = (value: string): boolean =>
  value !== "" &&
  !value.startsWith("/") &&
  !value.includes("\\") &&
  !value.split("/").some((part) => part === "" || part === "." || part === "..");

const matchesStrippedPath = (path: string, stripped: readonly string[]): boolean =>
  (path === TOOL_HOST_DIR &&
    stripped.some((entry) => entry === TOOL_HOST_DIR || entry.startsWith(`${TOOL_HOST_DIR}/`))) ||
  stripped.some((entry) => entry !== TOOL_HOST_DIR && (path === entry || path.startsWith(`${entry}/`)));

const isHostNoisePath = (path: string): boolean => path === ".DS_Store" || path.endsWith("/.DS_Store");

export function parseInterpreterSpec(raw: string): Omit<InterpreterSpec, "trustedRoots"> | null {
  const match = CPYTHON_INTERPRETER_RE.exec(raw);
  if (match === null) return null;
  const prefix = match[1] ?? "";
  const version = match[2] ?? "";
  const minor = match[3] ?? "";
  return (prefix === "." || isSafeRelPath(prefix)) && version !== "" && minor !== ""
    ? { prefix, version, minor }
    : null;
}

const normalizeDistName = (name: string): string => name.toLowerCase().replaceAll(/[-_.]+/gu, "-");
const normalizeDistVersion = (version: string): string => version.trim().toLowerCase();

export function parseDistributionRequirement(
  raw: string,
): { readonly name: string; readonly version: string } | null {
  const parts = raw.split("==");
  if (parts.length !== 2) return null;
  const name = normalizeDistName(parts[0]?.trim() ?? "");
  const version = normalizeDistVersion(parts[1] ?? "");
  return name !== "" && version !== "" ? { name, version } : null;
}

export function parseRebuiltMeta(into: string, raw: JsonValue | undefined): RebuiltMeta | null {
  if (raw === undefined || raw === null) return null;
  const targetsRaw = isRecord(raw) ? raw.distributionTargets : undefined;
  const parseTargets = (val: unknown): RebuiltDistributionTarget[] | undefined => {
    if (val === undefined) return undefined;
    if (!Array.isArray(val)) return undefined;
    const out: RebuiltDistributionTarget[] = [];
    for (const item of val) {
      if (
        !isRecord(item) ||
        !isString(item.requirement) ||
        parseDistributionRequirement(item.requirement) === null ||
        !isString(item.python) ||
        !/^3\.\d+$/u.test(item.python) ||
        !isString(item.site) ||
        (item.site !== "." && !isSafeRelPath(item.site))
      ) {
        throw new Error(
          `${into}/export.json has invalid rebuilt distributionTargets; re-export under a new --name`,
        );
      }
      out.push({ requirement: item.requirement, python: item.python, site: item.site });
    }
    return out;
  };
  if (
    !isRecord(raw) ||
    !isString(raw.for) ||
    raw.for.trim() === "" ||
    (raw.python !== undefined && (!isString(raw.python) || !/^3\.\d+$/u.test(raw.python))) ||
    !Array.isArray(raw.interpreters) ||
    !raw.interpreters.every((s) => isString(s) && parseInterpreterSpec(s) !== null) ||
    !Array.isArray(raw.distributions) ||
    !raw.distributions.every((s) => isString(s) && parseDistributionRequirement(s) !== null) ||
    (targetsRaw !== undefined && !Array.isArray(targetsRaw)) ||
    raw.interpreters.length + raw.distributions.length === 0
  ) {
    throw new Error(`${into}/export.json has invalid rebuilt metadata; re-export under a new --name`);
  }
  const distributionTargets = parseTargets(targetsRaw);
  return {
    for: raw.for,
    ...(isString(raw.python) ? { python: raw.python } : {}),
    interpreters: raw.interpreters.filter(isString),
    distributions: raw.distributions.filter(isString),
    ...(distributionTargets !== undefined ? { distributionTargets } : {}),
  };
}

export function isValidToolsSpec(value: unknown): boolean {
  if (!isRecord(value) || !Array.isArray(value.presets) || !Array.isArray(value.tools)) return false;
  const allowed = new Set<string>(CODING_TOOLS);
  return value.tools.length === 0 && value.presets.every((preset) => isString(preset) && allowed.has(preset));
}

export const isCanonicalStarterSpec = (value: JsonValue): boolean =>
  hashJsonValue(value) === hashJsonValue(EXAMPLE.spec);

const isTreeEntry = (value: unknown): value is TreeEntry =>
  isRecord(value) &&
  isString(value.path) &&
  isSafeRelPath(value.path) &&
  isNumber(value.mode) &&
  Number.isSafeInteger(value.mode) &&
  (value.content === null || isString(value.content));

const cachedHostPythons = new Map<string, readonly [string, string] | null>();
const cachedDirStems = new Map<string, ReadonlySet<string>>();

function probeLocalPython(bin: string): readonly [string, string] | null {
  if (cachedHostPythons.has(bin)) return cachedHostPythons.get(bin) ?? null;
  const ran = runSync([
    bin,
    "-c",
    "import json, sys; print(json.dumps([sys.version.split()[0], sys.base_prefix]))",
  ]);
  let found: readonly [string, string] | null = null;
  if (ran.exitCode === 0) {
    try {
      const parsed = capturedJsonParse(decodeOutput(ran.stdout).trim());
      if (Array.isArray(parsed) && isString(parsed[0]) && isString(parsed[1])) {
        found = [parsed[0], parsed[1]] as const;
      }
    } catch {
      found = null;
    }
  }
  cachedHostPythons.set(bin, found);
  return found;
}

function findTrustedInterpreterRoots(
  spec: Omit<InterpreterSpec, "trustedRoots">,
  rebuiltFor: string,
): readonly string[] {
  const roots = new Set<string>();
  const targetPlace = canonicalPlaceOf(rebuiltFor);
  const wantOs = targetPlace.mac ? "macos" : "linux";
  const versionMatch = (folder: string): boolean => {
    const exact = `cpython-${spec.version}-`;
    const minorOnly = spec.version === spec.minor && folder.startsWith(`cpython-${spec.minor}.`);
    if (!folder.startsWith(exact) && !minorOnly) return false;
    return folder.includes(`-${wantOs}-`);
  };
  for (const storeDir of [
    join(pinnedPythonDir(homedir()), "..", "versions"),
    join(homedir(), ".local", "share", "uv", "python"),
  ]) {
    if (!existsSync(storeDir)) continue;
    for (const entry of readdirSync(storeDir, { withFileTypes: true })) {
      if (!versionMatch(entry.name)) continue;
      const root = join(storeDir, entry.name);
      if (existsSync(join(root, "lib", `python${spec.minor}`, "os.py"))) roots.add(root);
    }
  }
  if (targetPlace.mac === HERE.mac && targetPlace.machine === HERE.machine) {
    for (const bin of ["python3", `python${spec.minor}`]) {
      const probed = probeLocalPython(bin);
      if (probed === null) continue;
      const [ver, basePrefix] = probed;
      const matches =
        ver === spec.version || (spec.version === spec.minor && ver.startsWith(`${spec.minor}.`));
      if (matches && existsSync(join(basePrefix, "lib", `python${spec.minor}`, "os.py"))) {
        roots.add(basePrefix);
      }
    }
  }
  return [...roots].toSorted();
}

function verifiedInterpreterSpecs(
  toolTree: string,
  rawInterpreters: readonly string[],
  rebuiltFor: string,
): readonly InterpreterSpec[] {
  const specs: InterpreterSpec[] = [];
  for (const raw of rawInterpreters) {
    const spec = parseInterpreterSpec(raw);
    if (spec === null) throw new Error(`invalid rebuilt interpreter '${raw}'`);
    const root = spec.prefix === "." ? toolTree : join(toolTree, spec.prefix);
    if (!existsSync(join(root, "lib", `python${spec.minor}`, "os.py"))) {
      throw new Error(`rebuilt interpreter '${raw}' lacks CPython ${spec.minor} stdlib under ${toolTree}`);
    }
    const trustedRoots = findTrustedInterpreterRoots(spec, rebuiltFor);
    if (trustedRoots.length === 0) {
      throw new Error(
        `rebuilt interpreter '${raw}' cannot be verified without a matching local CPython ${spec.version} installation`,
      );
    }
    specs.push({ ...spec, trustedRoots });
  }
  return specs;
}

function pathUnderPrefix(path: string, prefix: string): string | null {
  if (prefix === ".") return path;
  return path.startsWith(`${prefix}/`) ? path.slice(prefix.length + 1) : null;
}

function entryMatchesRoot(root: string, rel: string, entry: TreeEntry): boolean {
  const candidate = join(root, rel);
  if (entry.content === null) {
    return statSync(candidate, { throwIfNoEntry: false })?.isDirectory() === true;
  }
  if (CANONICAL_HARNESS_DIGEST.test(entry.content)) {
    const st = statSync(candidate, { throwIfNoEntry: false });
    return (
      st?.isFile() === true &&
      (st.mode & 0o111) === (entry.mode & 0o111) &&
      sha256OfFile(candidate) === entry.content
    );
  }
  const lst = lstatSync(candidate, { throwIfNoEntry: false });
  return lst?.isSymbolicLink() === true && readlinkSync(candidate) === entry.content;
}

function sharedLibStem(fileName: string): string | null {
  if (!SHARED_LIB_RE.test(fileName)) return null;
  const abiStripped = fileName.replace(/\.cpython-\d+[^/]*\.(?:so|dylib|dll|pyd)$/u, "");
  if (abiStripped !== fileName) return abiStripped;
  return fileName.replace(/(?:\.\d+)*\.(?:so(?:\.\d+)*|dylib|dll|pyd)$/u, "");
}

function sharedLibStemsInDir(dir: string): ReadonlySet<string> {
  const cached = cachedDirStems.get(dir);
  if (cached !== undefined) return cached;
  const stems = new Set<string>();
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      const stem = sharedLibStem(name);
      if (stem !== null && stem !== "") stems.add(stem);
    }
  }
  cachedDirStems.set(dir, stems);
  return stems;
}

function isRebuiltInterpreterAddedPath(
  path: string,
  entry: TreeEntry,
  specs: readonly InterpreterSpec[],
  removedSet: ReadonlySet<string>,
): boolean {
  if (SITE_PACKAGES_RE.test(path)) return false;
  for (const spec of specs) {
    const rel = pathUnderPrefix(path, spec.prefix);
    if (rel === null || rel === "pyvenv.cfg") continue;
    if (
      (rel === "bin" || rel === "lib" || rel.startsWith("lib/")) &&
      spec.trustedRoots.some((root) => entryMatchesRoot(root, rel, entry))
    ) {
      return true;
    }
    const exeName = basename(rel);
    if (
      (primaryExeMatchesMinor(exeName, spec.minor) || CPYTHON_AUX_EXE_RE.test(exeName)) &&
      removedSet.has(path) &&
      spec.trustedRoots.some(
        (root) => entryMatchesRoot(root, rel, entry) || entryMatchesRoot(root, join("bin", exeName), entry),
      )
    ) {
      return true;
    }
  }
  return false;
}

function primaryExeMatchesMinor(name: string, minor: string): boolean {
  const match = CPYTHON_PRIMARY_EXE_RE.exec(name);
  return match !== null && (match[1] === undefined || `3.${match[1]}` === minor);
}

function libpythonMatchesMinor(rel: string, minor: string): boolean {
  return LIBPYTHON_RE.exec(rel)?.[1] === minor;
}

function pyvenvCfgMatchesSpec(
  path: string,
  entry: TreeEntry,
  spec: Pick<InterpreterSpec, "version" | "minor">,
  proof: JsonObject,
): boolean {
  if (entry.content === null || !CANONICAL_HARNESS_DIGEST.test(entry.content)) return false;
  const cfgs = asRecord(proof.rebuiltOrigPyvenvCfg);
  const raw = cfgs?.[path];
  if (!isString(raw) || sha256(raw) !== entry.content) return false;
  const verMatch = PYVENV_VERSION_RE.exec(raw);
  const ver = verMatch?.[1];
  if (ver === undefined) return false;
  return ver.split(".").length >= 3 ? ver === spec.version : ver === spec.minor;
}

function origVenvBinMatchesForeign(
  into: string,
  path: string,
  entry: TreeEntry,
  rebuiltFor: string,
  proof: JsonObject,
): boolean {
  if (entry.content === null || !CANONICAL_HARNESS_DIGEST.test(entry.content) || (entry.mode & 0o111) === 0) {
    return false;
  }
  const targetPlace = canonicalPlaceOf(rebuiltFor);
  const bins = asRecord(proof.rebuiltOrigVenvBin);
  const b64 = bins?.[path];
  if (
    isString(b64) &&
    b64.length > 0 &&
    b64.length <= MAX_ORIG_VENV_BIN_BYTES * 2 &&
    b64.length % 4 === 0 &&
    STRICT_BASE64_RE.test(b64)
  ) {
    const buf = Buffer.from(b64, "base64");
    if (
      buf.length > 0 &&
      buf.length <= MAX_ORIG_VENV_BIN_BYTES &&
      sha256(buf) === entry.content &&
      isAuthenticForeignBinaryHead(buf, targetPlace)
    ) {
      return true;
    }
  }
  const binFiles = asRecord(proof.rebuiltOrigBinFiles);
  const fileName = binFiles?.[path];
  if (isString(fileName) && fileName === `${entry.content}.bin`) {
    if (
      !isContainedRealDir(into, [PROOF_BINS_DIR]) ||
      !isContainedRegularFile(into, [PROOF_BINS_DIR, fileName])
    ) {
      return false;
    }
    const full = join(into, PROOF_BINS_DIR, fileName);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (
      st === undefined ||
      st.isSymbolicLink() ||
      !st.isFile() ||
      st.size <= 0 ||
      st.size > MAX_ORIG_BIN_PROOF_BYTES
    ) {
      return false;
    }
    if (sha256OfFile(full) !== entry.content) return false;
    return isAuthenticForeignBinaryHead(readHeadSync(full, 2048), targetPlace);
  }
  return false;
}

function isEscapingToolchainSymlink(entryPath: string, target: string): boolean {
  if (target === "") return false;
  if (isAbsolute(target)) return true;
  const to = normalize(join(dirname(entryPath), target));
  return to === ".." || to.startsWith("../");
}

function isRebuiltInterpreterRemovedPath(
  entry: TreeEntry,
  ctx: {
    readonly into: string;
    readonly specs: readonly InterpreterSpec[];
    readonly addedSet: ReadonlySet<string>;
    readonly addedLibStemsByDir: ReadonlyMap<string, ReadonlySet<string>>;
    readonly rebuiltFor: string;
    readonly proof: JsonObject;
  },
): boolean {
  const { into, specs, addedSet, addedLibStemsByDir, rebuiltFor, proof } = ctx;
  const { path } = entry;
  if (SITE_PACKAGES_RE.test(path)) return false;
  for (const spec of specs) {
    const { prefix, minor, trustedRoots } = spec;
    const rel = pathUnderPrefix(path, prefix);
    if (rel === null) continue;
    const hasPrefixReplacement = [...addedSet].some(
      (addedPath) => pathUnderPrefix(addedPath, prefix) !== null,
    );
    if (rel === "pyvenv.cfg") {
      if (hasPrefixReplacement && pyvenvCfgMatchesSpec(path, entry, spec, proof)) return true;
      continue;
    }
    const exeName = basename(rel);
    if (
      primaryExeMatchesMinor(exeName, minor) &&
      entry.content !== null &&
      addedSet.has(path) &&
      trustedRoots.some((root) => existsSync(join(root, rel)) || existsSync(join(root, "bin", exeName)))
    ) {
      if (!CANONICAL_HARNESS_DIGEST.test(entry.content)) {
        if (
          isEscapingToolchainSymlink(path, entry.content) &&
          primaryExeMatchesMinor(basename(entry.content), minor)
        ) {
          return true;
        }
        continue;
      }
      if (origVenvBinMatchesForeign(into, path, entry, rebuiltFor, proof)) return true;
      continue;
    }
    if (
      CPYTHON_AUX_EXE_RE.test(exeName) &&
      entry.content !== null &&
      addedSet.has(path) &&
      trustedRoots.some((root) => existsSync(join(root, rel)) || existsSync(join(root, "bin", exeName)))
    ) {
      if (!CANONICAL_HARNESS_DIGEST.test(entry.content)) {
        if (
          isEscapingToolchainSymlink(path, entry.content) &&
          CPYTHON_AUX_EXE_RE.test(basename(entry.content))
        ) {
          return true;
        }
        continue;
      }
      if (origVenvBinMatchesForeign(into, path, entry, rebuiltFor, proof)) return true;
      continue;
    }
    const pyLibPrefix = `lib/python${minor}/`;
    if (
      entry.content !== null &&
      SHARED_LIB_RE.test(rel) &&
      rel.startsWith("lib/") &&
      (!rel.startsWith(pyLibPrefix) || rel.startsWith(`${pyLibPrefix}lib-dynload/`))
    ) {
      const stem = sharedLibStem(basename(rel));
      if (
        stem !== null &&
        addedLibStemsByDir.get(dirname(path))?.has(stem) === true &&
        trustedRoots.some((root) => sharedLibStemsInDir(join(root, dirname(rel))).has(stem))
      ) {
        return true;
      }
      if (
        hasPrefixReplacement &&
        stem !== null &&
        rel.startsWith(`${pyLibPrefix}lib-dynload/`) &&
        CPYTHON_OPTIONAL_DYNLOAD_STEMS.has(stem) &&
        !trustedRoots.some((root) => sharedLibStemsInDir(join(root, pyLibPrefix, "lib-dynload")).has(stem))
      ) {
        return true;
      }
      if (
        hasPrefixReplacement &&
        stem !== null &&
        libpythonMatchesMinor(rel, minor) &&
        !trustedRoots.some((root) => sharedLibStemsInDir(join(root, "lib")).has(stem))
      ) {
        return true;
      }
    }
  }
  return false;
}

function parseDistInfoRecordPath(recordPath: string): {
  readonly site: string;
  readonly info: string;
  readonly key: string;
} | null {
  if (!recordPath.endsWith(".dist-info/RECORD")) return null;
  const info = dirname(recordPath);
  const site = dirname(info);
  if (site !== "." && !isSafeRelPath(site)) return null;
  const folder = basename(info, ".dist-info");
  const cut = folder.lastIndexOf("-");
  if (cut <= 0) return null;
  const distName = normalizeDistName(folder.slice(0, cut));
  const version = normalizeDistVersion(folder.slice(cut + 1));
  return distName !== "" && version !== "" ? { site, info, key: `${distName}==${version}` } : null;
}

function addAncestorsUnderSite(target: Set<string>, site: string, rel: string): void {
  target.add(rel);
  const rootSite = site === ".";
  for (let dir = dirname(rel); dir !== "."; dir = dirname(dir)) {
    if (!rootSite && (dir === site || !dir.startsWith(`${site}/`))) break;
    target.add(dir);
  }
}

function parseRecordListedPaths(site: string, recordPath: string, rawText: string): readonly string[] {
  const listed: string[] = [];
  let nonEmptyRows = 0;
  let hashedRows = 0;
  for (const row of rawText.split("\n")) {
    if (row.trim() === "") continue;
    nonEmptyRows += 1;
    const parsedRow = RECORD_ROW_RE.exec(row);
    if (parsedRow === null) throw new Error(`${recordPath}: malformed RECORD row`);
    const hashCol = (parsedRow[3] ?? "").trim();
    if (hashCol !== "") {
      if (!RECORD_SHA256_RE.test(hashCol)) {
        throw new Error(`${recordPath}: RECORD entry has invalid sha256 proof`);
      }
      hashedRows += 1;
    }
    const item = parsedRow[1]?.replaceAll('""', '"') ?? parsedRow[2] ?? "";
    if (item === "") continue;
    const rel = normalize(join(site, item));
    const inside = relative(site, rel);
    if (!isSafeRelPath(rel) || inside.startsWith("../") || inside.startsWith("bin/")) continue;
    listed.push(rel);
  }
  if (nonEmptyRows === 0) throw new Error(`${recordPath}: original RECORD is empty`);
  if (hashedRows === 0) throw new Error(`${recordPath}: original RECORD lacks sha256 entry proofs`);
  return listed;
}

function verifyRecordEntryDigest(
  toolTree: string,
  record: string,
  rel: string,
  hashCol: string,
  sizeCol: string,
): void {
  if (rel === record || BYTECODE.test(rel)) return;
  const full = join(toolTree, rel);
  const st = lstatSync(full, { throwIfNoEntry: false });
  if (st === undefined || st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`${toolTree}/${rel}: RECORD entry is missing or not a regular file`);
  }
  const digestMatch = RECORD_SHA256_RE.exec(hashCol.trim());
  if (digestMatch === null) {
    throw new Error(`${toolTree}/${record}: entry '${rel}' lacks a valid sha256 digest`);
  }
  const actualB64 = Buffer.from(sha256OfFile(full), "hex").toString("base64url");
  if (actualB64 !== digestMatch[1]) {
    throw new Error(`${toolTree}/${rel}: file digest disagrees with ${record}`);
  }
  const trimmedSize = sizeCol.trim();
  if (trimmedSize !== "") {
    const wantSize = Number(trimmedSize);
    if (!Number.isInteger(wantSize) || wantSize !== st.size) {
      throw new Error(`${toolTree}/${rel}: file size disagrees with ${record}`);
    }
  }
}

function uvPlatformOf(rebuiltFor: string): string {
  const mac = /darwin|mac/iu.test(rebuiltFor);
  const arm = /arm64|aarch64/iu.test(rebuiltFor);
  return `${arm ? "aarch64" : "x86_64"}-${mac ? "apple-darwin" : "unknown-linux-gnu"}`;
}

function pythonMinorForDist(toolTree: string, site: string, info: string, fallback?: string): string {
  const fromSite = /python(\d)\.(\d+)/u.exec(site);
  if (fromSite?.[1] !== undefined && fromSite[2] !== undefined) return `${fromSite[1]}.${fromSite[2]}`;
  const wheelPath = join(toolTree, info, "WHEEL");
  const wheelText = existsSync(wheelPath) ? readFileSync(wheelPath, "utf8") : "";
  const fromWheel = /^Tag: cp(\d)(\d+)-/mu.exec(wheelText);
  if (fromWheel?.[1] !== undefined && fromWheel[2] !== undefined) return `${fromWheel[1]}.${fromWheel[2]}`;
  if (fallback !== undefined) return fallback;
  const local = probeLocalPython("python3");
  return local === null ? "3.12" : local[0].split(".").slice(0, 2).join(".");
}

function installReferenceWheelOffline(
  req: string,
  targetDir: string,
  rebuiltFor: string,
  minor: string,
): string | null {
  const uv = hostTool("uv");
  const { exitCode, stderr } = runSync([
    uv,
    "--no-config",
    "pip",
    "install",
    "--quiet",
    "--offline",
    "--no-deps",
    "--only-binary",
    ":all:",
    "--target",
    targetDir,
    "--python-version",
    minor,
    "--python-platform",
    uvPlatformOf(rebuiltFor),
    req,
  ]);
  if (exitCode === 0) return null;
  const msg = decodeOutput(stderr).trim();
  return msg === "" ? `uv exited ${String(exitCode)}` : (msg.split("\n").at(-1) ?? msg);
}

const IGNORED_REF_WHEEL_METADATA = new Set([
  "RECORD",
  "INSTALLER",
  "REQUESTED",
  "direct_url.json",
  "uv_cache.json",
]);

function isExcludedRefWheelPath(rel: string): boolean {
  if (rel === ".lock" || rel.startsWith("bin/") || rel === "bin" || BYTECODE.test(rel)) return true;
  if (rel.includes(".dist-info/")) {
    const leaf = basename(rel);
    if (IGNORED_REF_WHEEL_METADATA.has(leaf)) return true;
  }
  return false;
}

function verifyInstalledDistRecord(
  toolTree: string,
  record: string,
  meta: {
    readonly site: string;
    readonly info: string;
    readonly req: string;
    readonly refDir: string;
    readonly afterByPath: ReadonlyMap<string, TreeEntry>;
    readonly ownedAdded: Set<string>;
  },
): void {
  const { site, info, req, refDir, afterByPath, ownedAdded } = meta;
  addAncestorsUnderSite(ownedAdded, site, info);
  addAncestorsUnderSite(ownedAdded, site, record);
  const seenInside = new Set<string>();
  for (const row of readFileSync(join(toolTree, record), "utf8").split("\n")) {
    if (row.trim() === "") continue;
    const parsedRow = RECORD_ROW_RE.exec(row);
    if (parsedRow === null) throw new Error(`${toolTree}/${record}: malformed RECORD row`);
    const listed = parsedRow[1]?.replaceAll('""', '"') ?? parsedRow[2] ?? "";
    if (listed === "") continue;
    const rel = normalize(join(site, listed));
    const inside = relative(site, rel);
    if (!isSafeRelPath(rel) || inside.startsWith("../") || inside.startsWith("bin/")) continue;
    verifyRecordEntryDigest(toolTree, record, rel, parsedRow[3] ?? "", parsedRow[4] ?? "");
    const afterEntry = afterByPath.get(rel);
    if (
      rel !== record &&
      !BYTECODE.test(rel) &&
      (afterEntry === undefined || !entryMatchesRoot(refDir, inside, afterEntry))
    ) {
      throw new Error(
        `${toolTree}/${rel}: rebuilt distribution '${req}' disagrees with verified local wheel`,
      );
    }
    seenInside.add(inside);
    addAncestorsUnderSite(ownedAdded, site, rel);
  }
  for (const refEntry of treeContent(refDir)) {
    if (refEntry.content === null) continue;
    if (isExcludedRefWheelPath(refEntry.path)) continue;
    const expectedRel = normalize(join(site, refEntry.path));
    const afterEntry = afterByPath.get(expectedRel);
    if (afterEntry === undefined || !entryMatchesRoot(refDir, refEntry.path, afterEntry)) {
      throw new Error(
        `${toolTree}/${expectedRel}: rebuilt distribution '${req}' is missing or disagrees with required reference wheel file '${refEntry.path}'`,
      );
    }
    if (!seenInside.has(refEntry.path)) {
      throw new Error(
        `${toolTree}/${record}: rebuilt distribution '${req}' RECORD omits required reference wheel file '${refEntry.path}'`,
      );
    }
  }
}

function verifiedDistributionTargetsMap(
  toolTree: string,
  targets: readonly RebuiltDistributionTarget[] | undefined,
  wanted: ReadonlyMap<string, string>,
  origSitesByKey: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, string> {
  const targetMinorByKeySite = new Map<string, string>();
  for (const target of targets ?? []) {
    const parsed = parseDistributionRequirement(target.requirement);
    if (parsed === null || !/^3\.\d+$/u.test(target.python)) {
      throw new Error(`${toolTree}: invalid distributionTargets entry '${target.requirement}'`);
    }
    const key = `${parsed.name}==${parsed.version}`;
    if (!wanted.has(key) || origSitesByKey.get(key)?.has(target.site) !== true) {
      throw new Error(
        `${toolTree}: distributionTargets entry '${target.requirement}' at '${target.site}' is not in proved rebuilt distributions`,
      );
    }
    const siteNamed = /python(\d)\.(\d+)/u.exec(target.site);
    if (siteNamed !== null && `${siteNamed[1]}.${siteNamed[2]}` !== target.python) {
      throw new Error(
        `${toolTree}: distributionTargets python ${target.python} contradicts site directory '${target.site}'`,
      );
    }
    targetMinorByKeySite.set(`${key}\0${target.site}`, target.python);
  }
  return targetMinorByKeySite;
}

function verifiedDistributionOwnership(
  toolTree: string,
  rebuilt: RebuiltMeta,
  context: {
    readonly afterByPath: ReadonlyMap<string, TreeEntry>;
    readonly removedEntries: readonly TreeEntry[];
    readonly addedSet: ReadonlySet<string>;
    readonly proof: JsonObject;
  },
): DistributionOwnership {
  const ownedAdded = new Set<string>();
  const origOwnedRemoved = new Set<string>();
  if (rebuilt.distributions.length === 0) {
    if ((rebuilt.distributionTargets?.length ?? 0) > 0) {
      throw new Error(`${toolTree}: distributionTargets declared without matching rebuilt distributions`);
    }
    return { ownedAdded, origOwnedRemoved };
  }
  const wanted = new Map<string, string>();
  for (const req of rebuilt.distributions) {
    const parsed = parseDistributionRequirement(req);
    if (parsed === null) throw new Error(`rebuilt distribution '${req}' must pin name==version`);
    wanted.set(`${parsed.name}==${parsed.version}`, req);
  }
  const origRecordsRaw = asRecord(context.proof.rebuiltOrigRecords);
  if (origRecordsRaw === null) {
    throw new Error(`${toolTree}: rebuilt distributions require committed original RECORD proofs`);
  }
  const removedByPath = new Map(context.removedEntries.map((entry) => [entry.path, entry]));
  const origSitesByKey = new Map<string, Set<string>>();
  for (const [recordPath, rawText] of Object.entries(origRecordsRaw)) {
    const info = parseDistInfoRecordPath(recordPath);
    if (info === null || !wanted.has(info.key) || !isString(rawText)) continue;
    const committedEntry =
      removedByPath.get(recordPath) ??
      (context.addedSet.has(recordPath) ? undefined : context.afterByPath.get(recordPath));
    const committedContent = committedEntry?.content;
    if (committedContent === undefined || committedContent === null || sha256(rawText) !== committedContent) {
      throw new Error(`${toolTree}: original RECORD '${recordPath}' disagrees with committed harness entry`);
    }
    const sites = origSitesByKey.get(info.key) ?? new Set<string>();
    sites.add(info.site);
    origSitesByKey.set(info.key, sites);
    addAncestorsUnderSite(origOwnedRemoved, info.site, info.info);
    addAncestorsUnderSite(origOwnedRemoved, info.site, recordPath);
    for (const rel of parseRecordListedPaths(info.site, recordPath, rawText)) {
      addAncestorsUnderSite(origOwnedRemoved, info.site, rel);
    }
  }
  let expectedSiteCount = 0;
  for (const [key, req] of wanted) {
    const sites = origSitesByKey.get(key);
    if (sites === undefined || sites.size === 0) {
      throw new Error(
        `${toolTree}: rebuilt distribution '${req}' lacks committed original RECORD in harness`,
      );
    }
    expectedSiteCount += sites.size;
  }
  const targetMinorByKeySite = verifiedDistributionTargetsMap(
    toolTree,
    rebuilt.distributionTargets,
    wanted,
    origSitesByKey,
  );
  const foundSites = new Set<string>();
  const stage = mkdtempSync(join(tmpdir(), "ana-wheel-verify-"));
  try {
    if (existsSync(toolTree)) {
      for (const record of new Bun.Glob("**/*.dist-info/RECORD").scanSync({ cwd: toolTree, dot: true })) {
        const parsed = parseDistInfoRecordPath(record);
        if (parsed === null || !wanted.has(parsed.key)) continue;
        const { site, info, key } = parsed;
        if (origSitesByKey.get(key)?.has(site) !== true) continue;
        const metaPath = join(toolTree, info, "METADATA");
        if (!existsSync(metaPath)) {
          throw new Error(`${toolTree}/${info}: rebuilt distribution '${key}' is missing METADATA`);
        }
        const metaVersion = normalizeDistVersion(
          /^Version:\s*(.+?)\s*$/mu.exec(readFileSync(metaPath, "utf8"))?.[1] ?? "",
        );
        if (metaVersion !== key.split("==")[1]) continue;
        const req = wanted.get(key) ?? key;
        const siteNamed = /python(\d)\.(\d+)/u.exec(site);
        const siteMinor = siteNamed === null ? null : `${siteNamed[1]}.${siteNamed[2]}`;
        const declaredMinor = targetMinorByKeySite.get(`${key}\0${site}`);
        if (siteMinor !== null && declaredMinor !== undefined && declaredMinor !== siteMinor) {
          throw new Error(
            `${toolTree}: distributionTargets python ${declaredMinor} contradicts site directory '${site}'`,
          );
        }
        const minor = siteMinor ?? declaredMinor ?? pythonMinorForDist(toolTree, site, info, rebuilt.python);
        const refDir = join(stage, String(foundSites.size));
        const err = installReferenceWheelOffline(req, refDir, rebuilt.for, minor);
        if (err !== null) {
          throw new Error(
            `${toolTree}: rebuilt distribution '${req}' cannot be verified from local wheel cache (${err})`,
          );
        }
        foundSites.add(`${key}\0${site}`);
        verifyInstalledDistRecord(toolTree, record, {
          site,
          info,
          req,
          refDir,
          afterByPath: context.afterByPath,
          ownedAdded,
        });
      }
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  if (foundSites.size !== expectedSiteCount) {
    throw new Error(`rebuilt distributions (${rebuilt.distributions.join(", ")}) not found in ${toolTree}`);
  }
  return { ownedAdded, origOwnedRemoved };
}

function coupledModuleTokens(rel: string): string[] {
  if (!isLibraryPath(rel)) return [];
  const fileName = rel.split("/").at(-1) ?? "";
  const parts = rel.replace(/\.[^/.]+$/u, "").split("/");
  const base = parts.at(-1) ?? "";
  const isDunder = base === "__init__" || base === "__main__";
  const pkgParts = isDunder ? parts.slice(0, -1) : parts;
  const dotted = pkgParts.length >= 2 ? pkgParts.join(".") : "";
  const tail = pkgParts.length >= 2 ? pkgParts.slice(-2).join(".") : "";
  const leafPkg =
    isDunder && pkgParts.length >= 2 && !/^(?:lib|src|python|helpers)$/u.test(pkgParts.at(-1) ?? "")
      ? (pkgParts.at(-1) ?? "")
      : "";
  return [
    rel,
    ...(isDunder || fileName === "" ? [] : [fileName]),
    ...(dotted === "" ? [] : [dotted]),
    ...(tail === "" || tail === dotted ? [] : [tail]),
    ...(leafPkg === "" ? [] : [leafPkg]),
  ];
}

async function verifiedCampaignAnswerKeys(
  campaign: string | null,
): Promise<{ readonly status: "none" | "loaded" | "unavailable"; readonly keys: readonly string[] }> {
  if (campaign === null || campaign.trim() === "") return { status: "none", keys: [] };
  try {
    return { status: "loaded", keys: await answerKeysOfSource({ campaign }) };
  } catch {
    return { status: "unavailable", keys: [] };
  }
}

export function validAnswerKeyList(raw: unknown): readonly string[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  if (!raw.every((key): key is string => isString(key) && key.length >= 4)) {
    return null;
  }
  const unique = [...new Set(raw)].toSorted();
  return unique.some((key) => !GENERIC_KEY_RE.test(key)) ? unique : null;
}

async function resolveTrustedAnswerKeys(
  into: string,
  campaign: string | null,
  proof: JsonObject,
  expectedAnswerKeysHash: string | undefined,
): Promise<{ readonly status: "none" | "loaded" | "unavailable"; readonly keys: readonly string[] }> {
  const campaignKeys = await verifiedCampaignAnswerKeys(campaign);
  const proofKeysRaw = proof.strippedAnswerKeys;
  const proofKeys = proofKeysRaw === undefined ? null : validAnswerKeyList(proofKeysRaw);
  if (proofKeysRaw !== undefined && proofKeys === null) {
    throw new Error(`${into}/export.json strippedAnswerKeys metadata is invalid`);
  }
  if (campaignKeys.status === "none") {
    if (proofKeys !== null) {
      throw new Error(`${into}/export.json non-campaign export cannot declare strippedAnswerKeys`);
    }
    if (expectedAnswerKeysHash !== undefined) {
      throw new Error(`${into}/export.json non-campaign export cannot satisfy --answer-keys-hash commitment`);
    }
    return { status: "none", keys: [] };
  }
  if (campaignKeys.status === "loaded") {
    if (proofKeys !== null) {
      const allowed = new Set(campaignKeys.keys);
      if (proofKeys.some((key) => !allowed.has(key))) {
        throw new Error(`${into}/export.json strippedAnswerKeys disagrees with source campaign answerFormat`);
      }
    }
    const effectiveKeys = proofKeys ?? [...new Set(campaignKeys.keys)].toSorted();
    if (expectedAnswerKeysHash !== undefined && hashJsonValue(effectiveKeys) !== expectedAnswerKeysHash) {
      throw new Error(`${into}/export.json strippedAnswerKeys disagrees with --answer-keys-hash commitment`);
    }
    return { status: "loaded", keys: effectiveKeys };
  }
  if (proofKeys !== null && expectedAnswerKeysHash !== undefined) {
    if (hashJsonValue(proofKeys) !== expectedAnswerKeysHash) {
      throw new Error(`${into}/export.json strippedAnswerKeys disagrees with --answer-keys-hash commitment`);
    }
    return { status: "unavailable", keys: proofKeys };
  }
  return { status: "unavailable", keys: [] };
}

async function verifyStrippedTreeEntries(
  into: string,
  removedTree: readonly TreeEntry[],
  context: {
    readonly stripped: readonly string[];
    readonly removedNoise: readonly TreeEntry[];
    readonly proof: JsonObject;
    readonly afterEntries: ReadonlyMap<string, TreeEntry>;
    readonly campaign: string | null;
    readonly expectedAnswerKeysHash?: string | undefined;
  },
): Promise<void> {
  const { stripped, removedNoise, proof, afterEntries, campaign, expectedAnswerKeysHash } = context;
  const allRemoved = [...removedTree, ...removedNoise];
  const hasMatchFor = (rel: string): boolean =>
    allRemoved.some((entry) =>
      rel === TOOL_HOST_DIR
        ? entry.path === TOOL_HOST_DIR && entry.content === null
        : entry.path === rel || entry.path.startsWith(`${rel}/`),
    );
  if (!stripped.every(hasMatchFor)) {
    throw new Error(`${into}/export.json stripped entries lack matching transformProof records`);
  }
  const nonHost = removedTree.filter(
    (entry) => entry.path !== TOOL_HOST_DIR && !entry.path.startsWith(`${TOOL_HOST_DIR}/`),
  );
  if (nonHost.length === 0) return;
  const contents = asRecord(proof.strippedContents);
  const { status: campaignStatus, keys: trustedKeys } = await resolveTrustedAnswerKeys(
    into,
    campaign,
    proof,
    expectedAnswerKeysHash,
  );
  const specificKeys = trustedKeys.filter((key) => !GENERIC_KEY_RE.test(key));
  const minKeys = specificKeys.length === 0 ? 0 : trustedKeys.length >= 2 ? 2 : 1;
  const removedSet = new Set(removedTree.map((entry) => entry.path));
  const justified = new Set<string>();
  const fileTexts = new Map<string, string>();
  for (const entry of nonHost) {
    if (
      entry.content === null ||
      (!isBinPath(entry.path) && !isLibraryPath(entry.path) && !NESTED_BIN_RE.test(entry.path))
    ) {
      throw new Error(`${into}/export.json stripped transformProof rejects '${entry.path}'`);
    }
    if (!CANONICAL_HARNESS_DIGEST.test(entry.content)) {
      if (!isBinPath(entry.path) && !NESTED_BIN_RE.test(entry.path)) {
        throw new Error(`${into}/export.json stripped symlink '${entry.path}' is outside bin dirs`);
      }
      const target = normalize(join(dirname(entry.path), entry.content));
      if (!removedSet.has(target) && afterEntries.has(target)) {
        throw new Error(`${into}/export.json stripped symlink '${entry.path}' targets surviving path`);
      }
      justified.add(entry.path);
      continue;
    }
    const raw = contents?.[entry.path];
    if (!isString(raw) || sha256(raw) !== entry.content) {
      throw new Error(`${into}/export.json stripped path '${entry.path}' lacks verified original text`);
    }
    fileTexts.set(entry.path, raw);
    const directCampaign = raw.search(CAMPAIGN_FILE_RE) >= 0;
    const keyMatched =
      minKeys > 0 &&
      (isBinPath(entry.path) || isLibraryPath(entry.path)) &&
      JSON_CLI_RE.test(raw) &&
      (() => {
        const matched = trustedKeys.filter((key) => hasWholeToken(raw, key));
        return matched.length >= minKeys && matched.some((key) => !GENERIC_KEY_RE.test(key));
      })();
    if (directCampaign || keyMatched) justified.add(entry.path);
  }
  const modules = [...justified].flatMap(coupledModuleTokens);
  for (const entry of nonHost) {
    if (justified.has(entry.path)) continue;
    const raw = fileTexts.get(entry.path);
    if (
      raw !== undefined &&
      (isBinPath(entry.path) || NESTED_BIN_RE.test(entry.path)) &&
      modules.some((mod) => hasWholeToken(raw, mod))
    ) {
      justified.add(entry.path);
      continue;
    }
    const suffix =
      campaignStatus === "unavailable" && expectedAnswerKeysHash === undefined
        ? ` (source campaign '${campaign ?? ""}' unavailable and no --answer-keys-hash commitment supplied)`
        : "";
    throw new Error(`${into}/export.json stripped path '${entry.path}' is not campaign-coupled${suffix}`);
  }
}

export function ownFileTextsOf(harnessDir: string): Map<string, string> {
  const { root, paths } = ownFiles(harnessDir);
  const out = new Map<string, string>();
  for (const rel of paths) {
    const full = join(root, rel);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (st?.isFile() === true && !st.isSymbolicLink()) out.set(rel, readFileSync(full, "utf8"));
  }
  return out;
}

export function distRecordTextsOf(harnessDir: string): Map<string, string> {
  const toolTree = join(harnessDir, TOOL_TREE_DIR);
  const out = new Map<string, string>();
  if (!existsSync(toolTree)) return out;
  for (const record of new Bun.Glob("**/*.dist-info/RECORD").scanSync({ cwd: toolTree, dot: true })) {
    const full = join(toolTree, record);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (st?.isFile() === true && !st.isSymbolicLink()) out.set(record, readFileSync(full, "utf8"));
  }
  return out;
}

export function pyvenvCfgTextsOf(harnessDir: string): Map<string, string> {
  const toolTree = join(harnessDir, TOOL_TREE_DIR);
  const out = new Map<string, string>();
  if (!existsSync(toolTree)) return out;
  for (const cfg of new Bun.Glob("**/pyvenv.cfg").scanSync({ cwd: toolTree, dot: true })) {
    const full = join(toolTree, cfg);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (st?.isFile() === true && !st.isSymbolicLink()) out.set(cfg, readFileSync(full, "utf8"));
  }
  return out;
}

export function stageOrigVenvBins(
  harnessDir: string,
  proofBinsDir: string,
  place: Place,
): { readonly inline: Map<string, string>; readonly files: Map<string, string> } {
  const toolTree = join(harnessDir, TOOL_TREE_DIR);
  const inline = new Map<string, string>();
  const files = new Map<string, string>();
  if (!existsSync(toolTree)) return { inline, files };
  for (const rel of new Bun.Glob("**/*").scanSync({ cwd: toolTree, dot: true })) {
    const leaf = basename(rel);
    if (!CPYTHON_PRIMARY_EXE_RE.test(leaf) && !CPYTHON_AUX_EXE_RE.test(leaf)) continue;
    const full = join(toolTree, rel);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (st?.isFile() !== true || st.isSymbolicLink() || (st.mode & 0o111) === 0) continue;
    if (st.size <= 0 || st.size > MAX_ORIG_BIN_PROOF_BYTES) continue;
    const head = readHeadSync(full, 2048);
    if (!isAuthenticForeignBinaryHead(head, place)) continue;
    if (st.size <= MAX_ORIG_VENV_BIN_BYTES) {
      inline.set(rel, readFileSync(full).toString("base64"));
    } else {
      const fileName = `${sha256OfFile(full)}.bin`;
      mkdirSync(proofBinsDir, { recursive: true });
      const dest = join(proofBinsDir, fileName);
      if (!existsSync(dest)) copyFileSync(full, dest);
      files.set(rel, fileName);
    }
  }
  return { inline, files };
}

export function pruneUnusedProofBins(proofBinsDir: string, proof: JsonObject | undefined): void {
  if (!existsSync(proofBinsDir)) return;
  const kept = new Set<string>();
  const files = asRecord(proof?.rebuiltOrigBinFiles);
  if (files !== null) {
    for (const val of Object.values(files)) {
      if (isString(val)) kept.add(val);
    }
  }
  let remaining = 0;
  for (const entry of readdirSync(proofBinsDir)) {
    if (kept.has(entry)) {
      remaining += 1;
    } else {
      rmSync(join(proofBinsDir, entry), { force: true });
    }
  }
  if (remaining === 0) rmSync(proofBinsDir, { recursive: true, force: true });
}

export function buildTransformProof(
  beforeSnap: Awaited<ReturnType<typeof readHarnessSnapshot>>,
  afterSnap: Awaited<ReturnType<typeof readHarnessSnapshot>>,
  flags: {
    readonly guideStripped: boolean;
    readonly removed: readonly string[];
    readonly beforeTexts?: ReadonlyMap<string, string> | undefined;
    readonly beforeRecords?: ReadonlyMap<string, string> | undefined;
    readonly beforePyvenvCfgs?: ReadonlyMap<string, string> | undefined;
    readonly beforeVenvBins?: ReadonlyMap<string, string> | undefined;
    readonly beforeBinFiles?: ReadonlyMap<string, string> | undefined;
    readonly answerKeys?: readonly string[] | undefined;
    readonly rebuilt: {
      readonly interpreters: readonly string[];
      readonly distributions: readonly string[];
      readonly distributionTargets?: readonly RebuiltDistributionTarget[] | undefined;
    } | null;
    readonly programsOf?: string | undefined;
    readonly parentGuide?: string | null | undefined;
    readonly parentSpec?: JsonValue | undefined;
  },
): JsonObject {
  const beforeTree = beforeSnap.tree ?? [];
  const afterTree = afterSnap.tree ?? [];
  const beforeByPath = new Map(beforeTree.map((entry) => [entry.path, entry]));
  const afterByPath = new Map(afterTree.map((entry) => [entry.path, entry]));
  const removedNoise = beforeTree.filter(
    (entry) => isHostNoisePath(entry.path) && !afterByPath.has(entry.path),
  );
  const removedTree =
    flags.removed.length === 0
      ? []
      : beforeTree.filter(
          (entry) =>
            !isHostNoisePath(entry.path) &&
            matchesStrippedPath(entry.path, flags.removed) &&
            !afterByPath.has(entry.path),
        );
  const strippedContentsEntries = removedTree.flatMap((entry) => {
    if (entry.path === TOOL_HOST_DIR || entry.path.startsWith(`${TOOL_HOST_DIR}/`)) return [];
    const raw = flags.beforeTexts?.get(entry.path);
    return raw === undefined ? [] : ([[entry.path, raw]] as const);
  });
  const needsAnswerKeys =
    (flags.answerKeys?.length ?? 0) > 0 &&
    strippedContentsEntries.some(([, raw]) => raw.search(CAMPAIGN_FILE_RE) < 0);
  const strippedAnswerKeys = needsAnswerKeys ? [...new Set(flags.answerKeys)].toSorted() : [];
  const rebuiltRemoved =
    flags.rebuilt === null
      ? []
      : beforeTree.filter(
          (entry) =>
            !isHostNoisePath(entry.path) &&
            !matchesStrippedPath(entry.path, flags.removed) &&
            (!afterByPath.has(entry.path) ||
              hashJsonValue(afterByPath.get(entry.path)) !== hashJsonValue(entry)),
        );
  const rebuiltAdded =
    flags.rebuilt === null
      ? []
      : afterTree
          .filter(
            (entry) =>
              !beforeByPath.has(entry.path) ||
              hashJsonValue(beforeByPath.get(entry.path)) !== hashJsonValue(entry),
          )
          .map((entry) => entry.path);
  const rebuiltOrigRecordsEntries: (readonly [string, string])[] = [];
  if (flags.rebuilt !== null && flags.rebuilt.distributions.length > 0 && flags.beforeRecords !== undefined) {
    const wanted = new Set(
      flags.rebuilt.distributions.flatMap((req) => {
        const parsed = parseDistributionRequirement(req);
        return parsed === null ? [] : [`${parsed.name}==${parsed.version}`];
      }),
    );
    const targetedSites =
      flags.rebuilt.distributionTargets !== undefined && flags.rebuilt.distributionTargets.length > 0
        ? new Set(
            flags.rebuilt.distributionTargets.flatMap((target) => {
              const parsed = parseDistributionRequirement(target.requirement);
              return parsed === null ? [] : [`${parsed.name}==${parsed.version}\0${target.site}`];
            }),
          )
        : null;
    for (const [recordPath, rawText] of flags.beforeRecords) {
      const info = parseDistInfoRecordPath(recordPath);
      if (
        info !== null &&
        wanted.has(info.key) &&
        (targetedSites === null || targetedSites.has(`${info.key}\0${info.site}`))
      ) {
        rebuiltOrigRecordsEntries.push([recordPath, rawText]);
      }
    }
  }
  const rebuiltOrigPyvenvEntries: (readonly [string, string])[] = [];
  const rebuiltOrigVenvBinEntries: (readonly [string, string])[] = [];
  const rebuiltOrigBinFileEntries: (readonly [string, string])[] = [];
  if (flags.rebuilt !== null && flags.rebuilt.interpreters.length > 0) {
    const removedPaths = new Set(rebuiltRemoved.map((entry) => entry.path));
    if (flags.beforePyvenvCfgs !== undefined) {
      for (const [cfgPath, rawText] of flags.beforePyvenvCfgs) {
        if (removedPaths.has(cfgPath)) rebuiltOrigPyvenvEntries.push([cfgPath, rawText]);
      }
    }
    if (flags.beforeVenvBins !== undefined) {
      for (const [binPath, rawB64] of flags.beforeVenvBins) {
        if (removedPaths.has(binPath)) rebuiltOrigVenvBinEntries.push([binPath, rawB64]);
      }
    }
    if (flags.beforeBinFiles !== undefined) {
      for (const [binPath, fileName] of flags.beforeBinFiles) {
        if (removedPaths.has(binPath)) rebuiltOrigBinFileEntries.push([binPath, fileName]);
      }
    }
  }
  return {
    ...(flags.guideStripped && beforeSnap.guide !== null ? { guide: beforeSnap.guide } : {}),
    ...(removedNoise.length > 0 ? { removedNoise } : {}),
    ...(removedTree.length > 0 ? { removedTree } : {}),
    ...(strippedContentsEntries.length > 0
      ? { strippedContents: Object.fromEntries(strippedContentsEntries) }
      : {}),
    ...(strippedAnswerKeys.length > 0 ? { strippedAnswerKeys } : {}),
    ...(rebuiltRemoved.length > 0 ? { rebuiltRemoved } : {}),
    ...(rebuiltAdded.length > 0 ? { rebuiltAdded } : {}),
    ...(rebuiltOrigRecordsEntries.length > 0
      ? { rebuiltOrigRecords: Object.fromEntries(rebuiltOrigRecordsEntries) }
      : {}),
    ...(rebuiltOrigPyvenvEntries.length > 0
      ? { rebuiltOrigPyvenvCfg: Object.fromEntries(rebuiltOrigPyvenvEntries) }
      : {}),
    ...(rebuiltOrigVenvBinEntries.length > 0
      ? { rebuiltOrigVenvBin: Object.fromEntries(rebuiltOrigVenvBinEntries) }
      : {}),
    ...(rebuiltOrigBinFileEntries.length > 0
      ? { rebuiltOrigBinFiles: Object.fromEntries(rebuiltOrigBinFileEntries) }
      : {}),
    ...(flags.programsOf !== undefined
      ? {
          programsOfGuide: flags.parentGuide ?? null,
          ...(flags.parentSpec === undefined ? {} : { programsOfSpec: flags.parentSpec }),
        }
      : {}),
  };
}

function applyRebuiltProof(
  into: string,
  harnessDir: string,
  rebuilt: RebuiltMeta,
  context: {
    readonly proof: JsonObject;
    readonly afterByPath: ReadonlyMap<string, TreeEntry>;
    readonly entries: Map<string, TreeEntry>;
  },
): void {
  const { proof, afterByPath, entries } = context;
  const toolTree = join(harnessDir, TOOL_TREE_DIR);
  const added = proof.rebuiltAdded === undefined ? [] : proof.rebuiltAdded;
  const removedRaw = proof.rebuiltRemoved === undefined ? [] : proof.rebuiltRemoved;
  if (
    !Array.isArray(added) ||
    !added.every((p): p is string => isString(p) && isSafeRelPath(p)) ||
    new Set(added).size !== added.length ||
    !Array.isArray(removedRaw) ||
    !removedRaw.every((e): e is TreeEntry => isTreeEntry(e)) ||
    new Set(removedRaw.map((e) => e.path)).size !== removedRaw.length
  ) {
    throw new Error(`${into}/export.json rebuilt transformProof has invalid entries`);
  }
  const addedSet = new Set<string>(added);
  const removedSet = new Set<string>(removedRaw.map((e) => e.path));
  const specs = verifiedInterpreterSpecs(toolTree, rebuilt.interpreters, rebuilt.for);
  const dist = verifiedDistributionOwnership(toolTree, rebuilt, {
    afterByPath,
    removedEntries: removedRaw,
    addedSet,
    proof,
  });
  const addedLibStemsByDir = new Map<string, Set<string>>();
  let addedOk = true;
  for (const p of added) {
    const cur = entries.get(p);
    if (cur === undefined) {
      addedOk = false;
      break;
    }
    if (isRebuiltInterpreterAddedPath(p, cur, specs, removedSet)) {
      const stem = sharedLibStem(basename(p));
      if (stem !== null && stem !== "") {
        const dir = dirname(p);
        const set = addedLibStemsByDir.get(dir) ?? new Set<string>();
        set.add(stem);
        addedLibStemsByDir.set(dir, set);
      }
    } else if (!dist.ownedAdded.has(p)) {
      addedOk = false;
      break;
    }
  }
  const removedOk = removedRaw.every(
    (e) =>
      isRebuiltInterpreterRemovedPath(e, {
        into,
        specs,
        addedSet,
        addedLibStemsByDir,
        rebuiltFor: rebuilt.for,
        proof,
      }) || dist.origOwnedRemoved.has(e.path),
  );
  if (!addedOk || !removedOk) {
    throw new Error(`${into}/export.json rebuilt transformProof has invalid entries`);
  }
  for (const path of added) entries.delete(path);
  for (const entry of removedRaw) {
    if (entries.has(entry.path)) {
      throw new Error(
        `${into}/export.json rebuiltRemoved path '${entry.path}' still exists without matching rebuiltAdded`,
      );
    }
    entries.set(entry.path, entry);
  }
  for (const spec of specs) {
    const pyLibPrefix = `lib/python${spec.minor}/`;
    const osPath = spec.prefix === "." ? `${pyLibPrefix}os.py` : `${spec.prefix}/${pyLibPrefix}os.py`;
    const osEntry = entries.get(osPath);
    const osDiskPath = join(toolTree, osPath);
    const osAuthentic =
      osEntry !== undefined &&
      osEntry.content !== null &&
      CANONICAL_HARNESS_DIGEST.test(osEntry.content) &&
      (spec.trustedRoots.some((root) => entryMatchesRoot(root, `${pyLibPrefix}os.py`, osEntry)) ||
        (existsSync(osDiskPath) &&
          sha256OfFile(osDiskPath) === osEntry.content &&
          statSync(osDiskPath).size >= 10_000 &&
          readFileSync(osDiskPath, "utf8").includes("import sys") &&
          readFileSync(osDiskPath, "utf8").includes("environ")));
    const patchPath =
      spec.prefix === "."
        ? `include/python${spec.minor}/patchlevel.h`
        : `${spec.prefix}/include/python${spec.minor}/patchlevel.h`;
    const patchEntry = entries.get(patchPath);
    const patchDiskPath = join(toolTree, patchPath);
    if (
      patchEntry !== undefined &&
      patchEntry.content !== null &&
      CANONICAL_HARNESS_DIGEST.test(patchEntry.content) &&
      existsSync(patchDiskPath) &&
      sha256OfFile(patchDiskPath) === patchEntry.content
    ) {
      const pyVer = /PY_VERSION\s+"([^"]+)"/u.exec(readFileSync(patchDiskPath, "utf8"))?.[1];
      if (pyVer !== undefined && pyVer !== spec.version) {
        throw new Error(`${into}/export.json rebuilt transformProof has invalid entries`);
      }
    }
    const cfgPath = spec.prefix === "." ? "pyvenv.cfg" : `${spec.prefix}/pyvenv.cfg`;
    const cfgRemoved = removedRaw.find((entry) => entry.path === cfgPath);
    const hasOrigPyvenv = cfgRemoved !== undefined && pyvenvCfgMatchesSpec(cfgPath, cfgRemoved, spec, proof);
    const hasOrigBinary = removedRaw.some((entry) => {
      if (dist.origOwnedRemoved.has(entry.path) || SITE_PACKAGES_RE.test(entry.path)) return false;
      const rel = pathUnderPrefix(entry.path, spec.prefix);
      if (rel === null || rel === "pyvenv.cfg") return false;
      if (primaryExeMatchesMinor(basename(rel), spec.minor) && entry.content !== null) {
        if (!CANONICAL_HARNESS_DIGEST.test(entry.content)) {
          return (
            isEscapingToolchainSymlink(entry.path, entry.content) &&
            primaryExeMatchesMinor(basename(entry.content), spec.minor)
          );
        }
        return origVenvBinMatchesForeign(into, entry.path, entry, rebuilt.for, proof);
      }
      return (
        entry.content !== null &&
        SHARED_LIB_RE.test(rel) &&
        (libpythonMatchesMinor(rel, spec.minor) || rel.startsWith(`${pyLibPrefix}lib-dynload/`))
      );
    });
    if (!hasOrigBinary || (!osAuthentic && !hasOrigPyvenv)) {
      throw new Error(`${into}/export.json rebuilt transformProof has invalid entries`);
    }
  }
}

export async function verifyTransformProof(
  into: string,
  harnessDir: string,
  recordedHarness: string,
  options: {
    readonly guideStripped: boolean;
    readonly stripped: readonly string[];
    readonly rebuilt: RebuiltMeta | null;
    readonly proof: JsonValue | undefined;
    readonly requireHarnessMatch: boolean;
    readonly programsOf: string | null;
    readonly campaign: string | null;
    readonly expectedAnswerKeysHash?: string | undefined;
    readonly blind?: boolean | undefined;
  },
): Promise<void> {
  const {
    guideStripped,
    stripped,
    rebuilt,
    proof,
    requireHarnessMatch,
    programsOf,
    campaign,
    expectedAnswerKeysHash,
    blind = false,
  } = options;
  if (!isRecord(proof)) {
    throw new Error(
      `${into}/export.json lacks transformProof for transformed harness; re-export under a new --name`,
    );
  }
  const after = await readHarnessSnapshot(harnessDir);
  if (programsOf !== null && (after.guide !== null || !isCanonicalStarterSpec(after.spec))) {
    throw new Error(
      `${into}/export.json programs-of control must carry no guide and the canonical starter tool spec`,
    );
  }
  let origGuide = after.guide;
  if (guideStripped) {
    if (
      !isString(proof.guide) ||
      proof.guide === after.guide ||
      portableGuide(proof.guide).trim() !== (after.guide ?? "").trim()
    ) {
      throw new Error(`${into}/export.json guide transformProof disagrees with current harness guide`);
    }
    origGuide = proof.guide;
  }
  const afterByPath = new Map<string, TreeEntry>((after.tree ?? []).map((entry) => [entry.path, entry]));
  const entries = new Map<string, TreeEntry>(afterByPath);
  const removedNoiseRaw = proof.removedNoise === undefined ? [] : proof.removedNoise;
  if (
    !Array.isArray(removedNoiseRaw) ||
    !removedNoiseRaw.every((e): e is TreeEntry => isTreeEntry(e) && isHostNoisePath(e.path))
  ) {
    throw new Error(`${into}/export.json removedNoise transformProof has invalid entries`);
  }
  const removedNoise: readonly TreeEntry[] = removedNoiseRaw;
  for (const entry of removedNoise) {
    if (entries.has(entry.path)) {
      throw new Error(`${into}/export.json removed noise path '${entry.path}' still exists in harness`);
    }
    entries.set(entry.path, entry);
  }
  if (rebuilt !== null) {
    applyRebuiltProof(into, harnessDir, rebuilt, { proof, afterByPath, entries });
  }
  if (stripped.length > 0) {
    const removedTreeRaw = proof.removedTree === undefined ? [] : proof.removedTree;
    if (
      !Array.isArray(removedTreeRaw) ||
      removedTreeRaw.length + removedNoise.length === 0 ||
      !removedTreeRaw.every((e): e is TreeEntry => isTreeEntry(e) && matchesStrippedPath(e.path, stripped))
    ) {
      throw new Error(`${into}/export.json stripped transformProof has invalid entries`);
    }
    await verifyStrippedTreeEntries(into, removedTreeRaw, {
      stripped,
      removedNoise,
      proof,
      afterEntries: afterByPath,
      campaign,
      expectedAnswerKeysHash,
    });
    for (const entry of removedTreeRaw) {
      if (entries.has(entry.path)) {
        throw new Error(`${into}/export.json stripped path '${entry.path}' still exists in harness`);
      }
      entries.set(entry.path, entry);
    }
  }
  const origTree =
    after.tree === null && entries.size === 0
      ? null
      : [...entries.values()].toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (requireHarnessMatch) {
    const reconstructed = harnessDigestFromSnapshot({ spec: after.spec, guide: origGuide, tree: origTree });
    if (reconstructed !== recordedHarness) {
      throw new Error(
        blind
          ? "export transformProof does not match declared blinded harness digest"
          : `${into}/export.json transformProof reconstructs ${reconstructed.slice(0, 8)}, not declared ${recordedHarness.slice(0, 8)}`,
      );
    }
  }
  if (programsOf !== null) {
    const pGuide = proof.programsOfGuide;
    const pSpec = proof.programsOfSpec ?? after.spec;
    if ((pGuide !== null && !isString(pGuide)) || !isValidToolsSpec(pSpec)) {
      throw new Error(
        blind
          ? "export lacks valid programsOf proof metadata (blinded)"
          : `${into}/export.json lacks valid programsOf proof metadata`,
      );
    }
    const parentDigest = harnessDigestFromSnapshot({ spec: pSpec, guide: pGuide, tree: origTree });
    if (parentDigest !== programsOf) {
      throw new Error(
        blind
          ? "export programsOf proof does not match declared blinded parent digest"
          : `${into}/export.json programsOf proof reconstructs ${parentDigest.slice(0, 8)}, not declared ${programsOf.slice(0, 8)}`,
      );
    }
  }
}
