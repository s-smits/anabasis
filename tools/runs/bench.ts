import { openingOf } from "#src/campaign/opening.ts";
import { PROGRAMS_OF } from "#src/harness/files.ts";
import { UNAME_PLACES } from "#src/harness/place.ts";
import { promoted } from "#src/kernel/reports.ts";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "#src/meta/filesystem.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { asNumber, asRecord, asString, isBoolean, isNumber, isString } from "#src/meta/json-shape.ts";
import type { JsonObject } from "#src/meta/json-shape.ts";
import { basename, join } from "#src/meta/path.ts";
import { isSafePathSegment } from "#src/meta/path-segment.ts";
import { capturedExecPath, capturedSpawn, parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { runTextOrThrow } from "#src/meta/subprocess.ts";
import { benchesOf, hostNamed, quoted, shellOn, shellPath, treeBun } from "./host-config.ts";
import type { Bench, Host } from "./host-config.ts";
import type { Env } from "./logins.ts";
import { logEvents, Misused, namedIn, packOf, readControllers, recordsHere, runs } from "./registry.ts";

interface Step {
  readonly says: string;
  readonly command: readonly string[];
}

export interface Plan {
  readonly run: string;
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
}

export type SolverTier = "bareSolver" | "baseStarter" | "builtSolver";

export interface BenchRecord {
  readonly arm: string;
  readonly task: string;
  readonly label: string;
  readonly harness: string;
  readonly runtime: string;
  readonly tier: SolverTier;
  readonly points: number;
  readonly total: number;
  readonly criteriaPassed: number | null;
  readonly criteriaTotal: number | null;
  readonly rubricsPassed: number | null;
  readonly rubricsTotal: number | null;
  readonly solveUsd: number;
  readonly judgeUsd: number;
  readonly seconds: number;
  readonly cutCount: number;
  readonly cutUnknown: boolean;
  readonly cutKnown: boolean;
  readonly peekedCount: number;
  readonly peekedKnown: boolean;
  readonly delivered: boolean;
  readonly deliveredKnown: boolean;
  readonly campaign: string | null;
  readonly buildOf: string | null;
}

export interface PairedBenchArm {
  readonly arm: string;
  readonly baselineArm: string;
  readonly builtTier: SolverTier;
  readonly baselineTier: SolverTier;
  readonly harness: string;
  readonly runtime: string;
  readonly baselineRuntime: string;
  readonly sharedTasks: readonly string[];
  readonly droppedBaselineTasks: readonly string[];
  readonly built: readonly BenchRecord[];
  readonly baseline: readonly BenchRecord[];
}

const SUMS = "$(command -v sha256sum || echo shasum -a 256)";
const SCORE = join(import.meta.dir, "..", "..", "studies", "harness2", "score.ts");
const BASELINE_PREFIXES = ["base-", "starter-"] as const;
export const JUDGE_DETAILS_FILE = "claude-opus-5-5_judge.json";

const isBaselineArmName = (arm: string): boolean => BASELINE_PREFIXES.some((p) => arm.startsWith(p));
const baselineCandidates = (byArm: ReadonlyMap<string, readonly unknown[]>, label: string): string[] =>
  BASELINE_PREFIXES.map((p) => `${p}${label}`).filter((c) => byArm.has(c));

function readJsonRecord(file: string): JsonObject | null {
  try {
    return asRecord(capturedJsonParse(readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

function scoredCovers(file: string, tasks: number): boolean {
  if (!existsSync(file)) return false;
  const head = /^all (\d+)\b/u.exec(readFileSync(file, "utf8"));
  return head === null || Number(head[1]) >= tasks;
}

const sameRuntime = (root: string, arm: string, files: readonly string[], expected: string): boolean =>
  files.every((file) => {
    const raw = readJsonRecord(join(root, arm, file));
    return raw !== null && conditionOf(raw) === expected;
  });

export function completedBenchPairs(store: string): { readonly label: string; readonly baseline: string }[] {
  const byArm = judgedFilesByArm(store);
  const root = join(store, "judged");
  return [...byArm.keys()]
    .filter((arm) => !isBaselineArmName(arm))
    .flatMap((label) => {
      const ownFiles = byArm.get(label) ?? [];
      const [first] = ownFiles;
      if (first === undefined || scoredCovers(join(store, "scored", `${label}.txt`), ownFiles.length)) {
        return [];
      }
      const firstRaw = readJsonRecord(join(root, label, first));
      const runtime = firstRaw === null ? null : conditionOf(firstRaw);
      if (runtime === null || !sameRuntime(root, label, ownFiles, runtime)) return [];
      const own = new Set(ownFiles);
      const baseline = baselineCandidates(byArm, label).find((candidate) => {
        const baseFiles = byArm.get(candidate) ?? [];
        const base = new Set(baseFiles);
        return (
          own.size === base.size &&
          [...own].every((task) => base.has(task)) &&
          sameRuntime(root, candidate, baseFiles, runtime)
        );
      });
      return baseline === undefined ? [] : [{ label, baseline }];
    })
    .toSorted((a, b) => a.label.localeCompare(b.label));
}

async function scoreDone(values: {
  readonly bench?: string | undefined;
  readonly store?: string | undefined;
}): Promise<void> {
  const named = benchesOf().filter((each) => values.bench === undefined || each.name === values.bench);
  if (values.bench !== undefined && named.length === 0) throw new Misused(`no benchmark ${values.bench}`);
  for (const store of values.store === undefined ? named.map(recordsHere) : [values.store]) {
    for (const { label, baseline } of completedBenchPairs(store)) {
      const table = await runTextOrThrow([
        capturedExecPath,
        SCORE,
        "table",
        "--out",
        store,
        "--name",
        `${label},${baseline}`,
      ]);
      mkdirSync(join(store, "scored"), { recursive: true });
      const file = join(store, "scored", `${label}.txt`);
      writeFileSync(file, table);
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

function opened(trees: string, label: string): string {
  const [tree, part] = [`${trees}/${quoted(label)}`, `${trees}/${quoted(`.part-${label}`)}`];
  return `test ! -e ${tree} && mkdir -p ${trees} && rm -rf ${part} && mkdir ${part} && tar -xzf - -C ${part} && (cd ${part} && ${SUMS} -c --quiet ${quoted(`${label}.sha256`)}) && links=$(find ${part} -type l -lname '/*') && { test -z "$links" || { echo "links to absolute paths: $links" >&2; false; }; } && rm ${part}/${quoted(`${label}.sha256`)} && mv ${part}/${quoted(label)} ${tree} && mv ${part}/${quoted(`${label}.build.json`)} ${trees}/ && rmdir ${part}`;
}

export function stepsOf(plan: Plan): Step[] {
  const { run, label, login, holder, runner, sitting, baseline } = plan;
  const baselineLabel = `${baseline}-${label}`;
  const stage = `"\${TMPDIR:-/tmp}"/${quoted(`ana-outside-read-${label}`)}`;
  const on = (says: string, script: string): Step => ({ says, command: shellOn(runner, script) });
  const piped = (host: Host | undefined, script: string) => shellOn(host, script).map(quoted).join(" ");
  const solveFlags = plan.solveFlags ?? "";
  const reference = `${sitting} run ${quoted(login)} ${quoted(label)} --arm ${quoted(`pi:${run}`)} --harness ${quoted(plan.harness)}${solveFlags}${plan.judged}`;
  const bare = `${sitting} run ${quoted(login)} ${quoted(baselineLabel)} --arm ${quoted(`pi:${baseline}`)}${solveFlags}${plan.judged}`;
  const idle = `${sitting} status | head -n 1 | grep -qx idle`;
  const rolled = `${plan.store}/rolled-${label}.log`;
  const exported: Step[] = [
    {
      says: `export ${label} for ${plan.place} on ${holder?.name ?? "this machine"}`,
      command: shellOn(
        holder,
        `rm -rf ${stage} && cd ${shellPath(plan.tree)} && ${plan.bun} studies/harness2/score.ts tree --arm ${quoted(`pi:${run}`)} --harness ${quoted(plan.harness)} --name ${quoted(label)} --out ${stage} --for ${quoted(plan.place)} --python ${quoted(plan.python)}`,
      ),
    },
    {
      says: `carry ${label} into the store on ${runner?.name ?? "this machine"}`,
      command: [
        "bash",
        "-c",
        `set -o pipefail; ${piped(holder, sealed(`${stage}/trees`, label))} | ${piped(runner, opened(`${plan.store}/trees`, label))}`,
      ],
    },
    { says: "clear the export's stage", command: shellOn(holder, `rm -rf ${stage}`) },
  ];
  return [
    plan.wait
      ? on("wait until the benchmark's machine is idle", `until ${idle}; do sleep 300; done`)
      : on(
          "the benchmark's machine is idle",
          `${idle} || { echo 'an arm holds the machine: the read waits for it'; exit 1; }`,
        ),
    ...(plan.held === null ? exported : []),
    on(`dry run of ${label}`, `${reference} --dry-run`),
    on(`dry run of ${baselineLabel}`, `${bare} --dry-run`),
    on(
      `roll ${label}, then ${baselineLabel}, on login ${login}`,
      `nohup sh -c ${quoted(`${reference} --yes && ${bare} --yes`)} >> ${rolled} 2>&1 < /dev/null & echo "rolling in process $!, which writes ${rolled}; the sitting's status names the arm"`,
    ),
  ];
}

export const probed = ({ sitting, store }: Pick<Plan, "sitting" | "store">): string =>
  `uname -sm && ${sitting} python || exit; grep -EH '"(harness|mode|programsOf)"' ${store}/trees/*/export.json; true`;

export async function walk(
  steps: readonly Step[],
  spawn: (command: readonly string[]) => Promise<number>,
): Promise<void> {
  for (const [at, { says, command }] of steps.entries()) {
    console.log(`── ${says}`);
    const code = await spawn(command);
    if (code !== 0) {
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
  }: {
    readonly as?: string | undefined;
    readonly modes?: ReadonlyMap<string, "claude" | "pi"> | undefined;
    readonly programsOf?: ReadonlyMap<string, string> | undefined;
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
  const same =
    as === undefined ? [...store].filter(([one, d]) => one !== label && identity(one, d) === harness) : [];
  return {
    again: same.filter(([one]) => isPi(one)).map(([one]) => one),
    held,
    legacy: same.filter(([one]) => !isPi(one)).map(([one]) => one),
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

async function exporterOf(run: string): Promise<Pick<Plan, "holder" | "tree" | "bun">> {
  const here = new Set(runs().map(({ name }) => name));
  if (here.has(run)) return { holder: undefined, tree: runtimeProcess.cwd(), bun: "bun" };
  const holder = (await (await import("./snapshots.ts")).holders([run], here)).get(run);
  if (holder === undefined) {
    throw new Error(`${run}: no worktree here or on a host holds a campaign of that name`);
  }
  const [controller] = await readControllers([holder]);
  if (controller === null || controller === undefined) {
    throw new Error(`${holder.name}: no controller there to export from`);
  }
  return { holder, tree: controller.tree, bun: treeBun(controller.bun) };
}

export const defaultBenchLabel = (harness: string): string =>
  isFullHarness(harness) ? `pi-${shortOf(harness).replace(PROGRAMS_OF, "programs-")}` : "";

async function planOf(
  run: string,
  values: {
    as?: string;
    baseline?: string;
    bench?: string;
    harness?: string;
    "judge-effort"?: string;
    login?: string;
    wait: boolean;
  },
): Promise<Plan | null> {
  const baseline = values.baseline ?? "base";
  if (baseline !== "base" && baseline !== "starter") throw new Misused("--baseline takes base or starter");
  const { env } = runtimeProcess;
  const settings = settingsOf(run, env, values.bench);
  const events = logEvents((await (await import("./snapshots.ts")).readAcross(run, "record")).path);
  const harness = values.harness ?? promoted(events);
  if (harness === null) throw new Error(`${run} has promoted no harness: there is nothing to read outside`);
  const solver = openingOf(events)?.solver ?? null;
  const nonClaudeSolver = solver !== null && !solver.model.startsWith("claude/");
  const solveFlags = nonClaudeSolver
    ? ` --solver ${quoted(solver.model)} --effort ${quoted(solver.effort)}`
    : "";
  const label = values.as ?? defaultBenchLabel(harness);
  if (!isSafePathSegment(label)) throw new Misused();
  const said = await runTextOrThrow(shellOn(settings.runner, probed(settings)));
  const [named = "", python = ""] = said.split("\n");
  const place = UNAME_PLACES.get(named);
  if (place === undefined) {
    throw new Error(`the benchmark's machine is '${named}', which no export is written for`);
  }
  const mapOf = (key: string) =>
    new Map(
      [...said.matchAll(new RegExp(`/trees/([^/\\n]+)/export\\.json:\\s*"${key}":\\s*"([^"]*)"`, "gu"))].map(
        ([, one = "", value = ""]) => [one, value] as const,
      ),
    );
  const modes = new Map<string, "claude" | "pi">(
    [...mapOf("mode")].map(([one, mode]) => [one, mode === "pi" ? "pi" : "claude"]),
  );
  const { again, held, legacy } = heldAs(mapOf("harness"), harness, label, {
    as: values.as,
    modes,
    programsOf: mapOf("programsOf"),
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
  const { logins, why } =
    values.login === undefined
      ? nonClaudeSolver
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
          })()
      : { logins: [values.login], why: "" };
  const [login] = logins;
  if (login === undefined) {
    throw new Error(`no login has room${why === "" ? "" : ` (${why})`}; the read stays owed`);
  }
  const exporter = held === null ? await exporterOf(run) : { holder: undefined, tree: "", bun: "" };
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
      "judge-effort": { type: "string" },
      login: { type: "string" },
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

export function solverTierOf(record: Pick<BenchRecord, "arm" | "buildOf">): SolverTier {
  const origin = record.buildOf?.trim() ?? "";
  if (
    origin === "base" ||
    record.arm === "base" ||
    record.arm.startsWith("base-") ||
    record.arm.startsWith("bare-")
  ) {
    return "bareSolver";
  }
  return origin === "starter" || record.arm.startsWith("starter-") ? "baseStarter" : "builtSolver";
}

function sumPairs(
  pairs: readonly (readonly [number | null, number | null])[],
): readonly [number | null, number | null] {
  let [passed, total] = [0, 0];
  for (const [p, t] of pairs) {
    if (p === null || t === null) return [null, null];
    [passed, total] = [passed + p, total + t];
  }
  return [passed, total];
}

export function criteriaFromRubrics(rubrics: unknown): readonly [number | null, number | null] {
  if (!Array.isArray(rubrics)) return [null, null];
  return sumPairs(
    rubrics.map((entry) => {
      const r = asRecord(asRecord(entry)?.result);
      return r !== null && isNumber(r.criteria_passed) && isNumber(r.criteria_count)
        ? ([r.criteria_passed, r.criteria_count] as const)
        : ([null, null] as const);
    }),
  );
}

export function criteriaOfDetails(
  datasetDir: string,
  task: string,
  label: string,
): readonly [number | null, number | null] {
  if (label === "") return [null, null];
  const file = join(datasetDir, task, "eval_result", `eval_${label}`, JUDGE_DETAILS_FILE);
  return existsSync(file) ? criteriaFromRubrics(readJsonRecord(file)?.rubrics) : [null, null];
}

export function formatCriteria(
  records: readonly Pick<BenchRecord, "criteriaPassed" | "criteriaTotal">[],
): string {
  const [passed, total] = sumPairs(records.map((r) => [r.criteriaPassed, r.criteriaTotal] as const));
  return passed === null || total === null ? "?/?" : `${String(passed)}/${String(total)}`;
}

export function conditionOf(raw: JsonObject): string {
  const runtime = isString(raw.runtime) ? raw.runtime : "claude-code";
  const solver = `${isString(raw.solver) ? raw.solver : ""}${isString(raw.effort) ? `@${raw.effort}` : ""}`;
  const base = solver === "" ? runtime : `${runtime} (${solver})`;
  return isString(raw.judgeEffort) ? `${base}, judged at ${raw.judgeEffort}` : base;
}

export function uniformRuntime(records: readonly Pick<BenchRecord, "runtime">[]): string | null {
  const runtimes = new Set(records.map(({ runtime }) => runtime));
  return runtimes.size === 1 ? (records[0]?.runtime ?? null) : null;
}

function campaignNameOf(rawOf: string | null): string | null {
  const trimmed = rawOf?.trim().replace(/\/+$/u, "") ?? "";
  if (trimmed === "" || trimmed === "starter" || trimmed === "base" || trimmed.startsWith("sweep ")) {
    return null;
  }
  const leaf = basename(trimmed);
  return leaf === "" || leaf === "starter" || leaf === "base" ? null : leaf;
}

export const hasOneBefore = (task: string): boolean => !task.endsWith("/task1");
export const isCut = (record: Pick<BenchRecord, "cutCount" | "cutUnknown">): boolean =>
  record.cutUnknown || record.cutCount > 0;

function parseBenchRecord(store: string, armDir: string, file: string): BenchRecord | null {
  const raw = readJsonRecord(file);
  if (raw === null || !isString(raw.task) || !isNumber(raw.points) || !isNumber(raw.total)) return null;
  const arm = isString(raw.arm) ? raw.arm : armDir;
  const label = isString(raw.label) ? raw.label : "";
  const buildOfValue = asRecord(raw.build)?.of;
  const buildOf = asString(buildOfValue);
  const [criteriaPassed, criteriaTotal] =
    isNumber(raw.criteriaPassed) && isNumber(raw.criteriaTotal)
      ? [raw.criteriaPassed, raw.criteriaTotal]
      : criteriaOfDetails(join(store, "dataset"), raw.task, label);
  return {
    arm,
    task: raw.task,
    label,
    harness: isString(raw.harness) ? raw.harness : "",
    runtime: conditionOf(raw),
    tier: solverTierOf({ arm, buildOf }),
    points: raw.points,
    total: raw.total,
    criteriaPassed,
    criteriaTotal,
    rubricsPassed: asNumber(raw.passed),
    rubricsTotal: asNumber(raw.rubrics),
    solveUsd: isNumber(raw.solveUsd) ? raw.solveUsd : 0,
    judgeUsd: isNumber(raw.judgeUsd) ? raw.judgeUsd : 0,
    seconds: isNumber(raw.seconds) ? raw.seconds : 0,
    cutCount: Array.isArray(raw.cut) ? raw.cut.length : 0,
    cutUnknown: raw.cut === null,
    cutKnown: Array.isArray(raw.cut) || raw.cut === null,
    peekedCount: Array.isArray(raw.peeked) ? raw.peeked.length : 0,
    peekedKnown: Array.isArray(raw.peeked),
    delivered: isBoolean(raw.delivered) ? raw.delivered : true,
    deliveredKnown: isBoolean(raw.delivered),
    campaign: campaignNameOf(buildOf),
    buildOf,
  };
}

function judgedFilesByArm(store: string): Map<string, readonly string[]> {
  const root = join(store, "judged");
  if (!existsSync(root)) return new Map();
  return new Map(
    readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .toSorted()
      .map((arm) => [
        arm,
        readdirSync(join(root, arm))
          .filter((file) => file.endsWith(".json"))
          .toSorted(),
      ]),
  );
}

export function readJudgedStore(store: string): BenchRecord[] {
  const root = join(store, "judged");
  return [...judgedFilesByArm(store)].flatMap(([arm, files]) =>
    files.flatMap((file) => parseBenchRecord(store, arm, join(root, arm, file)) ?? []),
  );
}

export function pairedArmsOf(records: readonly BenchRecord[]): PairedBenchArm[] {
  const byArm = Map.groupBy(records, ({ arm }) => arm);
  const pairs: PairedBenchArm[] = [];
  for (const [arm, own] of [...byArm.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
    if (isBaselineArmName(arm) || own.some((rec) => rec.tier !== "builtSolver")) continue;
    const ownRuntime = uniformRuntime(own);
    if (ownRuntime === null) continue;
    const ownByTask = new Map(own.map((rec) => [rec.task, rec]));
    const candidates: PairedBenchArm[] = [];
    for (const baselineArm of baselineCandidates(byArm, arm)) {
      const baselineAll = byArm.get(baselineArm);
      const baseRuntime = baselineAll === undefined ? null : uniformRuntime(baselineAll);
      if (baselineAll === undefined || baseRuntime === null) continue;
      const baselineByTask = new Map(baselineAll.map((rec) => [rec.task, rec]));
      const droppedBaselineTasks = own
        .filter((rec) => baselineByTask.get(rec.task)?.delivered === false)
        .map((rec) => rec.task)
        .toSorted();
      const sharedTasks = own
        .filter((rec) => baselineByTask.get(rec.task)?.delivered === true)
        .map((rec) => rec.task)
        .toSorted();
      if (sharedTasks.length === 0) continue;
      const built = sharedTasks.flatMap((t) => ownByTask.get(t) ?? []);
      const baseline = sharedTasks.flatMap((t) => baselineByTask.get(t) ?? []);
      const [lead, baselineLead] = [built[0], baseline[0]];
      if (lead === undefined || baselineLead === undefined) continue;
      candidates.push({
        arm,
        baselineArm,
        builtTier: lead.tier,
        baselineTier: baselineLead.tier,
        harness: lead.harness,
        runtime: ownRuntime,
        baselineRuntime: baseRuntime,
        sharedTasks,
        droppedBaselineTasks,
        built,
        baseline,
      });
    }
    candidates.sort(
      (a, b) =>
        Number(b.runtime === b.baselineRuntime) - Number(a.runtime === a.baselineRuntime) ||
        b.sharedTasks.length - a.sharedTasks.length ||
        Number(b.baselineTier === "bareSolver") - Number(a.baselineTier === "bareSolver"),
    );
    if (candidates[0] !== undefined) pairs.push(candidates[0]);
  }
  return pairs;
}
