/**
 * `bun run runs bench <run> [--bench <name>] [--as <label>] [--harness <kept>] [--baseline base|starter] [--judge-effort <level>] [--login N] [--wait] [--yes]`
 * `bun run runs bench [--bench <name>] [--store <dir>] [--host <name>]`
 */
import { PROGRAMS_OF } from "#src/harness/files.ts";
import { UNAME_PLACES } from "#src/harness/place.ts";
import { promoted } from "#src/kernel/reports.ts";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "#src/meta/filesystem.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { asRecord, isBoolean, isNumber, isString, type JsonObject } from "#src/meta/json-shape.ts";
import { basename, join } from "#src/meta/path.ts";
import { isSafePathSegment } from "#src/meta/path-segment.ts";
import { capturedExecPath, capturedSpawn, parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { runTextOrThrow } from "#src/meta/subprocess.ts";
import {
  type Bench,
  benchesOf,
  type Host,
  hostNamed,
  quoted,
  shellOn,
  shellPath,
  treeBun,
} from "./host-config.ts";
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
}

interface HeldAsOptions {
  readonly as?: string | undefined;
  readonly modes?: ReadonlyMap<string, "claude" | "pi"> | undefined;
  readonly programsOf?: ReadonlyMap<string, string> | undefined;
}

const SUMS = "$(command -v sha256sum || echo shasum -a 256)";
const SCORE = join(import.meta.dir, "..", "..", "studies", "harness2", "score.ts");

function scoredCovers(file: string, tasks: number): boolean {
  if (!existsSync(file)) return false;
  const head = /^all (\d+)\b/u.exec(readFileSync(file, "utf8"));
  return head === null || Number(head[1]) >= tasks;
}

function sameRuntime(root: string, arm: string, files: readonly string[], expected: string): boolean {
  return files.every((file) => runtimeOfFile(join(root, arm, file)) === expected);
}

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
      const own = new Set(ownFiles);
      const runtime = runtimeOfFile(join(root, label, first));
      if (runtime === null || !sameRuntime(root, label, ownFiles, runtime)) return [];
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
    .toSorted((one, other) => one.label.localeCompare(other.label));
}

async function scoreDone(values: {
  readonly bench?: string | undefined;
  readonly store?: string | undefined;
}): Promise<void> {
  const named = benchesOf().filter((each) => values.bench === undefined || each.name === values.bench);
  if (values.bench !== undefined && named.length === 0) throw new Misused(`no benchmark ${values.bench}`);
  const stores = values.store === undefined ? named.map(recordsHere) : [values.store];
  for (const store of stores) {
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
  const reads = ({ name, packs }: Bench) =>
    named === undefined ? packs.some((one) => pack === one || pack.startsWith(`${one}-`)) : name === named;
  return benchesOf(env).filter(reads);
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
  const tree = `${trees}/${quoted(label)}`;
  const part = `${trees}/${quoted(`.part-${label}`)}`;
  return `test ! -e ${tree} && mkdir -p ${trees} && rm -rf ${part} && mkdir ${part} && tar -xzf - -C ${part} && (cd ${part} && ${SUMS} -c --quiet ${quoted(`${label}.sha256`)}) && links=$(find ${part} -type l -lname '/*') && { test -z "$links" || { echo "links to absolute paths: $links" >&2; false; }; } && rm ${part}/${quoted(`${label}.sha256`)} && mv ${part}/${quoted(label)} ${tree} && mv ${part}/${quoted(`${label}.build.json`)} ${trees}/ && rmdir ${part}`;
}

function baselineAsked(asked: string | undefined): "base" | "starter" {
  if (asked === undefined) return "base";
  if (asked !== "base" && asked !== "starter") throw new Misused("--baseline takes base or starter");
  return asked;
}

export function stepsOf(plan: Plan): Step[] {
  const { run, label, login, holder, runner, sitting, baseline } = plan;
  const baselineLabel = `${baseline}-${label}`;
  const stage = `"\${TMPDIR:-/tmp}"/${quoted(`ana-outside-read-${label}`)}`;
  const on = (says: string, script: string): Step => ({ says, command: shellOn(runner, script) });
  const piped = (host: Host | undefined, script: string) => shellOn(host, script).map(quoted).join(" ");
  const reference = `${sitting} run ${quoted(login)} ${quoted(label)} --arm ${quoted(`pi:${run}`)} --harness ${quoted(plan.harness)}${plan.judged}`;
  const bare = `${sitting} run ${quoted(login)} ${quoted(baselineLabel)} --arm ${quoted(`pi:${baseline}`)}${plan.judged}`;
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
  { as, modes, programsOf }: HeldAsOptions = {},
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
  const sameHarness =
    as === undefined
      ? [...store].filter(([one, digest]) => one !== label && identity(one, digest) === harness)
      : [];
  const again = sameHarness.filter(([one]) => isPi(one)).map(([one]) => one);
  const legacy = sameHarness.filter(([one]) => !isPi(one)).map(([one]) => one);
  return { again, held, legacy };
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
    const command = [capturedExecPath, join(import.meta.dir, "cli.ts"), "bench", ...words];
    const child = capturedSpawn(command, {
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

export function defaultBenchLabel(harness: string): string {
  return isFullHarness(harness) ? `pi-${shortOf(harness).replace(PROGRAMS_OF, "programs-")}` : "";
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
    wait: boolean;
  },
): Promise<Plan | null> {
  const baseline = baselineAsked(values.baseline);
  const env = runtimeProcess.env;
  const settings = settingsOf(run, env, values.bench);
  const harness =
    values.harness ??
    promoted(logEvents((await (await import("./snapshots.ts")).readAcross(run, "record")).path));
  if (harness === null) throw new Error(`${run} has promoted no harness: there is nothing to read outside`);
  // A single-letter harness means something only beside `view`, so it needs an explicit `--as` label.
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
  let logins: readonly string[];
  let why: string;
  if (values.login === undefined) {
    const { roomFor } = await import("./keep.ts");
    const { allowedLogins, asGathered, liveEverywhere } = await import("./logins.ts");
    ({ logins, why } = await roomFor(allowedLogins(env), new Set(), asGathered(await liveEverywhere())));
  } else {
    ({ logins, why } = { logins: [values.login], why: "" });
  }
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
  const { label, held, baseline } = plan;
  console.log(
    `${run} read outside on ${plan.bench} as ${label} and ${baseline}-${label}, on login ${plan.login}, for ${plan.place} (python3 ${plan.python})${held === null ? "" : `; the store holds ${label} already, rolled as it stands`}`,
  );
  const steps = stepsOf(plan);
  if (!values.yes) {
    for (const { says } of steps) console.log(`  ${says}`);
    console.log("nothing started: write the prediction file from this plan, then pass --yes");
    return;
  }
  const io = { stdin: "ignore", stdout: "inherit", stderr: "inherit" } as const;
  await walk(steps, async (command) => await capturedSpawn([...command], io).exited);
}

const BASE_PREFIX = "base-";
const STARTER_PREFIX = "starter-";
const BASELINE_PREFIXES = [BASE_PREFIX, STARTER_PREFIX] as const;
export const JUDGE_DETAILS_FILE = "claude-opus-5-5_judge.json";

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
  readonly peekedCount: number;
  readonly delivered: boolean;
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

export function solverTierOf(record: Pick<BenchRecord, "arm" | "buildOf">): SolverTier {
  const origin = record.buildOf?.trim() ?? "";
  if (
    origin === "base" ||
    record.arm === "base" ||
    record.arm.startsWith(BASE_PREFIX) ||
    record.arm.startsWith("bare-")
  ) {
    return "bareSolver";
  }
  if (origin === "starter" || record.arm.startsWith(STARTER_PREFIX)) return "baseStarter";
  return "builtSolver";
}

export function criteriaFromRubrics(rubrics: unknown): readonly [number | null, number | null] {
  if (!Array.isArray(rubrics)) return [null, null];
  let passed = 0;
  let total = 0;
  for (const entry of rubrics) {
    const result = asRecord(asRecord(entry)?.result);
    if (result === null || !isNumber(result.criteria_passed) || !isNumber(result.criteria_count)) {
      return [null, null];
    }
    passed += result.criteria_passed;
    total += result.criteria_count;
  }
  return [passed, total];
}

export function criteriaOfDetails(
  datasetDir: string,
  task: string,
  label: string,
): readonly [number | null, number | null] {
  if (label === "") return [null, null];
  const file = join(datasetDir, task, "eval_result", `eval_${label}`, JUDGE_DETAILS_FILE);
  if (!existsSync(file)) return [null, null];
  try {
    const content = readFileSync(file, "utf8");
    if (content.trim() === "") return [null, null];
    const raw = asRecord(capturedJsonParse(content));
    return criteriaFromRubrics(raw?.rubrics);
  } catch {
    return [null, null];
  }
}

function sumCriteria(
  records: readonly Pick<BenchRecord, "criteriaPassed" | "criteriaTotal">[],
): readonly [number | null, number | null] {
  let passed = 0;
  let total = 0;
  for (const rec of records) {
    if (rec.criteriaPassed === null || rec.criteriaTotal === null) return [null, null];
    passed += rec.criteriaPassed;
    total += rec.criteriaTotal;
  }
  return [passed, total];
}

export function formatCriteria(
  records: readonly Pick<BenchRecord, "criteriaPassed" | "criteriaTotal">[],
): string {
  const [passed, total] = sumCriteria(records);
  return passed === null || total === null ? "?/?" : `${String(passed)}/${String(total)}`;
}

export function isBaselineArmName(arm: string): boolean {
  return BASELINE_PREFIXES.some((prefix) => arm.startsWith(prefix));
}

export function baselineCandidates(byArm: ReadonlyMap<string, readonly unknown[]>, label: string): string[] {
  return BASELINE_PREFIXES.map((prefix) => `${prefix}${label}`).filter((candidate) => byArm.has(candidate));
}

export function conditionOf(raw: JsonObject): string {
  const runtime = isString(raw.runtime) ? raw.runtime : "claude-code";
  return isString(raw.judgeEffort) ? `${runtime}, judged at ${raw.judgeEffort}` : runtime;
}

export function runtimeOfFile(file: string): string | null {
  try {
    const raw = asRecord(capturedJsonParse(readFileSync(file, "utf8")));
    if (raw === null) return null;
    return conditionOf(raw);
  } catch {
    return null;
  }
}

export function uniformRuntime(records: readonly Pick<BenchRecord, "runtime">[]): string | null {
  if (records.length === 0) return null;
  const runtimes = new Set(records.map(({ runtime }) => runtime));
  return runtimes.size === 1 ? (records[0]?.runtime ?? null) : null;
}

function campaignNameOf(rawOf: string | null): string | null {
  if (rawOf === null) return null;
  const trimmed = rawOf.trim().replace(/\/+$/u, "");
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
  let raw: JsonObject | null;
  try {
    raw = asRecord(capturedJsonParse(readFileSync(file, "utf8")));
  } catch {
    return null;
  }
  if (raw === null || !isString(raw.task) || !isNumber(raw.points) || !isNumber(raw.total)) return null;
  const arm = isString(raw.arm) ? raw.arm : armDir;
  const label = isString(raw.label) ? raw.label : "";
  const buildOfValue = asRecord(raw.build)?.of;
  const buildOf = isString(buildOfValue) ? buildOfValue : null;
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
    rubricsPassed: isNumber(raw.passed) ? raw.passed : null,
    rubricsTotal: isNumber(raw.rubrics) ? raw.rubrics : null,
    solveUsd: isNumber(raw.solveUsd) ? raw.solveUsd : 0,
    judgeUsd: isNumber(raw.judgeUsd) ? raw.judgeUsd : 0,
    seconds: isNumber(raw.seconds) ? raw.seconds : 0,
    cutCount: Array.isArray(raw.cut) ? raw.cut.length : 0,
    cutUnknown: raw.cut === null,
    peekedCount: Array.isArray(raw.peeked) ? raw.peeked.length : 0,
    delivered: isBoolean(raw.delivered) ? raw.delivered : true,
    campaign: campaignNameOf(buildOf),
    buildOf,
  };
}

export function judgedFilesByArm(store: string): Map<string, readonly string[]> {
  const root = join(store, "judged");
  if (!existsSync(root)) return new Map();
  const arms = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .toSorted();
  return new Map(
    arms.map((arm) => [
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
    files.flatMap((file) => {
      const record = parseBenchRecord(store, arm, join(root, arm, file));
      return record === null ? [] : [record];
    }),
  );
}

export function pairedArmsOf(records: readonly BenchRecord[]): PairedBenchArm[] {
  const byArm = Map.groupBy(records, ({ arm }) => arm);
  const pairs: PairedBenchArm[] = [];
  for (const [arm, own] of [...byArm.entries()].toSorted(([one], [other]) => one.localeCompare(other))) {
    if (isBaselineArmName(arm) || own.some((rec) => rec.tier !== "builtSolver")) continue;
    const ownRuntime = uniformRuntime(own);
    if (ownRuntime === null) continue;
    const ownByTask = new Map(own.map((rec) => [rec.task, rec]));
    const candidates: PairedBenchArm[] = [];
    for (const baselineArm of baselineCandidates(byArm, arm)) {
      const baselineAll = byArm.get(baselineArm);
      if (baselineAll === undefined) continue;
      const baseRuntime = uniformRuntime(baselineAll);
      if (baseRuntime === null) continue;
      const baselineByTask = new Map(baselineAll.map((rec) => [rec.task, rec]));
      const droppedBaselineTasks = own
        .filter((rec) => {
          const base = baselineByTask.get(rec.task);
          return base !== undefined && !base.delivered;
        })
        .map((rec) => rec.task)
        .toSorted();
      const sharedTasks = own
        .filter((rec) => baselineByTask.get(rec.task)?.delivered === true)
        .map((rec) => rec.task)
        .toSorted();
      if (sharedTasks.length === 0) continue;
      const built = sharedTasks.flatMap((task) => {
        const rec = ownByTask.get(task);
        return rec === undefined ? [] : [rec];
      });
      const baseline = sharedTasks.flatMap((task) => {
        const rec = baselineByTask.get(task);
        return rec === undefined ? [] : [rec];
      });
      const [lead] = built;
      const [baselineLead] = baseline;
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
    candidates.sort((one, other) => {
      const oneMatch = one.runtime === one.baselineRuntime ? 1 : 0;
      const otherMatch = other.runtime === other.baselineRuntime ? 1 : 0;
      if (otherMatch !== oneMatch) return otherMatch - oneMatch;
      if (other.sharedTasks.length !== one.sharedTasks.length) {
        return other.sharedTasks.length - one.sharedTasks.length;
      }
      return (other.baselineTier === "bareSolver" ? 1 : 0) - (one.baselineTier === "bareSolver" ? 1 : 0);
    });
    const [best] = candidates;
    if (best !== undefined) pairs.push(best);
  }
  return pairs;
}
