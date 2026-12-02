/**
 * Shared campaign state, backend options, seat-forking, and checkpoint resolution for every
 * campaign command. `CODE_TREES` puts `tools/campaign` and `tools/eval` in the code digest.
 */
import type { Api, Model, Models, ThinkingLevel } from "@earendil-works/pi-ai";
import { claudeExecutable, servedByClaude, SWEEP_COMPACT_WINDOW } from "#src/agent/backends/claude.ts";
import { CLAUDE_SESSIONS_DIR, type ClaudeFork } from "#src/agent/backends/claude-transcript.ts";
import { type BackendOptions, backends, compactionMode } from "#src/agent/backends/models.ts";
import { type Practised, practised } from "#src/builder/session.ts";
import { DIGEST, namesOf } from "#src/campaign/names.ts";
import { type Opening, openingOf } from "#src/campaign/opening.ts";
import { draftOf } from "#src/examiner/draft.ts";
import { departure } from "#src/kernel/acceptance.ts";
import {
  type Condition,
  type Limits,
  recordCondition,
  type Setting,
  settingId,
} from "#src/kernel/condition.ts";
import { type Contract, contractHash } from "#src/kernel/contract.ts";
import { writtenTasks } from "#src/kernel/history.ts";
import { LOG_FILE, type LogEvent, read, TRACE_KINDS } from "#src/kernel/log.ts";
import { freezePrices, priceKey } from "#src/kernel/meter.ts";
import { latestBuilt, promoted } from "#src/kernel/reports.ts";
import { type TaskPackage, taskVersion } from "#src/kernel/task.ts";
import { traceOf } from "#src/kernel/trace.ts";
import {
  checkProgramVersion,
  HOST_TOOLS_FILE,
  openVerifier,
  pinnedEngines,
  type Task,
} from "#src/kernel/verify.ts";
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
import { parseJsonAs } from "#src/meta/json-runtime.ts";
import { asRecord, isString, type JsonValue } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { homedir, tmpdir } from "#src/meta/os.ts";
import { basename, dirname, join, resolve } from "#src/meta/path.ts";
import { isSafePathSegment } from "#src/meta/path-segment.ts";
import { gitMaybe, worktrees } from "#src/meta/git.ts";
import { capturedSpawn, runtimeProcess } from "#src/meta/process.ts";
import { hashJsonValue } from "#src/meta/stable-json.ts";
import { type Reader, auditRejection } from "#src/audit/auditor.ts";
import { type Asked, judgePair } from "#src/audit/judge.ts";
import { writeProgramsControl } from "#src/builder/store.ts";
import { writeStarter } from "#src/harness/starter.ts";
import { openHarness, treeContent } from "#src/harness/open.ts";
import { HOST_SOLVE_ISOLATION_PROFILE_ID } from "#src/sandbox/base.ts";
import { SEED_FILE } from "../runs/registry.ts";
import { contractOf, packageOf, readPack, stageExam, sweepResources } from "./exam.ts";
import type { NamedSolver } from "./setting.ts";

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
export const PROGRAMS_OF = "programs-of:";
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
  const seed = parseJsonAs<{ readonly from: string }>(readFileSync(join(folder, SEED_FILE), "utf8"));
  const dirs = [folder, seed.from];
  let fork: ClaudeFork | null = null;
  if (from.endsWith(".jsonl")) {
    fork = { transcript: from, atTurn };
  } else {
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
}) {
  if (flags.name === undefined || flags.harness === undefined) throw new Error("name --name and --harness");
  return { log: campaignLog(flags.name), harness: flags.harness };
}

export function packNamed(flags: { readonly name?: string | undefined }, also = ""): CampaignArgs {
  const { name } = flags;
  if (name === undefined) throw new Error(`name --name${also}`);
  if (draftOf(read(campaignLog(name), TRACE_KINDS)) === null) {
    throw new Error(
      `campaign ${name} holds no exam of its own, which only a campaign that opened from a prompt drafts (tools/campaign/harness-builder.ts --prompt)`,
    );
  }
  return { name };
}

export function codeOf(tree: string) {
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
  const trees = CODE_TREES.map((part) => {
    const dir = join(tree, part);
    return existsSync(dir) ? treeContent(dir) : null;
  });
  return {
    runtime: {
      ...Object.fromEntries(RUNTIME.map((name) => [name, pins[name] ?? "unpinned"])),
      bun: Bun.version,
    },
    host: hashJsonValue([...trees, resolved === null ? null : Object.fromEntries(production)]),
  };
}

let here: ReturnType<typeof codeOf> | undefined;

export function recordedUnder({
  contract,
  checks,
  tools,
  limits,
}: {
  readonly contract: Contract;
  readonly checks: string;
  readonly tools: string;
  readonly limits: Limits;
}) {
  const engines = pinnedEngines({ checks, tools });
  const verifierTools =
    existsSync(join(tools, HOST_TOOLS_FILE)) || engines.some(({ external }) => external)
      ? hashJsonValue([treeContent(tools), engines.map(({ name, sha256 }) => [name, sha256])])
      : hashJsonValue(treeContent(tools));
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
  });
  return {
    conditionOf: (task: TaskPackage, harness: Kept, by: Solver): Condition => ({
      ...settingOf(by),
      harness: harness.digest,
      task: taskVersion(task),
      solverTools: harness.digest,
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

export async function openCampaign(args: CampaignArgs) {
  const dir = join(REPO, ".ana", "d2", args.name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), "{}\n");
  const log = join(dir, LOG_FILE);
  const events = read(log, TRACE_KINDS);
  const draft = draftOf(events);
  if (draft === null) throw new Error(`${log} holds no drafted exam`);
  const { bundle, checks } = stageExam(dir, draft);
  const { brief, tasks } = readPack(bundle);
  const contract = contractOf(brief, draft.answerFormat);
  const checker = { contract: contractHash(contract), checks: hashJsonValue(checkProgramVersion(checks)) };
  const moved = departure(events, checker);
  if (moved !== null) throw new Error(`${log}: ${moved}`);
  const resources = sweepResources(brief);
  const tools = join(bundle, ".toolchain");
  const trees = worktreesOf(REPO);
  const verify = openVerifier({ checks, tools, otherTrees: trees });
  const limits = args.limits ?? LIMITS;
  const { conditionOf, setting } = recordedUnder({ contract, checks, tools, limits });
  const pack = (task: Task): TaskPackage => packageOf(checks, task);
  const packages = (): Map<string, TaskPackage> =>
    new Map(
      [...tasks, ...writtenTasks(read(log, TRACE_KINDS))].map((task) => {
        const packaged = pack(task);
        return [taskVersion(packaged), packaged];
      }),
    );
  let solves = 0;
  const written = args.trial ?? log;
  const seatSession = (seat: "builder" | "examiner") =>
    hostSession({
      webSearch: seat === "builder",
      cacheTtl: "1h",
      persistDir: join(dirname(log), CLAUDE_SESSIONS_DIR),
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
    solveOnce: (
      task: TaskPackage,
      harness: Kept,
      by: Solver,
      kill: AbortSignal | undefined,
      comparison?: string,
    ): Promise<Practised> =>
      practised({
        id: `${args.name}-${Date.now().toString(36)}-${String((solves += 1))}`,
        condition: recordCondition(written, conditionOf(task, harness, by)),
        task,
        contract,
        harness: harness.dir,
        resources,
        model: by.model,
        effort: by.effort,
        limits,
        models:
          by.models ?? ((home, shutdown, cwd) => seatBackends(sweepOptions(home, by.window, shutdown, cwd))),
        verify,
        log: written,
        repoRoot: REPO,
        otherTrees: trees,
        ...keyIfDefined("kill", kill),
        ...keyIfDefined("comparison", comparison),
      }),
    conditionOf,
    setting,
    reviewers: (reader: Reader) => {
      const prompt = openingOf(read(written, TRACE_KINDS))?.prompt ?? undefined;
      const wall = { repoRoot: REPO, otherTrees: trees, engines: { checks, tools } };
      return {
        referee: (solve: string, task: TaskPackage, kill: AbortSignal) =>
          auditRejection({ ...reader, kill }, { solve, task, contract, checks, verify, log: written, wall }),
        reviewer: priceKey(reader.model),
        pair: (task: TaskPackage, asked: Asked, kill: AbortSignal) =>
          judgePair({ ...reader, kill }, { log: written, task, contract, prompt, ...asked }),
      };
    },
    reader: (model: Model<Api>, effort: ThinkingLevel): Reader => ({
      model,
      effort,
      models: hostSession({ webSearch: false, cacheTtl: "5m" }),
    }),
    builder: seatSession("builder"),
    examiner: seatSession("examiner"),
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
  return (home: string, shutdown: AbortSignal, cwd?: string, id?: string) =>
    seatBackends({
      claude: {
        ...sweepOptions(home, undefined, shutdown, cwd).claude,
        webSearch: seat.webSearch,
        cacheTtl: seat.cacheTtl,
        ...keyIfDefined(
          "persist",
          seat.persistDir === undefined || id === undefined ? undefined : { dir: seat.persistDir, seat: id },
        ),
        ...keyIfDefined("fork", seat.fork),
      },
    });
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
