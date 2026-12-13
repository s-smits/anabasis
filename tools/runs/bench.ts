import { epochsOf, starterAction } from "#src/campaign/climb.ts";
import { namesOf } from "#src/campaign/names.ts";
import { openingOf } from "#src/campaign/opening.ts";
import { pendingAfterReport } from "#src/campaign/signal.ts";
import { draftOf } from "#src/examiner/draft.ts";
import { formatKeys, PROGRAMS_OF } from "#src/harness/files.ts";
import { UNAME_PLACES } from "#src/harness/place.ts";
import type { LogEvent } from "#src/kernel/log.ts";
import { latestBuilt, promoted } from "#src/kernel/reports.ts";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { homedir } from "#src/meta/os.ts";
import { dirname, join, relative, resolve } from "#src/meta/path.ts";
import { containsPath } from "#src/meta/path-containment.ts";
import { isSafePathSegment } from "#src/meta/path-segment.ts";
import { capturedExecPath, capturedSpawn, parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { hashJsonValue } from "#src/meta/stable-json.ts";
import { runTextOrThrow } from "#src/meta/subprocess.ts";
import { pinnedPythonDir } from "#src/sandbox/policy.ts";
import {
  BARE_HARNESS_DIGEST,
  benchMinPromo,
  contractFilterFor,
  DEFAULT_PAIR_CAP_USD,
  expectedBenchCondition,
  JOBBENCH_CANONICAL_MAX,
  readJudgedStore,
  requiredBenchTasks,
  validateArmName,
} from "./bench-store.ts";
import { PROVISION_REBUILT_SCRIPT } from "./bench-provision.ts";
import { completedBenchPairs, parseProbeOutput, PROBE_SCRIPT } from "./bench-table.ts";
import { benchesOf, hostNamed, quoted, shellOn, shellPath, treeBun } from "./host-config.ts";
import type { Bench, Host } from "./host-config.ts";
import type { Env } from "./logins.ts";
import { effectiveEndedOf, GOES_ON } from "./receipt.ts";
import {
  HERE,
  logEvents,
  Misused,
  namedIn,
  openComparisons,
  packOf,
  readControllers,
  readNamed,
  recordsHere,
  runs,
} from "./registry.ts";
import type { Run } from "./registry.ts";
import { retainedPromotedDigests } from "./summary.ts";

export {
  BARE_HARNESS_DIGEST,
  benchMinPromo,
  CANONICAL_HARNESS_DIGEST,
  conditionOf,
  criteriaOfDetails,
  formatCriteria,
  hasOneBefore,
  incompleteBlindConfirmSides,
  isCut,
  isNativeRuntime,
  isScoredBenchOutcome,
  JOBBENCH_CANONICAL_MAX,
  JOBBENCH_TASKS,
  pairedArmsOf,
  readConditionLockSnapshot,
  readJudgedStore,
  readJudgedStoreSnapshot,
  registeredBlindConfirmSides,
  requiredBenchTasks,
  solverTierOf,
  uniformRuntime,
  withheldConfirmationFor,
} from "./bench-store.ts";
export { completedBenchPairs, parseProbeOutput } from "./bench-table.ts";
export type { BenchRecord, PairedBenchArm, SolverTier } from "./bench-store.ts";

interface Step {
  readonly says: string;
  readonly command: readonly string[];
  readonly cleanup?: readonly string[] | undefined;
}

export interface Plan {
  readonly run: string;
  readonly exportSource?: string;
  readonly label: string;
  readonly harness: string;
  readonly login: string;
  readonly holder: Host | undefined;
  readonly tree: string;
  readonly bun: string;
  readonly bench: string;
  readonly runner: Host | undefined;
  readonly store: string;
  readonly sitting: string;
  readonly place: string;
  readonly python: string;
  readonly held: string | null;
  readonly wait: boolean;
  readonly baseline: "base" | "starter";
  readonly judged: string;
  readonly solveFlags?: string;
  readonly maxUsd?: number;
  readonly answerKeysHash?: string;
}

const PINNED_PYTHON_VERSIONS_REL = relative(homedir(), join(pinnedPythonDir(homedir()), "..", "versions"));

const SUMS = "$(command -v sha256sum || echo shasum -a 256)";
const SCORE = join(import.meta.dir, "..", "..", "studies", "harness2", "score.ts");

export function benchEligibilityOf(events: readonly LogEvent[], minPromo: number) {
  const retained = retainedPromotedDigests(events);
  const ending = effectiveEndedOf(events)?.ending ?? null;
  const terminalEnding = ending !== null && ending !== GOES_ON ? ending : null;
  const lastEpoch = epochsOf(events).at(-1);
  const open = openComparisons(events).length > 0 ? ["an open comparison"] : [];
  const pending =
    terminalEnding === null
      ? [...pendingAfterReport(events), ...open]
      : [
          ...(starterAction(lastEpoch) === "revert" ? ["the revert of an unconfirmed promotion"] : []),
          ...open,
        ];
  const harness = retained.at(-1) ?? null;
  return {
    retained,
    pending,
    eligible: harness !== null && retained.length >= minPromo && pending.length === 0,
    harness,
    confirmed: lastEpoch?.confirmed === true,
    terminalEnding,
  };
}

export function resolveHarnessSelector(
  events: readonly LogEvent[],
  raw: string,
  { strict = false }: { readonly strict?: boolean } = {},
): string {
  const ablation = raw.startsWith(PROGRAMS_OF);
  const inner = ablation ? raw.slice(PROGRAMS_OF.length) : raw;
  const wrap = (digest: string) => (ablation ? `${PROGRAMS_OF}${digest}` : digest);
  if (/^[0-9a-f]{64}$/iu.test(inner)) return wrap(inner);
  if (!ablation && inner === "starter") return BARE_HARNESS_DIGEST;
  if (inner === "promoted") {
    const target = promoted(events);
    if (target !== null) return wrap(target);
  }
  if (inner === "latest") {
    const target = latestBuilt(events);
    if (target !== null) return wrap(target);
  }
  const named = namesOf(events);
  const byLetter = [...named].flatMap(([digest, letter]) => (letter === inner ? [digest] : []));
  if (byLetter.length === 1 && byLetter[0] !== undefined) return wrap(byLetter[0]);
  if (/^[0-9a-f]{7,63}$/iu.test(inner)) {
    const byPrefix = [...named.keys()].filter((digest) => digest.startsWith(inner));
    if (byPrefix.length === 1 && byPrefix[0] !== undefined) return wrap(byPrefix[0]);
  }
  if (strict) {
    throw new Error(`--harness ${raw}: unresolved or ambiguous harness selector in this campaign`);
  }
  return raw;
}

async function scoreDone(values: {
  readonly bench?: string | undefined;
  readonly store?: string | undefined;
}): Promise<void> {
  const allBenches = benchesOf();
  const named = allBenches.filter((each) => values.bench === undefined || each.name === values.bench);
  if (values.bench !== undefined && named.length === 0) throw new Misused(`no benchmark ${values.bench}`);
  const storeArg = values.store;
  const inferredBench =
    values.bench ??
    (storeArg === undefined
      ? undefined
      : (allBenches.find((each) => resolve(recordsHere(each)) === resolve(storeArg))?.name ??
        (readJudgedStore(storeArg).some((rec) => JOBBENCH_CANONICAL_MAX.has(rec.task))
          ? "jobbench"
          : undefined)));
  const targets =
    values.store === undefined
      ? named.map((one) => ({
          store: recordsHere(one),
          benchName: one.name,
          required: requiredBenchTasks(one.name),
        }))
      : [
          {
            store: values.store,
            benchName: inferredBench,
            required: inferredBench === undefined ? undefined : requiredBenchTasks(inferredBench),
          },
        ];
  for (const { store, benchName, required } of targets) {
    const filter = contractFilterFor(benchName, { requiredTasks: required });
    for (const { label, baseline } of completedBenchPairs(store, required, filter)) {
      const table = await runTextOrThrow([
        capturedExecPath,
        SCORE,
        "table",
        "--out",
        store,
        ...(required === undefined ? [] : ["--tasks", required.join(",")]),
        "--name",
        `${label},${baseline}`,
      ]);
      const scoredDir = join(store, "scored");
      const dirStat = lstatSync(scoredDir, { throwIfNoEntry: false });
      if (dirStat !== undefined && (dirStat.isSymbolicLink() || !dirStat.isDirectory())) {
        throw new Error(`${scoredDir}: refusing to write scored table through symlink or non-directory`);
      }
      mkdirSync(scoredDir, { recursive: true });
      if (!containsPath(realpathSync(scoredDir), realpathSync(store))) {
        throw new Error(`${scoredDir}: scored directory escapes benchmark store`);
      }
      const file = join(scoredDir, `${label}.txt`);
      const fileStat = lstatSync(file, { throwIfNoEntry: false });
      if (fileStat !== undefined && (fileStat.isSymbolicLink() || !fileStat.isFile())) {
        throw new Error(`${file}: refusing to overwrite symlinked or non-regular scored table`);
      }
      const part = `${file}.part-${String(runtimeProcess.pid)}-${String(Date.now())}`;
      writeFileSync(part, table, { flag: "wx" });
      renameSync(part, file);
      const arms = table
        .split("\n")
        .filter((line) => / score \d+\/\d+/u.test(line))
        .map((line) => line.trim());
      console.log(`outside read ${label} scored, both arms judged: ${arms.join("; ")}; table in ${file}`);
    }
  }
}

function benchesFor(run: string, env: Env, named?: string): Bench[] {
  const pack = packOf(run);
  return benchesOf(env).filter(({ name, packs }) =>
    named === undefined ? packs.some((one) => pack === one || pack.startsWith(`${one}-`)) : name === named,
  );
}

export function settingsOf(
  run: string,
  env: Env,
  named?: string,
): Pick<Plan, "bench" | "runner" | "store" | "sitting"> {
  const benches = benchesFor(run, env, named);
  const [only] = benches;
  if (benches.length > 1) {
    throw new Error(`${run}: ${benches.map(({ name }) => name).join(", ")} read it; name one with --bench`);
  }
  if (only === undefined) {
    const which = named === undefined ? `reads pack ${packOf(run)}` : `is named ${named}`;
    throw new Error(`${run}: no benchmark ${which} (EVAL_RUNNER, .env.runs.example)`);
  }
  return {
    bench: only.name,
    runner: only.host,
    store: shellPath(only.store),
    sitting: shellPath(only.sitting),
  };
}

const sealed = (from: string, label: string) =>
  `cd ${from} && find ${quoted(label)} ${quoted(`${label}.build.json`)} -type f ! -name .DS_Store -exec ${SUMS} {} + > ${quoted(`${label}.sha256`)} && COPYFILE_DISABLE=1 tar -czf - --no-xattrs --exclude .DS_Store ${quoted(label)} ${quoted(`${label}.build.json`)} ${quoted(`${label}.sha256`)}`;

const OPENED_LOCK_PY = [
  "import fcntl, os, stat, sys, tempfile",
  "store, label, tag, script = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]",
  "if not os.path.isdir(store) or os.path.islink(store):",
  '  sys.exit("store root is missing or symlinked")',
  "real_store = os.path.realpath(store)",
  'trees = os.path.join(store, "trees")',
  "if os.path.lexists(trees):",
  "  if os.path.islink(trees) or not os.path.isdir(trees):",
  '    sys.exit("store/trees is symlinked or not a directory")',
  "else:",
  "  os.mkdir(trees)",
  "if os.path.islink(trees) or not os.path.realpath(trees).startswith(real_store + os.sep):",
  '  sys.exit("store/trees escapes store root")',
  'lock_path = os.path.join(trees, f".lock-{label}")',
  "flags = os.O_CREAT | os.O_RDWR | getattr(os, 'O_NOFOLLOW', 0)",
  "fd = os.open(lock_path, flags, 0o600)",
  "if not stat.S_ISREG(os.fstat(fd).st_mode):",
  '  sys.exit("export lock is not a regular file")',
  "try:",
  "  fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)",
  "except BlockingIOError:",
  '  sys.stderr.write(f"export lock held for {label}\\n")',
  "  sys.exit(1)",
  "dst_tree = os.path.join(trees, label)",
  'dst_build = os.path.join(trees, f"{label}.build.json")',
  "if not os.path.lexists(dst_tree) and os.path.lexists(dst_build) and not os.path.islink(dst_build) and os.path.isfile(dst_build):",
  "  os.unlink(dst_build)",
  "if os.path.lexists(dst_tree) or os.path.lexists(dst_build):",
  '  sys.exit(f"export destination already exists for {label}")',
  'part = tempfile.mkdtemp(prefix=f".part-{label}-{tag}-", dir=trees)',
  "os.set_inheritable(fd, True)",
  'os.execvp("/bin/sh", ["/bin/sh", "-c", script, "opened", trees, dst_tree, part, label])',
].join("\n");

const OPENED_EXTRACT_SH = `trees=$1; tree=$2; part=$3; label=$4; trap 'rm -rf -- "$part"' EXIT; test ! -L "$tree" && test ! -e "$tree" && test ! -L "$trees/$label.build.json" && test ! -e "$trees/$label.build.json" && tar -xzpf - -C "$part" && (cd -- "$part" && ${SUMS} -c --quiet "$label.sha256") && test ! -L "$part/$label" && test -d "$part/$label" && test ! -L "$part/$label.build.json" && test -f "$part/$label.build.json" && python3 -c 'import os,sys; root=os.path.realpath(os.path.join(sys.argv[1],sys.argv[2])); bad=[os.path.join(c,n) for c,ds,fs in os.walk(root,followlinks=False) for n in ds+fs if os.path.islink(os.path.join(c,n)) and (os.readlink(os.path.join(c,n)).startswith("/") or (lambda rp: rp!=root and not rp.startswith(root+os.sep))(os.path.realpath(os.path.join(c,n))))]; sys.exit("escaping links: "+", ".join(bad)) if bad else None' "$part" "$label" && rm -- "$part/$label.sha256" && mv -- "$part/$label" "$tree" && mv -- "$part/$label.build.json" "$trees/" && rmdir -- "$part"`;

const ROLL_LAUNCH_PY = [
  "import os, stat, subprocess, sys, time",
  "store, log_name, cmd = sys.argv[1], sys.argv[2], sys.argv[3]",
  "if not os.path.isdir(store) or os.path.islink(store):",
  '  sys.exit("store root is missing or symlinked")',
  "real_store = os.path.realpath(store)",
  "log_path = os.path.join(store, log_name)",
  "flags = os.O_WRONLY | os.O_CREAT | os.O_APPEND | getattr(os, 'O_NOFOLLOW', 0)",
  "fd = os.open(log_path, flags, 0o600)",
  "if not stat.S_ISREG(os.fstat(fd).st_mode) or not os.path.realpath(log_path).startswith(real_store + os.sep):",
  "  os.close(fd)",
  '  sys.exit("rollout log is symlinked or escapes store")',
  'proc = subprocess.Popen(["/bin/sh", "-c", cmd], stdin=subprocess.DEVNULL, stdout=fd, stderr=fd, start_new_session=True)',
  "os.close(fd)",
  "time.sleep(1)",
  "rc = proc.poll()",
  "if rc is not None and rc != 0:",
  "  sys.exit(rc)",
  "print(proc.pid)",
].join("\n");

function opened(store: string, label: string, tag: string): string {
  return `python3 -c ${quoted(OPENED_LOCK_PY)} ${store} ${quoted(label)} ${quoted(tag)} ${quoted(OPENED_EXTRACT_SH)}`;
}

export function stepsOf(plan: Plan): Step[] {
  const { run, label, login, holder, runner, sitting, baseline } = plan;
  const exportSource = plan.exportSource ?? run;
  const baselineLabel = `${baseline}-${label}`;
  const tag = `${String(runtimeProcess.pid)}-${crypto.randomUUID().slice(0, 8)}`;
  const stage = `"\${TMPDIR:-/tmp}"/${quoted(`ana-outside-read-${label}-${tag}`)}`;
  const on = (says: string, script: string): Step => ({ says, command: shellOn(runner, script) });
  const piped = (host: Host | undefined, script: string) => shellOn(host, script).map(quoted).join(" ");
  const solveFlags = plan.solveFlags ?? "";
  const capFlags = ` --max-usd ${quoted(String(plan.maxUsd ?? DEFAULT_PAIR_CAP_USD))}`;
  const keyHashFlags =
    plan.answerKeysHash === undefined ? "" : ` --answer-keys-hash ${quoted(plan.answerKeysHash)}`;
  const reference = `${sitting} run ${quoted(login)} ${quoted(label)} --arm ${quoted(`pi:${run}`)} --harness ${quoted(plan.harness)}${solveFlags}${plan.judged}${capFlags}${keyHashFlags} --peer ${quoted(baselineLabel)}`;
  const bare = `${sitting} run ${quoted(login)} ${quoted(baselineLabel)} --arm ${quoted(`pi:${baseline}`)}${solveFlags}${plan.judged}${capFlags} --peer ${quoted(label)}`;
  const provisionRebuilt = `python3 -c ${quoted(PROVISION_REBUILT_SCRIPT)} ${plan.store}/${quoted(`trees/${label}/export.json`)} ${quoted(plan.python)} ${quoted(plan.place)} ${quoted(PINNED_PYTHON_VERSIONS_REL)} ${quoted(plan.harness)}`;
  const idle = `out=$(${sitting} status) && [ "$(printf '%s\\n' "$out" | head -n 1)" = idle ]`;
  const waitIdle = `while out=$(${sitting} status) || exit $?; [ "$(printf '%s\\n' "$out" | head -n 1)" != idle ]; do sleep 300; done`;
  const logName = `rolled-${label}.log`;
  const rolled = `${plan.store}/${quoted(logName)}`;
  const clearStageCmd = shellOn(holder, `rm -rf -- ${stage}`);
  const exported: Step[] = [
    {
      says: `export ${label} for ${plan.place} on ${holder?.name ?? "this machine"}`,
      command: shellOn(
        holder,
        `mkdir -- ${stage} || exit 1; (cd ${shellPath(plan.tree)} && ${plan.bun} studies/harness2/score.ts tree --arm ${quoted(`pi:${exportSource}`)} --harness ${quoted(plan.harness)} --name ${quoted(label)} --out ${stage} --for ${quoted(plan.place)} --python ${quoted(plan.python)}) || { rc=$?; rm -rf -- ${stage}; exit "$rc"; }`,
      ),
      cleanup: clearStageCmd,
    },
    {
      says: `carry ${label} into the store on ${runner?.name ?? "this machine"}`,
      command: [
        "bash",
        "-c",
        `set -o pipefail; ${piped(holder, sealed(`${stage}/trees`, label))} | ${piped(runner, opened(plan.store, label, tag))}`,
      ],
      cleanup: clearStageCmd,
    },
    { says: "clear the export's stage", command: clearStageCmd },
  ];
  return [
    plan.wait
      ? on("wait until the benchmark's machine is idle", waitIdle)
      : on(
          "the benchmark's machine is idle",
          `${idle} || { echo 'an arm holds the machine: the read waits for it'; exit 1; }`,
        ),
    ...(plan.held === null ? exported : []),
    on(`dry run of ${label}`, `${provisionRebuilt} && ${reference} --dry-run`),
    on(`dry run of ${baselineLabel}`, `${bare} --dry-run`),
    on(
      `roll ${label}, then ${baselineLabel}, on login ${login}`,
      `pid=$(python3 -c ${quoted(ROLL_LAUNCH_PY)} ${plan.store} ${quoted(logName)} ${quoted(`${reference} --yes && ${bare} --yes`)}) || exit $?; printf 'rolling in process %s, which writes %s; the sitting'\\''s status names the arm\\n' "$pid" ${rolled}`,
    ),
  ];
}

export const probed = ({ sitting, store }: Pick<Plan, "sitting" | "store">): string =>
  `uname -sm && ${sitting} python || exit; python3 -c ${quoted(PROBE_SCRIPT)} ${store}`;

export async function walk(
  steps: readonly Step[],
  spawn: (command: readonly string[]) => Promise<number>,
): Promise<void> {
  let pendingCleanup: readonly string[] | null = null;
  try {
    for (const [at, { says, command, cleanup }] of steps.entries()) {
      console.log(`── ${says}`);
      if (
        cleanup === undefined &&
        pendingCleanup !== null &&
        command.join("\0") === pendingCleanup.join("\0")
      ) {
        pendingCleanup = null;
      }
      const code = await spawn(command);
      if (code !== 0) {
        throw new Error(
          `${says}: exit ${String(code)}; none of the ${String(steps.length - at - 1)} steps after it ran`,
        );
      }
      if (cleanup !== undefined) pendingCleanup = cleanup;
    }
    pendingCleanup = null;
  } finally {
    if (pendingCleanup !== null) {
      await spawn(pendingCleanup).catch(() => 0);
    }
  }
}

const isFullHarness = (harness: string): boolean =>
  harness.length === (harness.startsWith(PROGRAMS_OF) ? PROGRAMS_OF.length + 64 : 64);

const shortOf = (harness: string): string =>
  harness.startsWith(PROGRAMS_OF)
    ? `${PROGRAMS_OF}${harness.slice(PROGRAMS_OF.length, PROGRAMS_OF.length + 8)}`
    : harness.slice(0, 8);

export function heldAs(
  store: ReadonlyMap<string, string>,
  harness: string,
  label: string,
  {
    as,
    modes,
    programsOf,
    completed,
    blindSides,
    blindStoreCorrupt,
  }: {
    readonly as?: string | undefined;
    readonly modes?: ReadonlyMap<string, "claude" | "pi"> | undefined;
    readonly programsOf?: ReadonlyMap<string, string> | undefined;
    readonly completed?: ReadonlySet<string> | undefined;
    readonly blindSides?: ReadonlySet<string> | undefined;
    readonly blindStoreCorrupt?: boolean | undefined;
  } = {},
): { again: string[]; held: string | null; legacy: string[] } {
  if (blindStoreCorrupt === true) {
    throw new Error("corrupt comparison registration in remote store; refusing to disclose or plan exports");
  }
  const labelLower = label.toLowerCase();
  if (blindSides !== undefined && [...blindSides].some((side) => side.toLowerCase() === labelLower)) {
    throw new Error(`${label}: that label belongs to a blinded confirmation; name another`);
  }
  const held = store.get(label) ?? null;
  const identity = (one: string, digest: string): string => {
    const of = programsOf?.get(one);
    return of === undefined ? digest : `${PROGRAMS_OF}${of}`;
  };
  const isPi = (one: string) => (modes?.get(one) ?? "claude") === "pi";
  if (held !== null) {
    const stored = identity(label, held);
    if (stored !== harness) {
      throw new Error(
        `${label}: the store holds that label for ${shortOf(stored)}, not ${shortOf(harness)}; name another`,
      );
    }
    if (!isPi(label)) {
      throw new Error(
        `${label}: the store holds that label as a legacy claude export; name another label for native pi`,
      );
    }
  }
  const same = as === undefined ? [...store].filter(([one, d]) => identity(one, d) === harness) : [];
  return {
    again: same
      .filter(([one]) =>
        one === label
          ? isPi(one) && completed?.has(one) === true
          : isPi(one) && (completed === undefined || completed.has(one)),
      )
      .map(([one]) => one),
    held,
    legacy: same.filter(([one]) => one !== label && !isPi(one)).map(([one]) => one),
  };
}

export function evalOf(
  args: readonly string[],
  env: Env = runtimeProcess.env,
): { passed: string[]; reads: string[][] } {
  const passed = args.filter((arg) => arg !== "--eval");
  if (passed.length === args.length) return { passed, reads: [] };
  const [run] = namedIn("pause", passed);
  if (run === undefined) throw new Misused("pause --eval names no run before a `--`, so it would read none");
  const benches = benchesFor(run, env);
  if (benches.length === 0) {
    console.log(`${run}: no benchmark reads pack ${packOf(run)}; the pause goes on alone`);
  }
  const yes = args.includes("--yes") ? ["--yes"] : [];
  return { passed, reads: benches.map(({ name }) => [run, "--bench", name, "--wait", ...yes]) };
}

export async function readEach(reads: readonly (readonly string[])[]): Promise<void> {
  for (const words of reads) {
    if (!words.includes("--yes")) {
      await bench(words);
      continue;
    }
    const child = capturedSpawn([capturedExecPath, join(import.meta.dir, "cli.ts"), "bench", ...words], {
      detached: true,
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    });
    child.unref();
    console.log(`${words.join(" ")}: goes on in process ${String(child.pid)}`);
  }
}

async function exporterOf(
  run: string,
  record: Run,
  harness: string,
  terminalEnding: string | null,
): Promise<Pick<Plan, "holder" | "tree" | "bun" | "exportSource">> {
  const here = new Set(runs().map(({ name }) => name));
  if (here.has(run)) return { holder: undefined, tree: runtimeProcess.cwd(), bun: "bun", exportSource: run };
  const target = harness.startsWith(PROGRAMS_OF) ? harness.slice(PROGRAMS_OF.length) : harness;
  const localStateExists = (path: string) => existsSync(join(dirname(path), "states", target));
  const snapshots = await import("./snapshots.ts");
  let holder: Host | undefined;
  try {
    holder = (await snapshots.holders([run], here)).get(run);
  } catch (error) {
    if ((record.archived === HERE || terminalEnding !== null) && localStateExists(record.path)) {
      return { holder: undefined, tree: runtimeProcess.cwd(), bun: "bun", exportSource: record.path };
    }
    throw error;
  }
  if (holder === undefined) {
    if (localStateExists(record.path)) {
      return { holder: undefined, tree: runtimeProcess.cwd(), bun: "bun", exportSource: record.path };
    }
    const whole = await snapshots.readAcross(run, "whole");
    if (localStateExists(whole.path)) {
      return { holder: undefined, tree: runtimeProcess.cwd(), bun: "bun", exportSource: whole.path };
    }
    throw new Error(`${run}: no worktree or archive holds checkpoint ${shortOf(harness)}`);
  }
  const [controller] = await readControllers([holder]);
  if (controller === null || controller === undefined) {
    throw new Error(`${holder.name}: no controller there to export from`);
  }
  return { holder, tree: controller.tree, bun: treeBun(controller.bun), exportSource: run };
}

async function readCampaignForBench(run: string): Promise<Run> {
  const snapshots = await import("./snapshots.ts");
  try {
    return await snapshots.readAcross(run, "record");
  } catch (error) {
    if (!String(error).includes("no longer lists the campaign")) throw error;
    const local = readNamed(run);
    const ending = effectiveEndedOf(logEvents(local.path))?.ending ?? null;
    if (ending !== null && ending !== GOES_ON && existsSync(join(dirname(local.path), "states"))) {
      return local;
    }
    throw error;
  }
}
export const defaultBenchLabel = (harness: string): string =>
  isFullHarness(harness) ? `pi-${shortOf(harness).replace(PROGRAMS_OF, "programs-")}` : "";

function parseMaxUsd(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_PAIR_CAP_USD;
  const amount = Number(raw);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Misused("--max-usd takes a positive number of dollars");
  }
  return amount;
}

async function chooseBenchLogin(
  nonClaudeSolver: boolean,
  explicitLogin: string | undefined,
  env: Env,
): Promise<string> {
  if (explicitLogin !== undefined) return explicitLogin;
  const { logins, why } = nonClaudeSolver
    ? await (async () => {
        const { allowedLogins } = await import("./logins.ts");
        return { logins: [allowedLogins(env)[0] ?? "codex"], why: "" };
      })()
    : await (async () => {
        const [{ roomFor }, { allowedLogins, asGathered, liveEverywhere }] = await Promise.all([
          import("./keep.ts"),
          import("./logins.ts"),
        ]);
        return await roomFor(allowedLogins(env), new Set(), asGathered(await liveEverywhere()));
      })();
  const [login] = logins;
  if (login === undefined) {
    throw new Error(`no login has room${why === "" ? "" : ` (${why})`}; the read stays owed`);
  }
  return login;
}

async function planOf(
  run: string,
  values: {
    as?: string;
    baseline?: string;
    bench?: string;
    harness?: string;
    "judge-effort"?: string;
    login?: string;
    "max-usd"?: string;
    wait: boolean;
  },
): Promise<Plan | null> {
  const baseline = values.baseline ?? "base";
  if (baseline !== "base" && baseline !== "starter") throw new Misused("--baseline takes base or starter");
  const maxUsd = parseMaxUsd(values["max-usd"]);
  const { env } = runtimeProcess;
  const settings = settingsOf(run, env, values.bench);
  const onlyBench = benchesFor(run, env, values.bench)[0];
  const minPromo = onlyBench === undefined ? 1 : benchMinPromo(onlyBench);
  const record = await readCampaignForBench(run);
  const events = logEvents(record.path);
  const eligibility = benchEligibilityOf(events, minPromo);
  if (values.harness === undefined) {
    if (eligibility.harness === null) {
      throw new Error(`${run} has no retained promotion: there is nothing to read outside`);
    }
    if (eligibility.pending.length > 0) {
      throw new Error(
        `${run} has unsettled promotion work (${eligibility.pending.join(", ")}): wait before reading outside`,
      );
    }
    if (eligibility.retained.length < minPromo) {
      throw new Error(
        `${run} has ${String(eligibility.retained.length)} retained promotion(s), below ${settings.bench}'s threshold of ${String(minPromo)} (pass --harness <digest> to override)`,
      );
    }
  }
  const rawHarness = values.harness ?? eligibility.harness;
  if (rawHarness === null) {
    throw new Error(`${run} has no retained promotion: there is nothing to read outside`);
  }
  const harness = resolveHarnessSelector(events, rawHarness, { strict: true });
  const solver = openingOf(events)?.solver ?? null;
  const nonClaudeSolver = solver !== null && !solver.model.startsWith("claude/");
  const solveFlags =
    solver !== null ? ` --solver ${quoted(solver.model)} --effort ${quoted(solver.effort)}` : "";
  const label = values.as ?? defaultBenchLabel(harness);
  if (!isSafePathSegment(label)) throw new Misused();
  validateArmName(label, { allowBaselinePrefix: false });
  const said = await runTextOrThrow(shellOn(settings.runner, probed(settings)));
  const [named = "", python = ""] = said.split("\n");
  const place = UNAME_PLACES.get(named);
  if (place === undefined) {
    throw new Error(`the benchmark's machine is '${named}', which no export is written for`);
  }
  const probeFilter = contractFilterFor(settings.bench, {
    baselineTier: baseline === "base" ? "bareSolver" : "baseStarter",
    expectedCampaign: run,
    expectedRuntime: expectedBenchCondition(events, values["judge-effort"]),
  });
  const parsedProbe = parseProbeOutput(said, probeFilter);
  if (parsedProbe.treesInvalid) {
    throw new Error(`${settings.store}/trees is symlinked or invalid; refusing to inspect or export`);
  }
  const { again, held, legacy } = heldAs(parsedProbe.store, harness, label, {
    as: values.as,
    modes: parsedProbe.modes,
    programsOf: parsedProbe.programsOf,
    completed: parsedProbe.completed,
    blindSides: parsedProbe.blindSides,
    blindStoreCorrupt: parsedProbe.blindStoreCorrupt,
  });
  const shortHarness = shortOf(harness);
  if (again.length > 0) {
    console.log(`${run}: ${shortHarness} is read already as ${again.join(", ")}; --as reads it again`);
    return null;
  }
  if (parsedProbe.missingBuildJson.has(label) || parsedProbe.badBuildJson.has(label)) {
    throw new Error(
      `${label}: incomplete or mismatched export in store (${label}.build.json); remove ${settings.store}/trees/${label} or use --as`,
    );
  }
  if (legacy.length > 0) {
    console.log(
      `${run}: ${shortHarness} was read before under legacy claude as ${legacy.join(", ")}; reading natively on pi-durable`,
    );
  }
  const login = await chooseBenchLogin(nonClaudeSolver, values.login, env);
  const exporter =
    held === null
      ? await exporterOf(run, record, harness, eligibility.terminalEnding)
      : { holder: undefined, tree: "", bun: "", exportSource: run };
  const answerKeys = [...new Set(formatKeys(draftOf(events)?.answerFormat))].toSorted();
  const answerKeysHash = answerKeys.length > 0 ? hashJsonValue(answerKeys) : undefined;
  return {
    run,
    label,
    harness,
    login,
    ...exporter,
    ...settings,
    place,
    python,
    held,
    wait: values.wait,
    baseline,
    judged: values["judge-effort"] === undefined ? "" : ` --judge-effort ${quoted(values["judge-effort"])}`,
    maxUsd,
    ...(solveFlags === "" ? {} : { solveFlags }),
    ...(answerKeysHash === undefined ? {} : { answerKeysHash }),
  };
}

export async function bench(args: readonly string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      as: { type: "string" },
      baseline: { type: "string" },
      bench: { type: "string" },
      host: { type: "string" },
      store: { type: "string" },
      harness: { type: "string" },
      "judge-effort": { type: "string" },
      login: { type: "string" },
      "max-usd": { type: "string" },
      wait: { type: "boolean", default: false },
      yes: { type: "boolean", default: false },
    },
  });
  const [run, ...rest] = positionals;
  if (run === undefined && values.host !== undefined) {
    const passed = args.filter((word, at) => word !== "--host" && args[at - 1] !== "--host");
    runtimeProcess.exitCode = await (await import("./snapshots.ts")).verbOn(hostNamed(values.host), [
      "bench",
      ...passed,
    ]);
    return;
  }
  if (run === undefined) return await scoreDone(values);
  if (rest.length > 0 || !isSafePathSegment(run) || values.host !== undefined || values.store !== undefined) {
    throw new Misused();
  }
  const plan = await planOf(run, values);
  if (plan === null) return;
  console.log(
    `${run} read outside on ${plan.bench} as ${plan.label} and ${plan.baseline}-${plan.label}, on login ${plan.login}, for ${plan.place} (python3 ${plan.python})${plan.held === null ? "" : `; the store holds ${plan.label} already, rolled as it stands`}`,
  );
  const steps = stepsOf(plan);
  if (!values.yes) {
    for (const { says } of steps) console.log(`  ${says}`);
    return console.log("nothing started: write the prediction file from this plan, then pass --yes");
  }
  const io = { stdin: "ignore", stdout: "inherit", stderr: "inherit" } as const;
  await walk(steps, async (command) => await capturedSpawn([...command], io).exited);
}
