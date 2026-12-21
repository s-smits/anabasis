import { copyHarness, writeProgramsControl } from "#src/builder/store.ts";
import { epochsOf } from "#src/campaign/climb.ts";
import { draftOf } from "#src/campaign/opening.ts";
import {
  BARE_HARNESS_DIGEST,
  formatKeys,
  isBinPath,
  isLibraryPath,
  portableGuide,
  PROGRAMS_OF,
  readHarnessFiles,
  toolSpec,
} from "#src/harness/files.ts";
import { openHarness } from "#src/harness/programs.ts";
import { placeOf } from "#src/harness/place.ts";
import { writeBare, writeStarter } from "#src/harness/starter.ts";
import { read, TRACE_KINDS } from "#src/kernel/log.ts";
import { endingOf, latestBuilt, promoted } from "#src/kernel/reports.ts";
import {
  AGENT_DIR,
  GUIDE_FILE,
  TOOL_HOST_DIR,
  TOOL_TREE_DIR,
  TOOLS_SPEC_FILE,
} from "#src/meta/bundle-layout.ts";
import { treeContent } from "#src/meta/digest.ts";
import {
  containsPath,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { asRecord, isString } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { tmpdir } from "#src/meta/os.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import { basename, dirname, join, relative, resolve } from "#src/meta/path.ts";
import { hashJsonValue } from "#src/meta/stable-json.ts";
import { decodeOutput, runSync } from "#src/meta/subprocess.ts";
import { hasWholeToken } from "#src/meta/text.ts";
import {
  commandIsolationPolicy,
  isolatedArgv,
  solveIsolationPolicy,
  toolchainSearchDirs,
  toolTreeEnv,
  toolTreeSearchDirs,
} from "#src/sandbox/isolation.ts";
import { PROMOTED, resolveCheckpoint } from "#tools/campaign/campaign.ts";
import { logAcross } from "#tools/runs/snapshots.ts";
import { packageFolders } from "./foreign-python.ts";

export const HARNESS_DIR = "harness";
const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const ALLOWED_HARNESS_TOP = new Set([AGENT_DIR.replace(/\/$/u, ""), TOOL_TREE_DIR]);
const ALLOWED_AGENT_FILES = new Set([GUIDE_FILE, basename(TOOLS_SPEC_FILE)]);

const IMPORTS = `import importlib, pkgutil, sys
names = sorted({m.name for m in pkgutil.iter_modules(sys.argv[1:]) if not m.name.startswith("_")})
bad = []
for name in names:
    try: importlib.import_module(name)
    except BaseException: bad.append(name)
print("IMPORTS", sys.version.split()[0], len(names) - len(bad), len(names), *bad[:5])`;

export const HERE = placeOf(
  `${runtimeProcess.platform}-${runtimeProcess.arch}`,
  `this machine (${runtimeProcess.platform} ${runtimeProcess.arch})`,
);

interface Origin {
  readonly campaign: string | null;
  readonly ending: string | null;
  readonly confirmed: boolean | null;
  readonly programsOf?: string;
}

interface Source {
  readonly campaign: string;
  readonly harness?: string;
}

export function assertContainedToolchain(harnessDir: string): void {
  const hStat = lstatSync(harnessDir, { throwIfNoEntry: false });
  if (hStat === undefined || hStat.isSymbolicLink() || !hStat.isDirectory()) {
    throw new Error(`${harnessDir}: harness directory is missing or a symlink`);
  }
  const toolchain = join(harnessDir, TOOL_TREE_DIR);
  const tStat = lstatSync(toolchain, { throwIfNoEntry: false });
  if (tStat === undefined) return;
  if (tStat.isSymbolicLink() || !tStat.isDirectory()) {
    throw new Error(`${toolchain}: .toolchain must be a real directory inside ${harnessDir}`);
  }
  if (!containsPath(realpathSync(toolchain), realpathSync(harnessDir))) {
    throw new Error(`${toolchain}: .toolchain resolves outside ${harnessDir}`);
  }
}

export function assertExactHarnessEntries(harnessDir: string): void {
  assertContainedToolchain(harnessDir);
  const root = realpathSync(harnessDir);
  const agentName = AGENT_DIR.replace(/\/$/u, "");
  for (const entry of readdirSync(harnessDir, { withFileTypes: true })) {
    if (!ALLOWED_HARNESS_TOP.has(entry.name)) {
      throw new Error(
        `${harnessDir}: unexpected entry '${entry.name}' outside registered harness snapshot (${[...ALLOWED_HARNESS_TOP].join(", ")})`,
      );
    }
    if (entry.name === agentName) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) {
        throw new Error(`${harnessDir}/${entry.name}: must be a real directory`);
      }
      const agentDir = join(harnessDir, entry.name);
      for (const child of readdirSync(agentDir, { withFileTypes: true })) {
        const full = join(agentDir, child.name);
        if (
          !ALLOWED_AGENT_FILES.has(child.name) ||
          child.isSymbolicLink() ||
          !child.isFile() ||
          !containsPath(realpathSync(full), root)
        ) {
          throw new Error(`${full}: unexpected or invalid entry outside registered harness snapshot`);
        }
      }
    }
  }
}

export function assertDisjointFromDenyRoots(
  realPath: string,
  denyRoots: readonly string[],
  label: string,
): void {
  for (const denied of denyRoots) {
    if (denied !== "" && existsSync(denied) && containsPath(realpathSync(denied), realPath)) {
      throw new Error(`${label}: resolves over protected deny root ${denied}`);
    }
  }
}

export function stripBytecodeDirs(dir: string): boolean {
  const rootStat = lstatSync(dir, { throwIfNoEntry: false });
  if (rootStat === undefined || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
  let changed = false;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.name === "__pycache__" || entry.name === ".DS_Store") {
      rmSync(full, { recursive: true, force: true });
      changed = true;
    } else if (!entry.isSymbolicLink() && entry.isDirectory() && stripBytecodeDirs(full)) {
      changed = true;
    }
  }
  return changed;
}

export const harnessExportDigest = (dir: string): string => hashJsonValue(treeContent(dir));

export function sourceNamed(from: string, harness: string | undefined): "base" | "starter" | Source {
  if (from !== "starter" && from !== "base") {
    return harness === undefined ? { campaign: from } : { campaign: from, harness };
  }
  if (harness === undefined) return from;
  throw new Error(`--harness names a campaign's kept harness; ${from} is one harness`);
}

export async function placeHarness(dir: string, source: "base" | "starter" | Source): Promise<Origin> {
  if (source === "base" || source === "starter") {
    if (source === "base") writeBare(dir);
    else writeStarter(dir);
    return { campaign: null, ending: null, confirmed: null };
  }
  const asked = source.harness ?? PROMOTED;
  const ablation = asked.startsWith(PROGRAMS_OF);
  const target = ablation ? asked.slice(PROGRAMS_OF.length) : asked;
  if (ablation && target.startsWith(PROGRAMS_OF)) {
    throw new Error(`${asked}: nested ${PROGRAMS_OF} is not supported`);
  }
  const log = await logAcross(source.campaign);
  const events = read(log);
  const ending = endingOf(events);
  if (ending === null && (target === PROMOTED || target === "latest")) {
    throw new Error(
      `${source.campaign} has not ended, so its ${target} harness may still move: name it by digest or letter`,
    );
  }
  const campaign = basename(dirname(log));
  const resolvesToStarter =
    target === "starter" ||
    target === BARE_HARNESS_DIGEST ||
    (target === PROMOTED && promoted(events) === null) ||
    (target === "latest" && latestBuilt(events) === null);
  if (resolvesToStarter) {
    if (ablation) {
      throw new Error("starter installed no program, so the control for its programs is the starter itself");
    }
    writeStarter(dir);
    return { campaign, ending, confirmed: null };
  }
  const kept = await resolveCheckpoint({ log, states: join(dirname(log), "states") }, "--harness", target);
  if (ablation) {
    writeProgramsControl(dir, kept.dir, kept.digest);
    await openHarness(dir);
    return { campaign, ending, confirmed: null, programsOf: kept.digest };
  }
  copyHarness(kept.dir, dir);
  const { digest } = await openHarness(dir);
  if (digest !== kept.digest) {
    throw new Error(
      `the copy of ${kept.digest} opens as ${digest}: a score of it would be another harness's`,
    );
  }
  const led = epochsOf(events).findLast(({ reference }) => reference === digest);
  return { campaign, ending, confirmed: led?.confirmed ?? null };
}

export async function answerKeysOfSource(source: "base" | "starter" | Source): Promise<string[]> {
  if (isString(source)) return [];
  const log = await logAcross(source.campaign);
  const format = asRecord(draftOf(read(log, TRACE_KINDS))?.answerFormat);
  return format === null ? [] : [...new Set(formatKeys(format))];
}

export async function ownPython(
  tree: string,
  env: Readonly<Record<string, string>>,
  denyRoots: readonly string[] = [],
  toolBuild: string | null = null,
): Promise<string | null> {
  const harnessDir = join(tree, HARNESS_DIR);
  if (existsSync(harnessDir)) assertContainedToolchain(harnessDir);
  const toolchain = join(harnessDir, TOOL_TREE_DIR);
  const dirs = toolchainSearchDirs(toolchain, toolBuild);
  const python = dirs
    .map((dir) => join(dir, "python3"))
    .find((path) => lstatSync(path, { throwIfNoEntry: false }) !== undefined);
  if (python === undefined) return null;
  const realToolchain = realpathSync(toolchain);
  assertDisjointFromDenyRoots(realToolchain, denyRoots, toolchain);
  const envScript = toolTreeEnv(toolchain);
  const base = solveIsolationPolicy({
    repoRoot: REPO_ROOT,
    otherTrees: denyRoots,
    network: false,
    readAllowRoots: [realToolchain],
  });
  if ("unsupported" in base) {
    throw new Error(`cannot verify harness python3 without OS isolation: ${base.unsupported}`);
  }
  const scratch = mkdtempSync(join(tmpdir(), "ana-own-python-"));
  try {
    const [home, temp, staged] = ["home", "temp", "staged"].map((sub) => join(scratch, sub));
    for (const dir of [home, temp, staged]) {
      if (dir !== undefined) mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const workDir = temp ?? scratch;
    const policy = commandIsolationPolicy(base, {
      root: workDir,
      home: home ?? scratch,
      temp: workDir,
      staged: staged ?? scratch,
      toolTree: toolchain,
      toolBuild,
      toolBuildWrite: null,
    });
    const profileFile = join(scratch, "profile.sb");
    const safePath = [...dirs, policy.environment.PATH ?? env.PATH ?? ""].filter((p) => p !== "").join(":");
    const safeEnv = {
      ...policy.environment,
      PYTHONDONTWRITEBYTECODE: "1",
      PATH: safePath,
      ...keyIfDefined("BASH_ENV", envScript),
    };
    const run = (words: readonly string[]) => {
      const inner =
        envScript === undefined
          ? [python, "-c", ...words]
          : ["/bin/bash", "-c", 'exec "$1" -c "${@:2}"', "_", python, ...words];
      const ran = runSync(isolatedArgv(policy, profileFile, inner), {
        cwd: workDir,
        env: safeEnv,
        timeout: 300_000,
      });
      return {
        out: decodeOutput(ran.stdout),
        why: `exit ${String(ran.exitCode)}: ${decodeOutput(ran.stderr).trim().split("\n").at(-1) ?? ""}`,
        ok: ran.exitCode === 0,
      };
    };
    const started = run(["pass"]);
    if (!started.ok) throw new Error(`${relative(tree, python)} cannot start here (${started.why})`);
    const sites = [
      ...(await packageFolders(toolchain)).map(({ site }) => join(toolchain, site)),
      ...(toolBuild === null
        ? []
        : (await packageFolders(toolBuild)).map(({ site }) => join(toolBuild, site))),
    ];
    const counted = run([IMPORTS, ...sites]);
    const [, version, ok, of, ...bad] = /^IMPORTS .*$/mu.exec(counted.out)?.[0].split(" ") ?? [];
    if (of === undefined) return `its python3 starts, and the count of its modules ended (${counted.why})`;
    return `its python3 is ${String(version)} and imports ${String(ok)} of ${of} of its modules${bad.length === 0 ? "" : `, not ${bad.join(", ")}`}`;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const GUIDE_PATH = `${AGENT_DIR}${GUIDE_FILE}`;
const MIN_KEY_LEN = 4;
const GENERIC_KEY_RE =
  /^(?:files?|paths?|outputs?|results?|items?|data|values?|text|name|status|answer|answers|entries|records?|summary|report|deliverables?|notes?)$/iu;
const IMPORT_REF_RE =
  /(?:(?:^|['";\n])\s*(?:from\s+([\w]+)(?:\.|\s+import\b)|import\s+([\w.,\s]+?)(?=[;#\n'"]|$))|\s-m\s+([\w]+)\b|(?:require\s*\(|from\s+)['"][^'"\n]*(?:^|\/)([\w-]+)(?:\.[a-z]+)?['"])/gu;

function coupledFiles(harnessDir: string, answerKeys: readonly string[]): Set<string> {
  const info = readHarnessFiles(harnessDir, answerKeys, []);
  const coupled = new Set([...info.campaignRefFiles, ...info.coupledBins]);
  const candidates = info.written
    .filter(({ path }) => isBinPath(path) || isLibraryPath(path) || path === "hooks/before_submit")
    .map(({ path, text }) => {
      const stems = new Set<string>();
      for (const [, fromMod, importList, pyMod, jsMod] of text.matchAll(IMPORT_REF_RE)) {
        for (const m of [fromMod, pyMod, jsMod]) if (m !== undefined) stems.add(m);
        for (const part of (importList ?? "").split(",")) {
          const mod = part.trim().split(/[\s.]/u)[0] ?? "";
          if (mod !== "") stems.add(mod);
        }
      }
      return { path, text, stems };
    });
  let frontier = [...coupled];
  const rootDir = /^(?:lib|src|python|helpers)$/u;
  while (frontier.length > 0) {
    const [tokens, leafMods] = [new Set<string>(), new Set<string>()];
    for (const rel of frontier) {
      if (isBinPath(rel)) {
        tokens.add(rel);
        continue;
      }
      if (!isLibraryPath(rel)) continue;
      const parts = rel.replace(/\.[^/.]+$/u, "").split("/");
      const base = parts.at(-1) ?? "";
      const isDunder = base === "__init__" || base === "__main__";
      const pkg = isDunder ? parts.slice(0, -1) : parts;
      tokens.add(rel);
      if (!isDunder) tokens.add(basename(rel));
      if (pkg.length >= 2) {
        tokens.add(pkg.join("."));
        tokens.add(pkg.slice(-2).join("."));
      }
      if (isDunder && pkg.length >= 2 && !rootDir.test(pkg.at(-1) ?? "")) tokens.add(pkg.at(-1) ?? "");
      if (
        !isDunder &&
        parts.length === 2 &&
        rootDir.test(parts[0] ?? "") &&
        base.length >= MIN_KEY_LEN &&
        !GENERIC_KEY_RE.test(base)
      ) {
        leafMods.add(base);
      }
    }
    const [tokList, leafList] = [[...tokens], [...leafMods]];
    frontier = [];
    for (const { path, text, stems } of candidates) {
      if (
        !coupled.has(path) &&
        (tokList.some((m) => hasWholeToken(text, m)) || leafList.some((m) => stems.has(m)))
      ) {
        coupled.add(path);
        frontier.push(path);
      }
    }
  }
  return coupled;
}

export function stripHostOnly(
  harnessDir: string,
  answerKeys: readonly string[] = [],
): { readonly removed: readonly string[]; readonly guideStripped: boolean } {
  const removed: string[] = [];
  let guideStripped = false;
  const guideFile = join(harnessDir, GUIDE_PATH);
  if (existsSync(guideFile)) {
    const guide = readFileSync(guideFile, "utf8");
    const kept = portableGuide(guide);
    if (kept.length < guide.length) {
      guideStripped = true;
      writeFileSync(guideFile, kept.trim() === "" ? "" : `${kept.trimEnd()}\n`);
    }
  }
  const tree = join(harnessDir, TOOL_TREE_DIR);
  if (!existsSync(tree)) return { removed, guideStripped };
  const root = realpathSync(tree);
  const campaignFiles = coupledFiles(harnessDir, answerKeys);
  const hostDir = join(root, TOOL_HOST_DIR);
  if (existsSync(hostDir)) {
    const entries = readdirSync(hostDir, { withFileTypes: true });
    removed.push(
      ...(entries.length === 0 ? [TOOL_HOST_DIR] : entries.map((e) => `${TOOL_HOST_DIR}/${e.name}`)),
    );
    rmSync(hostDir, { recursive: true });
  }
  for (const rel of [...campaignFiles].toSorted()) {
    if ((isLibraryPath(rel) || rel === "hooks/before_submit") && existsSync(join(root, rel))) {
      rmSync(join(root, rel));
      removed.push(rel);
    }
  }
  for (const dir of toolTreeSearchDirs(root)) {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, e.name);
      const rel = relative(root, full);
      const isCoupled = e.isSymbolicLink()
        ? !existsSync(full) || campaignFiles.has(relative(root, realpathSync(full)))
        : e.isFile() && campaignFiles.has(rel);
      if (isCoupled) {
        rmSync(full);
        removed.push(rel);
      }
    }
  }
  const spec = asRecord(toolSpec(harnessDir));
  if (Array.isArray(spec?.tools) && spec.tools.length > 0) {
    const removedSet = new Set(removed);
    const tools = spec.tools.filter((row) => {
      const name = asRecord(row)?.name;
      return !(isString(name) && removedSet.has(`bin/${name}`));
    });
    if (tools.length !== spec.tools.length) {
      writeFileSync(join(harnessDir, TOOLS_SPEC_FILE), capturedJsonStringify({ ...spec, tools }));
    }
  }
  return { removed: removed.toSorted(), guideStripped };
}
