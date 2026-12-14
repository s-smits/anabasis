import { namesOf } from "#src/campaign/names.ts";
import { openingOf } from "#src/campaign/opening.ts";
import { PROGRAMS_OF } from "#src/harness/files.ts";
import { UNAME_PLACES } from "#src/harness/place.ts";
import type { LogEvent } from "#src/kernel/log.ts";
import { effectiveEndedOf, latestBuilt, promoted } from "#src/kernel/reports.ts";
import { existsSync, mkdirSync, replaceFile } from "#src/meta/filesystem.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { asRecord, isString } from "#src/meta/json-shape.ts";
import { dirname, join } from "#src/meta/path.ts";
import { assertContainedNoSymlink } from "#src/meta/path-containment.ts";
import { isSafePathSegment } from "#src/meta/path-segment.ts";
import { capturedExecPath, capturedSpawn, parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { runTextOrThrow } from "#src/meta/subprocess.ts";
import {
  benchEligibilityOf,
  benchMinPromo,
  completedBenchPairs,
  DEFAULT_PAIR_CAP_USD,
  type ProbeResult,
  requiredBenchTasks,
  validateArmName,
} from "./bench-store.ts";
import { benchesOf, hostNamed, quoted, shellOn, shellPath, treeBun } from "./host-config.ts";
import type { Bench, Host } from "./host-config.ts";
import type { Env } from "./logins.ts";
import {
  HERE,
  logEvents,
  Misused,
  namedIn,
  packOf,
  readControllers,
  readNamed,
  recordsHere,
  type Run,
  runs,
} from "./registry.ts";

export {
  BARE_HARNESS_DIGEST,
  benchEligibilityOf,
  benchMinPromo,
  type BenchRecord,
  completedBenchPairs,
  conditionOf,
  contractFilterFor,
  criteriaFromRubrics,
  criteriaOfDetails,
  DEFAULT_PAIR_CAP_USD,
  expectedBenchCondition,
  formatCriteria,
  hasOneBefore,
  isCut,
  isNativeRuntime,
  isScoredBenchOutcome,
  isTerminalSolverOutcome,
  JOBBENCH_CANONICAL,
  JOBBENCH_CANONICAL_MAX,
  JOBBENCH_FAIR_TASKS,
  JOBBENCH_FIRST_TASK,
  JOBBENCH_OUTSIDE_PAIR,
  JOBBENCH_TASKS,
  JUDGE_DETAILS_FILE,
  NATIVE_RUNTIME,
  type PairedBenchArm,
  pairedArmsOf,
  probeStore,
  readJudgedStore,
  readJudgedStoreSnapshot,
  requiredBenchTasks,
  selectQualifiedPair,
  type SolverTier,
  solverTierOf,
  uniformRuntime,
  validateArmName,
  validateTaskId,
} from "./bench-store.ts";

interface Step {
  readonly says: string;
  readonly command: readonly string[];
  readonly cleanup?: readonly string[] | undefined;
}

export interface Plan {
  readonly run: string;
  readonly exportSource?: string | undefined;
  readonly label: string;
  readonly harness: string;
  readonly login: string;
  readonly holder: Host | undefined;
  readonly tree: string;
  readonly bun: string;
  readonly bench: string;
  readonly runner: Host | undefined;
  readonly runnerTree?: string | undefined;
  readonly runnerBun?: string | undefined;
  readonly store: string;
  readonly sitting: string;
  readonly place: string;
  readonly python: string;
  readonly held: string | null;
  readonly wait: boolean;
  readonly baseline: "base" | "starter";
  readonly judged: string;
  readonly maxUsd?: number | undefined;
  readonly tasks?: readonly string[] | undefined;
  readonly solveFlags?: string | undefined;
}

const SUMS = "$(command -v sha256sum || echo shasum -a 256)";
const SCORE = join(import.meta.dir, "..", "..", "studies", "harness2", "score.ts");

async function scoreDone(values: {
  readonly bench?: string | undefined;
  readonly store?: string | undefined;
}): Promise<void> {
  const named = benchesOf().filter((each) => values.bench === undefined || each.name === values.bench);
  if (values.bench !== undefined && named.length === 0) throw new Misused(`no benchmark ${values.bench}`);
  const targets =
    values.store === undefined
      ? named.map((each) => ({ store: recordsHere(each), benchName: each.name }))
      : [{ store: values.store, benchName: values.bench }];
  for (const { store, benchName } of targets) {
    for (const { label, baseline } of completedBenchPairs(store, benchName)) {
      const tasks = benchName === undefined ? undefined : requiredBenchTasks(benchName);
      const table = await runTextOrThrow([
        capturedExecPath,
        SCORE,
        "table",
        "--out",
        store,
        "--name",
        `${label},${baseline}`,
        ...(tasks === undefined ? [] : ["--tasks", tasks.join(",")]),
      ]);
      const scoredDir = assertContainedNoSymlink(store, join(store, "scored"));
      mkdirSync(scoredDir, { recursive: true });
      const file = assertContainedNoSymlink(scoredDir, join(scoredDir, `${label}.txt`));
      replaceFile(file, table);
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
): Pick<Plan, "bench" | "runner" | "store" | "sitting" | "tasks"> {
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
    tasks: requiredBenchTasks(only.name),
  };
}

function runnerExec(
  runner: Host | undefined,
  tree?: string,
  bun?: string,
): { readonly tree: string; readonly bun: string } {
  if (tree !== undefined && bun !== undefined) return { tree: shellPath(tree), bun };
  if (runner === undefined) return { tree: shellPath(runtimeProcess.cwd()), bun: quoted(capturedExecPath) };
  return { tree: shellPath(runner.tree), bun: treeBun(runner.bun) };
}

const sealed = (from: string, label: string) =>
  `cd ${from} && find ${quoted(label)} ${quoted(`${label}.build.json`)} -type f ! -name .DS_Store -exec ${SUMS} {} + > ${quoted(`${label}.sha256`)} && COPYFILE_DISABLE=1 tar -czf - --no-xattrs --exclude .DS_Store ${quoted(label)} ${quoted(`${label}.build.json`)} ${quoted(`${label}.sha256`)}`;

function opened(trees: string, label: string, tag: string): string {
  const [tree, part] = [`${trees}/${quoted(label)}`, `${trees}/${quoted(`.part-${label}-${tag}`)}`];
  return `test ! -L ${tree} && test ! -e ${tree} && test ! -L ${trees}/${quoted(`${label}.build.json`)} && test ! -e ${trees}/${quoted(`${label}.build.json`)} && mkdir -p ${trees} && rm -rf -- ${part} && mkdir -- ${part} && (trap 'rm -rf -- ${part}' EXIT; tar -xzpf - -C ${part} && (cd ${part} && ${SUMS} -c --quiet ${quoted(`${label}.sha256`)}) && links=$(find ${part} -type l -lname '/*') && { test -z "$links" || { echo "links to absolute paths: $links" >&2; false; }; } && rm -- ${part}/${quoted(`${label}.sha256`)} && mv -- ${part}/${quoted(label)} ${tree} && mv -- ${part}/${quoted(`${label}.build.json`)} ${trees}/ && rmdir -- ${part})`;
}

export function stepsOf(plan: Plan): Step[] {
  const { run, label, login, holder, runner, sitting, baseline } = plan;
  const exportSource = plan.exportSource ?? run;
  const baselineLabel = `${baseline}-${label}`;
  const tag = `${String(runtimeProcess.pid)}-${crypto.randomUUID().slice(0, 8)}`;
  const stage = `"\${TMPDIR:-/tmp}"/${quoted(`ana-outside-read-${label}-${tag}`)}`;
  const on = (says: string, script: string): Step => ({ says, command: shellOn(runner, script) });
  const piped = (host: Host | undefined, script: string) => shellOn(host, script).map(quoted).join(" ");
  const exec = runnerExec(runner, plan.runnerTree, plan.runnerBun);
  const solveFlags = plan.solveFlags ?? "";
  const capFlags = ` --max-usd ${quoted(String(plan.maxUsd ?? DEFAULT_PAIR_CAP_USD))}`;
  const taskEnv =
    plan.tasks === undefined || plan.tasks.length === 0 ? "" : `ANA_TASKS=${quoted(plan.tasks.join(","))} `;
  const reference = `${taskEnv}${sitting} run ${quoted(login)} ${quoted(label)} --arm ${quoted(`pi:${run}`)} --harness ${quoted(plan.harness)}${solveFlags}${plan.judged}${capFlags} --peer ${quoted(baselineLabel)}`;
  const bare = `${taskEnv}${sitting} run ${quoted(login)} ${quoted(baselineLabel)} --arm ${quoted(`pi:${baseline}`)}${solveFlags}${plan.judged}${capFlags} --peer ${quoted(label)}`;
  const idle = `out=$(${sitting} status) && [ "$(printf '%s\\n' "$out" | head -n 1)" = idle ]`;
  const waitIdle = `while out=$(${sitting} status) || exit $?; [ "$(printf '%s\\n' "$out" | head -n 1)" != idle ]; do sleep 300; done`;
  const rolled = `${plan.store}/${quoted(`rolled-${label}.log`)}`;
  const clearStage = shellOn(holder, `rm -rf -- ${stage}`);
  const exported: Step[] = [
    {
      says: `export ${label} for ${plan.place} on ${holder?.name ?? "this machine"}`,
      command: shellOn(
        holder,
        `mkdir -- ${stage} || exit 1; (cd ${shellPath(plan.tree)} && ${plan.bun} studies/harness2/score.ts tree --arm ${quoted(`pi:${exportSource}`)} --harness ${quoted(plan.harness)} --name ${quoted(label)} --out ${stage} --for ${quoted(plan.place)} --python ${quoted(plan.python)}) || { rc=$?; rm -rf -- ${stage}; exit "$rc"; }`,
      ),
      cleanup: clearStage,
    },
    {
      says: `carry ${label} into the store on ${runner?.name ?? "this machine"}`,
      command: [
        "bash",
        "-c",
        `set -o pipefail; ${piped(holder, sealed(`${stage}/trees`, label))} | ${piped(runner, opened(`${plan.store}/trees`, label, tag))}`,
      ],
      cleanup: clearStage,
    },
    { says: "clear the export's stage", command: clearStage },
  ];
  const verifyTree = on(
    `verify ${label} tree on ${runner?.name ?? "this machine"}`,
    `cd ${exec.tree} && ${exec.bun} studies/harness2/score.ts provision --tree ${plan.store}/trees/${quoted(label)} --for ${quoted(plan.place)} --python ${quoted(plan.python)} --harness ${quoted(plan.harness)}`,
  );
  return [
    plan.wait
      ? on("wait until the benchmark's machine is idle", waitIdle)
      : on(
          "the benchmark's machine is idle",
          `${idle} || { echo 'an arm holds the machine: the read waits for it'; exit 1; }`,
        ),
    ...(plan.held === null ? exported : []),
    verifyTree,
    on(`dry run of ${label}`, `${reference} --dry-run`),
    on(`dry run of ${baselineLabel}`, `${bare} --dry-run`),
    on(
      `roll ${label}, then ${baselineLabel}, on login ${login}`,
      `nohup sh -c ${quoted(`${reference} --yes && ${bare} --yes`)} >> ${rolled} 2>&1 < /dev/null & echo "rolling in process $!, which writes ${rolled}; the sitting's status names the arm"`,
    ),
  ];
}

export function probed({
  sitting,
  store,
  runner,
  runnerTree,
  runnerBun,
}: Pick<Plan, "sitting" | "store"> & Partial<Pick<Plan, "runner" | "runnerTree" | "runnerBun">>): string {
  const exec = runnerExec(runner, runnerTree, runnerBun);
  return `uname -sm && ${sitting} python || exit; cd ${exec.tree} && ${exec.bun} tools/runs/bench-store.ts probe ${store}`;
}

export function parseProbeOutput(raw: string): {
  readonly uname: string;
  readonly python: string;
  readonly probe: ProbeResult;
} {
  const lines = raw.trimEnd().split("\n");
  const [uname = "", python = "", ...rest] = lines;
  const payload = rest.findLast((line) => line.trim().startsWith("{"));
  if (payload === undefined)
    throw new Error(`benchmark probe returned no JSON payload: ${raw.slice(0, 200)}`);
  const parsed = asRecord(capturedJsonParse(payload));
  if (parsed === null || !asRecord(parsed.arms) || !asRecord(parsed.modes)) {
    throw new Error("benchmark probe JSON is malformed");
  }
  const strMap = (val: unknown): Record<string, string> =>
    Object.fromEntries(
      Object.entries(asRecord(val) ?? {}).flatMap(([k, v]) => (isString(v) ? [[k, v] as const] : [])),
    );
  const modeMap = (val: unknown): Record<string, "claude" | "pi"> =>
    Object.fromEntries(
      Object.entries(asRecord(val) ?? {}).map(([k, v]) => [k, v === "pi" ? "pi" : "claude"] as const),
    );
  const completedPairs = Array.isArray(parsed.completedPairs)
    ? parsed.completedPairs.flatMap((entry) => {
        const rec = asRecord(entry);
        return rec !== null && isString(rec.label) && isString(rec.baseline)
          ? [{ label: rec.label, baseline: rec.baseline }]
          : [];
      })
    : [];
  return {
    uname,
    python,
    probe: {
      arms: strMap(parsed.arms),
      modes: modeMap(parsed.modes),
      programsOf: strMap(parsed.programsOf),
      exportDigests: strMap(parsed.exportDigests),
      badExports: Array.isArray(parsed.badExports) ? parsed.badExports.filter(isString) : [],
      blindSides: strMap(parsed.blindSides),
      blindCorrupt: Array.isArray(parsed.blindCorrupt) ? parsed.blindCorrupt.filter(isString) : [],
      completedPairs,
    },
  };
}

export async function walk(
  steps: readonly Step[],
  spawn: (command: readonly string[]) => Promise<number>,
): Promise<void> {
  for (const [at, { says, command, cleanup }] of steps.entries()) {
    console.log(`── ${says}`);
    const code = await spawn(command);
    if (code !== 0) {
      if (cleanup !== undefined) await spawn(cleanup).catch(() => 1);
      throw new Error(
        `${says}: exit ${String(code)}; none of the ${String(steps.length - at - 1)} steps after it ran`,
      );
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
  }: {
    readonly as?: string | undefined;
    readonly modes?: ReadonlyMap<string, "claude" | "pi"> | undefined;
    readonly programsOf?: ReadonlyMap<string, string> | undefined;
    readonly completed?: ReadonlySet<string> | undefined;
  } = {},
): { again: string[]; held: string | null; legacy: string[] } {
  const held = store.get(label) ?? null;
  const identity = (one: string, digest: string): string => {
    const of = programsOf?.get(one);
    return of === undefined ? digest : `${PROGRAMS_OF}${of}`;
  };
  const isPi = (one: string) => (modes?.get(one) ?? "claude") === "pi";
  if (held !== null) {
    const stored = identity(label, held);
    const matches = isFullHarness(harness)
      ? stored === harness
      : stored.startsWith(PROGRAMS_OF) === harness.startsWith(PROGRAMS_OF);
    if (!matches) {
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
    if (ending !== null && existsSync(join(dirname(local.path), "states"))) {
      return local;
    }
    throw error;
  }
}

function resolveBenchHarness(events: readonly LogEvent[], raw: string): string {
  const ablation = raw.startsWith(PROGRAMS_OF);
  const target = ablation ? raw.slice(PROGRAMS_OF.length) : raw;
  const built = target === "latest" ? latestBuilt(events) : target === "promoted" ? promoted(events) : null;
  const lettered = [...namesOf(events)].flatMap(([digest, letter]) => (letter === target ? [digest] : []));
  const resolved = built ?? (lettered.length === 1 ? (lettered[0] ?? target) : target);
  return ablation ? `${PROGRAMS_OF}${resolved}` : resolved;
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
    "judge-model"?: string;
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
    if (eligibility.retained.length === 0) {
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
  const rawHarness = values.harness ?? eligibility.retained.at(-1) ?? null;
  if (rawHarness === null) {
    throw new Error(`${run} has no retained promotion: there is nothing to read outside`);
  }
  const harness = resolveBenchHarness(events, rawHarness);
  const opening = openingOf(events);
  const solver = opening?.solver ?? null;
  const nonClaudeSolver = solver !== null && !solver.model.startsWith("claude/");
  const solveFlags = [
    ...(solver !== null ? [` --solver ${quoted(solver.model)} --effort ${quoted(solver.effort)}`] : []),
    ...(opening?.externalWebSearch === true ? [" --external-web-search"] : []),
  ].join("");
  const label = values.as ?? defaultBenchLabel(harness);
  if (!isSafePathSegment(label)) throw new Misused();
  validateArmName(label, { allowBaselinePrefix: false });
  const said = await runTextOrThrow(shellOn(settings.runner, probed(settings)));
  const { uname, python, probe } = parseProbeOutput(said);
  const place = UNAME_PLACES.get(uname);
  if (place === undefined) {
    throw new Error(`the benchmark's machine is '${uname}', which no export is written for`);
  }
  if (probe.blindCorrupt.length > 0) {
    throw new Error(`benchmark store has corrupt blind metadata: ${probe.blindCorrupt.join("; ")}`);
  }
  const baselineLabel = `${baseline}-${label}`;
  for (const side of [label, baselineLabel]) {
    if (probe.blindSides[side] !== undefined) {
      throw new Error(`${side} collides with blinded confirmation ${probe.blindSides[side]}; choose --as`);
    }
    const bad = probe.badExports.find((b) => b.startsWith(`${side}:`));
    if (bad !== undefined) throw new Error(`benchmark store holds corrupt export (${bad})`);
  }
  const { again, held, legacy } = heldAs(new Map(Object.entries(probe.arms)), harness, label, {
    as: values.as,
    modes: new Map(Object.entries(probe.modes)),
    programsOf: new Map(Object.entries(probe.programsOf)),
    completed: new Set(probe.completedPairs.map(({ label: one }) => one)),
  });
  const shortHarness = shortOf(harness);
  if (again.length > 0) {
    console.log(`${run}: ${shortHarness} is read already as ${again.join(", ")}; --as reads it again`);
    return null;
  }
  if (legacy.length > 0) {
    console.log(
      `${run}: ${shortHarness} was read before under legacy claude as ${legacy.join(", ")}; reading natively on pi-durable`,
    );
  }
  const login = await chooseBenchLogin(nonClaudeSolver, values.login, env);
  const terminalEnding = effectiveEndedOf(events)?.ending ?? null;
  const exporter =
    held === null
      ? await exporterOf(run, record, harness, terminalEnding)
      : { holder: undefined, tree: "", bun: "" };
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
    maxUsd,
    judged: [
      ...(values["judge-model"] === undefined ? [] : [` --judge-model ${quoted(values["judge-model"])}`]),
      ...(values["judge-effort"] === undefined ? [] : [` --judge-effort ${quoted(values["judge-effort"])}`]),
    ].join(""),
    ...(solveFlags === "" ? {} : { solveFlags }),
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
      "judge-model": { type: "string" },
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
    `${run} read outside on ${plan.bench} as ${plan.label} and ${plan.baseline}-${plan.label}, on login ${plan.login}, for ${plan.place} (python3 ${plan.python}), cap $${String(plan.maxUsd ?? DEFAULT_PAIR_CAP_USD)}${plan.held === null ? "" : `; the store holds ${plan.label} already, rolled as it stands`}`,
  );
  const steps = stepsOf(plan);
  if (!values.yes) {
    for (const { says } of steps) console.log(`  ${says}`);
    return console.log("nothing started: write the prediction file from this plan, then pass --yes");
  }
  const io = { stdin: "ignore", stdout: "inherit", stderr: "inherit" } as const;
  await walk(steps, async (command) => await capturedSpawn([...command], io).exited);
}
