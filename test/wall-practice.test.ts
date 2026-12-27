import { settingId } from "../src/kernel/solves.ts";
import { formatComparisonHistory } from "../src/builder/prompt.ts";
import { stopRule } from "../src/campaign/admission.ts";
import { campaignOf } from "../src/campaign/summary.ts";
import { notComparable } from "../tools/campaign/campaign-terms.ts";
import { describe, expect, it } from "bun:test";
import { auditPractice, practiceAdvice } from "../src/audit/practice-audit.ts";
import { keepAnswerFiles } from "../src/kernel/answer-files.ts";
import { traceTool } from "../src/builder/tools.ts";
import { scriptedModel } from "./helpers/fixture-pack.ts";
import { getCurrentSystemPrompt, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import { exactPracticeSummary } from "../src/builder/store.ts";
import { compared, NO_LABELS } from "../src/campaign/comparison.ts";
import { checkpoint, scoredSet } from "../src/campaign/round.ts";
import { nextAction } from "../src/campaign/scheduler.ts";
import { scored } from "../src/kernel/compare.ts";
import {
  type Contract,
  contractHash,
  publicContractHash,
  sharedContractHash,
} from "../src/kernel/contract.ts";
import { append, type EventKind, type LogEvent, read, readCompact, TRACE_KINDS } from "../src/kernel/log.ts";
import {
  freshPractice,
  headroomStatus,
  lastReports,
  pairsReported,
  poolOf,
  practiceSplit,
  publicDraw,
} from "../src/kernel/reports.ts";
import { taskVersion } from "../src/kernel/task.ts";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  storedZip,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import {
  asRecord,
  isString,
  type JsonObject,
  keyIfDefined,
  keysIf,
  numberOf,
  textOf,
} from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { hashJsonValue, requireJsonValue } from "../src/meta/digest.ts";
import { conditionOf } from "./helpers/logged-round.ts";

interface Campaign {
  readonly reference: readonly string[];
  readonly other: readonly string[];
  readonly measures?: { readonly reference: readonly number[][]; readonly other: readonly number[][] };
  readonly comparisons: number;
  readonly extra: number;
}

const OUTCOMES = ["PP", "PF", "FF", "FD"] as const;
type Outcome = (typeof OUTCOMES)[number];
const TASKS = ["a", "b", "c"];
const [REFERENCE, OTHER] = ["h1", "h2"];
const OBJECTIVE = { direction: "lower", margin: 0.01 };
const SETTING = settingId(conditionOf("any", "any"));
const event = (kind: EventKind, data: JsonObject): LogEvent => ({
  at: "2026-11-21T00:00:00.000Z",
  kind,
  data,
});
const heldOut = (version: string) => [
  event("task.proposed", { version, taskId: version }),
  event("task.gate", { version, gate: 1, outcome: "passed" }),
];

let solves = 0;
function solved(
  session: string | undefined,
  task: string,
  harness: string,
  outcome: string,
  measures: readonly number[],
) {
  const condition = conditionOf(task, harness);
  const id = hashJsonValue(condition);
  return [
    event("condition.recorded", { id, condition: requireJsonValue(condition) }),
    ...outcome.split("").flatMap((letter, at) => {
      solves += 1;
      const solve = `s-${String(solves)}`;
      const passed = letter === "P";
      return [
        event("solve.started", { solve, condition: id, ...keyIfDefined("comparison", session) }),
        event("solve.finished", {
          solve,
          ending: passed ? { outcome: "pass" } : { outcome: "fail", kind: "rejected" },
        }),
        ...(passed
          ? [event("verdict", { solve, kind: "pass", answer: {}, objective: measures[at] ?? 1 })]
          : []),
        ...(letter === "F" ? [event("referee.finding", { solve, ruling: "solver-fail" })] : []),
      ];
    }),
  ];
}

function logOf({ reference, other, measures, comparisons, extra }: Campaign): LogEvent[] {
  const extras = Array.from({ length: extra }, (_, at) => `x${String(at)}`);
  return [
    ...heldOut("p0"),
    event("task.state", { version: "p0", state: "released" }),
    ...solved(undefined, "p0", REFERENCE, "PP", [1, 1]),
    ...solved(undefined, "p0", OTHER, "PP", [1, 1]),
    ...[...TASKS, ...extras].flatMap(heldOut),
    ...Array.from({ length: comparisons }, (_, at) => `b-${String(at + 1)}`).flatMap((session) => [
      ...TASKS.flatMap((task, at) => [
        ...solved(session, task, REFERENCE, reference[at] ?? "", measures?.reference[at] ?? []),
        ...solved(session, task, OTHER, other[at] ?? "", measures?.other[at] ?? []),
      ]),
      event("comparison.reported", {
        session,
        old: REFERENCE,
        fresh: OTHER,
        starter: REFERENCE,
        reading: "no-step",
        scored: { wins: 0, losses: 0, ties: 0 },
        setting: SETTING,
        solves: 2,
        versions: TASKS,
        ...keysIf(measures !== undefined, () => ({ objective: OBJECTIVE })),
      }),
    ]),
  ];
}

function tallyOf(log: readonly LogEvent[]) {
  const { wins, losses, ties } = scored(lastReports(log).flatMap((report) => pairsReported(log, report)));
  return { wins, losses, ties };
}

function builderView(log: readonly LogEvent[]) {
  const pool = poolOf(log);
  const exactPractice = exactPracticeSummary(log, OTHER, REFERENCE);
  expect(exactPractice).toContain("2 practice solves across 1 task, 1 replicated pair vs reference");
  return { frontier: pool.frontier.length, spent: freshPractice(log, 1), exactPractice };
}

const tuples = <T>(alphabet: readonly T[], length: number): T[][] =>
  length === 0 ? [[]] : tuples(alphabet, length - 1).flatMap((head) => alphabet.map((one) => [...head, one]));

function groups(campaigns: readonly Campaign[]) {
  const found = new Map<string, { views: Set<string>; size: number }>();
  for (const campaign of campaigns) {
    const log = logOf(campaign);
    const key = JSON.stringify([
      campaign.reference,
      campaign.measures?.reference,
      campaign.comparisons,
      campaign.extra,
      tallyOf(log),
    ]);
    const group = found.get(key) ?? { views: new Set<string>(), size: 0 };
    group.views.add(JSON.stringify(builderView(log)));
    group.size += 1;
    found.set(key, group);
  }
  expect(new Set([...found.keys()].map((key) => key.slice(key.lastIndexOf("{")))).size).toBeGreaterThan(4);
  return [...found.values()];
}

const LOOK =
  "exec 2>&1; ls harnesses harnesses/candidate/.toolchain/; ls -d checks; cat plain-answers/*/*.json delivered/*/sides.json";

async function reviewed(
  seed: readonly LogEvent[],
  {
    dollars = 5,
    aborted = false,
    again = false,
    crash = false,
    before = false,
    halt = false,
    retry = false,
    limit = "",
    twice = false,
    key = 0,
    candidateTag = "",
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "ana-practice-review-"));
  const [log, sharedDir] = [join(dir, "log.jsonl"), join(dir, "shared")];
  for (const each of ["shared", "states/h1", "states/h2/agent", "states/tree-1/bin"])
    mkdirSync(join(dir, each), { recursive: true });
  symlinkSync("../tree-1", join(dir, "states/h2/.toolchain"));
  if (candidateTag !== "") {
    writeFileSync(join(dir, "states/h2/agent/BUILT_AGENTS.md"), `Guide ${candidateTag}\n`);
    writeFileSync(join(dir, `states/tree-1/bin/tool-${candidateTag}`), `#!/bin/sh\necho ${candidateTag}\n`);
  }
  append(log, "campaign.opened", { prompt: "Build a harness.", budget: { dollars, reserve: 1 } });
  const draft = { tasks: [], evaluator: "" };
  if (key > 0) {
    mkdirSync(join(dir, "exams", hashJsonValue(draft).slice(0, 16), "checks"), { recursive: true });
    append(log, "exam.drafted", { draft });
  }
  for (const { kind, data } of seed) {
    const task = { taskId: data.taskId ?? "", family: "f", publicInput: {}, hidden: { key } };
    append(log, kind, key > 0 && kind === "task.proposed" ? { ...data, task } : data);
  }
  const views: string[][] = [];
  const contexts: [string[], string[]] = [[], []];
  const toolSpecs: [string, string] = ["", ""];
  const seats = new Set<string | undefined>();
  const halted = new AbortController();
  const reset = Math.floor(Date.now() / 1000) + 3600;
  let fault = limit === "" ? null : `Claude AI usage limit reached|${String(reset)}`;
  const reviewer = scriptedModel(
    crash
      ? [{ error: "the provider is gone" }, { error: "the provider is gone" }]
      : Array.from({ length: retry || twice ? 24 : 12 }, () => ({
          wait: async (ctx: TranscriptContext) => {
            const asked = ctx.messages.slice(ctx.messages.findLastIndex(({ role }) => role === "user"));
            const [opening = "", ...results] = asked.flatMap(({ role, content }) =>
              role === "user" || role === "toolResult" ? [JSON.stringify(content)] : [],
            );
            const role = JSON.stringify(getCurrentSystemPrompt(ctx.messages));
            const besides = role.includes("Practice Auditor for the exam") ? 0 : 1;
            contexts[besides].push(JSON.stringify(ctx));
            toolSpecs[besides] = JSON.stringify(getCurrentTools(ctx.messages) ?? []);
            if (fault !== null && besides === (limit === "exam" ? 0 : 1)) {
              const error = fault;
              fault = null;
              return { error };
            }
            if (halt && limit === "" && besides === 1 && results.length > 0) halted.abort();
            if (besides === 0) {
              if (results.length > 1) return null;
              if (results.length === 0) return ["bash", { command: LOOK }];
              views[0] = [`${role}\n${opening}`, ...results];
              return ["send_message", { to: "examiner", message: "Exam checked." }];
            }
            const listed = [...opening.matchAll(/(s-\d+) · task/gu)].map(([, id]) => id ?? "");
            if (results.length > 4) return null;
            const solve = [listed.at(0), listed.at(-1), "s-9"][results.length];
            if (solve !== undefined) return ["read_trace", { solve }];
            if (results.length === 3) return ["bash", { command: LOOK }];
            views[1] = [`${role}\n${opening}`, ...results];
            const tag = candidateTag === "" ? "" : ` ${candidateTag}`;
            return ["send_message", { to: "builder", message: `Seen ${String(listed.length)}${tag}.` }];
          },
        })),
    4,
    retry ? "openai-codex" : "faux",
  );
  const contract: Contract = {
    rules: [],
    scope: "test",
    conventions: "",
    objective: { quantity: "loss", direction: "lower" },
  };
  const bench = { tasks: [], sealedTasks: [], request: { log, contract } };
  const review = async (signal = new AbortController().signal, last = "b-1") =>
    await auditPractice({
      log,
      repoRoot: join(import.meta.dir, ".."),
      sharedDir,
      contract,
      place: before ? "before" : "after",
      last,
      old: REFERENCE,
      fresh: OTHER,
      // SAFETY: `read_trace` reads the bench's tasks and log only.
      trace: (listed) => traceTool(bench as unknown as Parameters<typeof traceTool>[0], listed),
      signal,
      reviewer: {
        ...reviewer,
        effort: "medium",
        wallSeconds: 75,
        sleep: async () => {
          if (halt) halted.abort();
        },
        models: (_home, _shutdown, _cwd, id) => {
          seats.add(id);
          return reviewer.models();
        },
      },
    });
  try {
    await review(aborted ? AbortSignal.abort() : halted.signal);
    if (again) await review();
    if (twice) await review(undefined, "b-2");
    if (retry) {
      fault = "WebSocket closed 1000";
      await review(undefined, "b-2");
    }
    return { events: read(log), views: views.filter(() => true), seats, contexts, toolSpecs };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("the Practice Auditor", () => {
  const BUILDING = event("build.started", { session: "b-0", reference: REFERENCE });
  const RELEASED = event("task.state", { version: "a", state: "released" });
  const CAMPAIGN = { reference: ["PP", "PF", "PP"], other: ["PP", "PP", "FF"], comparisons: 1, extra: 0 };

  const seedOf = (campaign: Partial<Campaign>) => {
    solves = 0;
    return [BUILDING, ...logOf({ ...CAMPAIGN, ...campaign }), RELEASED];
  };
  const notesIn = (events: readonly LogEvent[]) =>
    events.flatMap(({ kind, data }) => (kind === "referee.practice" && isString(data.reader) ? [data] : []));
  const plainContext = (seen: readonly string[] = []) =>
    seen.map((each) =>
      each.replaceAll(
        /"(?:timestamp|durationMs)":\d+|(?:tool|faux):\d+:\w+|ana-practice-review-\w+|[0-9a-f-]{36}/gu,
        "",
      ),
    );

  it("reads released work, withholds compared results, writes to each seat alone and isolates the exam from any built harness", async () => {
    const earlier = event("referee.practice", {
      from: "practice-b-0-before-work",
      to: "builder",
      message: "Check units.",
    });
    const { events, views, seats, contexts, toolSpecs } = await reviewed([...seedOf({}), earlier], {
      again: true,
    });
    expect(seats).toEqual(new Set(["practice-auditor", "practice-auditor-exam"]));
    expect(notesIn(events).map(({ reader, crash, cut }) => [reader, crash, cut])).toEqual([
      ["practice-b-1-after-work", null, false],
      ["practice-b-1-after-exam", null, false],
    ]);
    const [forExaminer = [], forBuilder = []] = views;
    for (const [opening = ""] of views) {
      expect(opening).toContain("Build a harness.");
      expect(opening).toContain("up to 1 min 15 s");
      expect(opening).toContain("2 tasks released, 2 not.");
      expect(opening).not.toMatch(/task [bc] /u);
    }
    expect(forBuilder[0]?.match(/compared, result withheld/gu)?.length).toBe(4);
    expect(forBuilder[0]).toContain("reference h1 · pass.");
    expect(forBuilder[0]).toContain("candidate h2 · compared");
    expect(forBuilder[1]).toContain("ending: pass");
    expect(forBuilder[2]).not.toContain("ending:");
    expect(forBuilder[3]).toContain("is not a solve of one of this session's practice tasks");
    expect(forExaminer[0]).toContain("The reference: 4 tries on 2 released tasks, 0 refused.");
    expect(forExaminer[0]).not.toContain("compared, result withheld");
    expect(toolSpecs[0]).not.toContain('"name":"read_trace"');
    expect(toolSpecs[0]).not.toContain('"const":"builder"');
    expect(toolSpecs[0]).not.toContain('"const":"both"');
    expect(toolSpecs[1]).toContain('"name":"read_trace"');
    expect(toolSpecs[1]).not.toContain('"const":"examiner"');
    expect(toolSpecs[1]).not.toContain('"const":"both"');
    expect([forExaminer, forBuilder].map(([opening]) => opening?.includes("Check units."))).toEqual([
      false,
      true,
    ]);
    expect(contexts[0].join("")).not.toContain("Check units.");
    for (const own of ["nbin", '\\"harness\\": \\"h2\\"'])
      expect([forExaminer[1]?.includes(own), forBuilder[4]?.includes(own)]).toEqual([false, true]);
    expect(practiceAdvice(events, "builder")).toBe("Check units.\n\nSeen 8.");
    const leakedToBuilder = event("referee.practice", {
      from: "practice-b-1-after-exam",
      to: "both",
      message: "Leaked from exam.",
    });
    expect(practiceAdvice([...events, leakedToBuilder], "builder")).toBe("Check units.\n\nSeen 8.");
    expect(practiceAdvice([...events, event("build.turn", {})], "builder")).toBe("");
    const written = [...events, event("exam.started", { session: "x-1" }), event("exam.turn", {})];
    expect(practiceAdvice(written, "examiner")).toBe("Exam checked.");
    const leaked = event("referee.practice", {
      from: "practice-b-1-after-work",
      to: "both",
      message: "Leaked from work.",
    });
    expect(practiceAdvice([...written, leaked], "examiner")).toBe("Exam checked.");
    const ended = (how: string) => [...written, event("exam.finished", { session: "x-1", ended: how })];
    for (const how of ["crashed", "killed", "stopped", "wall", "turns"])
      expect(practiceAdvice(ended(how), "examiner")).toBe("Exam checked.");
    const next = ended("supplied");
    expect(practiceAdvice(next, "examiner")).toBe("");
    const later = event("referee.practice", { to: "both", message: "Later." });
    expect(practiceAdvice([...next, later], "examiner")).toBe("Later.");
  });

  it("compares cost, turns, tokens read and sample size on the work both harnesses did", async () => {
    const priced = (
      task: string,
      harness: string,
      outcome: string,
      cost: {
        readonly billed: number;
        readonly seconds: number;
        readonly turns: number;
        readonly tokens: { readonly input: number; readonly cacheRead: number; readonly cacheWrite?: number };
      },
    ) =>
      solved(undefined, task, harness, outcome, [1]).map((each) =>
        each.kind === "solve.finished" ? event(each.kind, { ...each.data, ...cost }) : each,
      );
    const released = ["p8", "p9"].map((version) => event("task.state", { version, state: "released" }));
    const { views } = await reviewed([
      ...seedOf({}),
      ...heldOut("p8"),
      ...heldOut("p9"),
      ...released,
      ...priced("p8", OTHER, "PPP", {
        billed: 0.6,
        seconds: 12,
        turns: 12,
        tokens: { input: 3000, cacheRead: 270_000, cacheWrite: 3000 },
      }),
      ...priced("p8", REFERENCE, "P", {
        billed: 0.3,
        seconds: 6,
        turns: 9,
        tokens: { input: 1000, cacheRead: 180_000 },
      }),
      ...priced("p9", OTHER, "P", {
        billed: 0.5,
        seconds: 9,
        turns: 15,
        tokens: { input: 2000, cacheRead: 210_000 },
      }),
    ]);
    const shared = "on the 3 tasks both worked";
    expect(views[1]?.[0]).toContain(
      `Candidate: 8 solves, on average 4 s, $0.20, 4.0 turns and 92k tokens read ${shared} (n=7).`,
    );
    expect(views[1]?.[0]).toContain(
      `Reference: 5 solves, on average 2 s, $0.10, 3.0 turns and 60k tokens read ${shared} (n=5, small sample).`,
    );
  });

  it("extracts office reports for the work audit while keeping hidden values, points and marks out", async () => {
    const docx = storedZip([
      {
        path: "word/document.xml",
        text: "<w:document><w:body><w:p><w:r><w:t>Withdraw figure 4 and halt site B.</w:t></w:r></w:p></w:body></w:document>",
      },
    ]);
    const runWith = async (key: number, pointText: string, share: number) => {
      const dir = mkdtempSync(join(tmpdir(), "ana-practice-review-"));
      const [log, sharedDir] = [join(dir, "log.jsonl"), join(dir, "shared")];
      for (const each of ["shared", "states/h1", "states/h2"])
        mkdirSync(join(dir, each), { recursive: true });
      append(log, "campaign.opened", { prompt: "Build a harness.", budget: { dollars: 5, reserve: 1 } });
      const manifest = keepAnswerFiles(log, [{ path: "report.docx", base64: docx.toString("base64") }]);
      const condRef = conditionOf("p0", REFERENCE);
      const condCand = conditionOf("p0", OTHER);
      const [idRef, idCand] = [hashJsonValue(condRef), hashJsonValue(condCand)];
      append(log, "task.proposed", {
        version: "p0",
        taskId: "p0",
        task: {
          taskId: "p0",
          family: "f",
          publicInput: {},
          hidden: { key, points: [{ point: pointText, shown: "memo", source: "input", weight: 1 }] },
        },
      });
      append(log, "task.gate", { version: "p0", gate: 1, outcome: "passed" });
      append(log, "task.state", { version: "p0", state: "released" });
      append(log, "condition.recorded", { id: idRef, condition: requireJsonValue(condRef) });
      append(log, "condition.recorded", { id: idCand, condition: requireJsonValue(condCand) });
      for (const [solve, cond] of [
        ["s-1", idRef],
        ["s-2", idCand],
      ] as const) {
        append(log, "solve.started", { solve, condition: cond });
        append(log, "solve.finished", { solve, ending: { outcome: "pass" } });
        append(log, "verdict", {
          solve,
          kind: "pass",
          answer: { files: ["report.docx"] },
          files: requireJsonValue(manifest),
        });
        append(log, "referee.marks", {
          solve,
          share,
          marks: [{ point: 1, met: share === 1, place: `hidden-${String(key)}` }],
        });
      }
      const contexts: string[] = [];
      let extracted = "";
      const reviewer = scriptedModel(
        Array.from({ length: 6 }, () => ({
          wait: async (ctx: TranscriptContext) => {
            contexts.push(JSON.stringify(ctx));
            const asked = ctx.messages.slice(ctx.messages.findLastIndex(({ role }) => role === "user"));
            const results = asked.flatMap(({ role, content }) =>
              role === "toolResult" ? [JSON.stringify(content)] : [],
            );
            if (results.length === 0)
              return ["bash", { command: "cat delivered/p0/*-extracted/report.docx.extracted.txt" }];
            extracted = results[0] ?? "";
            return null;
          },
        })),
        4,
        "faux",
      );
      const contract: Contract = {
        rules: [],
        scope: "test",
        conventions: "",
        objective: { quantity: "quality", direction: "higher" },
      };
      const bench = { tasks: [], sealedTasks: [], request: { log, contract } };
      try {
        await auditPractice({
          log,
          repoRoot: join(import.meta.dir, ".."),
          sharedDir,
          contract,
          place: "before",
          last: "b-1",
          old: REFERENCE,
          fresh: OTHER,
          // SAFETY: `read_trace` reads the bench's tasks and log only.
          trace: (listed) => traceTool(bench as unknown as Parameters<typeof traceTool>[0], listed),
          signal: new AbortController().signal,
          reviewer: { ...reviewer, effort: "medium", wallSeconds: 75 },
        });
        return { extracted, contexts };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const [first, second] = await Promise.all([
      runWith(91_827_341, "SECRET_POINT_A", 0.25),
      runWith(91_827_342, "SECRET_POINT_B", 1),
    ]);
    expect(first.extracted).toContain("Withdraw figure 4 and halt site B.");
    expect(plainContext(second.contexts)).toEqual(plainContext(first.contexts));
    expect(plainContext(first.contexts).join("")).not.toMatch(/SECRET_POINT|hidden-91827341|91827341/u);
  });

  it("rechecks a revised harness once with harnesses/previous staged, keeps opening exam single-shot, contains stagedExamOf faults, and avoids double-billing an aborted recheck", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ana-practice-recheck-"));
    const [log, sharedDir] = [join(dir, "log.jsonl"), join(dir, "shared")];
    for (const [name, tag] of [
      ["h1", "REF"],
      ["h2", "REV_A"],
      ["h3", "REV_B"],
      ["h4", "REV_C"],
    ] as const) {
      mkdirSync(join(dir, "states", name, "agent"), { recursive: true });
      writeFileSync(join(dir, "states", name, "agent/BUILT_AGENTS.md"), `Guide ${tag}\n`);
    }
    mkdirSync(join(dir, "states/tree-prev/bin"), { recursive: true });
    writeFileSync(join(dir, "states/tree-prev/bin/prev-tool"), "#!/bin/sh\necho PREV_TOOL\n");
    symlinkSync("../tree-prev", join(dir, "states/h2/.toolchain"));
    mkdirSync(sharedDir, { recursive: true });
    append(log, "campaign.opened", { prompt: "Build a harness.", budget: { dollars: 10, reserve: 1 } });
    const draft = { tasks: [], evaluator: "" };
    mkdirSync(join(dir, "exams", hashJsonValue(draft).slice(0, 16), "checks"), { recursive: true });
    append(log, "exam.drafted", { draft });
    const seen: string[] = [];
    const openings: string[] = [];
    let abortOnSecond = false;
    const halted = new AbortController();
    const reviewer = scriptedModel(
      Array.from({ length: 24 }, () => ({
        wait: async (ctx: TranscriptContext) => {
          const role = JSON.stringify(getCurrentSystemPrompt(ctx.messages));
          const asked = ctx.messages.slice(ctx.messages.findLastIndex(({ role: r }) => r === "user"));
          const results = asked.flatMap(({ role: r, content }) =>
            r === "toolResult" ? [JSON.stringify(content)] : [],
          );
          if (role.includes("Practice Auditor for the exam")) return null;
          if (results.length === 0) {
            openings.push(JSON.stringify(asked[0]?.content ?? ""));
            if (abortOnSecond) {
              abortOnSecond = false;
              halted.abort();
            }
            return [
              "bash",
              {
                command:
                  "ls harnesses; cat harnesses/candidate/agent/BUILT_AGENTS.md; [ -f harnesses/previous/agent/BUILT_AGENTS.md ] && cat harnesses/previous/agent/BUILT_AGENTS.md harnesses/previous/.toolchain/bin/prev-tool || true",
              },
            ];
          }
          seen.push(results[0] ?? "");
          return null;
        },
      })),
      4,
      "faux",
    );
    const contract: Contract = {
      rules: [],
      scope: "test",
      conventions: "",
      objective: { quantity: "loss", direction: "lower" },
    };
    const bench = { tasks: [], sealedTasks: [], request: { log, contract } };
    const callAudit = (
      fresh: string,
      opts: {
        readonly place?: "before" | "after";
        readonly last?: string | null;
        readonly signal?: AbortSignal;
      } = {},
    ) =>
      auditPractice({
        log,
        repoRoot: join(import.meta.dir, ".."),
        sharedDir,
        contract,
        place: opts.place ?? "before",
        last: opts.last === undefined ? "b-1" : opts.last,
        old: "h1",
        fresh,
        // SAFETY: `read_trace` reads the bench's tasks and log only.
        trace: (listed) => traceTool(bench as unknown as Parameters<typeof traceTool>[0], listed),
        signal: opts.signal ?? new AbortController().signal,
        reviewer: { ...reviewer, effort: "medium", wallSeconds: 75 },
      });
    try {
      await callAudit("h2", { last: null });
      await callAudit("h3", { last: null });
      await callAudit("h4", { last: null });
      expect(notesIn(read(log)).map(({ reader, fresh }) => [reader, fresh])).toEqual([
        ["practice-opening-before-work", "h2"],
        ["practice-opening-before-exam", undefined],
        ["practice-opening-before-2-work", "h3"],
      ]);
      expect(seen).toHaveLength(2);
      expect(seen[0]).toContain("Guide REV_A");
      expect(seen[0]).not.toContain("previous");
      expect(seen[1]).toContain("Guide REV_B");
      expect(seen[1]).toContain("Guide REV_A");
      expect(seen[1]).toContain("PREV_TOOL");
      expect(openings[1]).toContain("If you send the Builder anything, it reads that before the freeze.");

      await callAudit("h2", { last: "b-1" });
      await callAudit("h2", { last: "b-1" });
      abortOnSecond = true;
      await callAudit("h3", { last: "b-1", signal: halted.signal });
      rmSync(join(dir, "exams"), { recursive: true, force: true });
      await callAudit("h2", { place: "after", last: "b-2" });
      const events = read(log);
      const afterWork = notesIn(events).find(({ reader }) => reader === "practice-b-2-after-work");
      const afterExam = notesIn(events).find(({ reader }) => reader === "practice-b-2-after-exam");
      const afterWorkTurns = events
        .filter(({ kind, data }) => kind === "referee.turn" && data.reader === "practice-b-2-after-work")
        .reduce((sum, { data }) => sum + numberOf(asRecord(asRecord(data.usage)?.cost)?.total), 0);
      expect(numberOf(afterWork?.billed)).toBeCloseTo(afterWorkTurns, 9);
      expect(isString(afterExam?.crash)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("opens the work of the harness that each candidate met, without exposing built-reference tool traces", async () => {
    const epoch2 = (toolName: string) => {
      const base = seedOf({
        reference: ["PP", "PP", "PP"],
        other: ["PP", "PP", "PP"],
        measures: {
          reference: [
            [1, 1],
            [1, 1],
            [1, 1],
          ],
          other: [
            [0.6, 0.6],
            [1, 1],
            [1, 1],
          ],
        },
      }).map((each) =>
        each.kind === "comparison.reported"
          ? event(each.kind, { ...each.data, old: OTHER, fresh: REFERENCE })
          : each,
      );
      const refSolves = base.flatMap(({ kind, data }) =>
        kind === "solve.started" && isString(data.solve) ? [data.solve] : [],
      );
      const calls = refSolves.map((solve) =>
        event("solve.call", {
          solve,
          tool: toolName,
          args: { command: `.toolchain/bin/${toolName}` },
          isError: false,
        }),
      );
      return [...base, ...calls];
    };
    const [first, second] = await Promise.all([reviewed(epoch2("progA")), reviewed(epoch2("progB"))]);
    expect(first.views[0]?.[0]).toContain("Mean computed score 0.80");
    expect(plainContext(second.contexts[0])).toEqual(plainContext(first.contexts[0]));
    expect(first.contexts[0].join("")).not.toMatch(/progA|progB/u);
  });

  it("keeps candidate harnesses, tool traces, costs and work messages out of the exam conversation on resumed and fresh opens", async () => {
    for (const freshExam of [false, true] as const) {
      const variant = (tag: string, cost: number) => {
        const base = seedOf({ reference: ["PP", "PP", "PP"], other: ["PP", "PP", "PP"] });
        const otherConditions = new Set(
          base.flatMap(({ kind, data }) =>
            kind === "condition.recorded" && asRecord(data.condition)?.harness === OTHER && isString(data.id)
              ? [data.id]
              : [],
          ),
        );
        const otherSolves = new Set(
          base.flatMap(({ kind, data }) =>
            kind === "solve.started" &&
            isString(data.condition) &&
            otherConditions.has(data.condition) &&
            isString(data.solve)
              ? [data.solve]
              : [],
          ),
        );
        return [
          ...base.map((each) =>
            each.kind === "solve.finished" && isString(each.data.solve) && otherSolves.has(each.data.solve)
              ? event(each.kind, { ...each.data, billed: cost, seconds: cost * 10 })
              : each,
          ),
          ...[...otherSolves].map((solve) =>
            event("solve.call", {
              solve,
              tool: `cand_${tag}`,
              args: { command: `run ${tag}` },
              text: `out ${tag}`,
              isError: false,
            }),
          ),
          ...(freshExam
            ? [
                event("referee.practice", {
                  from: "practice-b-0-before-work",
                  to: "builder",
                  message: `Prior work ${tag}.`,
                }),
                event("referee.practice", { reader: "practice-b-0-before-exam", crash: "prior" }),
              ]
            : []),
        ];
      };
      const [first, second] = await Promise.all([
        reviewed(variant("CAND_A", 0.05), {
          dollars: 100,
          key: 41,
          twice: !freshExam,
          candidateTag: "CAND_A",
        }),
        reviewed(variant("CAND_B", 0.45), {
          dollars: 100,
          key: 41,
          twice: !freshExam,
          candidateTag: "CAND_B",
        }),
      ]);
      expect(first.contexts[0].length).toBeGreaterThan(0);
      expect(second.contexts[0].length).toBeGreaterThan(0);
      expect(first.contexts[1].join("")).toContain("CAND_A");
      expect(second.contexts[1].join("")).toContain("CAND_B");
      expect(plainContext(second.contexts[0])).toEqual(plainContext(first.contexts[0]));
      expect(first.contexts[0].join("")).not.toMatch(/CAND_A|CAND_B/u);
      expect(practiceAdvice(second.events, "examiner")).toBe(practiceAdvice(first.events, "examiner"));
      expect(practiceAdvice(first.events, "examiner")).not.toMatch(/CAND_A|CAND_B/u);
    }
  });

  it("lets nothing of an open exam return to a review that may write to the Builder", async () => {
    const [first, second] = await Promise.all(
      [41, 42].map(async (key) => (await reviewed(seedOf({}), { key, twice: true })).contexts),
    );
    expect(first?.[1]).toHaveLength(12);
    expect(first?.[1].at(-1)).toContain("Comparison b-2 is over");
    expect(first?.[1].at(-1)).toContain("Comparison b-1 is over");
    expect(plainContext(second?.[1])).toEqual(plainContext(first?.[1]));
    expect(first?.[1].join("")).not.toMatch(/Practice Auditor for the exam|key[^0-9a-z]*4[12]/u);
    expect(first?.[0].at(-1)).toMatch(
      /Comparison b-1 is over.*Continue the audit session.*Comparison b-2 is over.*key[^0-9a-z]*41/u,
    );
    expect(first?.[0].join("")).not.toContain("To builder:");
  });

  it("shows answer keys and points only once the exam is open", async () => {
    const [first = [], second = []] = await Promise.all(
      [41, 42].map(async (key) => (await reviewed(seedOf({}), { key })).views),
    );
    const [[forExaminer = [], forBuilder = []], [changed = [], same = []]] = [first, second];
    expect(same).toEqual(forBuilder);
    expect(changed.slice(0, 1)).toEqual(forExaminer.slice(0, 1));
    expect(forExaminer[1]).toMatch(/checks.*key[^0-9]*41.*valid/u);
    expect(changed[1]).toMatch(/checks.*key[^0-9]*42.*valid/u);
    expect(forBuilder.join("")).not.toMatch(/key|valid(?! solves)/u);
  });

  it("opens the exam after a comparison that is over and not before a pair that is about to freeze", async () => {
    solves = 0;
    const [released, call] = [
      event("task.state", { version: "p0", state: "released" }),
      "solve.call",
    ] as const;
    const seed = [...heldOut("p0"), released, ...solved(undefined, "p0", REFERENCE, "P", [1])];
    const used = [
      event(call, { solve: "s-1", tool: "bash", isError: true }),
      event(call, { solve: "s-1", tool: "read" }),
    ];
    const began = performance.now();
    const { events, views } = await reviewed([...seed, ...used], { before: true });
    const took = (performance.now() - began) / 1000;
    expect(views).toHaveLength(1);
    expect(views[0]?.[0]).toMatch(
      /asks for a comparison.*The Solver’s work:.*s-1 · task .* bash \(error\), read/u,
    );
    const [{ reader, billed, seconds, solves: seen } = {}, ...rest] = notesIn(events);
    expect([reader, seen, rest]).toEqual(["practice-b-1-before-work", 1, []]);
    expect(numberOf(billed)).toBeWithin(1e-6, 0.5);
    expect(numberOf(seconds)).toBeWithin(0, took);
    const over = await reviewed([...seed, ...used]);
    expect(over.views.map(([opening]) => opening?.includes("Comparison b-1 is over"))).toEqual([true, true]);
    expect(over.contexts[0].at(-1)).toContain("Comparison b-1 is over");
  });

  it("delivers a warning sent just before the host died, and goes on with that review", async () => {
    const sent = event("referee.practice", {
      from: "practice-b-1-after-work",
      to: "builder",
      message: "Too easy.",
    });
    const { events } = await reviewed([...seedOf({}), sent]);
    expect(practiceAdvice(events, "builder")).toBe("Too easy.\n\nSeen 8.");
    expect(notesIn(events)).toHaveLength(2);
  });

  it("keeps compared results from the work part and the other harness’s from the open exam", async () => {
    const kinds = (seen: readonly (readonly string[] | undefined)[]) =>
      new Set(seen.map((view) => JSON.stringify(view))).size;
    const measured = (a: number, b: number) => ({
      reference: ["PP", "PP", "PP"],
      other: ["PP", "PP", "PP"],
      measures: {
        reference: [
          [a, a],
          [1, 1],
          [1, 1],
        ],
        other: [
          [b, b],
          [1, 1],
          [1, 1],
        ],
      },
    });
    const runs = await Promise.all(
      [measured(1, 2), measured(1, 0.3), measured(0.3, 2)].map((each) => reviewed(seedOf(each))),
    );
    const [first, second, third] = runs.map(({ contexts }) => plainContext(contexts[0]));
    const [told, ...others] = runs.map(({ views }) => views[1]);
    for (const other of others) expect(other).toEqual(told ?? []);
    expect([kinds([first, second]), kinds([first, third])]).toEqual([1, 2]);
    const failing = await Promise.all(
      [
        ["PP", "PP"],
        ["PP", "FF"],
        ["FF", "PP"],
      ].map(([reference = "", other = ""]) =>
        reviewed(seedOf({ reference: [reference, "PP", "PP"], other: [other, "PP", "PP"] })),
      ),
    );
    expect(kinds(failing.map(({ views }) => views[1]?.slice(0, 1)))).toBe(1);
    expect(kinds(failing.slice(0, 2).map(({ contexts }) => plainContext(contexts[0])))).toBe(1);
  });

  it("bills a retried attempt to the later visit that made it", async () => {
    const { events } = await reviewed(seedOf({}), { retry: true });
    const ownOf = (reader: string) => {
      const own = events.filter(({ data }) => data.reader === reader);
      const answers = own.map(({ data }) => numberOf(asRecord(asRecord(data.usage)?.cost)?.total));
      return numberOf(own.at(-1)?.data.billed) - answers.reduce((sum, cost) => sum + cost, 0);
    };
    expect(ownOf("practice-b-1-after-work")).toBeCloseTo(0, 9);
    expect(ownOf("practice-b-1-after-exam")).toBeCloseTo(0, 9);
    expect(ownOf("practice-b-2-after-exam")).toBeCloseTo(0, 9);
    expect(ownOf("practice-b-2-after-work")).toBeGreaterThan(0.0001);
  });

  it("waits out the login's limit within the same review", async () => {
    const { events } = await reviewed(seedOf({}), { limit: "work" });
    expect(notesIn(events).map(({ crash, cut }) => [crash, cut])).toEqual([
      [null, false],
      [null, false],
    ]);
    const waits = events.filter(({ kind }) => kind === "campaign.waited");
    expect(waits.map(({ data }) => [data.for, data.referee])).toEqual([
      ["provider", "practice-b-1-after-work"],
    ]);
  });

  it("opens afresh when either part was stopped before the first answer", async () => {
    for (const [limit, besides, asked] of [
      ["work", 1, 1],
      ["exam", 0, 1],
    ] as const) {
      const { events, contexts } = await reviewed(seedOf({}), { limit, halt: true, again: true });
      const answers = events.flatMap(({ kind, data }) =>
        kind === "referee.turn" && data.reader === `practice-b-1-after-${limit}` ? [data.stopReason] : [],
      );
      expect(answers[0]).toBe("error");
      expect(notesIn(events).map(({ crash }) => crash)).toEqual([null, null]);
      expect(contexts[besides][1]?.match(/"role":"user"/gu)).toHaveLength(asked);
    }
  });

  it("records a crash as the review it was, repeats a stopped one, and spends nothing without budget", async () => {
    const crashed = notesIn((await reviewed(seedOf({}), { crash: true, again: true })).events);
    expect(crashed).toHaveLength(2);
    for (const note of crashed) expect(note).toMatchObject({ crash: "the provider is gone", cut: true });
    expect(notesIn((await reviewed(seedOf({}), { dollars: 0.5 })).events)).toHaveLength(0);
    expect(notesIn((await reviewed(seedOf({}), { aborted: true })).events)).toHaveLength(0);
    expect(notesIn((await reviewed(seedOf({}), { halt: true })).events)).toHaveLength(0);
    const older = event("referee.practice", { reader: "practice-b-0-before-work", crash: "gone" });
    const { events } = await reviewed([...seedOf({}), older], { halt: true, again: true });
    const [, ...resumed] = notesIn(events);
    expect(resumed.map(({ crash }) => crash)).toEqual([null, null]);
    const reader = "practice-b-1-after-work";
    const taken = events.flatMap(({ kind, data }) =>
      kind === "referee.turn" && data.reader === reader ? [data] : [],
    );
    const visit = resumed.find((note) => note.reader === reader);
    expect(taken.length).toBeGreaterThan(1);
    expect(visit?.turns).toBe(taken.length);
    expect(new Set(taken.map(({ turn }) => turn)).size).toBe(taken.length);
  });
});

describe("practice after a comparison", () => {
  const FAMILIES = { a1: "level", a2: "level", b1: "open", b2: "open", c1: "narrow", spare: "unused" };
  const versions = ["a1", "a2", "b1", "b2", "c1"];
  const full = [1, 1];
  const comparedOnce = (
    reference: Readonly<Record<string, readonly number[]>>,
    other: Readonly<Record<string, readonly number[]>> = {},
    { reading = "no-step", refused = "" } = {},
  ) => [
    event("campaign.opened", { freshIncumbent: true, starter: REFERENCE }),
    ...Object.entries(FAMILIES).flatMap(([version, family]) => [
      event("task.proposed", { version, taskId: version, family }),
      event("task.gate", { version, gate: 1, outcome: "passed" }),
    ]),
    ...versions.flatMap((task) => [
      ...solved("g-1", task, REFERENCE, task === refused ? "PF" : "PP", reference[task] ?? full),
      ...solved("g-1", task, OTHER, "PP", other[task] ?? full),
    ]),
    event("comparison.reported", {
      session: "g-1",
      old: REFERENCE,
      fresh: OTHER,
      starter: REFERENCE,
      reading,
      scored: { wins: 0, losses: 0, ties: 0 },
      setting: SETTING,
      solves: 2,
      versions,
      objective: { direction: "higher", scale: "unit" },
    }),
  ];
  const picked = (log: readonly LogEvent[], practice = 6) => freshPractice(log, practice).toSorted();

  it("releases every task of the comparison, whatever either side scored on it", () => {
    const every = Object.keys(FAMILIES).toSorted();
    const room = { b1: [0.7, 0.8] };
    expect(picked(comparedOnce(room), 0)).toEqual([]);
    for (const log of [
      comparedOnce({}),
      comparedOnce(room),
      comparedOnce(room, { a1: [0, 0], a2: [0.1, 0.2] }),
      comparedOnce(room, {}, { refused: "c1" }),
      [...comparedOnce(room), event("harness.promoted", { harness: OTHER, session: "g-1" })],
    ])
      expect(picked(log)).toEqual(every);
  });

  it("releases every task written while no candidate waits", () => {
    const log = comparedOnce({ b1: [0.7, 0.8] });
    const opening = log.slice(0, 1 + 2 * Object.keys(FAMILIES).length);
    expect(picked(opening)).toEqual(Object.keys(FAMILIES).toSorted());
    expect(picked([...log, ...heldOut("asked")])).toEqual(["asked", ...Object.keys(FAMILIES)].toSorted());
  });

  it("leaves what an earlier comparison kept back out of practice", () => {
    const first = comparedOnce({ b1: [0.7, 0.8] });
    const release = event("task.state", { versions: ["b1", "b2", "spare"], state: "released" });
    const report = first.at(-1)?.data ?? {};
    const second = [
      ...["d1", "d2"].flatMap((version) => [
        event("task.proposed", { version, taskId: version, family: version }),
        event("task.gate", { version, gate: 1, outcome: "passed" }),
      ]),
      ...["d1", "d2"].flatMap((task) => [
        ...solved("g-2", task, REFERENCE, "PP", task === "d1" ? [0.6, 0.6] : full),
        ...solved("g-2", task, OTHER, "PP", full),
      ]),
      event("comparison.reported", { ...report, session: "g-2", versions: ["d1", "d2"] }),
    ];
    expect(picked([...first, release, ...second])).toEqual(["d1", "d2"]);
  });

  it("releases nothing twice, while a candidate waits or after faulty checks", () => {
    const log = comparedOnce({ b1: [0.7, 0.8] });
    const every = Object.keys(FAMILIES).toSorted();
    const release = event("task.state", { versions: every, state: "released" });
    const frozen = event("build.checkpoint", { session: "b-1", harness: "h3", incumbent: REFERENCE });
    for (const events of [
      [...log, release],
      [...log, release, event("task.state", { version: "b1", state: "disputed" })],
      [...log, frozen],
      comparedOnce({ b1: [0.7, 0.8] }, {}, { reading: "check-defects" }),
    ])
      expect(picked(events)).toEqual([]);
  });
});

describe("what practice tells the Builder", () => {
  for (const extra of [0, 4]) {
    it(`is one value whichever tasks the other harness answered, every outcome of two solves a side, ${String(extra)} more held`, () => {
      const others: readonly Outcome[][] = tuples(OUTCOMES, TASKS.length);
      const references = others.filter((record) =>
        record.every((one, at) => at === 0 || (record[at - 1] ?? one) <= one),
      );
      const found = groups(
        references.flatMap((reference) =>
          others.map((other) => ({ reference, other, comparisons: 2, extra })),
        ),
      );
      expect(found.filter(({ views }) => views.size > 1).length).toBe(0);
      expect(found.filter(({ size }) => size > 1).length).toBeGreaterThan(100);
    });
  }

  it("is one value whichever task the other harness bettered by the objective, every answer valid", () => {
    const valid = TASKS.map(() => "PP");
    const pairs = [
      [10, 10],
      [5, 5],
      [20, 20],
    ];
    const ordered = (record: readonly number[][]) =>
      record.every((one, at) => at === 0 || (record[at - 1]?.[0] ?? 0) <= (one[0] ?? 0));
    const campaigns = [1, 2].flatMap((comparisons) =>
      tuples(pairs, TASKS.length)
        .filter(ordered)
        .flatMap((reference) =>
          tuples(pairs, TASKS.length).map((other) => ({
            reference: valid,
            other: valid,
            measures: { reference, other },
            comparisons,
            extra: 0,
          })),
        ),
    );
    const found = groups(campaigns);
    expect(found.filter(({ views }) => views.size > 1).length).toBe(0);
    expect(found.filter(({ size }) => size > 1).length).toBeGreaterThan(20);
  });

  it("is byte-identical under unit-scale rubric objectives regardless of per-item held-out score breakdowns", () => {
    const unitView = (scoresA: Record<string, number>, scoresB: Record<string, number>) => {
      const log = logOf({
        reference: ["PP", "PP", "PP"],
        other: ["PP", "PP", "PP"],
        measures: {
          reference: [
            [0.6, 0.6],
            [0.7, 0.7],
            [0.8, 0.8],
          ],
          other: [
            [0.8, 0.8],
            [0.7, 0.7],
            [0.6, 0.6],
          ],
        },
        comparisons: 1,
        extra: 2,
      }).map((ev) => {
        if (ev.kind === "comparison.reported") {
          return { ...ev, data: { ...ev.data, objective: { direction: "higher", scale: "unit" } } };
        }
        if (ev.kind === "verdict") {
          const isFirst = isString(ev.data.solve) && ev.data.solve.endsWith("1");
          return { ...ev, data: { ...ev.data, scores: isFirst ? scoresA : scoresB } };
        }
        return ev;
      });
      return JSON.stringify(builderView(log));
    };
    const one = unitView({ accuracy: 1, calibration: 0 }, { accuracy: 0.9, calibration: 0.3 });
    const two = unitView({ accuracy: 0, calibration: 1 }, { accuracy: 0.2, calibration: 0.8 });
    expect(two).toBe(one);
  });

  it("draws the same tasks when private judge criteria and hidden task fields vary", () => {
    const baseContract = (criterion: string): Contract => ({
      conventions: "plain workspace",
      scope: "score valid answers",
      rules: [{ id: "R1", statement: "return a valid answer" }],
      objective: {
        quantity: "quality",
        direction: "higher",
        items: [
          { id: "code-item", kind: "code", weight: 0.5 },
          { id: "judge-item", kind: "judge", weight: 0.5, criterion },
        ],
      },
    });
    const publicHashes = new Set<string>();
    const privateHashes = new Set<string>();
    const selections = new Set<string>();
    for (let variant = 0; variant < 20; variant += 1) {
      const contract = baseContract(`private criterion variant ${String(variant)}`);
      publicHashes.add(publicContractHash(contract));
      privateHashes.add(contractHash(contract));
      const events: LogEvent[] = [];
      const versionToId = new Map<string, string>();
      for (let i = 0; i < 20; i += 1) {
        const taskId = `t-${String(i).padStart(2, "0")}`;
        const family = `fam-${String(Math.floor(i / 2))}`;
        const task = {
          taskId,
          family,
          publicInput: { prompt: `public task ${String(i)}` },
          hidden: { secret: `hidden-${String(variant)}-${String(i)}` },
          ruleIds: ["R1"],
          checks: `export const checks = { c: () => ({ pass: true, detail: "${String(variant)}" }) };`,
        };
        const version = taskVersion(task);
        versionToId.set(version, `${family}:${taskId}`);
        events.push(
          event("task.proposed", { version, taskId, family, task }),
          event("task.gate", { version, gate: 1, outcome: "passed" }),
        );
      }
      const drawn = scoredSet(events, 10, publicContractHash(contract)).tasks;
      const chosenIds = drawn.map((version) => versionToId.get(version) ?? version);
      expect(chosenIds).toHaveLength(10);
      selections.add(JSON.stringify(chosenIds));
    }
    expect(privateHashes.size).toBe(20);
    expect(publicHashes.size).toBe(1);
    expect(selections.size).toBe(1);
  });

  it("keeps practice release invariant to candidate-induced asides and private task fields on failed tasks", () => {
    const buildLog = (variant: number, candidateAside: boolean) => {
      const ids = ["t0", "t1", "t2", "t3", "t4", "t5"];
      const versions = new Map<string, string>();
      const events: LogEvent[] = [event("campaign.opened", { freshIncumbent: true, starter: REFERENCE })];
      for (const id of ids) {
        const task = {
          taskId: id,
          family: id,
          publicInput: { id },
          hidden: { secret: `secret-${String(variant)}-${id}` },
          ruleIds: ["R1"],
          checks: `export const checks = { c: () => ({ pass: true, detail: "${String(variant)}" }) };`,
        };
        const version = taskVersion(task);
        versions.set(id, version);
        events.push(
          event("task.proposed", { version, taskId: id, family: id, task }),
          event("task.gate", { version, gate: 1, outcome: "passed" }),
        );
      }
      const failedIds = new Set(["t0", "t1", "t2", "t3"]);
      const allVersions = ids.map((id) => versions.get(id) ?? id);
      const asideVersion = versions.get("t0") ?? "t0";
      events.push(
        event("comparison.started", {
          session: "g-1",
          old: REFERENCE,
          fresh: OTHER,
          starter: REFERENCE,
          setting: SETTING,
          solves: 2,
          level: 0.1,
          tasks: allVersions,
        }),
      );
      for (const id of ids) {
        const version = versions.get(id) ?? id;
        const refOutcome = failedIds.has(id) ? "FF" : "PP";
        events.push(...solved("g-1", version, REFERENCE, refOutcome, []));
        if (candidateAside && id === "t0") {
          const cond = conditionOf(version, OTHER);
          const cid = hashJsonValue(cond);
          events.push(event("condition.recorded", { id: cid, condition: requireJsonValue(cond) }));
          for (let at = 0; at < 2; at += 1) {
            solves += 1;
            const sid = `s-${String(solves)}`;
            events.push(
              event("solve.started", { solve: sid, condition: cid, comparison: "g-1" }),
              event("solve.finished", { solve: sid, ending: { outcome: "fail", kind: "rejected" } }),
              event("referee.finding", { solve: sid, ruling: "unclear" }),
            );
          }
        } else {
          events.push(...solved("g-1", version, OTHER, "PP", []));
        }
      }
      events.push(
        event("comparison.reported", {
          session: "g-1",
          old: REFERENCE,
          fresh: OTHER,
          starter: REFERENCE,
          reading: "no-step",
          scored: { wins: 0, losses: 0, ties: 0 },
          setting: SETTING,
          solves: 2,
          versions: candidateAside ? allVersions.filter((v) => v !== asideVersion) : allVersions,
          aside: candidateAside ? [asideVersion] : [],
        }),
      );
      const idByVersion = new Map([...versions.entries()].map(([id, version]) => [version, id]));
      return { events, idByVersion };
    };
    for (let seed = 0; seed < 20; seed += 1) {
      const selections = new Set<string>();
      for (const candidateAside of [false, true]) {
        const { events, idByVersion } = buildLog(seed, candidateAside);
        const promoted = event("harness.promoted", { harness: OTHER, session: "g-1" });
        for (const log of [events, [...events, promoted]]) {
          const spent = freshPractice(log, 2).map((v) => idByVersion.get(v) ?? v);
          expect(spent.toSorted()).toEqual([...idByVersion.values()].toSorted());
          selections.add(JSON.stringify(spent));
        }
      }
      expect(selections.size).toBe(1);
    }
  });

  it("keeps unpromoted candidate passes out of referenceFeasible and cross-comparison headroom while preserving Examiner feasibility", () => {
    const tasks = ["k0", "k1", "k2", "k3"];
    const base: LogEvent[] = [
      event("campaign.opened", { starter: REFERENCE }),
      ...tasks.flatMap(heldOut),
      event("comparison.started", {
        session: "g-1",
        old: REFERENCE,
        fresh: OTHER,
        starter: REFERENCE,
        setting: SETTING,
        solves: 2,
        level: 0.1,
        tasks,
      }),
      ...tasks.flatMap((task) => [
        ...solved("g-1", task, REFERENCE, "FF", []),
        ...solved("g-1", task, OTHER, "PP", []),
      ]),
      event("comparison.reported", {
        session: "g-1",
        old: REFERENCE,
        fresh: OTHER,
        starter: REFERENCE,
        reading: "step",
        scored: { wins: 4, losses: 0, ties: 0 },
        setting: SETTING,
        solves: 2,
        versions: tasks,
      }),
    ];
    const pool = poolOf(base);
    for (const task of tasks) {
      expect(pool.feasible.has(task)).toBe(true);
      expect(pool.referenceFeasible.has(task)).toBe(false);
    }
    const g1 = compared(
      base,
      {
        id: "g-1",
        old: REFERENCE,
        fresh: OTHER,
        starter: REFERENCE,
        setting: SETTING,
        solves: 2,
        level: 0.1,
        tasks,
        objective: undefined,
      },
      NO_LABELS,
    );
    expect(g1.valid.informative).toEqual({ old: 0, fresh: 0 });

    const manualOld: LogEvent[] = [
      ...base,
      event("comparison.started", {
        session: "g-manual",
        old: OTHER,
        fresh: "h3",
        starter: REFERENCE,
        setting: SETTING,
        solves: 2,
        level: 0.1,
        tasks,
      }),
    ];
    for (const task of tasks) expect(poolOf(manualOld).referenceFeasible.has(task)).toBe(false);

    const nextCandidate: LogEvent[] = [
      ...base,
      event("comparison.started", {
        session: "g-2",
        old: REFERENCE,
        fresh: "h3",
        starter: REFERENCE,
        setting: SETTING,
        solves: 2,
        level: 0.1,
        tasks,
      }),
      ...tasks.flatMap((task) => [
        ...solved("g-2", task, REFERENCE, "FF", []),
        ...solved("g-2", task, "h3", "FF", []),
      ]),
    ];
    const g2 = compared(
      nextCandidate,
      {
        id: "g-2",
        old: REFERENCE,
        fresh: "h3",
        starter: REFERENCE,
        setting: SETTING,
        solves: 2,
        level: 0.1,
        tasks,
        objective: undefined,
      },
      NO_LABELS,
    );
    expect(g2.valid.informative).toEqual({ old: 0, fresh: 0 });

    const promotedLog: LogEvent[] = [...base, event("harness.promoted", { harness: OTHER, from: REFERENCE })];
    for (const task of tasks) expect(poolOf(promotedLog).referenceFeasible.has(task)).toBe(true);
  });

  it("keeps post-partial-draw practice selection invariant to private judge criteria, hidden values, and checks", () => {
    const selections = new Set<string>();
    const draws = new Set<string>();
    for (let variant = 0; variant < 20; variant += 1) {
      const contract: Contract = {
        conventions: "plain workspace",
        scope: "score valid answers",
        rules: [{ id: "R1", statement: "return a valid answer" }],
        objective: {
          quantity: "quality",
          direction: "higher",
          items: [
            { id: "code-item", kind: "code", weight: 0.5 },
            {
              id: "judge-item",
              kind: "judge",
              weight: 0.5,
              criterion: `private criterion ${String(variant)}`,
            },
          ],
        },
      };
      const pubSeed = publicContractHash(contract);
      const events: LogEvent[] = [event("campaign.opened", { freshIncumbent: true, starter: REFERENCE })];
      const idByVersion = new Map<string, string>();
      for (let i = 0; i < 24; i += 1) {
        const taskId = `p-${String(i).padStart(2, "0")}`;
        const family = `fam-${String(i)}`;
        const task = {
          taskId,
          family,
          publicInput: { idx: i },
          hidden: { secret: `hidden-${String(variant)}-${String(i)}` },
          ruleIds: ["R1"],
          checks: `export const checks = { c: () => ({ pass: true, detail: "${String(variant)}" }) };`,
        };
        const version = taskVersion(task);
        idByVersion.set(version, taskId);
        events.push(
          event("task.proposed", { version, taskId, family, task }),
          event("task.gate", { version, gate: 1, outcome: "passed" }),
        );
      }
      const drawn = scoredSet(events, 10, pubSeed).tasks;
      expect(drawn).toHaveLength(10);
      draws.add(JSON.stringify(drawn.map((v) => idByVersion.get(v) ?? v)));
      events.push(
        event("comparison.started", {
          session: "g-1",
          old: REFERENCE,
          fresh: OTHER,
          starter: REFERENCE,
          setting: SETTING,
          solves: 2,
          level: 0.1,
          tasks: drawn,
        }),
        ...drawn.flatMap((version) => [
          ...solved("g-1", version, REFERENCE, "FF", []),
          ...solved("g-1", version, OTHER, "FF", []),
        ]),
        event("comparison.reported", {
          session: "g-1",
          old: REFERENCE,
          fresh: OTHER,
          starter: REFERENCE,
          reading: "no-step",
          scored: { wins: 0, losses: 0, ties: drawn.length },
          setting: SETTING,
          solves: 2,
          versions: drawn,
        }),
      );
      const next = freshPractice(events, 6);
      expect(next.length).toBeGreaterThan(0);
      selections.add(JSON.stringify(next.map((version) => idByVersion.get(version) ?? version)));
    }
    expect(draws.size).toBe(1);
    expect(selections.size).toBe(1);
  });

  it("keeps the starter's current passes out of the promoted reference's feasibility on either arm", () => {
    const tasks = Array.from({ length: 15 }, (_, i) => String(i));
    for (const [old, fresh] of [
      [REFERENCE, OTHER],
      [OTHER, REFERENCE],
    ] as const) {
      for (const win of [0, 5]) {
        const session = "g-starter";
        const terms = { old, fresh, starter: REFERENCE, setting: SETTING, solves: 2, level: 0.02, tasks };
        const events = [
          event("campaign.opened", { starter: REFERENCE }),
          event("harness.promoted", { harness: OTHER, from: REFERENCE }),
          ...tasks.flatMap(heldOut),
          ...tasks.slice(0, 5).map((version) => event("task.feasible", { version })),
          event("comparison.started", { session, ...terms }),
          ...tasks.flatMap((task, i) => [
            ...solved(session, task, OTHER, i >= 6 ? "PP" : "FF", []),
            ...solved(session, task, REFERENCE, i === win ? "PP" : "FF", []),
          ]),
        ];
        const result = compared(events, { id: session, ...terms, objective: undefined }, NO_LABELS);
        expect(result.valid.informative[old === OTHER ? "old" : "fresh"]).toBe(5);
      }
    }
  });

  it("keeps no-step reference headroom invariant to which reference-failed task an unpromoted candidate solved", () => {
    const tasks = Array.from({ length: 10 }, (_, i) => `h-${String(i)}`);
    const spec = {
      old: REFERENCE,
      fresh: OTHER,
      starter: REFERENCE,
      setting: SETTING,
      solves: 2,
      level: 0.02,
      tasks,
    };
    const build = (candidateWonIndex: number) => {
      const events: LogEvent[] = [
        event("campaign.opened", { starter: REFERENCE }),
        ...tasks.flatMap(heldOut),
        ...tasks.slice(0, 5).map((version) => event("task.feasible", { version })),
        event("comparison.started", { session: "g-1", ...spec }),
        ...tasks.flatMap((task, index) => [
          ...solved("g-1", task, REFERENCE, index >= 6 ? "PP" : "FF", []),
          ...solved("g-1", task, OTHER, index >= 6 || index === candidateWonIndex ? "PP" : "FF", []),
        ]),
      ];
      return compared(events, { id: "g-1", ...spec, objective: undefined }, NO_LABELS);
    };
    const wonKnownFeasible = build(0);
    const wonUnknownFeasible = build(5);
    expect(wonKnownFeasible.reading).toBe("no-step");
    expect(wonUnknownFeasible.reading).toBe("no-step");
    expect(wonKnownFeasible.valid.informative.old).toBe(5);
    expect(wonUnknownFeasible.valid.informative.old).toBe(5);
    expect(headroomStatus({ level: 0.02, valid: requireJsonValue(wonKnownFeasible.valid) })).toBe(
      "saturated",
    );
    expect(headroomStatus({ level: 0.02, valid: requireJsonValue(wonUnknownFeasible.valid) })).toBe(
      "saturated",
    );

    const buildAside = (asideIndex: number) => {
      const events: LogEvent[] = [
        event("campaign.opened", { starter: REFERENCE }),
        ...tasks.flatMap(heldOut),
        ...tasks.slice(0, 6).map((version) => event("task.feasible", { version })),
        event("comparison.started", { session: "g-aside", ...spec }),
        ...tasks.flatMap((task, index) => {
          const ref = solved("g-aside", task, REFERENCE, index >= 7 ? "PP" : "FF", []);
          if (index !== asideIndex) {
            return [...ref, ...solved("g-aside", task, OTHER, index >= 7 ? "PP" : "FF", [])];
          }
          const cond = conditionOf(task, OTHER);
          const cid = hashJsonValue(cond);
          solves += 1;
          const s1 = `s-${String(solves)}`;
          solves += 1;
          const s2 = `s-${String(solves)}`;
          return [
            ...ref,
            event("condition.recorded", { id: cid, condition: requireJsonValue(cond) }),
            event("solve.started", { solve: s1, condition: cid, comparison: "g-aside" }),
            event("solve.finished", { solve: s1, ending: { outcome: "fail", kind: "rejected" } }),
            event("referee.finding", { solve: s1, ruling: "unclear" }),
            event("solve.started", { solve: s2, condition: cid, comparison: "g-aside" }),
            event("solve.finished", { solve: s2, ending: { outcome: "fail", kind: "rejected" } }),
            event("referee.finding", { solve: s2, ruling: "unclear" }),
          ];
        }),
      ];
      return compared(events, { id: "g-aside", ...spec, objective: undefined }, NO_LABELS);
    };
    const asideOnFeasible = buildAside(0);
    const asideOnUnfeasible = buildAside(6);
    expect(asideOnFeasible.versions).toHaveLength(9);
    expect(asideOnUnfeasible.versions).toHaveLength(9);
    expect(asideOnFeasible.valid.informative.old).toBe(6);
    expect(asideOnUnfeasible.valid.informative.old).toBe(6);
    expect(headroomStatus({ level: 0.02, valid: requireJsonValue(asideOnFeasible.valid) })).toBe("open");
    expect(headroomStatus({ level: 0.02, valid: requireJsonValue(asideOnUnfeasible.valid) })).toBe("open");

    const buildSettledDispute = (disputeAfterReport: boolean) => {
      const events: LogEvent[] = [
        event("campaign.opened", { starter: REFERENCE }),
        ...tasks.flatMap(heldOut),
        ...tasks.slice(0, 6).map((version) => event("task.feasible", { version })),
        event("comparison.started", { session: "g-settle", ...spec }),
        ...tasks.flatMap((task, index) => [
          ...solved("g-settle", task, REFERENCE, index >= 7 ? "PP" : "FF", []),
          ...solved("g-settle", task, OTHER, index >= 7 ? "PP" : "FF", []),
        ]),
        ...(disputeAfterReport ? [] : [event("task.state", { version: tasks[0] ?? "", state: "disputed" })]),
        event("comparison.reported", {
          session: "g-settle",
          old: REFERENCE,
          fresh: OTHER,
          starter: REFERENCE,
          reading: "no-step",
          scored: { wins: 0, losses: 0, ties: disputeAfterReport ? 10 : 9 },
          setting: SETTING,
          solves: 2,
          versions: disputeAfterReport ? tasks : tasks.slice(1),
        }),
        ...(disputeAfterReport ? [event("task.state", { version: tasks[0] ?? "", state: "disputed" })] : []),
      ];
      return compared(events, { id: "g-settle", ...spec, objective: undefined }, NO_LABELS);
    };
    const beforeDispute = buildSettledDispute(false);
    const afterDispute = buildSettledDispute(true);
    expect(beforeDispute.versions).toHaveLength(9);
    expect(afterDispute.versions).toHaveLength(9);
    expect(beforeDispute.valid.informative.old).toBe(5);
    expect(afterDispute.valid.informative.old).toBe(5);
    expect(headroomStatus({ level: 0.02, valid: requireJsonValue(beforeDispute.valid) })).toBe("saturated");
    expect(headroomStatus({ level: 0.02, valid: requireJsonValue(afterDispute.valid) })).toBe("saturated");

    const tieTasks = tasks.slice(0, 6);
    const common = { ...spec, solves: 1, tasks: tieTasks };
    const objective = { direction: "higher", scale: "unit" } as const;
    const judged = { code: 0, judge: 1 };
    const mixed = { code: 1, judge: 1, step: 0.002, tieBreak: true } as const;
    const outcomes = (votes: boolean, win: number) =>
      tieTasks.flatMap((task, idx) => {
        const ref = solved("g-tie", task, REFERENCE, "P", [0.5]);
        const old = `s-${String(solves)}`;
        const fresh = solved("g-tie", task, OTHER, "P", [idx === win ? 1 : 0.5]);
        const solve = `s-${String(solves)}`;
        const vote = (idx % 3) - 1;
        const pair = event("referee.pair", { comparison: "g-tie", solve, old, judge: vote, holistic: vote });
        return votes ? [...ref, ...fresh, pair] : [...ref, ...fresh];
      });
    for (const [rule, judge, votes, win, oldRoom, freshRoom] of [
      [objective, mixed, true, -1, 6, 6],
      [undefined, judged, true, -1, 6, 6],
      [undefined, judged, false, -1, 6, 6],
      [objective, undefined, false, 0, 5, 4],
      [objective, undefined, false, 5, 5, 5],
    ] as const) {
      const events = [
        event("campaign.opened", { starter: REFERENCE }),
        ...tieTasks.flatMap(heldOut),
        ...tieTasks
          .slice(0, 5)
          .map((version) =>
            event("task.feasible", { version, objective: { direction: "higher", measure: 1 } }),
          ),
        event("comparison.started", {
          session: "g-tie",
          ...common,
          ...keyIfDefined("objective", rule),
          ...(judge === undefined ? {} : { judge: { weights: judge } }),
        }),
        ...outcomes(votes, win),
      ];
      const report = compared(
        events,
        { id: "g-tie", ...common, objective: rule, judge, test: "wilcoxon" },
        NO_LABELS,
      );
      expect(report.reading).toBe("no-step");
      expect(report.valid.informative).toEqual({ old: oldRoom, fresh: freshRoom });
      expect(headroomStatus({ level: common.level, valid: requireJsonValue(report.valid) })).toBe(
        oldRoom === 6 ? "open" : "saturated",
      );
    }
  });

  it.each(["check", "sandbox-crash", "provider"] as const)(
    "preserves reference solves, tail termination, and public execution order when a candidate solve ends in %s",
    async (terminalKind) => {
      const dir = mkdtempSync(join(tmpdir(), `ana-wall-retry-${terminalKind}-`));
      try {
        const selections = new Set<string>();
        const headrooms = new Set<string>();
        for (let variant = 0; variant < 6; variant += 1) {
          const log = join(dir, `run-${terminalKind}-${String(variant)}.jsonl`);
          const contract: Contract = {
            conventions: "plain workspace",
            scope: "score valid answers",
            rules: [{ id: "R1", statement: "return a valid answer" }],
          };
          const pubSeed = publicContractHash(contract);
          append(log, "campaign.opened", { freshIncumbent: true, starter: REFERENCE });
          const idByVersion = new Map<string, string>();
          for (let i = 0; i < 12; i += 1) {
            const taskId = `r-${String(i).padStart(2, "0")}`;
            const family = `rfam-${String(i)}`;
            const task = {
              taskId,
              family,
              publicInput: { idx: i },
              hidden: { secret: `retry-${String(variant)}-${String(i)}` },
              ruleIds: ["R1"],
              checks: `export const checks = { c: () => ({ pass: true, detail: "${String(variant)}" }) };`,
            };
            const version = taskVersion(task);
            idByVersion.set(version, taskId);
            append(log, "task.proposed", { version, taskId, family, task });
            append(log, "task.gate", { version, gate: 1, outcome: "passed" });
          }
          const drawn = scoredSet(read(log), 8, pubSeed).tasks;
          const targetTask = drawn[0] ?? "";
          const partnerTask = drawn[2] ?? "";
          if (terminalKind === "provider") append(log, "task.feasible", { version: targetTask });
          let targetFreshAttempts = 0;
          let partnerFreshAttempts = 0;
          let targetOldCount = 0;
          let partnerOldCount = 0;
          let seq = 0;
          const swapFault = terminalKind === "provider" && variant % 2 === 1;
          const checkTask = swapFault ? partnerTask : targetTask;
          const providerTask = swapFault ? targetTask : partnerTask;
          const report = await checkpoint({
            log,
            id: "g-retry",
            old: { dir, digest: REFERENCE },
            fresh: { dir, digest: OTHER },
            starter: { dir, digest: REFERENCE },
            tasks: drawn,
            solves: 2,
            level: 0.1,
            defects: 3,
            concurrency: 2,
            setting: SETTING,
            screen: 6,
            solve: async (version, harness, comparison) => {
              seq += 1;
              const solveId = `sr-${terminalKind}-${String(variant)}-${String(seq)}`;
              const cond = conditionOf(version, harness.digest);
              const cid = hashJsonValue(cond);
              append(log, "condition.recorded", { id: cid, condition: requireJsonValue(cond) });
              append(log, "solve.started", { solve: solveId, condition: cid, comparison });
              let ending:
                | { outcome: "fail"; kind: "no-answer" }
                | { outcome: "non-result"; kind: "sandbox-crash" | "check" | "provider"; reason: string } = {
                outcome: "fail",
                kind: "no-answer",
              };
              if (terminalKind === "provider" && harness.digest === OTHER && version === checkTask) {
                ending = { outcome: "non-result", kind: "check", reason: "faulty private check" };
              } else if (
                terminalKind === "provider" &&
                harness.digest === OTHER &&
                version === providerTask
              ) {
                partnerFreshAttempts += 1;
                ending =
                  partnerFreshAttempts === 1
                    ? { outcome: "fail", kind: "no-answer" }
                    : { outcome: "non-result", kind: "provider", reason: "WebSocket closed 1000" };
              } else if (terminalKind !== "provider" && version === targetTask && harness.digest === OTHER) {
                targetFreshAttempts += 1;
                ending = { outcome: "non-result", kind: terminalKind, reason: terminalKind };
              } else if (version === targetTask && harness.digest === REFERENCE) {
                targetOldCount += 1;
              } else if (version === partnerTask && harness.digest === REFERENCE) {
                partnerOldCount += 1;
              }
              append(log, "solve.finished", {
                solve: solveId,
                ending,
                ...(ending.outcome === "non-result" && ending.kind === "provider"
                  ? { tokens: { output: 12 } }
                  : {}),
              });
              return { solve: solveId, ending };
            },
          });
          if (terminalKind !== "provider") expect(targetFreshAttempts).toBe(1);
          expect(targetOldCount).toBe(2);
          expect(partnerOldCount).toBe(2);
          expect(report.valid).not.toBeNull();
          if (report.valid === null) throw new Error("expected valid summary");
          if (terminalKind === "provider") expect(report.valid.informative.old).toBe(1);
          headrooms.add(
            JSON.stringify({
              informative: report.valid.informative.old,
              room: headroomStatus({ level: 0.1, valid: requireJsonValue(report.valid) }),
            }),
          );
          const next = freshPractice(read(log), 4);
          expect(next.length).toBeGreaterThan(0);
          selections.add(JSON.stringify(next.map((version) => idByVersion.get(version) ?? version)));
        }
        expect(selections.size).toBe(1);
        expect(headrooms.size).toBe(1);

        if (terminalKind === "provider") {
          for (const swap of [false, true]) {
            const log = join(dir, `tail-${String(swap)}.jsonl`);
            append(log, "campaign.opened", { starter: REFERENCE });
            const versions = Array.from({ length: 6 }, (_, i) => {
              const taskId = `tail-${String(i)}`;
              const task = {
                taskId,
                family: taskId,
                publicInput: { i },
                hidden: {},
                checks: "",
                ruleIds: ["R1"],
              };
              const version = taskVersion(task);
              append(log, "task.proposed", { version, taskId, family: taskId, task });
              append(log, "task.gate", { version, gate: 1, outcome: "passed" });
              return version;
            });
            const ordered = publicDraw(read(log), versions, "g-tail");
            const [firstOdd = "", secondOdd = ""] = [ordered[1], ordered[3]];
            let seq = 0;
            const rep = await checkpoint({
              log,
              id: "g-tail",
              old: { dir, digest: REFERENCE },
              fresh: { dir, digest: OTHER },
              starter: { dir, digest: REFERENCE },
              tasks: ordered,
              solves: 2,
              level: 0.1,
              defects: 3,
              concurrency: 1,
              setting: SETTING,
              solve: async (version, harness, comparison) => {
                seq += 1;
                const solveId = `st-${String(swap)}-${String(seq)}`;
                const cid = hashJsonValue(conditionOf(version, harness.digest));
                append(log, "condition.recorded", {
                  id: cid,
                  condition: requireJsonValue(conditionOf(version, harness.digest)),
                });
                append(log, "solve.started", { solve: solveId, condition: cid, comparison });
                const isCheck = harness.digest === OTHER && version === (swap ? secondOdd : firstOdd);
                const isOldZero = harness.digest === REFERENCE && version === firstOdd;
                const isOldNonZero = harness.digest === REFERENCE && version === secondOdd;
                const ending = isCheck
                  ? ({ outcome: "non-result", kind: "check", reason: "faulty" } as const)
                  : isOldZero || isOldNonZero
                    ? ({ outcome: "non-result", kind: "provider", reason: "WebSocket closed 1000" } as const)
                    : ({ outcome: "pass" } as const);
                append(log, "solve.finished", {
                  solve: solveId,
                  ending,
                  tokens: { output: isOldZero ? 0 : 12 },
                });
                return { solve: solveId, ending };
              },
            });
            expect(rep.reading).toBe("no-step");
            expect(rep.short).toHaveLength(2);
          }
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

it("keeps the Builder route and patience fixed across 448 placements of a single win by the marks", () => {
  const tasks = Array.from({ length: 8 }, (_, i) => String(i));
  const terms = {
    old: REFERENCE,
    fresh: OTHER,
    starter: REFERENCE,
    setting: SETTING,
    solves: 4,
    level: 0.02,
    tasks,
  };
  const judge = { code: 0, judge: 1, marks: true } as const;
  const plan = {
    patience: 2,
    unprepared: false,
    practice: null,
    wanted: { target: 8, solves: 4, level: 0.02, judged: true },
    prompted: false,
    admits: [],
    left: null,
    promotions: null,
  };
  const session = "g-judged";
  const routes = new Set<string>();
  let cases = 0;
  for (let mask = 0; mask < 256; mask += 1) {
    const full = tasks.filter((_, i) => (mask & (1 << i)) !== 0);
    if (full.length !== 3) continue;
    const history = [
      event("campaign.opened", { starter: REFERENCE }),
      event("checker.read", { contract: "c", checks: "k", faults: [] }),
      event("contract.frozen", { contract: "c", checks: "k" }),
      ...tasks.flatMap(heldOut),
      event("build.checkpoint", { session: "b-1", harness: OTHER }),
      event("comparison.started", { session, ...terms, judge: { weights: judge } }),
    ];
    const answers = tasks.flatMap((task) =>
      [REFERENCE, OTHER].flatMap((harness) => {
        const events = solved(session, task, harness, full.includes(task) ? "PPPP" : "PPFF", []);
        history.push(...events);
        return events.flatMap(({ kind, data }) =>
          kind === "verdict" && data.kind === "pass" ? [{ task, harness, solve: data.solve ?? "" }] : [],
        );
      }),
    );
    for (const winner of tasks) {
      const events = [
        ...history,
        ...answers.map(({ task, harness, solve }) =>
          event("referee.marks", {
            comparison: session,
            task,
            solve,
            share: task === winner && harness === OTHER ? 1 : 0.5,
            marks: [],
          }),
        ),
      ];
      const result = compared(
        events,
        { id: session, ...terms, judge, objective: undefined, test: "wilcoxon" },
        NO_LABELS,
      );
      expect(result.scored).toMatchObject({ wins: 1, losses: 0, ties: 7, p: 0.5 });
      expect(result.scored.differences[tasks.indexOf(winner)]).toBe(full.includes(winner) ? 500 : 125);
      events.push(
        event("comparison.reported", {
          session,
          ...terms,
          valid: requireJsonValue(result.valid),
          scored: requireJsonValue(result.scored),
          versions: result.versions,
          reading: result.reading,
        }),
      );
      for (const side of ["old", "fresh"] as const)
        expect(headroomStatus({ level: terms.level, valid: requireJsonValue(result.valid) }, side)).toBe(
          "open",
        );
      expect(stopRule(events)).toEqual({ sinceStep: 1, stop: false });
      const decided = nextAction(events, plan);
      const refused = notComparable(events, "new", REFERENCE);
      const summary = formatComparisonHistory(campaignOf(events).steps);
      expect(decided.move).toBe("build");
      expect(summary.length).toBeGreaterThan(0);
      routes.add(JSON.stringify([decided, refused, summary]));
      cases += 1;
    }
  }
  expect(cases).toBe(448);
  expect(routes.size).toBe(1);
});

it("releases the same tasks after a comparison, whichever of them a ruling is still open on", () => {
  const names = Array.from({ length: 6 }, (_, at) => `v-${String(at)}`);
  const after = (rulings: readonly string[], reading: string) => {
    const events: LogEvent[] = [
      event("campaign.opened", { starter: REFERENCE, freshIncumbent: true }),
      event("build.checkpoint", { session: "b-1", harness: OTHER, incumbent: REFERENCE }),
      ...names.flatMap((version) => [
        event("task.proposed", { version, taskId: version }),
        event("task.gate", { version, gate: 1, outcome: "passed" }),
      ]),
      event("comparison.started", { session: "g-1", starter: REFERENCE, old: REFERENCE, fresh: OTHER }),
      ...names.flatMap((version, at) =>
        [REFERENCE, OTHER].flatMap((harness) => {
          const condition = conditionOf(version, harness);
          const id = hashJsonValue(condition);
          const solve = `${version}-${harness}`;
          return [
            event("condition.recorded", { id, condition: requireJsonValue(condition) }),
            event("solve.started", { solve, condition: id, comparison: "g-1" }),
            event("solve.finished", { solve, ending: { outcome: "fail", kind: "rejected" } }),
            event("referee.finding", { solve, ruling: rulings[at] ?? "solver-fail" }),
          ];
        }),
      ),
      event("comparison.reported", {
        session: "g-1",
        starter: REFERENCE,
        old: REFERENCE,
        fresh: OTHER,
        reading,
        versions: names.filter((_, at) => rulings[at] !== "unclear"),
        aside: names.filter((_, at) => rulings[at] === "unclear"),
        setting: SETTING,
      }),
    ];
    return { released: freshPractice(events, 8), waiting: poolOf(events).awaitingReview.length };
  };
  for (const reading of ["step", "no-step", "not-scored"])
    for (let open = 0; open < 2 ** names.length; open += 1) {
      const rulings = names.map((_, at) =>
        Math.floor(open / 2 ** at) % 2 === 1 ? "unclear" : "solver-fail",
      );
      const { released, waiting } = after(rulings, reading);
      expect(released.toSorted()).toEqual(names);
      expect(waiting).toBe(rulings.filter((ruling) => ruling === "unclear").length);
    }
  expect(after([], "check-defects").released).toEqual([]);
});

describe("sealed practice splits and bidirectional Rule 3 wall invariants", () => {
  it("partitions active released tasks by whole family monotonically across every prefix and ignores hidden/point/mark perturbations", () => {
    const buildLog = (hiddenSalt: string, markShare: number): { events: LogEvent[]; seed: string } => {
      const contract: Contract = {
        rules: [{ id: "R1", statement: "Deliver valid outputs." }],
        scope: "office",
        conventions: "",
        objective: {
          quantity: "quality",
          direction: "higher",
          scale: "unit",
          items: [{ id: "judge", kind: "judge", weight: 1, criterion: `secret-${hiddenSalt}` }],
        },
      };
      const seed = publicContractHash(contract);
      const specs = [
        ["a1", "fam-a"],
        ["a2", "fam-a"],
        ["b1", "fam-b"],
        ["c1", "fam-c"],
        ["d1", "fam-d"],
        ["e1", "fam-e"],
        ["f1", "fam-f"],
        ["g1", "fam-g"],
        ["h1", "fam-h"],
      ] as const;
      const versions = specs.map(([taskId, family]) => {
        const task = {
          taskId,
          family,
          ruleIds: ["R1"],
          checks: "k1",
          publicInput: { prompt: `Do ${taskId}` },
          hidden: { key: hiddenSalt, deliverables: ["out.md"], points: [{ point: hiddenSalt, weight: 1 }] },
        };
        return { taskId, family, version: taskVersion(task), task };
      });
      const events: LogEvent[] = [
        ...versions.flatMap(({ version, taskId, task }) => [
          event("task.proposed", { version, taskId, task }),
          event("task.gate", { version, gate: 1, outcome: "passed" }),
        ]),
        event("task.state", { versions: versions.slice(0, 6).map((v) => v.version), state: "released" }),
        event("task.state", { versions: versions.slice(6).map((v) => v.version), state: "released" }),
      ];
      const firstSplit = practiceSplit(events, seed);
      const sealedOne = firstSplit.sealed[0];
      if (sealedOne === undefined) throw new Error("expected at least one sealed task");
      const openOne = firstSplit.open[0];
      if (openOne === undefined) throw new Error("expected at least one open task");
      const addSolve = (solve: string, version: string, harness: string) => {
        const cond = conditionOf(version, harness);
        const cid = hashJsonValue(cond);
        events.push(
          event("condition.recorded", { id: cid, condition: requireJsonValue(cond) }),
          event("solve.started", { solve, condition: cid }),
          event("solve.finished", { solve, ending: { outcome: "pass" }, billed: 0.4 }),
          event("referee.marks", { task: version, solve, share: markShare, marks: [] }),
        );
      };
      addSolve("s-one", sealedOne, REFERENCE);
      events.push(event("task.state", { version: openOne, state: "disputed" }));
      addSolve("s-two", sealedOne, OTHER);
      return { events, seed };
    };

    const first = buildLog("alpha", 0.25);
    const perturbed = buildLog("omega-secret-999", 0.99);
    expect(first.seed).toBe(perturbed.seed);

    let priorOpen = new Set<string>();
    const familyByVersion = new Map(
      first.events
        .filter((e) => e.kind === "task.proposed")
        .map((e) => [textOf(e.data.version), textOf(asRecord(e.data.task)?.family)]),
    );
    for (let upTo = 0; upTo <= first.events.length; upTo += 1) {
      const splitA = practiceSplit(first.events, first.seed, upTo);
      const splitB = practiceSplit(perturbed.events, perturbed.seed, upTo);
      expect(splitA.open.length).toBe(splitB.open.length);
      expect(splitA.sealed.length).toBe(splitB.sealed.length);
      const openSet = new Set(splitA.open);
      const sealedSet = new Set(splitA.sealed);
      for (const v of openSet) expect(sealedSet.has(v)).toBe(false);
      for (const prev of priorOpen) expect(sealedSet.has(prev)).toBe(false);
      if (upTo <= first.events.findIndex((e) => e.kind === "solve.started")) {
        for (const fam of new Set(splitA.sealed.map((v) => familyByVersion.get(v)))) {
          const inOpen = splitA.open.some((v) => familyByVersion.get(v) === fam);
          expect(inOpen).toBe(false);
        }
      }
      priorOpen = new Set([...priorOpen, ...openSet]);
    }
    const finalSplit = practiceSplit(first.events, first.seed);
    expect(finalSplit.sealed.length).toBeLessThan(
      practiceSplit(first.events, first.seed, first.events.length - 4).sealed.length,
    );

    const stillSealed = finalSplit.sealed[0] ?? "";
    expect(stillSealed).not.toBe("");
    const refCond = conditionOf(stillSealed, REFERENCE);
    const candCond = conditionOf(stillSealed, OTHER);
    const [refCid, candCid] = [hashJsonValue(refCond), hashJsonValue(candCond)];
    const withExcluded: LogEvent[] = [
      ...first.events,
      {
        at: "2026-12-27T00:00:00.000Z",
        kind: "condition.recorded",
        data: { id: refCid, condition: requireJsonValue(refCond) },
      },
      {
        at: "2026-12-27T00:00:00.000Z",
        kind: "condition.recorded",
        data: { id: candCid, condition: requireJsonValue(candCond) },
      },
      {
        at: "2026-12-27T00:00:00.000Z",
        kind: "solve.started",
        data: { solve: "s-ex-ref", condition: refCid },
      },
      {
        at: "2026-12-27T00:00:00.000Z",
        kind: "solve.finished",
        data: { solve: "s-ex-ref", ending: { outcome: "pass" }, billed: 0.4 },
      },
      {
        at: "2026-12-27T00:00:00.000Z",
        kind: "solve.started",
        data: { solve: "s-ex-cand", condition: candCid },
      },
      {
        at: "2026-12-27T00:00:00.000Z",
        kind: "solve.finished",
        data: { solve: "s-ex-cand", ending: { outcome: "fail", kind: "rejected" }, billed: 0.4 },
      },
    ];
    expect(practiceSplit(withExcluded, first.seed).sealed).toContain(stillSealed);
    const withUnclear: LogEvent[] = [
      ...withExcluded,
      {
        at: "2026-12-27T00:00:00.000Z",
        kind: "referee.finding",
        data: { solve: "s-ex-cand", ruling: "unclear" },
      },
    ];
    expect(practiceSplit(withUnclear, first.seed).sealed).toContain(stillSealed);
    const withSolverFail: LogEvent[] = [
      ...withExcluded,
      {
        at: "2026-12-27T00:00:00.000Z",
        kind: "referee.finding",
        data: { solve: "s-ex-cand", ruling: "solver-fail" },
      },
    ];
    expect(practiceSplit(withSolverFail, first.seed).open).toContain(stillSealed);
  });

  it("keeps work Practice Auditor blind to sealed released tasks and hidden marks while exam side sees all released tasks and stays blind to harness changes", async () => {
    const runBoth = async (opts: {
      readonly secret: string;
      readonly harnessCode: string;
      readonly leakWork?: boolean;
    }) => {
      const dir = mkdtempSync(join(tmpdir(), "ana-wall-sealed-"));
      const [log, sharedDir, examSharedDir] = [
        join(dir, "log.jsonl"),
        join(dir, "shared"),
        join(dir, "exam-shared"),
      ];
      for (const sub of [
        "shared/practice",
        "exam-shared/practice",
        "states/h1",
        "states/h2/agent",
        "states/h2/.toolchain/bin",
      ]) {
        mkdirSync(join(dir, sub), { recursive: true });
      }
      writeFileSync(join(dir, "states/h2/agent/BUILT_AGENTS.md"), opts.harnessCode);
      append(log, "campaign.opened", { prompt: "Build a harness.", budget: { dollars: 10, reserve: 1 } });
      if (opts.leakWork === true) {
        append(log, "referee.batch", { reviewed: [], returned: 0 });
        append(log, "solve.turn", { solve: "s-pre", turn: 1 });
        append(log, "solve.call", { solve: "s-pre", turn: 1, tool: "bash", args: { command: "true" } });
      }
      const contract: Contract = {
        rules: [{ id: "R1", statement: "Valid work." }],
        scope: "office",
        conventions: "",
        objective: {
          quantity: "quality",
          direction: "higher",
          scale: "unit",
          items: [
            { id: "code-item", kind: "code", weight: opts.leakWork === true ? 9 : 1 },
            { id: "judge", kind: "judge", weight: 1, criterion: opts.secret },
          ],
        },
      };
      const seed = sharedContractHash(contract);
      const versions = ["t1", "t2", "t3", "t4"].map((id) => {
        const task = {
          taskId: id,
          family: `fam-${id}`,
          ruleIds: ["R1"],
          checks: "k1",
          publicInput: { prompt: `task-${id}` },
          hidden: { key: opts.secret, points: [{ point: opts.secret, weight: 1 }] },
        };
        const version = taskVersion(task);
        append(log, "task.proposed", { version, taskId: id, task });
        append(log, "task.gate", { version, gate: 1, outcome: "passed" });
        return { id, version };
      });
      append(log, "task.state", { versions: versions.map((v) => v.version), state: "released" });
      append(log, "comparison.reported", {
        session: "g-1",
        old: REFERENCE,
        fresh: OTHER,
        starter: REFERENCE,
        reading: "no-step",
      });
      const split = practiceSplit(readCompact(log, null), seed);
      expect(split).toEqual(practiceSplit(readCompact(log, TRACE_KINDS), seed));
      const sealedVersion = split.sealed[0] ?? "";
      for (const { id, version } of versions) {
        writeFileSync(join(examSharedDir, "practice", `${id}.json`), JSON.stringify({ taskId: id }));
        if (split.open.includes(version)) {
          writeFileSync(join(sharedDir, "practice", `${id}.json`), JSON.stringify({ taskId: id }));
        }
      }
      for (const { id, version } of versions) {
        const condRef = conditionOf(version, REFERENCE);
        const condCand = conditionOf(version, OTHER);
        const [cidRef, cidCand] = [hashJsonValue(condRef), hashJsonValue(condCand)];
        append(log, "condition.recorded", { id: cidRef, condition: requireJsonValue(condRef) });
        append(log, "condition.recorded", { id: cidCand, condition: requireJsonValue(condCand) });
        append(log, "solve.started", { solve: `s-ref-${id}`, condition: cidRef, comparison: "g-1" });
        append(log, "solve.finished", { solve: `s-ref-${id}`, ending: { outcome: "pass" }, billed: 0.3 });
        append(log, "verdict", { solve: `s-ref-${id}`, kind: "pass", files: [] });
        append(log, "referee.marks", { task: version, solve: `s-ref-${id}`, share: 0.8, marks: [] });
        append(log, "solve.started", { solve: `s-cand-${id}`, condition: cidCand, comparison: "g-1" });
        append(log, "solve.finished", { solve: `s-cand-${id}`, ending: { outcome: "pass" }, billed: 0.3 });
        append(log, "verdict", { solve: `s-cand-${id}`, kind: "pass", files: [] });
        append(log, "referee.marks", { task: version, solve: `s-cand-${id}`, share: 0.9, marks: [] });
      }
      const seen = { work: "", exam: "" };
      const capture = async (ctx: TranscriptContext) => {
        const role = JSON.stringify(getCurrentSystemPrompt(ctx.messages));
        const user = JSON.stringify(ctx.messages.filter((m) => m.role === "user").map((m) => m.content));
        if (role.includes("Practice Auditor for the exam")) seen.exam = user;
        else seen.work = user;
        return null;
      };
      const reviewer = scriptedModel([{ wait: capture }, { wait: capture }]);
      const bench = { tasks: [], sealedTasks: [], request: { log, contract } };
      await auditPractice({
        log,
        repoRoot: join(import.meta.dir, ".."),
        sharedDir,
        examSharedDir,
        contract,
        place: "after",
        last: "g-1",
        old: REFERENCE,
        fresh: OTHER,
        // SAFETY: `read_trace` reads bench tasks, contract and log only.
        trace: (listed) => traceTool(bench as unknown as Parameters<typeof traceTool>[0], listed),
        signal: new AbortController().signal,
        reviewer: { ...reviewer, effort: "medium", wallSeconds: 30, sleep: async () => undefined },
      });
      rmSync(dir, { recursive: true, force: true });
      return { seen, sealedId: versions.find((v) => v.version === sealedVersion)?.id ?? "" };
    };

    const a = await runBoth({ secret: "SECRET-ONE", harnessCode: "# Guide Alpha\n" });
    const b = await runBoth({ secret: "SECRET-TWO", harnessCode: "# Guide Beta\n", leakWork: true });
    expect(a.sealedId).not.toBe("");
    expect(a.sealedId).toBe(b.sealedId);
    expect(a.seen.work).not.toContain(`task ${a.sealedId}`);
    expect(a.seen.work).not.toContain("SECRET-ONE");
    expect(b.seen.work).not.toContain("SECRET-TWO");
    expect(a.seen.work).toBe(b.seen.work);
    expect(a.seen.exam).toContain("on 4 released tasks");
    expect(a.seen.exam).not.toContain("Guide Alpha");
    expect(b.seen.exam).not.toContain("Guide Beta");
    expect(a.seen.exam).toBe(b.seen.exam);
  });
});
