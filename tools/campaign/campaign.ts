import { clampThinkingLevel } from "@earendil-works/pi-ai";
import type { Api, Model, Models, ThinkingLevel } from "@earendil-works/pi-ai";
import { THINKING_LEVELS } from "@earendil-works/pi-ai/providers/model-schema";
import { antigravityExecutable } from "#src/agent/backends/antigravity-auth.ts";
import { claudeExecutable, servedByClaude, SWEEP_COMPACT_WINDOW } from "#src/agent/backends/claude.ts";
import { CLAUDE_SESSIONS_DIR, type ClaudeFork } from "#src/agent/backends/claude-transcript.ts";
import {
  type BackendOptions,
  backends,
  compactionMode,
  usesExternalWebSearch,
} from "#src/agent/backends/models.ts";
import { type AuditorConfig, auditRejection } from "#src/audit/auditor.ts";
import { judgePair, type PairRequest } from "#src/audit/judge.ts";
import { practised, type Practised } from "#src/builder/session.ts";
import { resolveSolverTools, writeProgramsControl } from "#src/builder/store.ts";
import { comparisonToolsPinner, STARTED } from "#src/campaign/comparison.ts";
import { DIGEST, namesOf } from "#src/campaign/names.ts";
import { type Opening, openingOf } from "#src/campaign/opening.ts";
import { draftOf } from "#src/examiner/draft.ts";
import { PROGRAMS_OF } from "#src/harness/files.ts";
import { openHarness } from "#src/harness/open.ts";
import { treeContent } from "#src/meta/digest.ts";
import { writeStarter } from "#src/harness/starter.ts";
import { departure } from "#src/kernel/acceptance.ts";
import { recordCondition, settingId } from "#src/kernel/condition.ts";
import type { Condition, Limits, Setting } from "#src/kernel/condition.ts";
import { type Contract, contractHash } from "#src/kernel/contract.ts";
import { writtenTasks } from "#src/kernel/history.ts";
import { append, eventsOf, LOG_FILE, type LogEvent, read, TRACE_KINDS } from "#src/kernel/log.ts";
import { freezePrices, priceKey } from "#src/kernel/meter.ts";
import { latestBuilt, promoted } from "#src/kernel/reports.ts";
import { SIZE } from "#src/kernel/size.ts";
import type { solverLast } from "#src/kernel/solves.ts";
import { type TaskPackage, taskVersion } from "#src/kernel/task.ts";
import { traceOf } from "#src/kernel/trace.ts";
import { checkProgramVersion, openVerifier, verifierToolsDigest } from "#src/kernel/verify.ts";
import type { Task } from "#src/kernel/verify.ts";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { gitMaybe, worktrees } from "#src/meta/git.ts";
import { parseJsonAs } from "#src/meta/json-runtime.ts";
import { asRecord, isNumber, isString, type JsonValue } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { homedir, tmpdir } from "#src/meta/os.ts";
import { basename, dirname, join, resolve } from "#src/meta/path.ts";
import { isSafePathSegment } from "#src/meta/path-segment.ts";
import { capturedSpawn, runtimeProcess } from "#src/meta/process.ts";
import { hashJsonValue, sameJsonValue } from "#src/meta/stable-json.ts";
import { HOST_SOLVE_ISOLATION_PROFILE_ID } from "#src/sandbox/base.ts";
import { SEED_FILE } from "../runs/registry.ts";
import { contractOf, packageOf, readPack, stageExam, sweepResources } from "./exam.ts";

interface CampaignArgs {
  readonly name: string;
  readonly solver?: NamedSolver | undefined;
  readonly limits?: Limits | undefined;
  readonly trial?: string | undefined;
}

export interface Kept {
  readonly dir: string;
  readonly digest: string;
}

interface Solver {
  readonly model: Model<Api>;
  readonly effort: ThinkingLevel;
  readonly side: Condition["side"];
  readonly window?: number;
  readonly models?: (home: string) => Models;
}

export const PROMOTED = "promoted";
export const LIMITS = {
  wallSeconds: 1800,
  modelTurns: 50,
  turns: 24,
  shellDefaultSeconds: 300,
  shellMaxSeconds: 900,
  concurrency: 4,
} as const satisfies Limits;
export const REPO = resolve(import.meta.dir, "..", "..");
export const FOLLOWED = "ana-followed";
export const PACK_OPTIONS = { name: { type: "string" } } as const;
export const FORK_OPTIONS = {
  "fork-from": { type: "string" },
  "at-turn": { type: "string" },
  nudge: { type: "string" },
} as const;
const RUNTIME = ["@anthropic-ai/claude-agent-sdk", "@earendil-works/pi-ai", "@earendil-works/pi-durable"];
export const CODE_TREES = ["src", "vendor", "tools/campaign", "tools/eval"] as const;

export function sweepOptions(
  home = homedir(),
  window = SWEEP_COMPACT_WINDOW,
  shutdown?: AbortSignal,
  cwd?: string,
): BackendOptions {
  return {
    claude: {
      executable: claudeExecutable(),
      compaction: { window },
      home,
      ...keyIfDefined("cwd", cwd),
      cacheTtl: "5m",
      shutdown,
    },
    antigravity: {
      executable: antigravityExecutable(),
      webSearch: false,
    },
  };
}

export function modelNamed(name: string): Model<Api> {
  const [provider = "", ...id] = name.split("/");
  const model = backends(sweepOptions()).getModel(provider, id.join("/"));
  if (model === undefined) throw new Error(`no backend serves ${name}`);
  return model;
}

export function seatFork(
  log: string,
  seat: "exam" | "draft" | "build",
  model: Model<Api>,
  flags: {
    readonly "fork-from"?: string | undefined;
    readonly "at-turn"?: string | undefined;
    readonly nudge?: string | undefined;
  },
) {
  const { "fork-from": from, "at-turn": at, nudge } = flags;
  if (from === undefined && at === undefined && nudge === undefined) return null;
  const folder = dirname(log);
  if (from === undefined || at === undefined || !basename(folder).startsWith("sim-")) {
    throw new Error(
      "--fork-from and --at-turn go together, with an optional --nudge, on a simulation seed (sim-<what>)",
    );
  }
  if (!servedByClaude(model.provider)) {
    throw new Error(`--fork-from needs a Claude seat, not ${model.provider}`);
  }
  const atTurn = Number(at);
  if (!Number.isInteger(atTurn) || atTurn < 1) {
    throw new Error(`--at-turn ${at}: expected a positive integer`);
  }
  const dirs = [
    folder,
    parseJsonAs<{ readonly from: string }>(readFileSync(join(folder, SEED_FILE), "utf8")).from,
  ];
  let fork: ClaudeFork | null = from.endsWith(".jsonl") ? { transcript: from, atTurn } : null;
  if (fork === null) {
    if (!isSafePathSegment(from)) throw new Error(`--fork-from ${from}: name a session or a .jsonl path`);
    for (const dir of dirs) {
      const events = read(join(dir, LOG_FILE));
      const started = events.find(({ kind, data }) => kind === `${seat}.started` && data.session === from);
      const root = isString(started?.data.conversation) ? started.data.conversation : from;
      const transcript = join(dir, CLAUDE_SESSIONS_DIR, `${root}.jsonl`);
      if (!existsSync(transcript)) continue;
      const turn = root === from ? atTurn : traceOf(events, seat, from).turns[atTurn - 1]?.turn;
      if (turn === null || turn === undefined) {
        throw new Error(`--at-turn ${String(atTurn)}: session ${from} recorded fewer ${seat} turns`);
      }
      fork = { transcript, atTurn: turn };
      break;
    }
    if (fork === null) {
      throw new Error(`--fork-from ${from}: no ${CLAUDE_SESSIONS_DIR}/ transcript in ${dirs.join(" or ")}`);
    }
  }
  const text = nudge?.trim() ?? "";
  return {
    seat: { persistDir: join(folder, CLAUDE_SESSIONS_DIR), fork },
    resumeWith: text === "" ? "Continue from where you left off." : text,
  };
}

export const worktreesOf = (repo: string): string[] => {
  const own = resolve(repo);
  return worktrees(repo)
    .map((tree) => resolve(tree))
    .filter((tree) => tree !== own && existsSync(tree));
};

export function treeFault(tree: string): string | null {
  const own = gitMaybe(tree, "rev-parse", "--path-format=absolute", "--git-dir");
  if (own === null) return null;
  const moved =
    own === gitMaybe(tree, "rev-parse", "--path-format=absolute", "--git-common-dir")
      ? "is its repository's main worktree"
      : existsSync(join(own, FOLLOWED))
        ? `is kept at the top of the open stack (${FOLLOWED})`
        : null;
  return moved === null
    ? null
    : `${tree} ${moved}, which is checked out again under a running seat; start a run or a simulation from a worktree of its own (\`git worktree add --detach <path> <commit>\`, as \`runs fresh\` makes one)`;
}

export function seatBackends(options: BackendOptions): ReturnType<typeof backends> {
  const fault = treeFault(REPO);
  if (fault !== null) throw new Error(fault);
  return backends(options);
}

export const campaignLog = (name: string): string => join(REPO, ".ana", "d2", name, LOG_FILE);

export function harnessNamed(flags: {
  readonly name?: string | undefined;
  readonly harness?: string | undefined;
}): { log: string; harness: string } {
  if (flags.name === undefined || flags.harness === undefined) throw new Error("name --name and --harness");
  return { log: campaignLog(flags.name), harness: flags.harness };
}

export function packNamed(flags: { readonly name?: string | undefined }, also = ""): CampaignArgs {
  if (flags.name === undefined) throw new Error(`name --name${also}`);
  if (draftOf(read(campaignLog(flags.name), TRACE_KINDS)) === null) {
    throw new Error(
      `campaign ${flags.name} holds no exam of its own, which only a campaign that opened from a prompt drafts (tools/campaign/harness-builder.ts --prompt)`,
    );
  }
  return { name: flags.name };
}

export function codeOf(tree: string): { runtime: { bun: string }; host: string } {
  const pins = parseJsonAs<{ dependencies: Record<string, string> }>(
    readFileSync(join(tree, "package.json"), "utf8"),
  ).dependencies;
  const lock = join(tree, "bun.lock");
  const resolved = existsSync(lock) ? asRecord(Bun.JSONC.parse(readFileSync(lock, "utf8"))) : null;
  const packages = asRecord(resolved?.packages) ?? {};
  const named = (entry: JsonValue | undefined) =>
    ["dependencies", "optionalDependencies", "peerDependencies"].flatMap((field) =>
      Object.keys(asRecord(asRecord(entry)?.[field]) ?? {}),
    );
  const production = new Map<string, JsonValue | undefined>();
  const visit = (parent: readonly string[], names: readonly string[]): void => {
    for (const name of names) {
      const place = [...parent.map((_, cut) => [...parent.slice(0, parent.length - cut), name]), [name]].find(
        (each) => packages[each.join("/")] !== undefined,
      );
      const key = place?.join("/") ?? "";
      if (place === undefined || production.has(key)) continue;
      const entry = packages[key];
      production.set(key, entry);
      visit(place, named(Array.isArray(entry) ? entry[2] : undefined));
    }
  };
  visit([], named(asRecord(resolved?.workspaces)?.[""]));
  const trees = CODE_TREES.map((part) =>
    existsSync(join(tree, part)) ? treeContent(join(tree, part)) : null,
  );
  return {
    runtime: { ...Object.fromEntries(RUNTIME.map((n) => [n, pins[n] ?? "unpinned"])), bun: Bun.version },
    host: hashJsonValue([...trees, resolved === null ? null : Object.fromEntries(production)]),
  };
}

let here: ReturnType<typeof codeOf> | undefined;

export function recordedUnder(given: {
  readonly contract: Contract;
  readonly verifierTools: string;
  readonly limits: Limits;
  readonly externalWebSearch: true | undefined;
}) {
  const { contract, verifierTools, limits, externalWebSearch } = given;
  here ??= codeOf(REPO);
  const { runtime, host } = here;
  const settingOf = (by: Solver): Setting => ({
    contract: contractHash(contract),
    model: priceKey(by.model),
    effort: by.effort,
    prices: freezePrices([by.model]),
    runtime,
    compaction: compactionMode(by.model, sweepOptions(undefined, by.window)),
    verifierTools,
    sandbox: hashJsonValue({ profile: HOST_SOLVE_ISOLATION_PROFILE_ID, platform: runtimeProcess.platform }),
    limits,
    host,
    side: by.side,
    ...(externalWebSearch === true && usesExternalWebSearch(by.model.provider) ? { externalWebSearch } : {}),
  });
  return {
    conditionOf: (
      task: TaskPackage,
      harness: Kept,
      by: Solver,
      solverTools: string = harness.digest,
    ): Condition => ({
      ...settingOf(by),
      harness: harness.digest,
      task: taskVersion(task),
      solverTools,
    }),
    setting: (by: Solver) => settingId(settingOf(by)),
  };
}

function testSolverOf(args: CampaignArgs, events: readonly LogEvent[]) {
  if (args.solver !== undefined) {
    return {
      model: modelNamed(args.solver.model),
      effort: args.solver.effort,
      ...keyIfDefined("window", args.solver.window),
    };
  }
  const named = openingOf(events)?.solver ?? null;
  if (named === null) {
    throw new Error(
      `name --solver: campaign ${args.name} opened from a prompt, and neither its opening nor this command names who solves`,
    );
  }
  // SAFETY: an effort the opening recorded from a command's `--solver-effort`.
  return { model: modelNamed(named.model), effort: named.effort as ThinkingLevel };
}

function makeSolveOnce(given: {
  readonly name: string;
  readonly written: string;
  readonly trees: readonly string[];
  readonly contract: Contract;
  readonly resources: ReturnType<typeof sweepResources>;
  readonly limits: Limits;
  readonly verify: ReturnType<typeof openVerifier>;
  readonly externalWebSearch: true | undefined;
  readonly conditionOf: ReturnType<typeof recordedUnder>["conditionOf"];
}) {
  let solves = 0;
  const pinTools = comparisonToolsPinner(() => read(given.written, TRACE_KINDS));
  return async (
    task: TaskPackage,
    harness: Kept,
    by: Solver,
    kill: AbortSignal | undefined,
    comparison?: string,
  ): Promise<Practised> => {
    const { solverTools, toolBuild } = await resolveSolverTools(harness, {
      repoRoot: REPO,
      otherTrees: given.trees,
      ...keyIfDefined("signal", kill),
    });
    if (comparison !== undefined) pinTools(comparison, harness.digest, solverTools);
    return await practised({
      id: `${given.name}-${Date.now().toString(36)}-${String((solves += 1))}`,
      condition: recordCondition(given.written, given.conditionOf(task, harness, by, solverTools)),
      task,
      contract: given.contract,
      harness: harness.dir,
      resources: given.resources,
      model: by.model,
      effort: by.effort,
      limits: given.limits,
      models:
        by.models ?? ((home, shutdown, cwd) => seatBackends(sweepOptions(home, by.window, shutdown, cwd))),
      verify: given.verify,
      log: given.written,
      repoRoot: REPO,
      ...keyIfDefined("externalWebSearch", given.externalWebSearch),
      otherTrees: given.trees,
      ...keyIfDefined("toolBuild", toolBuild),
      ...keyIfDefined("kill", kill),
      ...keyIfDefined("comparison", comparison),
    });
  };
}

export async function openCampaign(args: CampaignArgs) {
  const dir = join(REPO, ".ana", "d2", args.name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), "{}\n");
  const log = join(dir, LOG_FILE);
  const events = read(log, TRACE_KINDS);
  const draft = draftOf(events);
  if (draft === null) throw new Error(`${log} holds no drafted exam`);
  const { bundle, checks } = stageExam(dir, draft);
  const tools = join(bundle, ".toolchain");
  const trees = worktreesOf(REPO);
  const verify = openVerifier({ checks, tools, otherTrees: trees });
  const captured = verify.identity;
  const { brief, tasks } = readPack(bundle, checks);
  if (captured !== undefined && hashJsonValue(checkProgramVersion(checks)) !== captured.checks) {
    throw new Error(`${log}: check program changed while opening verifier`);
  }
  const contract = contractOf(brief, draft.answerFormat);
  const resources = sweepResources(brief);
  const checker = {
    contract: contractHash(contract),
    checks: captured?.checks ?? hashJsonValue(checkProgramVersion(checks)),
    tools: captured?.tools ?? verifierToolsDigest({ checks, tools }),
  };
  const moved = departure(events, checker);
  if (moved !== null) throw new Error(`${log}: ${moved}`);
  const limits = args.limits ?? LIMITS;
  const externalWebSearch = openingOf(events)?.externalWebSearch;
  const { conditionOf, setting } = recordedUnder({
    contract,
    verifierTools: checker.tools,
    limits,
    externalWebSearch,
  });
  const pack = (task: Task): TaskPackage => packageOf(checks, task);
  const packages = (): Map<string, TaskPackage> =>
    new Map(
      [...tasks, ...writtenTasks(read(log, TRACE_KINDS))].map((task) => {
        const packaged = pack(task);
        return [taskVersion(packaged), packaged];
      }),
    );
  const written = args.trial ?? log;
  const persistDir = join(dirname(log), CLAUDE_SESSIONS_DIR);
  const solveOnce = makeSolveOnce({
    name: args.name,
    written,
    trees,
    contract,
    resources,
    limits,
    verify,
    externalWebSearch,
    conditionOf,
  });
  return {
    repo: REPO,
    trees,
    log,
    states: join(dir, "states"),
    memory: join(dir, "memory"),
    checks,
    brief,
    tasks,
    contract,
    checker,
    resources,
    limits,
    bundle,
    test: { ...testSolverOf(args, events), side: "test" } as const,
    verify,
    pack,
    packages,
    solveOnce,
    conditionOf,
    setting,
    reviewers: (reader: AuditorConfig) => {
      const prompt = openingOf(read(written, TRACE_KINDS))?.prompt ?? undefined;
      const sandbox = { repoRoot: REPO, otherTrees: trees, engines: { checks, tools } };
      return {
        auditor: (solve: string, task: TaskPackage, kill: AbortSignal) =>
          auditRejection(
            { ...reader, kill },
            { solve, task, contract, checks, verify, log: written, sandbox },
          ),
        reviewer: priceKey(reader.model),
        pair: (task: TaskPackage, asked: PairRequest, kill: AbortSignal) =>
          judgePair({ ...reader, kill }, { log: written, task, contract, prompt, sandbox, ...asked }),
      };
    },
    reader: (model: Model<Api>, effort: ThinkingLevel): AuditorConfig => ({
      model,
      effort,
      models: hostSession({ webSearch: false, cacheTtl: "5m" }),
    }),
    builder: hostSession({ webSearch: true, cacheTtl: "1h", persistDir }),
    examiner: hostSession({ webSearch: false, cacheTtl: "1h", persistDir }),
  };
}

export async function starter(campaign: { readonly states: string }): Promise<Kept> {
  const scratch = mkdtempSync(join(tmpdir(), "ana-starter-"));
  try {
    writeStarter(scratch);
    const { digest } = await openHarness(scratch);
    const dir = join(campaign.states, digest);
    if (!existsSync(dir)) {
      mkdirSync(campaign.states, { recursive: true });
      cpSync(scratch, dir, { recursive: true });
    }
    return { dir, digest };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function resolveCheckpoint(
  campaign: { readonly log: string; readonly states: string },
  flag: string,
  asked: string,
): Promise<Kept> {
  if (asked.startsWith(PROGRAMS_OF)) {
    const source = await resolveCheckpoint(campaign, flag, asked.slice(PROGRAMS_OF.length));
    const scratch = mkdtempSync(join(campaign.states, "control-"));
    try {
      writeProgramsControl(scratch, source.dir, source.digest);
      const { digest } = await openHarness(scratch);
      const dir = join(campaign.states, digest);
      if (!existsSync(dir)) renameSync(scratch, dir);
      return { dir, digest };
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
  const events = read(campaign.log, TRACE_KINDS);
  const built = asked === "latest" ? latestBuilt(events) : asked === PROMOTED ? promoted(events) : null;
  if (asked === "starter" || ((asked === "latest" || asked === PROMOTED) && built === null)) {
    return await starter(campaign);
  }
  const lettered = [...namesOf(events)].flatMap(([each, letter]) => (letter === asked ? [each] : []));
  const digest = built ?? (lettered.length === 1 ? (lettered[0] ?? asked) : asked);
  const kept = existsSync(campaign.states)
    ? readdirSync(campaign.states)
        .filter((each) => DIGEST.test(each))
        .toSorted()
    : [];
  if (!kept.includes(digest)) {
    const begun = kept.filter((each) => digest !== "" && each.startsWith(digest));
    const named =
      "It also takes starter, for the harness every campaign starts from, promoted, for the reference harness, latest, for the last a session left, and a letter the view prints";
    throw new Error(
      kept.length === 0
        ? `${flag} ${asked} is no harness this campaign keeps: no session has kept one under ${campaign.states} yet. ${named}`
        : `${flag} ${asked} is no harness this campaign keeps. It takes one of the digests under ${campaign.states}, whole: ${kept.join(", ")}.${begun.length === 1 ? ` ${asked} begins ${String(begun[0])}.` : ""} ${named}`,
    );
  }
  const dir = join(campaign.states, digest);
  if ((await openHarness(dir)).digest === digest) return { dir, digest };
  throw new Error(`${dir} no longer opens as the harness it is kept as`);
}

export function hostSession(seat: {
  readonly webSearch: boolean;
  readonly cacheTtl: "5m" | "1h";
  readonly persistDir?: string | undefined;
  readonly fork?: ClaudeFork | undefined;
}) {
  return (home: string, shutdown: AbortSignal, cwd?: string, id?: string) => {
    const base = sweepOptions(home, undefined, shutdown, cwd);
    return seatBackends({
      claude: {
        ...base.claude,
        ...keyIfDefined("webSearch", seat.webSearch),
        cacheTtl: seat.cacheTtl,
        ...keyIfDefined(
          "persist",
          seat.persistDir === undefined || id === undefined ? undefined : { dir: seat.persistDir, seat: id },
        ),
        ...keyIfDefined("fork", seat.fork),
      },
      antigravity: {
        ...base.antigravity,
        ...keyIfDefined("webSearch", seat.webSearch),
      },
    });
  };
}

export const examinerSession = hostSession({ webSearch: false, cacheTtl: "1h" });

export function stayAwake(): void {
  if (runtimeProcess.platform === "darwin") {
    capturedSpawn(["caffeinate", "-s", "-w", String(runtimeProcess.pid)]).unref();
  }
}

export function projectOf(log: string, named: string | undefined, was: Opening | null): string {
  const recorded = was?.project ?? null;
  const project = named ?? recorded;
  if (project === null) {
    throw new Error(
      `name --project, the project this campaign belongs to: ${log} names none, and a campaign is opened under one`,
    );
  }
  if (!isSafePathSegment(project)) {
    throw new Error(
      `--project ${project}: a project is named as v1's were, by letters, digits, '.', '_' and '-'`,
    );
  }
  if (recorded !== null && project !== recorded) {
    throw new Error(
      `--project ${project}: this campaign belongs to project ${recorded}, and keeps it; another project takes a campaign of its own`,
    );
  }
  return project;
}

interface NamedSolver {
  readonly model: string;
  readonly effort: ThinkingLevel;
  readonly window?: number;
}

export interface Recorded {
  readonly solver: { readonly model: string; readonly effort: string; readonly window?: number } | null;
  readonly minutes: number;
  readonly modelTurns: number | null;
  readonly target: number;
  readonly solves: number;
}

type SettingFlags = Readonly<Partial<Record<keyof typeof SETTING_OPTIONS | "target", string | undefined>>>;

export interface AskedSetting {
  readonly named: { readonly solver: NamedSolver | undefined; readonly limits: Limits };
  readonly target: number;
  readonly solves: number;
  readonly record: Recorded | null;
}

const SETTING_KIND = "campaign.setting";
const UNLIMITED = "unlimited";

export const SETTING_OPTIONS = {
  solver: { type: "string" },
  "solver-effort": { type: "string" },
  "solver-window": { type: "string" },
  "solve-minutes": { type: "string" },
  "solve-model-turns": { type: "string" },
  solves: { type: "string" },
} as const;

const { modelTurns: budgeted, ...UNTURNED } = LIMITS;
const SETTING_DEFAULTS = {
  "solver-effort": "high",
  "solve-minutes": String(LIMITS.wallSeconds / 60),
  "solve-model-turns": String(budgeted),
} as const;

const SETTING_PARTS: readonly {
  readonly of: keyof Recorded;
  readonly flag: string;
  readonly said: (record: Recorded) => string | null;
}[] = [
  {
    of: "solver",
    flag: "--solver",
    said: ({ solver }) =>
      solver === null
        ? null
        : `--solver ${solver.model} --solver-effort ${solver.effort}${solver.window === undefined ? "" : ` --solver-window ${String(solver.window)}`}`,
  },
  { of: "minutes", flag: "--solve-minutes", said: ({ minutes }) => `--solve-minutes ${String(minutes)}` },
  {
    of: "modelTurns",
    flag: "--solve-model-turns",
    said: ({ modelTurns }) => (modelTurns === null ? null : `--solve-model-turns ${String(modelTurns)}`),
  },
  { of: "target", flag: "--target", said: ({ target }) => `--target ${String(target)}` },
  { of: "solves", flag: "--solves", said: ({ solves }) => `--solves ${String(solves)}` },
];

const wholeNamed = (name: string, flag: string | undefined, why: string): number => {
  const count = Number(flag);
  if (!Number.isInteger(count) || count < 1) throw new Error(`--${name} ${String(flag)}: ${why}`);
  return count;
};

export const targetNamed = (flag: string): number =>
  wholeNamed("target", flag, "the tasks to score are a whole number of at least one");

const definedFlags = (values: SettingFlags): SettingFlags =>
  Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));

export function settingNamed(values: SettingFlags): AskedSetting["named"] {
  const given = { ...SETTING_DEFAULTS, ...definedFlags(values) };
  const minutes = wholeNamed(
    "solve-minutes",
    given["solve-minutes"],
    "a solve's wall is a whole number of minutes, at least one",
  );
  const named = given["solve-model-turns"];
  const modelTurns =
    named === UNLIMITED
      ? undefined
      : wholeNamed(
          "solve-model-turns",
          named,
          `a solve's model turns are a whole number of at least one, or ${UNLIMITED}`,
        );
  const window =
    given["solver-window"] === undefined
      ? undefined
      : wholeNamed(
          "solver-window",
          given["solver-window"],
          "a solver's compaction window is a whole number of tokens",
        );
  const asked = THINKING_LEVELS.find((level) => level === given["solver-effort"]);
  if (asked === undefined) {
    throw new Error(`--solver-effort ${given["solver-effort"]}: one of ${THINKING_LEVELS.join(", ")}`);
  }
  const wallSeconds = minutes * 60;
  const clamped = given.solver === undefined ? asked : clampThinkingLevel(modelNamed(given.solver), asked);
  return {
    solver:
      given.solver === undefined
        ? undefined
        : {
            model: given.solver,
            effort: clamped === "off" ? asked : clamped,
            ...keyIfDefined("window", window),
          },
    limits: {
      ...UNTURNED,
      wallSeconds,
      ...commandSeconds(wallSeconds),
      ...keyIfDefined("modelTurns", modelTurns),
    },
  };
}

export function recordedSetting(events: readonly LogEvent[]): Recorded | null {
  const { solver, minutes, turns, modelTurns, target, solves } =
    eventsOf(events, SETTING_KIND).at(-1)?.event.data ?? {};
  const by = asRecord(solver);
  if (isNumber(turns) && turns !== LIMITS.turns) {
    throw new Error(
      `the campaign's setting was recorded with ${String(turns)} prompts a solve, and this source gives every solve ${String(LIMITS.turns)}: no tally on record speaks for it. Run it from the commit it was recorded at`,
    );
  }
  if (!isNumber(minutes) || !isNumber(target) || (modelTurns !== null && !isNumber(modelTurns))) return null;
  const hasSolver =
    isString(by?.model) && isString(by.effort) && (by.window === undefined || isNumber(by.window));
  if (solver !== null && !hasSolver) return null;
  const lastSolves = eventsOf(events, STARTED).at(-1)?.event.data.solves;
  return {
    solver:
      isString(by?.model) && isString(by.effort)
        ? {
            model: by.model,
            effort: by.effort,
            ...keyIfDefined("window", isNumber(by.window) ? by.window : undefined),
          }
        : null,
    minutes,
    modelTurns,
    target,
    solves: isNumber(solves) ? solves : isNumber(lastSolves) ? lastSolves : SIZE.solves,
  };
}

export function settingAsked(values: SettingFlags, recorded: Recorded | null): AskedSetting {
  const flags: SettingFlags =
    recorded === null
      ? definedFlags(values)
      : {
          ...keyIfDefined("solver", recorded.solver?.model),
          ...keyIfDefined("solver-effort", recorded.solver?.effort),
          ...keyIfDefined(
            "solver-window",
            recorded.solver?.window === undefined ? undefined : String(recorded.solver.window),
          ),
          "solve-minutes": String(recorded.minutes),
          "solve-model-turns": recorded.modelTurns === null ? UNLIMITED : String(recorded.modelTurns),
          target: String(recorded.target),
          solves: String(recorded.solves),
          ...definedFlags(values),
        };
  const named = settingNamed(flags);
  const asked: Recorded = {
    solver: named.solver === undefined ? null : { ...named.solver },
    minutes: named.limits.wallSeconds / 60,
    modelTurns: named.limits.modelTurns ?? null,
    target: targetNamed(flags.target ?? String(SIZE.tasks)),
    solves: wholeNamed(
      "solves",
      flags.solves ?? String(SIZE.solves),
      "the solves a side are a whole number of at least one",
    ),
  };
  const moved =
    recorded === null ? [] : SETTING_PARTS.filter(({ of }) => !sameJsonValue(asked[of], recorded[of]));
  if (recorded !== null && moved.length > 0) {
    const was = moved.flatMap(({ said }) => said(recorded) ?? []);
    const without = moved.flatMap(({ flag, said }) => (said(recorded) === null ? [flag] : []));
    const recordedAs = [
      ...(was.length === 0 ? [] : [`as ${was.join(", ")}`]),
      ...(without.length === 0 ? [] : [`with no ${without.join(", ")}`]),
    ].join(" and ");
    throw new Error(
      `${moved.flatMap(({ said }) => said(asked) ?? []).join(", ")} names another setting than the campaign's, which was recorded ${recordedAs}. A campaign's setting is recorded once and every command runs under it: drop the flag. Another setting is another campaign`,
    );
  }
  return { named, target: asked.target, solves: asked.solves, record: recorded === null ? asked : null };
}

export function keepSetting(log: string, { record }: Pick<AskedSetting, "record">): void {
  if (record === null) return;
  const { solver, ...rest } = record;
  append(log, SETTING_KIND, { ...rest, solver: solver === null ? null : { ...solver } });
}

export function commandSeconds(wallSeconds: number): Pick<Limits, "shellDefaultSeconds" | "shellMaxSeconds"> {
  const held = (most: number, share: number) => Math.max(1, Math.min(most, Math.floor(wallSeconds / share)));
  return {
    shellDefaultSeconds: held(LIMITS.shellDefaultSeconds, 4),
    shellMaxSeconds: held(LIMITS.shellMaxSeconds, 2),
  };
}

export function firstRecord(
  asked: Pick<AskedSetting, "record">,
  named: {
    readonly solver?: { readonly model: string; readonly effort: string } | undefined;
    readonly limits: Limits;
  },
  ran: ReturnType<typeof solverLast>,
): string | undefined {
  if (asked.record === null || ran === null) return undefined;
  const { solver, limits } = named;
  if (
    (solver === undefined || (solver.model === ran.model && solver.effort === ran.effort)) &&
    limits.wallSeconds === ran.limits.wallSeconds &&
    limits.modelTurns === ran.limits.modelTurns
  ) {
    return undefined;
  }
  const was = [
    `--solver ${ran.model} --solver-effort ${ran.effort}`,
    `--solve-minutes ${String(ran.limits.wallSeconds / 60)}`,
    ...(ran.limits.modelTurns === undefined ? [] : [`--solve-model-turns ${String(ran.limits.modelTurns)}`]),
  ].join(" ");
  return `the campaign's log records no setting yet, and this command names another than its last test-side solves ran under, which was ${was}. Name that setting, which is then recorded as the campaign's; another setting is another campaign (tools/campaign/campaign.ts)`;
}
