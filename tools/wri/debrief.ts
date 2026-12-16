import type { Api, AssistantMessage, Model, ThinkingLevel } from "@earendil-works/pi-ai";
import { antigravityExecutable, servedByAntigravity } from "#src/agent/backends/antigravity-auth.ts";
import { codexAuthStatus } from "#src/agent/backends/codex-auth.ts";
import { backends, CODEX } from "#src/agent/backends/models.ts";
import { type AgentRun, runAgent, textsOf } from "#src/agent/session.ts";
import { openingOf } from "#src/campaign/opening.ts";
import { eventsOf, type LogEvent, read } from "#src/kernel/log.ts";
import { type Call, type TraceRole, tracesIn, type Turn } from "#src/kernel/trace.ts";
import { boundText } from "#src/meta/bounded-text.ts";
import { sha256 } from "#src/meta/digest.ts";
import { mkdirSync, readFileSync, replaceFile, withFileLock } from "#src/meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { asRecord, asString, isNumber, isString } from "#src/meta/json-shape.ts";
import { dirname, join } from "#src/meta/path.ts";
import { assertContainedNoSymlink, isContainedRegularFile } from "#src/meta/path-containment.ts";
import { pooled } from "#src/meta/pool.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import { modelNamed, sweepOptions } from "#tools/campaign/campaign.ts";
import { seats as seatFlags } from "#tools/runs/fresh.ts";
import { loginEnv } from "#tools/runs/manage.ts";
import { seatFlagsOf } from "#tools/runs/receipt.ts";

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
type DebriefReply = { readonly text: string; readonly billed: number; readonly crash: string | null };

interface DebriefEntry {
  readonly campaign: string;
  readonly role: DebriefRole;
  readonly status: "completed" | "failed" | "dry-run" | "skipped";
  readonly session: string | null;
  readonly model: string | null;
  readonly compactedAt: number | null;
  readonly retainedBlocks: number;
  readonly totalBlocks: number;
  readonly billed: number;
  readonly outPath: string | null;
  readonly crash: string | null;
  readonly reason: string | null;
  readonly prompt?: DebriefCall | undefined;
}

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

const [DEBRIEF_DIR, INDEX_FILE, INDEX_LOCK] = ["debriefs", "INDEX.md", ".index.lock"];
const EFFORTS: readonly ThinkingLevel[] = ["low", "medium", "high", "xhigh"];
const CLAUDE_TOKEN_KEY = /^CLAUDE_CODE_OAUTH_TOKEN\d*$/u;
let envQueue: Promise<void> = Promise.resolve();
const [TIMEOUT_MS, CONCURRENCY, MAX_JUDGE_SAMPLES] = [180_000, 4, 3];
const [WINDOW_BYTES, HOME_BYTES, FILE_BYTES, TURN_BYTES, ARGS_BYTES, OUTPUT_BYTES, MILESTONE_BYTES] = [
  60_000, 20_000, 7000, 2400, 1400, 2200, 1400,
];

const MODEL_ALIASES: Readonly<Record<string, string>> = {
  astra: "openai-codex/gpt-6.3-astra",
  "gpt-6.3-astra": "openai-codex/gpt-6.3-astra",
  sol: "openai-codex/gpt-6.2-sol",
  "gpt-6.2-sol": "openai-codex/gpt-6.2-sol",
};

const ROLE_ALIASES: Readonly<Record<string, readonly DebriefRole[]>> = {
  all: DEBRIEF_ROLES,
  active: DEBRIEF_ROLES,
  examiners: ["examiner-draft", "examiner"],
  judges: ["draft-judge", "pairwise-judge", "rejection-judge"],
};

export function parseDebriefRoles(raw: string | undefined): readonly DebriefRole[] {
  if (raw === undefined || raw.trim() === "") return DEBRIEF_ROLES;
  const picked = new Set<DebriefRole>();
  for (const token of raw.split(",").map((part) => part.trim().toLowerCase())) {
    if (token === "") continue;
    const expanded = ROLE_ALIASES[token];
    if (expanded !== undefined) {
      for (const role of expanded) picked.add(role);
      continue;
    }
    const role = DEBRIEF_ROLES.find((item) => item === token);
    if (role === undefined) {
      throw new Error(
        `--roles ${raw}: unknown role ${token} (expected all, active, examiners, judges, or ${DEBRIEF_ROLES.join(", ")})`,
      );
    }
    picked.add(role);
  }
  if (picked.size === 0) throw new Error("--roles named no role");
  return [...picked];
}

function resolveModelName(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.includes(",")) {
    throw new Error(`--model ${raw}: debrief takes one model (e.g. opus, astra, or provider/id)`);
  }
  const resolved =
    MODEL_ALIASES[trimmed.toLowerCase()] ??
    (trimmed.includes("/") ? trimmed : seatFlagsOf(seatFlags(trimmed, undefined).seated).builder);
  if (resolved === undefined) throw new Error(`could not resolve debrief model ${trimmed}`);
  return resolved;
}

function resolveEffort(raw: string | undefined): ThinkingLevel {
  const level = EFFORTS.find((item) => item === (raw ?? "medium"));
  if (level === undefined) throw new Error(`--effort ${raw ?? ""}: expected ${EFFORTS.join(", ")}`);
  return level;
}

function lastTurnModel(
  traces: ReturnType<typeof tracesIn>,
  role: TraceRole,
  ids: ReadonlySet<string>,
): string | null {
  const found = traces.findLast(
    (item): item is Turn =>
      item.part === "turn" && item.seat === role && ids.has(item.id) && item.model !== null,
  );
  return found?.model ?? null;
}

function pairReadersOf(event: LogEvent): string[] {
  const { readers, reader } = event.data;
  if (Array.isArray(readers)) return readers.filter(isString).filter((id) => id !== "");
  return isString(reader) && reader !== "" ? [reader] : [];
}

function pickPairwiseEvents(events: readonly LogEvent[]): {
  readonly picked: readonly LogEvent[];
  readonly totalActive: number;
} {
  const pairs = eventsOf(events, "referee.pair")
    .map(({ event }) => event)
    .filter((event) => pairReadersOf(event).length > 0);
  if (pairs.length <= MAX_JUDGE_SAMPLES) return { picked: pairs, totalActive: pairs.length };
  const picked: LogEvent[] = [];
  const take = (found: LogEvent | undefined) => {
    if (found !== undefined && !picked.includes(found)) picked.push(found);
  };
  take(
    pairs.findLast(({ data }) => {
      const disagreed = Array.isArray(data.disagreed) && data.disagreed.length > 0;
      return disagreed || data.swap === "skipped" || data.judge === 0;
    }),
  );
  take(pairs.findLast(({ data }) => isNumber(data.judge) && data.judge > 0));
  take(pairs.findLast(({ data }) => isNumber(data.judge) && data.judge < 0));
  for (const pair of pairs.toReversed()) {
    if (picked.length >= MAX_JUDGE_SAMPLES) break;
    take(pair);
  }
  return { picked, totalActive: pairs.length };
}

function discoverSeatTarget(
  events: readonly LogEvent[],
  traces: ReturnType<typeof tracesIn>,
  role: "examiner-draft" | "examiner" | "builder",
): DiscoveredTarget | null {
  const seats = openingOf(events)?.seats;
  if (role === "examiner-draft") {
    const last = eventsOf(events, "draft.started").at(-1)?.event.data;
    const sid = asString(last?.session);
    if (sid === null) return null;
    const ids = new Set([sid]);
    const hasPostFreezeExam = eventsOf(events, "exam.started").length > 0;
    const homeBase = hasPostFreezeExam ? join("examiner-homes", sid) : "examiner-home";
    return {
      role,
      traceRole: "draft",
      sessionLabel: sid,
      ids,
      model: asString(last?.model) ?? seats?.examiner?.model ?? lastTurnModel(traces, "draft", ids),
      archiveSession: hasPostFreezeExam ? sid : undefined,
      homeFiles: ["opening.md", "contract.json", "evaluator.py", "evaluator.ts"].map(
        (file) => [homeBase, file] as const,
      ),
      matchMilestone: ({ kind, data }) =>
        ["exam.drafted", "contract.frozen", "campaign.ended"].includes(kind) ||
        (["draft.started", "draft.finished", "referee.draft", "referee.draft.refused"].includes(kind) &&
          asString(data.session) === sid),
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
      sessionLabel: grouped.length > 1 ? `${grouped[0] ?? lastId}..${lastId}` : lastId,
      ids,
      model: asString(last?.model) ?? seats?.examiner?.model ?? lastTurnModel(traces, "exam", ids),
      homeFiles: ["opening.md", "metrics.json", "reviews.json"].map(
        (file) => ["examiner-home", file] as const,
      ),
      matchMilestone: ({ kind, data }) =>
        ["comparison.reported", "harness.promoted", "campaign.ended"].includes(kind) ||
        (["exam.started", "exam.finished"].includes(kind) && ids.has(asString(data.session) ?? "")),
    };
  }
  const last = eventsOf(events, "build.started").at(-1)?.event.data;
  const sid = asString(last?.session);
  if (sid === null) return null;
  const ids = new Set([sid]);
  const latestHarness = asString(
    events.findLast(
      ({ kind, data }) =>
        (kind === "build.checkpoint" || kind === "build.finished") &&
        asString(data.session) === sid &&
        isString(data.harness) &&
        data.harness !== "",
    )?.data.harness,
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
    model: asString(last?.model) ?? seats?.builder?.model ?? lastTurnModel(traces, "build", ids),
    homeFiles,
    matchMilestone: ({ kind, data }) =>
      ["comparison.reported", "harness.promoted", "harness.reverted", "campaign.ended"].includes(kind) ||
      (["build.started", "build.checkpoint", "build.finished"].includes(kind) &&
        asString(data.session) === sid),
  };
}

function discoverJudgeTarget(
  events: readonly LogEvent[],
  traces: ReturnType<typeof tracesIn>,
  role: "draft-judge" | "pairwise-judge" | "rejection-judge",
): DiscoveredTarget | null {
  const reviewerModel = openingOf(events)?.seats.reviewer?.model ?? null;
  if (role === "draft-judge") {
    const drafts = eventsOf(events, "referee.draft").map(({ event }) => event);
    const lastSession = asString(drafts.at(-1)?.data.session);
    const scoped = lastSession === null ? drafts : drafts.filter(({ data }) => data.session === lastSession);
    const ids = new Set(scoped.flatMap(({ data }) => (isString(data.reader) ? [data.reader] : [])));
    if (ids.size === 0) return null;
    return {
      role,
      traceRole: "referee",
      sessionLabel: `${lastSession ?? "draft"} (${String(ids.size)} ${ids.size === 1 ? "pass" : "passes"})`,
      ids,
      model: asString(scoped.at(-1)?.data.model) ?? reviewerModel ?? lastTurnModel(traces, "referee", ids),
      homeFiles: [],
      matchMilestone: ({ kind, data }) =>
        (kind === "referee.draft" && ids.has(asString(data.reader) ?? "")) ||
        (kind === "referee.draft.refused" &&
          (lastSession === null || asString(data.session) === lastSession)),
    };
  }
  if (role === "pairwise-judge") {
    const { picked, totalActive } = pickPairwiseEvents(events);
    const ids = new Set(picked.flatMap(pairReadersOf));
    if (ids.size === 0) return null;
    return {
      role,
      traceRole: "referee",
      sessionLabel: `${String(picked.length)}/${String(totalActive)} pairs`,
      ids,
      model: asString(picked.at(-1)?.data.model) ?? reviewerModel ?? lastTurnModel(traces, "referee", ids),
      homeFiles: [],
      matchMilestone: ({ kind, data }) =>
        kind === "referee.pair" && pairReadersOf({ at: "", kind, data }).some((id) => ids.has(id)),
    };
  }
  const findings = eventsOf(events, "referee.finding")
    .map(({ event }) => event)
    .filter(({ data }) => isString(data.reader) && data.reader !== "");
  const sampled = findings.slice(-MAX_JUDGE_SAMPLES);
  const ids = new Set(sampled.flatMap(({ data }) => (isString(data.reader) ? [data.reader] : [])));
  if (ids.size === 0) return null;
  const solves = new Set(sampled.flatMap(({ data }) => (isString(data.solve) ? [data.solve] : [])));
  return {
    role,
    traceRole: "referee",
    sessionLabel: `${String(sampled.length)}/${String(findings.length)} audits`,
    ids,
    model: asString(sampled.at(-1)?.data.model) ?? reviewerModel ?? lastTurnModel(traces, "referee", ids),
    homeFiles: [],
    matchMilestone: ({ kind, data }) =>
      (kind === "referee.finding" && ids.has(asString(data.reader) ?? "")) ||
      (kind === "referee.refused" && solves.has(asString(data.solve) ?? "")),
  };
}

function safeReadContained(root: string, rel: string): string | null {
  const full = join(root, rel);
  if (!isContainedRegularFile(root, full)) return null;
  try {
    return readFileSync(full, "utf8");
  } catch {
    return null;
  }
}

function readArchivedHomeFile(campaignDir: string, session: string, rel: string): string | null {
  const raw = safeReadContained(campaignDir, join("examiner-homes", `${session}.json`));
  if (raw === null) return null;
  try {
    const entries = asRecord(capturedJsonParse(raw))?.entries;
    if (!Array.isArray(entries)) return null;
    for (const item of entries) {
      const rec = asRecord(item);
      if (rec?.kind === "file" && rec.path === rel && isString(rec.sha256)) {
        return safeReadContained(campaignDir, join("examiner-homes", "objects", rec.sha256));
      }
    }
    return null;
  } catch {
    return null;
  }
}

function homeSnapshotOf(campaignDir: string, target: DiscoveredTarget): string {
  const parts: string[] = [];
  let used = 0;
  for (const [sub, rel] of target.homeFiles) {
    const raw =
      (target.archiveSession === undefined
        ? null
        : readArchivedHomeFile(campaignDir, target.archiveSession, rel)) ??
      safeReadContained(campaignDir, join(sub, rel));
    if (raw === null) continue;
    const block = `### \`${sub}/${rel}\`\n\`\`\`\n${boundText(raw, FILE_BYTES).shown}\n\`\`\``;
    if (used + Buffer.byteLength(block) > HOME_BYTES && parts.length > 0) break;
    parts.push(block);
    used += Buffer.byteLength(block);
  }
  return parts.length === 0 ? "" : `## Active Home Files Snapshot\n\n${parts.join("\n\n")}`;
}

function projectMilestone(role: DebriefRole, event: LogEvent): string {
  if (role !== "builder") return boundText(capturedJsonStringify(event.data), MILESTONE_BYTES).shown;
  const { kind, data } = event;
  const scored = kind === "comparison.reported" ? asRecord(data.scored) : null;
  const safe =
    kind === "comparison.reported"
      ? {
          session: asString(data.session),
          reading: asString(data.reading),
          screened: data.screened === true,
          ...(scored === null
            ? {}
            : { scored: { wins: scored.wins, losses: scored.losses, ties: scored.ties, p: scored.p } }),
        }
      : kind === "campaign.ended"
        ? { ending: asString(data.ending) }
        : kind === "build.finished"
          ? {
              session: asString(data.session),
              ending: asString(data.ending),
              harness: asString(data.harness),
            }
          : kind === "build.started" || kind === "build.checkpoint"
            ? { session: asString(data.session), harness: asString(data.harness) }
            : { harness: asString(data.harness), previous: asString(data.previous), to: asString(data.to) };
  return boundText(capturedJsonStringify(safe), MILESTONE_BYTES).shown;
}

function formatTraceBlock(item: Turn | Call): string | null {
  const turnLabel = item.turn === null ? "?" : String(item.turn);
  if (item.part === "turn") {
    const body = item.text.trim();
    if (body === "" && item.error === null) return null;
    const err = item.error === null ? "" : `\nError: ${item.error}`;
    return `### [${item.id} T${turnLabel}] Assistant\n${boundText(body, TURN_BYTES).shown}${err}`;
  }
  const err = item.isError ? " [ERROR]" : "";
  const args = boundText(capturedJsonStringify(item.args), ARGS_BYTES).shown;
  const output = boundText(item.text, OUTPUT_BYTES).shown;
  return `### [${item.id} T${turnLabel}] Tool \`${item.tool}\`${err}\nArgs: \`${args}\`\nOutput:\n\`\`\`\n${output}\n\`\`\``;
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
    return formatted === null ? [] : [formatted];
  });
  const kept: string[] = [];
  let bytes = 0;
  for (const block of blocks.toReversed()) {
    const size = Buffer.byteLength(block);
    if (bytes + size > WINDOW_BYTES && kept.length > 0) break;
    kept.push(block);
    bytes += size;
  }
  kept.reverse();
  return {
    compactedAt,
    retainedBlocks: kept.length,
    totalBlocks: blocks.length,
    milestones: milestones.slice(-20),
    blocks: kept,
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

async function runLiveDebrief(call: DebriefCall): Promise<DebriefReply> {
  const model: Model<Api> = modelNamed(call.model);
  if (model.provider === CODEX && codexAuthStatus() !== "ready") {
    throw new Error(`codex auth is ${codexAuthStatus()} for ${call.model}; renew with \`codex exec\``);
  }
  const turns: AssistantMessage[] = [];
  const timer = AbortSignal.timeout(TIMEOUT_MS);
  const run: AgentRun = await runAgent({
    id: `wri-debrief-${crypto.randomUUID()}`,
    model,
    effort: call.effort,
    system: call.system,
    opening: call.opening,
    tools: [],
    turns,
    most: 1,
    stops: [timer],
    models: (home, shutdown, cwd) =>
      backends({
        claude: { ...sweepOptions(home, undefined, shutdown, cwd).claude, webSearch: false, cacheTtl: "5m" },
        antigravity: { executable: antigravityExecutable(), webSearch: false },
      }),
  });
  const text = turns
    .flatMap((turn) => textsOf(turn.content))
    .join("\n")
    .trim();
  const timeoutCrash =
    run.cut && timer.aborted ? `debrief timed out after ${String(TIMEOUT_MS / 1000)}s` : null;
  return { text, billed: run.spent.billed, crash: run.crash ?? run.thrown ?? timeoutCrash };
}

async function withDebriefEnv<T>(
  login: string | undefined,
  group: "claude" | "antigravity" | "other",
  work: () => Promise<T>,
): Promise<T> {
  const prev = envQueue;
  let release = () => {};
  envQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  const saved = new Map<string, string | undefined>();
  const setEnv = (key: string, value: string | undefined) => {
    if (!saved.has(key)) saved.set(key, runtimeProcess.env[key]);
    if (value === undefined) Reflect.deleteProperty(runtimeProcess.env, key);
    else runtimeProcess.env[key] = value;
  };
  try {
    if (group === "claude" && login !== undefined) {
      const env = loginEnv(runtimeProcess.env, login);
      setEnv("CLAUDE_CODE_OAUTH_TOKEN", env.CLAUDE_CODE_OAUTH_TOKEN);
      setEnv("ANA_LOGIN", env.ANA_LOGIN);
    } else if (group === "antigravity") {
      for (const key of Object.keys(runtimeProcess.env)) {
        if (CLAUDE_TOKEN_KEY.test(key)) setEnv(key, undefined);
      }
    }
    return await work();
  } finally {
    for (const [key, prior] of saved) {
      if (prior === undefined) Reflect.deleteProperty(runtimeProcess.env, key);
      else runtimeProcess.env[key] = prior;
    }
    release();
  }
}

function formatRow(e: DebriefEntry): string {
  const cells = [
    e.campaign,
    e.role,
    e.status,
    e.session ?? "-",
    e.model ?? "-",
    e.compactedAt === null ? "none" : `ev ${String(e.compactedAt)}`,
    e.status === "skipped" ? "-" : `${String(e.retainedBlocks)}/${String(e.totalBlocks)}`,
    e.status === "completed" || e.status === "failed" ? `$${e.billed.toFixed(2)}` : "-",
    e.outPath === null ? (e.reason ?? "-") : `\`${e.outPath}\``,
  ];
  return `| ${cells.join(" | ")} |`;
}

function formatIndex(rows: readonly string[]): string {
  return [
    "# Agent self-debriefs",
    "",
    "Friction leads from active post-compaction agent contexts. Verify against raw logs and `HEAD`; never quote protected text in WRI reports.",
    "",
    "| campaign | role | status | session | model | compaction | blocks | billed | file |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
}

type PlannedItem =
  | { readonly kind: "skip"; readonly campaign: string; readonly role: DebriefRole }
  | {
      readonly kind: "run";
      readonly campaign: string;
      readonly role: DebriefRole;
      readonly target: DiscoveredTarget;
      readonly win: ReturnType<typeof activeWindowOf>;
      readonly model: string;
      readonly prompt: { readonly system: string; readonly opening: string };
    };

function planCampaign(
  campaign: { readonly name: string; readonly log: string },
  roles: readonly DebriefRole[],
  override: string | null,
  question: string | undefined,
): { readonly beforeHash: string; readonly items: PlannedItem[] } {
  const beforeHash = sha256(readFileSync(campaign.log));
  const events = read(campaign.log);
  const traces = tracesIn(events);
  const campaignDir = dirname(campaign.log);
  const items = roles.map((role): PlannedItem => {
    const target =
      role === "examiner-draft" || role === "examiner" || role === "builder"
        ? discoverSeatTarget(events, traces, role)
        : discoverJudgeTarget(events, traces, role);
    if (target === null) return { kind: "skip", campaign: campaign.name, role };
    const win = activeWindowOf(events, traces, target);
    if (win.totalBlocks === 0 && win.milestones.length === 0) {
      return { kind: "skip", campaign: campaign.name, role };
    }
    const model = override ?? target.model;
    if (model === null) {
      throw new Error(`could not infer model for ${campaign.name} ${role}; pass --model <provider>/<id>`);
    }
    const home = homeSnapshotOf(campaignDir, target);
    const prompt = buildPrompt({ campaign: campaign.name, target, window: win, home, question });
    return { kind: "run", campaign: campaign.name, role, target, win, model, prompt };
  });
  return { beforeHash, items };
}

function renderDebriefDoc(
  item: Extract<PlannedItem, { readonly kind: "run" }>,
  reply: DebriefReply,
  effort: ThinkingLevel,
  question: string | undefined,
): string {
  const body =
    reply.text !== "" && reply.crash !== null
      ? `> Warning: debrief interrupted (${reply.crash})\n\n${reply.text}`
      : reply.text !== ""
        ? reply.text
        : `(debrief failed: ${reply.crash ?? "empty reply"})`;
  return [
    `# Agent self-debrief: ${item.role} (${item.target.sessionLabel})`,
    "",
    "> Local WRI friction lead. Verify every claim against raw logs and `HEAD`; never copy excerpts into WRI reports, tracked files, or PRs.",
    "",
    `- **Campaign:** ${item.campaign}`,
    `- **Model:** ${item.model} (${effort})`,
    `- **Compaction:** ${item.win.compactedAt === null ? "none" : `event ${String(item.win.compactedAt)}`}`,
    `- **Active context:** ${String(item.win.retainedBlocks)}/${String(item.win.totalBlocks)} trace blocks`,
    `- **Debrief billed:** $${reply.billed.toFixed(2)}`,
    ...(question === undefined ? [] : [`- **Operator question:** ${question.trim()}`]),
    ...(reply.crash === null ? [] : [`- **Crash:** ${reply.crash}`]),
    "",
    "---",
    "",
    body,
    "",
  ].join("\n");
}

type DebriefResult = {
  readonly entry: DebriefEntry;
  readonly staged: { readonly path: string; readonly text: string } | null;
};

const EMPTY_ENTRY = {
  session: null,
  model: null,
  compactedAt: null,
  retainedBlocks: 0,
  totalBlocks: 0,
  billed: 0,
  outPath: null,
  crash: null,
  reason: null,
} as const;

function priorIndexRows(out: string): Map<string, string> {
  const merged = new Map<string, string>();
  const raw = safeReadContained(out, join(DEBRIEF_DIR, INDEX_FILE));
  if (raw === null) return merged;
  for (const line of raw.split("\n")) {
    if (!line.startsWith("| ") || line.startsWith("| campaign |") || line.startsWith("| --- |")) continue;
    const parts = line.slice(2, -2).split(" | ");
    if (parts.length >= 2) merged.set(`${parts[0]}\0${parts[1]}`, line);
  }
  return merged;
}

function publishDebriefs(out: string, results: readonly DebriefResult[]): string {
  mkdirSync(out, { recursive: true });
  const dir = assertContainedNoSymlink(out, join(out, DEBRIEF_DIR));
  mkdirSync(dir, { recursive: true });
  assertContainedNoSymlink(out, dir);
  const indexPath = assertContainedNoSymlink(out, join(dir, INDEX_FILE));
  const lockPath = assertContainedNoSymlink(out, join(dir, INDEX_LOCK));
  return withFileLock(lockPath, () => {
    for (const { staged } of results) {
      if (staged !== null) replaceFile(assertContainedNoSymlink(out, staged.path), staged.text);
    }
    const merged = priorIndexRows(out);
    for (const { entry } of results) merged.set(`${entry.campaign}\0${entry.role}`, formatRow(entry));
    replaceFile(indexPath, formatIndex([...merged.values()]));
    return indexPath;
  });
}

async function runBatchItems(
  planned: readonly PlannedItem[],
  opts: {
    readonly dir: string;
    readonly multi: boolean;
    readonly dryRun: boolean;
    readonly effort: ThinkingLevel;
    readonly login: string | undefined;
    readonly question: string | undefined;
    readonly custom: ((call: DebriefCall) => Promise<DebriefReply>) | undefined;
  },
): Promise<DebriefResult[]> {
  const execute = opts.custom ?? runLiveDebrief;
  const runItem = async (item: PlannedItem): Promise<DebriefResult> => {
    if (item.kind === "skip") {
      return {
        staged: null,
        entry: {
          ...EMPTY_ENTRY,
          campaign: item.campaign,
          role: item.role,
          status: "skipped",
          reason: "not active in log",
        },
      };
    }
    const base = {
      ...EMPTY_ENTRY,
      campaign: item.campaign,
      role: item.role,
      session: item.target.sessionLabel,
      model: item.model,
      compactedAt: item.win.compactedAt,
      retainedBlocks: item.win.retainedBlocks,
      totalBlocks: item.win.totalBlocks,
    };
    const call: DebriefCall = { model: item.model, effort: opts.effort, ...item.prompt };
    if (opts.dryRun) return { staged: null, entry: { ...base, status: "dry-run", prompt: call } };
    const reply = await execute(call);
    const outPath = join(opts.dir, opts.multi ? `${item.campaign}-${item.role}.md` : `${item.role}.md`);
    const failed = reply.crash !== null || reply.text.trim() === "";
    return {
      staged: { path: outPath, text: renderDebriefDoc(item, reply, opts.effort, opts.question) },
      entry: {
        ...base,
        status: failed ? "failed" : "completed",
        billed: reply.billed,
        outPath,
        crash: reply.crash ?? (reply.text.trim() === "" ? "empty reply" : null),
      },
    };
  };
  if (opts.dryRun || opts.custom !== undefined) return await pooled(planned, CONCURRENCY, runItem);
  const groupOf = (item: PlannedItem): "claude" | "antigravity" | "other" => {
    if (item.kind === "skip") return "other";
    const provider = modelNamed(item.model).provider;
    return provider === "claude" ? "claude" : servedByAntigravity(provider) ? "antigravity" : "other";
  };
  const indexed = planned.map((item, idx) => ({ item, idx }));
  const slots = new Map<number, DebriefResult>();
  for (const group of ["claude", "antigravity", "other"] as const) {
    const batch = indexed.filter(({ item }) => groupOf(item) === group);
    if (batch.length === 0) continue;
    const done = await withDebriefEnv(opts.login, group, () =>
      pooled(batch, CONCURRENCY, async ({ item, idx }) => ({ idx, res: await runItem(item) })),
    );
    for (const { idx, res } of done) slots.set(idx, res);
  }
  return indexed.flatMap(({ idx }) => {
    const res = slots.get(idx);
    return res === undefined ? [] : [res];
  });
}

export async function runWriDebrief(input: {
  readonly campaigns: readonly { readonly name: string; readonly log: string }[];
  readonly out: string;
  readonly roles: readonly DebriefRole[];
  readonly modelOverride?: string | undefined;
  readonly effort?: string | undefined;
  readonly login?: string | undefined;
  readonly question?: string | undefined;
  readonly dryRun?: boolean | undefined;
  readonly runModel?: ((call: DebriefCall) => Promise<DebriefReply>) | undefined;
}): Promise<{ readonly entries: readonly DebriefEntry[]; readonly indexPath: string | null }> {
  const effort = resolveEffort(input.effort);
  const override = input.modelOverride === undefined ? null : resolveModelName(input.modelOverride);
  const plans = input.campaigns.map((c) => ({
    log: c.log,
    ...planCampaign(c, input.roles, override, input.question),
  }));
  const dryRun = input.dryRun === true;
  const results = await runBatchItems(
    plans.flatMap(({ items }) => items),
    {
      dir: join(input.out, DEBRIEF_DIR),
      multi: input.campaigns.length > 1,
      dryRun,
      effort,
      login: input.login,
      question: input.question,
      custom: input.runModel,
    },
  );
  for (const { log, beforeHash } of plans) {
    if (sha256(readFileSync(log)) !== beforeHash) throw new Error(`debrief mutated campaign log ${log}`);
  }
  const entries = results.map(({ entry }) => entry);
  return { entries, indexPath: dryRun ? null : publishDebriefs(input.out, results) };
}

export function debriefsSummaryOf(out: string): string {
  return (
    safeReadContained(out, join(DEBRIEF_DIR, INDEX_FILE))?.trim() ??
    "No agent self-debriefs recorded (run `bun run wri debrief --out <dir>` to interview active Examiner, Builder, and Judge contexts)."
  );
}
