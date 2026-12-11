import { basename, dirname, join } from "#src/meta/path.ts";
import { plural } from "#src/meta/text.ts";
import { firstWord, plain, section, tablesOf, VERDICTS as VETTED } from "./findings.ts";
import type { Lane } from "./findings.ts";
import { TRIGGERS } from "./folds.ts";
import type { Trigger } from "./folds.ts";
import type { Overview } from "./read.ts";

export interface Campaign {
  readonly name: string;
  readonly log: string;
  readonly overview: Overview;
}

interface Report {
  readonly lane: number;
  readonly state: "ok" | "missing" | "invalid";
  readonly faults: readonly string[];
  readonly verdict: string | null;
  readonly written: readonly {
    readonly id: string;
    readonly title: string;
    readonly owner: string;
    readonly observation: string;
    readonly cause: string;
    readonly seen: string;
    readonly decision: string;
  }[];
  readonly resolved: Readonly<Record<string, Resolution>>;
  readonly answered: Readonly<Record<string, { readonly verdict: QuestionVerdict; readonly text: string }>>;
}

interface SharedParts {
  readonly shared: string;
  readonly campaigns: readonly Campaign[];
  readonly catalogue: string;
  readonly owners: readonly string[];
  readonly derived?: string;
}

interface PromptParts extends SharedParts {
  readonly lane: Lane;
  readonly report: string;
  readonly common: string;
  readonly climb?: string;
}

interface Assigned {
  readonly kind: typeof PREDICTION | typeof QUESTION;
  readonly id: string;
  readonly lanes: readonly number[];
  readonly head: string;
  readonly question: string;
  readonly row: string;
}

const CAMPAIGN_HEADING = "Campaigns under review";
const RULES_HEADING = "Hard rules";
const TOOLS_HEADING = "Tools a lane runs";
const VERDICTS = ["finding", "no finding", "could not read", "omitted"] as const;
const PENDING = "pending";
const RESOLUTIONS = ["confirmed", "refuted", "not-observed"] as const;
type Resolution = (typeof RESOLUTIONS)[number];
const RESOLUTION_SYNONYMS = new Map<string, Resolution>([
  ["held", "confirmed"],
  ["falsified", "refuted"],
  ["unreached", "not-observed"],
]);
const PREDICTION = "Prediction";
const QUESTION = "Question";
const QUESTIONS_HEADING = "Operator questions";
const QUESTION_VERDICTS = ["yes", "partial", "no", "unmeasured"] as const;
type QuestionVerdict = (typeof QUESTION_VERDICTS)[number];
const QUESTION_VERDICT_LEAD = /^(?<kind>yes|partial|no|unmeasured)\s*[,:;.]\s*(?<rest>.+)$/iu;
const ASSIGNED_LINE = new RegExp(`^(${PREDICTION}|${QUESTION}) ([^:]+): *(.*?)\r?$`, "u");
const DETAIL = 300;
const FIELDS = ["Observation:", "Cause:", "Owner:", "Reverses if:", "Decision:"] as const;
const [OBSERVATION, CAUSE, OWNER, , DECISION] = FIELDS;
const SEEN = "Seen in:";
const TITLE = "### ";
export const FINDINGS_HEAD =
  "| id | owner | observation | cause | finding | seen in | decision |\n| --- | --- | --- | --- | --- | --- | --- |";
const [CONFIRMED, PLAUSIBLE] = VETTED;

const ROWS_BY_READER = {
  checks: ["REFUSALS BY CHECK", "CONTROL COVERAGE", "CHECKER READ WITH FAULTS", "PASSES LABELLED"],
  deliverables: ["DELIVERABLES CAPTURED", "NO DELIVERABLES CAPTURED"],
  rejections: [
    "REFUSED UNREAD",
    "CHECK DEFECT RULED",
    "RULED UNCLEAR",
    "SET ASIDE AND UNSETTLED",
    "SETTLED BY HAND",
    "EARNED WITHOUT A PROBE",
  ],
  drafted: ["EXAM DRAFTED"],
  pairs: ["TIED TASKS", "TIES BETWEEN VALID ANSWERS", "MARGINS INSIDE THE NOISE", "REFERENCE AGAINST ITSELF"],
  aim: ["OUTCOMES BY SESSION", "EXAMINER ZERO YIELD", "FAMILY CONCENTRATION", "GATE REFUSED", "SUPPLY THIN"],
  versions: ["HARNESS CHANGED", "TOOLS EDITED"],
  calls: ["TOOLS CALLED", "TOOL CALLS ERRED"],
  practice: ["NO PRACTICE", "PRACTICE FAILS", "FINAL BYTES NEVER PRACTISED"],
  transfer: ["PRACTICE CONCENTRATION", "PRE-PROMOTION PRACTICE RELEASED", "CHAIN AGAINST THE STARTER"],
  portability: ["BUILT HARNESS FOR EXPORT"],
  scores: ["STEP CARRIERS"],
  readings: ["NOTHING SCORED", "CUT BY ITS CAP", "SET SHORT", "UNDERPOWERED NO-STEPS"],
  "starter-reads": ["PROMOTION UNCONFIRMED"],
  climb: ["CHAIN"],
  "epoch-spend": ["AFTER THE PROMOTION", "SPEND LED BY A ROLE", "BILLING RESIDUAL"],
  execution: [
    "MISSES AT A LIMIT",
    "WALL SHARE",
    "NON-RESULTS",
    "HOST LOADED",
    "LOAD MOVED",
    "HIGH TOOL ERROR RATE",
  ],
  continuity: [
    "BUILDER COMPACTED",
    "EXAMINER COMPACTED",
    "SOLVER COMPACTED",
    "INTERRUPTED HANDOVER",
    "SESSION ENDED",
  ],
  degradations: ["SERVED ANOTHER MODEL"],
  source: ["HOST CODE MOVED", "LAUNCHES", "ENDED AND WENT ON"],
  "draft-audit": ["DRAFT AUDITED", "DRAFT AUDIT DEFECTS", "DRAFT AUDIT REFUSED", "DRAFT AUDIT SKIPPED"],
  grounding: ["VERIFIER TOOL PROVENANCE", "VERIFIER FAULTS"],
  "wall-audit": ["NETWORK PARITY MISMATCH", "WALL BOUNDARY SIGNAL"],
  seats: ["SEAT BOUNDARY ANOMALY", "ROLE YIELD SKEW"],
  gaming: ["DRAFT RULE DROP", "PRACTICE HILL-CLIMBING", "SPECIFICATION GAMING LEAD"],
} as const satisfies Record<string, readonly (keyof typeof TRIGGERS)[]>;
export const ROWS: Partial<Record<keyof typeof TRIGGERS, string>> = Object.fromEntries(
  Object.entries(ROWS_BY_READER).flatMap(([reader, names]) => names.map((name) => [name, reader])),
);

export const stem = (lane: number): string => String(lane).padStart(2, "0");
export const reportPath = (out: string, lane: number): string =>
  join(out, "lanes", `${stem(lane)}-report.md`);
export const weightOf = (lanes: readonly Lane[]): number => lanes.reduce((sum, l) => sum + l.importance, 0);

export function numbersOf(spec: string): number[] {
  return spec.split(",").flatMap((part) => {
    const [from, to = from] = part.split("-").map(Number);
    if (from === undefined || to === undefined || !Number.isInteger(from) || !Number.isInteger(to)) {
      throw new Error(`--lanes ${spec}: ${part} is no lane or range of lanes`);
    }
    return Array.from({ length: to - from + 1 }, (_, i) => from + i);
  });
}

export function movedTo(log: string, held: readonly { name: string; path: string }[]): string {
  const name = basename(dirname(log));
  const run = held.find((e) => e.name === name);
  if (run === undefined) {
    throw new Error(`${log} is gone, and no worktree or archive holds a campaign ${name}`);
  }
  return run.path;
}

export function selected(
  lanes: readonly Lane[],
  triggers: readonly Trigger[],
  named: readonly number[] | null,
): { open: Lane[]; isolated: Lane[]; waiting: Lane[] } {
  const started = new Set(triggers.map((t) => t.lane));
  const unknown = (named ?? []).filter((n) => !lanes.some((l) => l.number === n));
  if (unknown.length > 0) {
    throw new Error(`no lane ${unknown.join(", ")} in the catalogue`);
  }
  const picked = lanes.filter((l) =>
    named === null ? !l.isolated && (l.standing || started.has(l.number)) : named.includes(l.number),
  );
  const idle = picked.filter((l) => l.isolated && !started.has(l.number));
  if (idle.length > 0) {
    throw new Error(
      `lane ${idle.map((l) => l.number).join(", ")} runs only on its trigger, and the log fired none`,
    );
  }
  return {
    open: picked.filter((l) => !l.isolated),
    isolated: picked.filter((l) => l.isolated),
    waiting: lanes.filter((l) => l.isolated && started.has(l.number) && !picked.includes(l)),
  };
}

function packed(groups: readonly Lane[][], count: number): Lane[][] {
  const heavier = (a: readonly Lane[], b: readonly Lane[]) => weightOf(b) - weightOf(a);
  const sessions = Array.from({ length: Math.min(count, groups.length) }, (): Lane[] => []);
  for (const g of groups.toSorted(heavier)) {
    let lightest = sessions[0];
    for (const session of sessions.slice(1)) {
      if (lightest === undefined || weightOf(session) < weightOf(lightest)) lightest = session;
    }
    lightest?.push(...g);
  }
  const weights = sessions.map(weightOf);
  const [heavy] = groups.filter((g) => g.length > 1).toSorted(heavier);
  if (
    (sessions.length === Math.min(count, groups.flat().length) &&
      Math.min(...weights) >= 0.75 * Math.max(...weights)) ||
    heavy === undefined
  ) {
    return sessions;
  }
  const split = heavy.toSorted((a, b) => b.importance - a.importance);
  return packed(
    [
      ...groups.filter((g) => g !== heavy),
      split.filter((_, i) => i % 2 === 0),
      split.filter((_, i) => i % 2 === 1),
    ],
    count,
  );
}

export function sessionsOf(lanes: readonly Lane[], count: number): Lane[][] {
  const open = lanes.filter((l) => !l.isolated);
  const labels = [...new Set(open.map((l) => l.label))].map((label) => open.filter((l) => l.label === label));
  return [
    ...packed(labels, count).map((g) =>
      g.toSorted((a, b) => Number(b.blind) - Number(a.blind) || a.number - b.number),
    ),
    ...lanes.filter((l) => l.isolated).map((l) => [l]),
  ];
}

export function blankSections(shared: string): string[] {
  const text = shared.replaceAll(/<!--[\s\S]*?-->/gu, "");
  return [...text.matchAll(/^## (?<rest>.+)$/gmu)].flatMap(([, h = ""]) =>
    section(text, h) === "" ? [h] : [],
  );
}

function assignedOf(shared: string): Assigned[] {
  const clean = shared.replaceAll(/<!--[\s\S]*?-->/gu, "");
  const lines = clean.split("\n");
  const from = lines.indexOf(`## ${QUESTIONS_HEADING}`);
  const end = from === -1 ? -1 : lines.slice(from + 1).findIndex((l) => l.startsWith("## "));
  const withoutQ =
    from === -1
      ? clean
      : [...lines.slice(0, from), ...(end === -1 ? [] : lines.slice(from + 1 + end))].join("\n");
  const pick = (text: string, want: Assigned["kind"]): Assigned[] =>
    tablesOf(text).flatMap(({ header, rows }) => {
      const [idAt, lanesAt, askedAt] = [
        header.indexOf("id"),
        header.indexOf("lanes"),
        header.indexOf("question"),
      ];
      const kind: Assigned["kind"] = askedAt >= 0 ? QUESTION : PREDICTION;
      if (idAt < 0 || lanesAt < 0 || kind !== want) {
        return [];
      }
      const head = `| ${header.join(" | ")} |`;
      return rows.flatMap((cells) => {
        const id = plain(cells[idAt] ?? "");
        return id === ""
          ? []
          : [
              {
                kind,
                id,
                lanes: (cells[lanesAt] ?? "")
                  .split(",")
                  .map(Number)
                  .filter((n) => n > 0),
                question: cells[askedAt] ?? "",
                head,
                row: `| ${cells.join(" | ")} |`,
              },
            ];
      });
    });
  return [...pick(withoutQ, PREDICTION), ...pick(section(clean, QUESTIONS_HEADING), QUESTION)];
}

const assignedTo = (lane: Lane, shared: string, kind: Assigned["kind"]) =>
  lane.isolated || lane.blind
    ? []
    : assignedOf(shared).filter((e) => e.kind === kind && e.lanes.includes(lane.number));

function asking(kind: Assigned["kind"], assigned: readonly Assigned[]): string[] {
  const [first] = assigned;
  if (first === undefined) {
    return [];
  }
  const intro =
    kind === PREDICTION
      ? [
          "## Predictions this lane resolves",
          `Recount each assigned prediction from the log and add \`${PREDICTION} <id>: <${RESOLUTIONS.join(" | ")}>\` under \`## Predictions\` with trigger/outcome counts (mark \`not-observed\` if its trigger never occurred).`,
        ]
      : [
          "## Operator questions this lane answers",
          `Answer each assigned operator question from the logs and add \`${QUESTION} <id>: <${QUESTION_VERDICTS.join(" | ")}>, <count, denominator, and command/file>\` under \`## Questions\` (\`unmeasured\` if owed).`,
        ];
  return [
    ...intro,
    [first.head, first.head.replaceAll(/[^|]+/gu, " --- "), ...assigned.map(({ row }) => row)].join("\n"),
  ];
}

function form(heading: string, owners: readonly string[], names: readonly string[], open: boolean): string[] {
  return [
    [
      "```",
      heading,
      `Verdict: <${VERDICTS.join(" | ")}>, then one sentence`,
      "",
      "## Findings",
      "",
      "### <kind>: <one line naming the finding>",
      `Observation: <${CONFIRMED} | ${PLAUSIBLE}>, what the log or bytes show with event kind, solve id, 8-char digest, counts, and reproducing command/file:line`,
      `Cause: <${CONFIRMED} | ${PLAUSIBLE}>, why the owner let it through at file:line and the count parting it from the nearest alternative`,
      "Owner: exactly one owner",
      "Reverses if: the observation that would reverse the finding",
      "Decision: what it changes for the operator",
      `${SEEN} ${names.map((n) => `${n} <selector | absent | cannot show>`).join("; ")}`,
      "",
      "## Checked",
      "What you checked and found sound when Verdict is no finding.",
      ...(open
        ? [
            "",
            "## Predictions",
            `${PREDICTION} <id>: <${RESOLUTIONS.join(" | ")}>, trigger and outcome counts (omit section if none assigned)`,
            "",
            "## Questions",
            `${QUESTION} <id>: <${QUESTION_VERDICTS.join(" | ")}>, <count, denominator, source> (omit section if none assigned)`,
          ]
        : []),
      "",
      "## Examples",
      "| problem | log line | potential solution |",
      "| --- | --- | --- |",
      "| <finding id or name> | <campaign, log line/selector, paraphrase> | <change at owner> |",
      "",
      "## Not read",
      "What you could not read, and why.",
      "```",
    ].join("\n"),
    ...(open
      ? [
          "Write `Verdict: omitted` with a one-sentence reason if a lane does not arise or is settled elsewhere.",
        ]
      : []),
    `Each field starts its own line; \`<kind>\` is one lowercase word (\`lane<N>-<kind><k>\`). Owners: ${owners.map((o) => `\`${o}\``).join(", ")}. Write only your report; start no solve, session, round, or check run (\`wri.ts grade\` only where named).`,
  ];
}

function holds(
  campaigns: readonly Campaign[],
  pick: (t: Trigger) => boolean,
  { rows: withRows = true, cut = false } = {},
): string {
  return campaigns
    .flatMap(({ name, log, overview: { rows, triggers } }) => {
      const fired = triggers
        .filter(pick)
        .map(
          ({ name: t, lane, detail }) =>
            `${t} (lane ${String(lane)}): ${cut && detail.length > DETAIL ? `${detail.slice(0, DETAIL)} [cut at ${String(DETAIL)} of ${String(detail.length)} characters; whole in lane ${String(lane)}'s prompt]` : detail}`,
        );
      if (!withRows && fired.length === 0) {
        return [];
      }
      const block = [
        "```",
        ...(withRows
          ? [...rows.flatMap((r) => [`${r.id}. ${r.title}`, ...r.lines.map((l) => `   ${l}`)]), ""]
          : []),
        ...fired,
        "```",
      ].join("\n");
      return [campaigns.length === 1 ? block : `### ${name}\n\nLog: \`${log}\`\n\n${block}`];
    })
    .join("\n\n");
}

function firedLine(
  lane: Lane,
  campaigns: readonly Campaign[],
  rows: Readonly<Record<string, string>>,
): string {
  const names = Object.entries(TRIGGERS).flatMap(([n, num]) => (num === lane.number ? [n] : []));
  const list = (xs: readonly string[]) => xs.map((n) => `\`${n}\``).join(", ");
  const on = campaigns.flatMap(({ name, overview: { triggers } }) => {
    const f = names.filter((n) => triggers.some((t) => t.name === n));
    return f.length === 0 ? [] : [{ name, fired: f }];
  });
  const quiet = names.filter((n) => !on.some(({ fired }) => fired.includes(n)));
  const files = new Map<string, string[]>();
  for (const n of names.filter((x) => !quiet.includes(x))) {
    const file = rows[n];
    if (file !== undefined) {
      files.set(file, [...(files.get(file) ?? []), n]);
    }
  }
  const one = campaigns.length === 1;
  return [
    on.length === 0
      ? `None of these triggers fired on ${one ? "this campaign" : "any campaign under review"}: the lane is open because its question stands whenever a harness was compared.`
      : `Fired ${on.map(({ name, fired }) => `on ${one ? "this campaign" : `\`${name}\``}: ${list(fired)}`).join("; ")}.`,
    ...(quiet.length === 0
      ? []
      : [`Not fired: ${list(quiet)}. Read each as the logs' silence on it, not as a lead.`]),
    ...(files.size === 0
      ? []
      : [`Derived rows: ${[...files].map(([f, of]) => `\`${f}.txt\` (${list(of)})`).join(", ")}.`]),
  ].join(" ");
}

const sessionOf = (campaigns: readonly Campaign[]) =>
  `You are one session of a whole-run investigation of ${campaigns.length === 1 ? "an Anabasis campaign" : "several Anabasis campaigns"}.`;
const equalsSection = (campaigns: readonly Campaign[]) =>
  campaigns.length === 1
    ? []
    : [
        "## Every campaign is under review",
        `Read your lane first-hand on all ${String(campaigns.length)} campaigns (${campaigns.map(({ name }) => `\`${name}\``).join(", ")}) and triage every finding on its \`${SEEN}\` line.`,
      ];

export function sharedPrompt({ shared, campaigns, catalogue, owners, derived = "" }: SharedParts): string {
  const tools = section(catalogue, TOOLS_HEADING);
  return [
    "# What every open lane of this investigation shares",
    `${sessionOf(campaigns)} Read this file whole once before your first open lane.`,
    shared.replaceAll(/<!--[\s\S]*?-->\n?/gu, "").trim(),
    "## What the logs hold",
    holds(campaigns, () => true, { cut: true }),
    "## What is already counted, and what is not",
    [
      "Derived files and tools call the host's folds; cite them by file and open raw logs/traces wherever a count looks odd or no table answers.",
      ...(derived.trim() === "" ? [] : [derived.trim()]),
      ...(tools === "" ? [] : [`### ${TOOLS_HEADING}`, tools]),
    ].join("\n\n"),
    ...equalsSection(campaigns),
    "## Core rules",
    section(catalogue, "Core rules"),
    "## Every lane's report",
    ...form(
      "# Lane <number>: <the lane's title>",
      owners,
      campaigns.map(({ name }) => name),
      true,
    ),
  ].join("\n\n");
}

export function lanePrompt({
  lane,
  shared,
  campaigns,
  catalogue,
  owners,
  report,
  common,
  climb = "",
  derived = "",
}: PromptParts): string {
  const alone = lane.isolated || lane.blind;
  const clean = shared.replaceAll(/<!--[\s\S]*?-->\n?/gu, "").trim();
  const mine = (t: Trigger) => t.lane === lane.number;
  const fired = alone ? "" : holds(campaigns, mine, { rows: false });
  return [
    `# Lane ${String(lane.number)}: ${lane.title}`,
    ...(alone
      ? [
          lane.isolated
            ? `${sessionOf(campaigns)} Your lane runs alone: you are given no other lane's report and you open none.`
            : `${sessionOf(campaigns)} Other sessions read other lanes; you read yours.`,
          `## ${CAMPAIGN_HEADING}`,
          section(clean, CAMPAIGN_HEADING),
          `## ${RULES_HEADING}`,
          section(clean, RULES_HEADING),
          ...(lane.blind ? [] : ["## What the logs hold", holds(campaigns, mine)]),
          ...equalsSection(campaigns),
          "## Core rules",
          section(catalogue, "Core rules"),
        ]
      : [
          `${sessionOf(campaigns)} Shared instructions, hard rules, derived files, and report format live in \`${common}\`.`,
        ]),
    "## Your lane",
    `**${String(lane.number)}. ${lane.title}.**`,
    lane.body,
    firedLine(lane, campaigns, alone || derived.trim() === "" ? {} : ROWS),
    ...(fired === "" ? [] : ["### What fired for this lane, whole", fired]),
    ...(lane.sideBySide
      ? [
          "## The campaigns side by side",
          climb.trim() ||
            "One campaign is under review: say which other campaign would settle what one cannot.",
        ]
      : []),
    "## Your report",
    `Write your report to \`${report}\`, starting with:\n\`\`\`\n# Lane ${String(lane.number)}: ${lane.title}\nVerdict: ${PENDING}\n\`\`\``,
    ...(alone
      ? [
          "Once the lane is read, the report has this form:",
          ...form(
            `# Lane ${String(lane.number)}: ${lane.title}`,
            owners,
            campaigns.map(({ name }) => name),
            false,
          ),
        ]
      : [
          ...asking(PREDICTION, assignedTo(lane, shared, PREDICTION)),
          ...asking(QUESTION, assignedTo(lane, shared, QUESTION)),
          "The report format, owner table, and omission criteria are in the shared instructions file.",
        ]),
  ].join("\n\n");
}

function writtenIn(lines: readonly string[], lane: number) {
  const starts = lines.flatMap((l, at) => (l.startsWith(OBSERVATION) ? [at] : []));
  const kinds: string[] = [];
  const mark = (s: string) => {
    const w = firstWord(plain(s));
    return w === CONFIRMED || w === PLAUSIBLE ? w : "unmarked";
  };
  return starts.map((at, i) => {
    const own = lines.slice(at, starts[i + 1]);
    const val = (f: string) => own.find((l) => l.startsWith(f))?.slice(f.length) ?? "";
    const heading = lines.slice((starts[i - 1] ?? -1) + 1, at).findLast((l) => l.startsWith(TITLE)) ?? "";
    const [, named = "finding", title = heading.slice(TITLE.length)] =
      /^### (?<named>[a-z]+): (?<title>.*)$/iu.exec(heading) ?? [];
    const kind = named.toLowerCase();
    kinds.push(kind);
    return {
      id: `lane${String(lane)}-${kind}${String(kinds.filter((k) => k === kind).length)}`,
      title: title.trim(),
      owner: val(OWNER).trim(),
      observation: mark(val(OBSERVATION)),
      cause: mark(val(CAUSE)),
      seen: val(SEEN).trim(),
      decision: val(DECISION).trim(),
    };
  });
}

export function reportOf(
  lane: Lane,
  text: string | null,
  owners: readonly string[],
  names: readonly string[],
  shared = "",
): Report {
  if (text === null) {
    return {
      lane: lane.number,
      state: "missing",
      faults: [],
      verdict: null,
      written: [],
      resolved: {},
      answered: {},
    };
  }
  const lines = text.split("\n");
  const written = writtenIn(lines, lane.number);
  const verdictLine =
    lines
      .find((l) => l.startsWith("Verdict:"))
      ?.slice("Verdict:".length)
      .trim() ?? "";
  const verdict = VERDICTS.find((v) => verdictLine.startsWith(v)) ?? null;
  const unfinished = verdictLine.startsWith(PENDING)
    ? PENDING
    : verdictLine.includes("provisional")
      ? "provisional"
      : undefined;
  const resolved: Record<string, Resolution> = {};
  const answered: Record<string, { readonly verdict: QuestionVerdict; readonly text: string }> = {};
  for (const line of lines) {
    const [, kind, id = "", said = ""] = ASSIGNED_LINE.exec(line) ?? [];
    const how = said.trim();
    if (kind === PREDICTION) {
      const res =
        RESOLUTIONS.find((r) => how.startsWith(r)) ??
        [...RESOLUTION_SYNONYMS].find(([a]) => how.startsWith(a))?.[1];
      if (res !== undefined) {
        resolved[id] = res;
      }
    } else if (kind === QUESTION) {
      const m = QUESTION_VERDICT_LEAD.exec(plain(how));
      const v = QUESTION_VERDICTS.find((x) => x === m?.[1]?.toLowerCase());
      if (v !== undefined && m?.[2]?.trim() !== "") {
        answered[id] = { verdict: v, text: how };
      }
    }
  }
  const owed = (
    kind: Assigned["kind"],
    done: Readonly<Record<string, Resolution | { readonly verdict: QuestionVerdict; readonly text: string }>>,
  ) =>
    verdict === "finding" || verdict === "no finding"
      ? assignedTo(lane, shared, kind).flatMap(({ id }) => (id in done ? [] : [id]))
      : [];
  const [unresolved, unanswered] = [owed(PREDICTION, resolved), owed(QUESTION, answered)];
  const fields = names.length > 1 || lines.some((l) => l.startsWith(SEEN)) ? [...FIELDS, SEEN] : FIELDS;
  const counts = fields.map((f) => lines.filter((l) => l.startsWith(f)).length);
  const [findings = 0] = counts;
  const namedOwners = lines.flatMap((l) => (l.startsWith(OWNER) ? [l.slice(OWNER.length)] : []));
  const unowned = namedOwners.filter((l) => !owners.some((o) => l.includes(o))).length;
  const seen = lines.flatMap((l) => (l.startsWith(SEEN) ? [l.slice(SEEN.length)] : []));
  const unseen = names.filter((n) =>
    seen.some((l) => !l.split(/[,;](?![^{]*\})/u).some((e) => e.trim().split(" ")[0] === n)),
  );
  const bare = names.filter((n) => seen.some((l) => l.split(";").some((e) => e.trim() === n)));
  const faults = [
    ...(lines[0]?.startsWith(`# Lane ${String(lane.number)}:`) === true
      ? []
      : ["the first line does not name the lane"]),
    ...(verdict === null && unfinished === undefined ? [`no verdict among: ${VERDICTS.join(", ")}`] : []),
    ...(counts.some((c) => c !== findings)
      ? [`the findings are uneven: ${fields.map((f, i) => `${f} ${String(counts[i])}`).join(", ")}`]
      : []),
    ...(verdict === "finding" && findings === 0 ? ["the verdict is a finding and none is written"] : []),
    ...(verdict === "omitted" && lane.isolated ? ["an isolated lane may not be omitted"] : []),
    ...(unfinished === undefined ? [] : [`the verdict is ${unfinished}: the session is still writing`]),
    ...(unresolved.length > 0
      ? [
          `no \`${PREDICTION} <id>: ${RESOLUTIONS.join(" | ")}\` line for ${unresolved.join(", ")}, which the prior state hands this lane`,
        ]
      : []),
    ...(unanswered.length > 0
      ? [
          `no \`${QUESTION} <id>: <${QUESTION_VERDICTS.join(" | ")}>, <evidence>\` line for ${unanswered.join(", ")}, which the operator's questions hand this lane`,
        ]
      : []),
    ...((verdict === "no finding" || verdict === "omitted") && findings > 0
      ? [`the verdict is ${verdict} and the report writes ${plural(findings, "finding")}`]
      : []),
    ...(unowned > 0
      ? [`${String(unowned)} of ${String(namedOwners.length)} owners are not in the owner table`]
      : []),
    ...(unseen.length > 0 && names.length > 1 ? [`a ${SEEN} line leaves out ${unseen.join(", ")}`] : []),
    ...(bare.length > 0
      ? [`a ${SEEN} line names ${bare.join(", ")} with no selector, absent or cannot show`]
      : []),
  ];
  return {
    lane: lane.number,
    state: faults.length === 0 ? "ok" : "invalid",
    faults,
    verdict,
    written,
    resolved,
    answered,
  };
}

export function reportIndex(
  reports: readonly Report[],
  pathOf: (lane: number) => string,
  campaigns: readonly Campaign[],
  shared = "",
  unframed: ReadonlySet<number> = new Set(),
): string {
  const fired = new Set(campaigns.flatMap(({ overview }) => overview.triggers.map(({ lane }) => lane)));
  const lanes = reports.map(({ lane, state, verdict, faults, written }) => {
    const read =
      verdict === "omitted" ? `omitted${fired.has(lane) ? " although its trigger fired" : ""}` : verdict;
    const tail = state === "ok" ? `${read ?? ""}, ${plural(written.length, "finding")}` : faults.join("; ");
    return `- lane ${String(lane)}: ${state}${tail === "" ? "" : `, ${tail}`}, at \`${pathOf(lane)}\``;
  });
  const found = reports.flatMap(({ written }) =>
    written.map(({ id, owner, observation, cause, title, seen, decision }) =>
      [id, owner, observation, cause, title, seen, decision].map((c) => c.replaceAll("|", "/")).join(" | "),
    ),
  );
  const rows = assignedOf(shared);
  const predictions = rows.flatMap(({ kind, id, lanes: named }) => {
    const open = kind === PREDICTION ? named.filter((l) => !unframed.has(l)) : [];
    if (open.length === 0) {
      return [];
    }
    const notes = RESOLUTIONS.flatMap((how) => {
      const by = reports.filter(({ resolved }) => resolved[id] === how).map(({ lane }) => lane);
      return by.length === 0 ? [] : [`${how} by lane ${by.join(", ")}`];
    });
    const silent = open.filter((l) => !reports.some((r) => r.lane === l && id in r.resolved));
    return [
      `- ${id}: ${[...notes, ...(silent.length === 0 ? [] : [`no line from lane ${silent.join(", ")}`])].join("; ")}`,
    ];
  });
  const tally = { yes: 0, partial: 0, no: 0, unmeasured: 0, conflict: 0, incomplete: 0, unanswered: 0 };
  const okReports = reports.filter(({ state }) => state === "ok");
  const qItems = rows.flatMap(({ kind, id, lanes: named, question }) => {
    const open = kind === QUESTION ? named.filter((l) => !unframed.has(l)) : [];
    if (open.length === 0) {
      return [];
    }
    const answers = okReports.flatMap(({ lane, answered }) =>
      answered[id] === undefined ? [] : [{ lane, ...answered[id] }],
    );
    const silent = open.filter((l) =>
      reports.some((r) => r.lane === l && (r.state !== "ok" || !(id in r.answered))),
    );
    const unopened = open.filter((l) => !reports.some((r) => r.lane === l));
    const verdicts = [...new Set(answers.map(({ verdict }) => verdict))];
    if (answers.length === 0) {
      tally.unanswered += 1;
    } else if (verdicts.length > 1) {
      tally.conflict += 1;
    } else if (silent.length > 0 || unopened.length > 0) {
      tally.incomplete += 1;
    } else if (verdicts[0] !== undefined) {
      tally[verdicts[0]] += 1;
    }
    const notes = [
      ...(verdicts.length > 1
        ? [`conflict: ${answers.map(({ lane, verdict }) => `lane ${String(lane)} ${verdict}`).join(" vs ")}`]
        : []),
      ...(silent.length === 0 ? [] : [`no line from lane ${silent.join(", ")}`]),
      ...(unopened.length === 0 ? [] : [`lane ${unopened.join(", ")} not opened`]),
    ];
    return [
      `- ${id}: ${question}${notes.length === 0 ? "" : ` (${notes.join("; ")})`}`,
      ...answers.map(({ lane, text }) => `  - lane ${String(lane)}: ${text}`),
    ];
  });
  const qCounts = [
    ...QUESTION_VERDICTS.map((v) => `${String(tally[v])} ${v}`),
    ...(tally.conflict > 0 ? [`${String(tally.conflict)} conflict`] : []),
    ...(tally.incomplete > 0 ? [`${String(tally.incomplete)} incomplete`] : []),
    `${String(tally.unanswered)} unanswered`,
  ].join(", ");
  return [
    ...lanes,
    ...(found.length === 0 ? [] : ["", FINDINGS_HEAD, ...found.map((r) => `| ${r} |`)]),
    ...(predictions.length === 0
      ? []
      : ["", "Each prediction, as the lanes resolved it:", "", ...predictions]),
    ...(qItems.length === 0
      ? []
      : ["", `Each operator question, as the lanes answered it (Scorecard: ${qCounts}):`, "", ...qItems]),
  ].join("\n");
}

export function filled(template: string, values: Readonly<Record<string, string>>): string {
  return template
    .replaceAll(/<!--[\s\S]*?-->\n?/gu, "")
    .replaceAll(/\{(?<word>\w+)\}/gu, (slot, name: string) => {
      const value = values[name];
      if (value === undefined) {
        throw new Error(`the template names ${slot}, which nothing fills`);
      }
      return value;
    });
}
