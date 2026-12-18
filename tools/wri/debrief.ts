import type { Api, AssistantMessage, Model, ThinkingLevel } from "@earendil-works/pi-ai";
import { codexAuthStatus } from "#src/agent/backends/codex-auth.ts";
import { backends, CODEX } from "#src/agent/backends/models.ts";
import { runAgent, textsOf } from "#src/agent/session.ts";
import { openingOf } from "#src/campaign/opening.ts";
import { eventsOf, type LogEvent, read } from "#src/kernel/log.ts";
import { type Call, type TraceRole, tracesIn, type Turn } from "#src/kernel/trace.ts";
import { boundText } from "#src/meta/bounded-text.ts";
import { sha256 } from "#src/meta/digest.ts";
import { mkdirSync, readFileSync, replaceFile, withFileLock } from "#src/meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { asRecord, asString, isNumber, isObject, isString, type JsonObject } from "#src/meta/json-shape.ts";
import { dirname, join } from "#src/meta/path.ts";
import { assertContainedNoSymlink, isContainedRegularFile } from "#src/meta/path-containment.ts";
import { pooled } from "#src/meta/pool.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import { modelNamed, sweepOptions } from "#tools/campaign/campaign.ts";
import { modelOf } from "#tools/runs/fresh.ts";
import { loginEnv } from "#tools/runs/manage.ts";

const DEBRIEF_ROLES = [
  "examiner-draft",
  "examiner",
  "builder",
  "draft-judge",
  "pairwise-judge",
  "rejection-judge",
] as const;
type DebriefRole = (typeof DEBRIEF_ROLES)[number];
type DebriefCall = {
  readonly model: string;
  readonly effort: ThinkingLevel;
  readonly system: string;
  readonly opening: string;
};

type DebriefEntry = { readonly campaign: string; readonly role: DebriefRole } & (
  | { readonly status: "skipped" }
  | {
      readonly status: "completed" | "failed" | "dry-run";
      readonly session: string;
      readonly model: string;
      readonly compactedAt: number | null;
      readonly retainedBlocks: number;
      readonly totalBlocks: number;
      readonly billed: number;
      readonly outPath: string;
      readonly crash: string | null;
      readonly prompt: DebriefCall;
    }
);

interface DiscoveredTarget {
  readonly role: DebriefRole;
  readonly traceRole: TraceRole;
  readonly sessionLabel: string;
  readonly ids: ReadonlySet<string>;
  readonly model: string | null;
  readonly archiveSession?: string | undefined;
  readonly homeFiles: readonly (readonly [string, string])[];
  readonly matchMilestone: (event: LogEvent) => boolean;
}

const [CLAUDE, DEBRIEF_DIR, INDEX_FILE, INDEX_LOCK] = ["claude", "debriefs", "INDEX.md", ".index.lock"];
const INDEX_RULE = "| --- | --- | --- | --- | --- | --- | --- | --- | --- |";
export const INACTIVE = "not active in log";
const EFFORTS: readonly ThinkingLevel[] = ["low", "medium", "high", "xhigh"];
const CLAUDE_TOKEN_KEY = /^CLAUDE_CODE_OAUTH_TOKEN\d*$/u;
const [TIMEOUT_MS, CONCURRENCY, MAX_JUDGE_SAMPLES] = [180_000, 4, 3];
const [WINDOW_BYTES, HOME_BYTES, FILE_BYTES, TURN_BYTES, ARGS_BYTES, OUTPUT_BYTES, MILESTONE_BYTES] = [
  60_000, 20_000, 7000, 2400, 1400, 2200, 1400,
];

const ROLE_ALIASES: Readonly<Record<string, readonly DebriefRole[]>> = {
  all: DEBRIEF_ROLES,
  examiners: ["examiner-draft", "examiner"],
  judges: ["draft-judge", "pairwise-judge", "rejection-judge"],
};

export function parseDebriefRoles(raw = "all"): readonly DebriefRole[] {
  const picked = raw.split(",").flatMap((part) => {
    const token = part.trim().toLowerCase();
    const roles = ROLE_ALIASES[token] ?? DEBRIEF_ROLES.filter((role) => role === token);
    if (roles.length > 0) return roles;
    throw new Error(
      `--roles ${raw}: unknown role ${token} (expected ${[...Object.keys(ROLE_ALIASES), ...DEBRIEF_ROLES].join(", ")})`,
    );
  });
  return [...new Set(picked)];
}

function resolveEffort(raw = "medium"): ThinkingLevel {
  const level = EFFORTS.find((item) => item === raw);
  if (level === undefined) throw new Error(`--effort ${raw}: expected ${EFFORTS.join(", ")}`);
  return level;
}

function judgeReaders({ kind, data: { readers, reader } }: LogEvent): string[] {
  const values = kind === "referee.pair" && Array.isArray(readers) ? readers : [reader];
  return values.filter(isString).filter(Boolean);
}

function samplePairs(pairs: readonly LogEvent[]): readonly LogEvent[] {
  const latest = pairs.toReversed();
  const priority = [
    latest.find(
      ({ data }) =>
        (Array.isArray(data.disagreed) && data.disagreed.length > 0) ||
        data.swap === "skipped" ||
        data.judge === 0,
    ),
    latest.find(({ data }) => isNumber(data.judge) && data.judge >= 1),
    latest.find(({ data }) => isNumber(data.judge) && data.judge <= -1),
  ];
  const selected = new Set(priority.filter((pair) => pair !== undefined));
  for (const pair of latest) {
    if (selected.size >= MAX_JUDGE_SAMPLES) break;
    selected.add(pair);
  }
  return pairs.filter((pair) => selected.has(pair));
}

const milestonesOf =
  (always: readonly string[], own: readonly string[], ids: ReadonlySet<string>) =>
  ({ kind, data }: LogEvent) =>
    always.includes(kind) || (own.includes(kind) && ids.has(asString(data.session) ?? ""));

function discoverSeatTarget(
  events: readonly LogEvent[],
  role: "examiner-draft" | "examiner" | "builder",
): DiscoveredTarget | null {
  if (role === "examiner-draft") {
    const last = eventsOf(events, "draft.started").at(-1)?.event.data;
    const sid = asString(last?.session);
    if (sid === null) return null;
    const ids = new Set([sid]);
    const hasPostFreezeExam = events.some(({ kind }) => kind === "exam.started");
    const homeBase = hasPostFreezeExam ? join("examiner-homes", sid) : "examiner-home";
    return {
      role,
      traceRole: "draft",
      sessionLabel: sid,
      ids,
      model: asString(last?.model),
      archiveSession: hasPostFreezeExam ? sid : undefined,
      homeFiles: ["opening.md", "contract.json", "evaluator.py", "evaluator.ts"].map(
        (file) => [homeBase, file] as const,
      ),
      matchMilestone: milestonesOf(
        ["exam.drafted", "contract.frozen", "campaign.ended"],
        ["draft.started", "draft.finished", "referee.draft", "referee.draft.refused"],
        ids,
      ),
    };
  }
  if (role === "examiner") {
    const starts = eventsOf(events, "exam.started");
    const last = starts.at(-1)?.event.data;
    const lastId = asString(last?.session);
    if (lastId === null) return null;
    const conv = asString(last?.conversation) ?? lastId;
    const grouped = starts.flatMap(({ event: { data } }) => {
      const sid = asString(data.session);
      return sid !== null && (asString(data.conversation) ?? sid) === conv ? [sid] : [];
    });
    const ids = new Set(grouped);
    return {
      role,
      traceRole: "exam",
      sessionLabel: [...new Set([grouped[0], lastId])].join(".."),
      ids,
      model: asString(last?.model),
      homeFiles: ["opening.md", "metrics.json", "reviews.json"].map(
        (file) => ["examiner-home", file] as const,
      ),
      matchMilestone: milestonesOf(
        ["comparison.reported", "harness.promoted", "campaign.ended"],
        ["exam.started", "exam.finished"],
        ids,
      ),
    };
  }
  const last = eventsOf(events, "build.started").at(-1)?.event.data;
  const sid = asString(last?.session);
  if (sid === null) return null;
  const ids = new Set([sid]);
  const latestHarness = asString(
    eventsOf(events, ["build.checkpoint", "build.finished"]).findLast(({ event }) =>
      isString(event.data.harness),
    )?.event.data.harness,
  );
  const homeFiles: (readonly [string, string])[] = [
    [join("memory", sid), "MEMORY.md"],
    ...(latestHarness === null
      ? []
      : [[join("states", latestHarness), join("agent", "BUILT_AGENTS.md")] as const]),
  ];
  return {
    role,
    traceRole: "build",
    sessionLabel: sid,
    ids,
    model: asString(last?.model),
    homeFiles,
    matchMilestone: milestonesOf(
      ["comparison.reported", "harness.promoted", "harness.reverted", "campaign.ended"],
      ["build.started", "build.checkpoint", "build.finished"],
      ids,
    ),
  };
}

function discoverJudgeTarget(
  events: readonly LogEvent[],
  role: "draft-judge" | "pairwise-judge" | "rejection-judge",
): DiscoveredTarget | null {
  const kind =
    role === "draft-judge" ? "referee.draft" : role === "pairwise-judge" ? "referee.pair" : "referee.finding";
  const all = eventsOf(events, kind).map(({ event }) => event);
  const session = asString(all.at(-1)?.data.session);
  const active = all.filter((event) => judgeReaders(event).length > 0);
  const picked =
    role === "draft-judge"
      ? active.filter(({ data }) => asString(data.session) === session)
      : role === "pairwise-judge"
        ? samplePairs(active)
        : active.slice(-MAX_JUDGE_SAMPLES);
  const last = picked.at(-1);
  if (last === undefined) return null;
  const ids = new Set(picked.flatMap(judgeReaders));
  const milestones = new Set(picked);
  if (role === "rejection-judge") {
    const nextFinding = new Map<unknown, boolean>();
    for (const { event } of eventsOf(events, ["referee.refused", "referee.finding"]).toReversed()) {
      const { solve, reader } = event.data;
      if (event.kind === "referee.finding") nextFinding.set(solve, milestones.has(event));
      else if (isString(reader) ? ids.has(reader) : nextFinding.get(solve) === true) milestones.add(event);
    }
  }
  const sessionLabel =
    role === "draft-judge"
      ? `${session ?? "draft"} (${String(ids.size)} ${ids.size === 1 ? "pass" : "passes"})`
      : `${String(picked.length)}/${String(active.length)} ${role === "pairwise-judge" ? "pairs" : "audits"}`;
  return {
    role,
    traceRole: "referee",
    sessionLabel,
    ids,
    model: asString(last.data.model) ?? openingOf(events)?.seats.reviewer?.model ?? null,
    homeFiles: [],
    matchMilestone: (event) =>
      milestones.has(event) ||
      (role === "draft-judge" &&
        event.kind === "referee.draft.refused" &&
        asString(event.data.session) === session),
  };
}

function safeReadContained(root: string, rel: string): string | null {
  const full = join(root, rel);
  return isContainedRegularFile(root, full) ? readFileSync(full, "utf8") : null;
}

function readArchivedHomeFile(campaignDir: string, session: string, rel: string): string | null {
  const raw = safeReadContained(campaignDir, join("examiner-homes", `${session}.json`));
  const entries = raw === null ? null : asRecord(capturedJsonParse(raw))?.entries;
  if (!Array.isArray(entries)) return null;
  const digest = asString(entries.map(asRecord).find((entry) => entry?.path === rel)?.sha256);
  return digest === null ? null : safeReadContained(campaignDir, join("examiner-homes", "objects", digest));
}

function withinBytes<T extends { readonly text: string }>(blocks: Iterable<T>, budget: number): readonly T[] {
  const kept: T[] = [];
  let left = budget + 2;
  for (const block of blocks) {
    left -= Buffer.byteLength(block.text) + 2;
    if (left < 0) break;
    kept.push(block);
  }
  return kept;
}

function homeSnapshotOf(campaignDir: string, target: DiscoveredTarget): string {
  const heading = "## Active Home Files Snapshot\n\n";
  const files = target.homeFiles.flatMap(([sub, rel]) => {
    const raw =
      target.archiveSession === undefined
        ? safeReadContained(campaignDir, join(sub, rel))
        : readArchivedHomeFile(campaignDir, target.archiveSession, rel);
    if (raw === null) return [];
    const text = `### \`${sub}/${rel}\`\n\`\`\`\n${boundText(raw, FILE_BYTES).shown}\n\`\`\``;
    return [{ text }];
  });
  const kept = withinBytes(files, HOME_BYTES - Buffer.byteLength(heading)).map(({ text }) => text);
  return kept.length === 0 ? "" : `${heading}${kept.join("\n\n")}`;
}

const BUILDER_FIELDS = ["session", "reading", "screened", "ending", "harness"];
const BUILDER_TALLIES = ["wins", "losses", "ties", "p"];
const scalarsOf = (data: JsonObject | null, fields: readonly string[]) =>
  Object.fromEntries(
    Object.entries(data ?? {}).filter(([key, value]) => fields.includes(key) && !isObject(value)),
  );

function projectMilestone(role: DebriefRole, { data }: LogEvent): string {
  const shown =
    role === "builder"
      ? { ...scalarsOf(data, BUILDER_FIELDS), ...scalarsOf(asRecord(data.scored), BUILDER_TALLIES) }
      : data;
  return boundText(capturedJsonStringify(shown), MILESTONE_BYTES).shown;
}

function formatTraceBlock(item: Turn | Call): string | null {
  const at = `${item.id} T${String(item.turn ?? "?")}`;
  if (item.part === "turn") {
    const body = item.text.trim();
    if (body === "" && item.error === null) return null;
    const err = item.error === null ? "" : `\nError: ${boundText(item.error, OUTPUT_BYTES).shown}`;
    return `### [${at}] Assistant\n${boundText(body, TURN_BYTES).shown}${err}`;
  }
  const err = item.isError ? " [ERROR]" : "";
  const args = boundText(capturedJsonStringify(item.args), ARGS_BYTES).shown;
  const output = boundText(item.text, OUTPUT_BYTES).shown;
  return `### [${at}] Tool \`${item.tool}\`${err}\nArgs: \`${args}\`\nOutput:\n\`\`\`\n${output}\n\`\`\``;
}

function activeWindowOf(
  events: readonly LogEvent[],
  traces: ReturnType<typeof tracesIn>,
  target: DiscoveredTarget,
) {
  const compactKind = `${target.traceRole}.compacted`;
  const compactById = new Map<string, number>();
  const milestones: string[] = [];
  for (const [index, event] of events.entries()) {
    if (event.kind === compactKind) {
      const sid = asString(target.traceRole === "referee" ? event.data.reader : event.data.session);
      const failed = event.data.error !== null && event.data.error !== undefined;
      if (!failed && sid !== null && target.ids.has(sid)) compactById.set(sid, index);
    }
    if (target.matchMilestone(event)) {
      milestones.push(`[Event ${String(index)} ${event.kind}] ${projectMilestone(target.role, event)}`);
    }
  }
  const compactedAt = compactById.size === 0 ? null : Math.max(...compactById.values());
  const blocks = traces.flatMap((item) => {
    if (item.seat !== target.traceRole || !target.ids.has(item.id) || item.part === "compacted") return [];
    const cutoff = target.role === "examiner" ? (compactedAt ?? undefined) : compactById.get(item.id);
    if (cutoff !== undefined && item.index < cutoff) return [];
    const formatted = formatTraceBlock(item);
    return formatted === null ? [] : [{ id: item.id, text: formatted }];
  });
  const newest =
    target.traceRole === "referee" ? new Map(blocks.map((block) => [block.id, block])).values() : [];
  const kept = new Set(withinBytes(new Set([...newest, ...blocks.toReversed()]), WINDOW_BYTES));
  return {
    compactedAt,
    retainedBlocks: kept.size,
    totalBlocks: blocks.length,
    milestones: milestones.slice(-20),
    blocks: blocks.filter((block) => kept.has(block)).map((block) => block.text),
  };
}

function buildPrompt(input: {
  readonly campaign: string;
  readonly target: DiscoveredTarget;
  readonly window: ReturnType<typeof activeWindowOf>;
  readonly home: string;
  readonly question?: string | undefined;
}): { readonly system: string; readonly opening: string } {
  const { campaign, target, window: win, home, question } = input;
  const isJudge = target.role.endsWith("-judge");
  const questions = isJudge
    ? [
        "1. **Most blocking & what is lacking in judging:** What was most blocking to you during this session, and what is lacking about judging or auditing here?",
        "2. **Distortions, thresholds, and friction:** Where did thresholds, revision scoping, extract truncation, tool schemas, or bias pressure distort your verdicts or waste turns?",
        "3. **What to remove or consolidate:** Which judging or auditing mechanisms should be removed, consolidated, or simplified rather than adding new components?",
      ]
    : [
        "1. **Most blocking in this session:** What was most blocking to you (host gates, refusals, tool schemas, waiting/latency, compaction, or missing signal)?",
        "2. **Contradictions, risks, and self-critique:** Where did you face conflicting incentives, redundant ceremony, or wasted turns, and what risks or blind spots did you notice in your own work?",
        "3. **What to remove or consolidate:** Which host mechanisms, rules, or prompt constraints should be removed, consolidated, or simplified rather than adding new components?",
      ];
  const compNote =
    win.compactedAt === null
      ? "no compaction recorded"
      : `last compaction at event ${String(win.compactedAt)}`;
  return {
    system:
      "You are stepping out of role after an Anabasis campaign session to give a candid first-person self-debrief grounded strictly in your reconstructed active context. You have no tools; answer directly in plain European English markdown.\n" +
      "WRI output wall: never quote verbatim task prompts, submitted answers, hidden values, check failure messages, or raw tool traces; cite event kinds, session/solve ids, 8-char digests, counts, and tool names instead.",
    opening: [
      `Campaign: \`${campaign}\` · Role: \`${target.role}\` (${target.sessionLabel})`,
      question === undefined || question.trim() === ""
        ? "Answer candidly in first person from your active session context below:"
        : `Operator question: ${question.trim()}\n\nAnswer that question directly first, then cover:`,
      ...questions,
      ...(home === "" ? [] : ["", home]),
      ...(win.milestones.length === 0 ? [] : ["", "## Session Milestones", win.milestones.join("\n")]),
      "",
      "## Reconstructed Active Context",
      `Active post-compaction window: ${String(win.retainedBlocks)} of ${String(win.totalBlocks)} trace blocks retained (${compNote}).`,
      "",
      win.blocks.join("\n\n"),
    ].join("\n"),
  };
}

function readyModel(name: string): Model<Api> {
  const model = modelNamed(name);
  const codex = model.provider === CODEX ? codexAuthStatus() : "ready";
  if (codex === "ready") return model;
  throw new Error(`codex auth is ${codex} for ${name}; renew with \`codex exec\``);
}

async function runLiveDebrief(call: DebriefCall) {
  const turns: AssistantMessage[] = [];
  const claudeTokens = Object.keys(runtimeProcess.env).filter((key) => CLAUDE_TOKEN_KEY.test(key));
  const run = await runAgent({
    id: `wri-debrief-${crypto.randomUUID()}`,
    model: readyModel(call.model),
    effort: call.effort,
    system: call.system,
    opening: call.opening,
    tools: [],
    turns,
    most: 1,
    stops: [AbortSignal.timeout(TIMEOUT_MS)],
    models: (home, shutdown, cwd) => {
      const { claude, antigravity } = sweepOptions(home, undefined, shutdown, cwd);
      return backends({
        claude: { ...claude, webSearch: false },
        antigravity: {
          ...antigravity,
          webSearch: false,
          env: Object.fromEntries(claudeTokens.map((key) => [key, undefined])),
        },
      });
    },
  });
  const text = turns
    .flatMap((turn) => textsOf(turn.content))
    .join("\n")
    .trim();
  const crash = run.cut ? `debrief timed out after ${String(TIMEOUT_MS / 1000)}s` : run.crash;
  return { text, billed: run.spent.billed, crash: crash ?? (text === "" ? "empty reply" : null) };
}

function formatRow(e: DebriefEntry): string {
  const cells =
    e.status === "skipped"
      ? ["-", "-", "none", "-", "-", INACTIVE]
      : [
          e.session,
          e.model,
          e.compactedAt === null ? "none" : `ev ${String(e.compactedAt)}`,
          `${String(e.retainedBlocks)}/${String(e.totalBlocks)}`,
          `$${e.billed.toFixed(2)}`,
          `\`${e.outPath}\``,
        ];
  return `| ${[e.campaign, e.role, e.status, ...cells].join(" | ")} |`;
}

function formatIndex(rows: readonly string[]): string {
  return [
    "# Agent self-debriefs",
    "",
    "Friction leads from active post-compaction agent contexts. Verify against raw logs and `HEAD`; never quote protected text in WRI reports.",
    "",
    "| campaign | role | status | session | model | compaction | blocks | billed | file |",
    INDEX_RULE,
    ...rows,
    "",
  ].join("\n");
}

type DebriefInput = {
  readonly campaigns: readonly { readonly name: string; readonly log: string }[];
  readonly out: string;
  readonly roles: readonly DebriefRole[];
  readonly modelOverride?: string | undefined;
  readonly effort?: string | undefined;
  readonly login?: string | undefined;
  readonly question?: string | undefined;
};

function planCampaign(
  campaign: { readonly name: string; readonly log: string },
  input: DebriefInput,
): DebriefEntry[] {
  const effort = resolveEffort(input.effort);
  const override = input.modelOverride === undefined ? null : modelOf(input.modelOverride).id;
  const events = read(campaign.log);
  const traces = tracesIn(events);
  return input.roles.map((role) => {
    const target =
      role === "examiner-draft" || role === "examiner" || role === "builder"
        ? discoverSeatTarget(events, role)
        : discoverJudgeTarget(events, role);
    const named = { campaign: campaign.name, role };
    if (target === null) return { ...named, status: "skipped" };
    const model = override ?? target.model;
    if (model === null) {
      throw new Error(`could not infer model for ${campaign.name} ${role}; pass --model <provider>/<id>`);
    }
    const window = activeWindowOf(events, traces, target);
    const home = homeSnapshotOf(dirname(campaign.log), target);
    const prompt = buildPrompt({ campaign: campaign.name, target, window, home, question: input.question });
    const file = input.campaigns.length > 1 ? `${campaign.name}-${role}.md` : `${role}.md`;
    return {
      ...named,
      status: "dry-run",
      session: target.sessionLabel,
      model,
      compactedAt: window.compactedAt,
      retainedBlocks: window.retainedBlocks,
      totalBlocks: window.totalBlocks,
      billed: 0,
      outPath: join(input.out, DEBRIEF_DIR, file),
      crash: null,
      prompt: { model, effort, ...prompt },
    };
  });
}

type DebriefResult = { readonly entry: DebriefEntry; readonly text: string };

async function interview(planned: DebriefEntry): Promise<DebriefResult> {
  if (planned.status === "skipped") return { entry: planned, text: "" };
  const { text, billed, crash } = await runLiveDebrief(planned.prompt);
  return { entry: { ...planned, status: crash === null ? "completed" : "failed", billed, crash }, text };
}

function renderDebriefDoc(
  e: Exclude<DebriefEntry, { readonly status: "skipped" }>,
  text: string,
  question: string | undefined,
): string {
  return [
    `# Agent self-debrief: ${e.role} (${e.session})`,
    "",
    "> Local WRI friction lead. Verify every claim against raw logs and `HEAD`; never copy excerpts into WRI reports, tracked files, or PRs.",
    "",
    `- **Campaign:** ${e.campaign}`,
    `- **Model:** ${e.model} (${e.prompt.effort})`,
    `- **Compaction:** ${e.compactedAt === null ? "none" : `event ${String(e.compactedAt)}`}`,
    `- **Active context:** ${String(e.retainedBlocks)}/${String(e.totalBlocks)} trace blocks`,
    `- **Debrief billed:** $${e.billed.toFixed(2)}`,
    ...(question === undefined ? [] : [`- **Operator question:** ${question.trim()}`]),
    ...(e.crash === null ? [] : [`- **Crash, so the reply may be incomplete:** ${e.crash}`]),
    "",
    "---",
    "",
    text,
    "",
  ].join("\n");
}

function priorIndexRows(out: string): Map<string, string> {
  const rows = safeReadContained(out, join(DEBRIEF_DIR, INDEX_FILE))?.split(`${INDEX_RULE}\n`)[1] ?? "";
  return new Map(
    rows
      .split("\n")
      .filter((line) => line.startsWith("| "))
      .map((line) => [line.split(" | ", 2).join(" | "), line]),
  );
}

function publishDebriefs({ out, question }: DebriefInput, results: readonly DebriefResult[]): string {
  mkdirSync(out, { recursive: true });
  const dir = assertContainedNoSymlink(out, join(out, DEBRIEF_DIR));
  mkdirSync(dir, { recursive: true });
  const indexPath = assertContainedNoSymlink(out, join(dir, INDEX_FILE));
  const lockPath = assertContainedNoSymlink(out, join(dir, INDEX_LOCK));
  return withFileLock(lockPath, () => {
    const merged = priorIndexRows(out);
    for (const { entry, text } of results) {
      if (entry.status !== "skipped") {
        replaceFile(assertContainedNoSymlink(out, entry.outPath), renderDebriefDoc(entry, text, question));
      }
      merged.set(`| ${entry.campaign} | ${entry.role}`, formatRow(entry));
    }
    replaceFile(indexPath, formatIndex([...merged.values()]));
    return indexPath;
  });
}

export const planDebriefs = (input: DebriefInput): readonly DebriefEntry[] =>
  input.campaigns.flatMap((campaign) => planCampaign(campaign, input));

export async function runWriDebrief(
  input: DebriefInput,
): Promise<{ readonly entries: readonly DebriefEntry[]; readonly indexPath: string }> {
  const digests = () => input.campaigns.map(({ log }) => sha256(readFileSync(log))).join(" ");
  const before = digests();
  const planned = planDebriefs(input);
  const served = planned.flatMap((e) => (e.status === "skipped" ? [] : [readyModel(e.model).provider]));
  if (input.login !== undefined && served.includes(CLAUDE)) {
    Object.assign(runtimeProcess.env, loginEnv(runtimeProcess.env, input.login));
  }
  const results = await pooled(planned, CONCURRENCY, interview);
  if (digests() !== before) throw new Error("debrief mutated a campaign log");
  return { entries: results.map(({ entry }) => entry), indexPath: publishDebriefs(input, results) };
}

export function debriefsSummaryOf(out: string): string {
  return (
    safeReadContained(out, join(DEBRIEF_DIR, INDEX_FILE))?.trim() ??
    "No agent self-debriefs recorded (run `bun run wri debrief --out <dir>` to interview active Examiner, Builder, and Judge contexts)."
  );
}
