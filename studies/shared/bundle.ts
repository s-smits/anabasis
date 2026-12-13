import { copyHarness, writeProgramsControl } from "#src/builder/store.ts";
import { epochsOf } from "#src/campaign/climb.ts";
import { draftOf } from "#src/examiner/draft.ts";
import { read, TRACE_KINDS } from "#src/kernel/log.ts";
import { endingOf, latestBuilt, promoted } from "#src/kernel/reports.ts";
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { AGENT_DIR, GUIDE_FILE, TOOL_TREE_DIR, TOOLS_SPEC_FILE } from "#src/meta/bundle-layout.ts";
import { treeContent } from "#src/meta/digest.ts";
import { capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { asRecord, isString, type JsonValue } from "#src/meta/json-shape.ts";
import { hashJsonValue } from "#src/meta/stable-json.ts";
import { tmpdir } from "#src/meta/os.ts";
import { basename, dirname, join, relative, resolve } from "#src/meta/path.ts";
import { containsPath } from "#src/meta/path-containment.ts";
import { capturedExecPath, runtimeProcess } from "#src/meta/process.ts";
import { decodeOutput, runSync, runTextSyncOrThrow } from "#src/meta/subprocess.ts";
import { formatKeys, PROGRAMS_OF, stripHostOnly } from "#src/harness/files.ts";
import { openHarness, readHarnessSnapshot } from "#src/harness/open.ts";
import { foreignPrograms, placeOf } from "#src/harness/place.ts";
import { writeBare, writeStarter } from "#src/harness/starter.ts";
import { solveIsolationPolicy } from "#src/sandbox/base.ts";
import {
  commandIsolationPolicy,
  isolatedArgv,
  toolTreeEnv,
  toolTreeSearchDirs,
} from "#src/sandbox/isolation.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { PROMOTED, resolveCheckpoint } from "#tools/campaign/campaign.ts";
import { BARE_HARNESS_DIGEST } from "#tools/runs/bench-store.ts";
import { logAcross } from "#tools/runs/snapshots.ts";
import { packageFolders } from "./foreign-python.ts";

export const SOLVER_FILE = "pi-solve";
export const HARNESS_DIR = "harness";
export const MOUNT_RECORD = "mount.json";
const REPO_ROOT = resolve(import.meta.dir, "..", "..");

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

const ALLOWED_HARNESS_TOP = new Set([AGENT_DIR.replace(/\/$/u, ""), TOOL_TREE_DIR]);
const ALLOWED_AGENT_FILES = new Set([GUIDE_FILE, basename(TOOLS_SPEC_FILE)]);

export function assertExactHarnessEntries(harnessDir: string): void {
  assertContainedToolchain(harnessDir);
  const root = realpathSync(harnessDir);
  for (const entry of readdirSync(harnessDir, { withFileTypes: true })) {
    if (!ALLOWED_HARNESS_TOP.has(entry.name)) {
      throw new Error(
        `${harnessDir}: unexpected entry '${entry.name}' outside registered harness snapshot (${[...ALLOWED_HARNESS_TOP].join(", ")})`,
      );
    }
    if (entry.name === AGENT_DIR.replace(/\/$/u, "")) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) {
        throw new Error(`${harnessDir}/${entry.name}: must be a real directory`);
      }
      const agentDir = join(harnessDir, entry.name);
      for (const child of readdirSync(agentDir, { withFileTypes: true })) {
        if (!ALLOWED_AGENT_FILES.has(child.name)) {
          throw new Error(
            `${agentDir}: unexpected entry '${child.name}' outside registered harness snapshot`,
          );
        }
        const full = join(agentDir, child.name);
        if (child.isSymbolicLink() || !child.isFile() || !containsPath(realpathSync(full), root)) {
          throw new Error(`${full}: must be a regular file inside ${harnessDir}`);
        }
      }
    }
  }
}

export function stageExactHarnessSnapshot(sourceHarness: string, stagedHarness: string): void {
  assertExactHarnessEntries(sourceHarness);
  mkdirSync(stagedHarness, { recursive: true });
  const agentName = AGENT_DIR.replace(/\/$/u, "");
  const srcAgent = join(sourceHarness, agentName);
  if (existsSync(srcAgent)) {
    const dstAgent = join(stagedHarness, agentName);
    mkdirSync(dstAgent, { recursive: true });
    for (const file of ALLOWED_AGENT_FILES) {
      const srcFile = join(srcAgent, file);
      if (existsSync(srcFile)) copyFileSync(srcFile, join(dstAgent, file));
    }
  }
  const srcTools = join(sourceHarness, TOOL_TREE_DIR);
  if (existsSync(srcTools)) {
    cpSync(srcTools, join(stagedHarness, TOOL_TREE_DIR), { recursive: true, verbatimSymlinks: true });
  }
  assertExactHarnessEntries(stagedHarness);
}

export function assertDisjointFromDenyRoots(
  allowedDir: string,
  denyRoots: readonly string[],
  label: string,
): void {
  const canonAllow = realpathSync(allowedDir);
  for (const root of denyRoots) {
    if (root === "" || !existsSync(root)) continue;
    const canonDeny = realpathSync(root);
    if (containsPath(canonDeny, canonAllow)) {
      throw new Error(`${label}: allowed root ${allowedDir} contains protected path ${root}`);
    }
  }
}

export function hasSymlinkInTree(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) return false;
  if (stat.isSymbolicLink()) return true;
  if (!stat.isDirectory()) return false;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) return true;
    if (entry.isDirectory() && hasSymlinkInTree(join(path, entry.name))) return true;
  }
  return false;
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

export const toolchainTreeDigest = (dir: string): string => hashJsonValue(treeContent(dir));

export const harnessExportDigest = (dir: string): string => hashJsonValue(treeContent(dir));

const TARGET = "bun-linux-x64-baseline";

const SOLVER = join(import.meta.dir, "pi-solve.ts");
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
  readonly parentGuide?: string | null;
  readonly parentSpec?: JsonValue;
}

interface Source {
  readonly campaign: string;
  readonly harness?: string;
}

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
      throw new Error(`starter installed no program, so the control for its programs is the starter itself`);
    }
    writeStarter(dir);
    return { campaign, ending, confirmed: null };
  }
  const kept = await resolveCheckpoint({ log, states: join(dirname(log), "states") }, "--harness", target);
  if (ablation) {
    const parentSnap = await readHarnessSnapshot(kept.dir);
    writeProgramsControl(dir, kept.dir, kept.digest);
    await openHarness(dir);
    return {
      campaign,
      ending,
      confirmed: null,
      programsOf: kept.digest,
      parentGuide: parentSnap.guide,
      parentSpec: parentSnap.spec,
    };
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

export async function expectedExportIdentity(source: "base" | "starter" | Source): Promise<{
  readonly campaign: string | null;
  readonly harness: string;
  readonly programsOf: string | undefined;
}> {
  if (source === "base" || source === "starter") {
    return { campaign: null, harness: BARE_HARNESS_DIGEST, programsOf: undefined };
  }
  const asked = source.harness ?? PROMOTED;
  const ablation = asked.startsWith(PROGRAMS_OF);
  const target = ablation ? asked.slice(PROGRAMS_OF.length) : asked;
  if (ablation && target.startsWith(PROGRAMS_OF)) {
    throw new Error(`${asked}: nested ${PROGRAMS_OF} is not supported`);
  }
  const log = await logAcross(source.campaign);
  const events = read(log);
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
    return { campaign, harness: BARE_HARNESS_DIGEST, programsOf: undefined };
  }
  const kept = await resolveCheckpoint({ log, states: join(dirname(log), "states") }, "--harness", target);
  return ablation
    ? { campaign, harness: "", programsOf: kept.digest }
    : { campaign, harness: kept.digest, programsOf: undefined };
}

export async function answerKeysOfSource(source: "base" | "starter" | Source): Promise<string[]> {
  if (isString(source)) return [];
  const log = await logAcross(source.campaign);
  const format = asRecord(draftOf(read(log, TRACE_KINDS))?.answerFormat);
  return format === null ? [] : [...new Set(formatKeys(format))];
}

export async function bundleArm(
  into: string,
  source: "base" | "starter" | Source,
): Promise<{ digest: string; origin: Origin }> {
  if (existsSync(into)) throw new Error(`${into} is there already; an arm's mount is made once`);
  const part = `${into}.part-${String(process.pid)}-${String(Date.now())}`;
  mkdirSync(part, { recursive: true });
  const origin = await placeHarness(join(part, HARNESS_DIR), source);
  const keptDigest = (await openHarness(join(part, HARNESS_DIR))).digest;
  const answerKeys = await answerKeysOfSource(source);
  const { removed } = stripHostOnly(join(part, HARNESS_DIR), answerKeys);
  await foreignPrograms(join(part, HARNESS_DIR, TOOL_TREE_DIR));
  stripBytecodeDirs(join(part, HARNESS_DIR));
  await openHarness(join(part, HARNESS_DIR));
  runTextSyncOrThrow([
    capturedExecPath,
    "build",
    "--compile",
    `--target=${TARGET}`,
    SOLVER,
    "--outfile",
    join(part, SOLVER_FILE),
  ]);
  const { parentGuide: _pg, parentSpec: _ps, ...originMeta } = origin;
  const record = {
    harness: keptDigest,
    ...originMeta,
    target: TARGET,
    ...keyIfDefined("stripped", removed.length > 0 ? removed : undefined),
  };
  writeFileSync(join(part, MOUNT_RECORD), `${capturedJsonStringify(record, null, 2)}\n`);
  renameSync(part, into);
  return { digest: keptDigest, origin };
}

export async function ownPython(
  tree: string,
  env: Readonly<Record<string, string>>,
  denyRoots: readonly string[] = [],
): Promise<string | null> {
  const harnessDir = join(tree, HARNESS_DIR);
  if (existsSync(harnessDir)) assertContainedToolchain(harnessDir);
  const toolchain = join(harnessDir, TOOL_TREE_DIR);
  const dirs = toolTreeSearchDirs(toolchain);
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
    const sites = (await packageFolders(toolchain)).map(({ site }) => join(toolchain, site));
    const counted = run([IMPORTS, ...sites]);
    const [, version, ok, of, ...bad] = /^IMPORTS .*$/mu.exec(counted.out)?.[0].split(" ") ?? [];
    if (of === undefined) return `its python3 starts, and the count of its modules ended (${counted.why})`;
    return `its python3 is ${String(version)} and imports ${String(ok)} of ${of} of its modules${bad.length === 0 ? "" : `, not ${bad.join(", ")}`}`;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
