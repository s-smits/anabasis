import { settingId } from "../src/kernel/solves.ts";
import { formatComparisonHistory } from "../src/builder/prompt.ts";
import { comparisonsOf, referenceRoom, stopRule } from "../src/campaign/admission.ts";
import { campaignOf } from "../src/campaign/summary.ts";
import { selectComparison } from "../tools/campaign/campaign-terms.ts";
import { describe, expect, it } from "bun:test";
import { auditPractice, practiceAdvice } from "../src/audit/draft-audit.ts";
import { traceTool } from "../src/builder/tools.ts";
import { scriptedModel } from "./helpers/fixture-pack.ts";
import { getCurrentSystemPrompt, type TranscriptContext } from "@earendil-works/pi-ai";
import { exactPracticeSummary } from "../src/builder/store.ts";
import { compared, NO_LABELS } from "../src/campaign/comparison.ts";
import { checkpoint, scoredSet } from "../src/campaign/round.ts";
import { nextAction, practiceDue } from "../src/campaign/scheduler.ts";
import { judgedPairs, scored } from "../src/kernel/compare.ts";
import { type Contract, contractHash, publicContractHash } from "../src/kernel/contract.ts";
import { append, type EventKind, type LogEvent, read } from "../src/kernel/log.ts";
import {
  freshPractice,
  headroomStatus,
  lastReports,
  pairsReported,
  poolOf,
  publicDraw,
  releaseOrder,
} from "../src/kernel/reports.ts";
import { taskSets, taskVersion } from "../src/kernel/task.ts";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "../src/meta/filesystem.ts";
import {
  asRecord,
  isString,
  type JsonObject,
  keyIfDefined,
  keysIf,
  numberOf,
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
  const { held } = taskSets(log);
  const pool = poolOf(log);
  const exactPractice = exactPracticeSummary(log, OTHER, REFERENCE);
  expect(exactPractice).toContain("2 practice solves across 1 task, 1 replicated pair vs reference");
  return {
    frontier: pool.frontier.length,
    owed: practiceDue(log, 1000, 0.1)?.to ?? null,
    released: releaseOrder(log, held, held.length, "seed").map(([version]) => version),
    spent: freshPractice(log, 1),
    exactPractice,
  };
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

const LOOK = "ls harnesses harnesses/candidate/.toolchain/; ls -d checks; cat plain-answers/*/*.json";

async function reviewed(
  seed: readonly LogEvent[],
  {
    dollars = 5,
    aborted = false,
    again = false,
    crash = false,
    after = false,
    halt = false,
    retry = false,
    limit = false,
    key = 0,
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "ana-practice-review-"));
  const [log, sharedDir] = [join(dir, "log.jsonl"), join(dir, "shared")];
  for (const each of ["shared", "states/h1", "states/h2", "states/tree-1/bin"])
    mkdirSync(join(dir, each), { recursive: true });
  symlinkSync("../tree-1", join(dir, "states/h2/.toolchain"));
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
  const seats = new Set<string | undefined>();
  const halted = new AbortController();
  const reset = Math.floor(Date.now() / 1000) + 3600;
  let fault = limit ? `Claude AI usage limit reached|${String(reset)}` : null;
  const reviewer = scriptedModel(
    crash
      ? [{ error: "the provider is gone" }, { error: "the provider is gone" }]
      : Array.from({ length: retry ? 24 : 12 }, () => ({
          wait: async (ctx: TranscriptContext) => {
            const [opening = "", ...results] = ctx.messages.flatMap(({ role, content }) =>
              role === "user" || role === "toolResult" ? [JSON.stringify(content)] : [],
            );
            const role = JSON.stringify(getCurrentSystemPrompt(ctx.messages));
            const besides = role.includes("the Examiner beside you") ? 0 : 1;
            if (fault !== null && besides === 1) {
              const error = fault;
              fault = null;
              return { error };
            }
            if (halt && besides === 1 && results.length > 0) halted.abort();
            const listed = [...opening.matchAll(/(s-\d+) · task/gu)].map(([, id]) => id ?? "");
            if (results.length > 4) return null;
            const solve = [listed.at(0), listed.at(-1), "s-9"][results.length];
            if (solve !== undefined) return ["read_trace", { solve }];
            if (results.length === 3) return ["bash", { command: LOOK }];
            views[besides] = [`${role}\n${opening}`, ...results];
            return ["send_message", { message: `Seen ${String(listed.length)}.` }];
          },
        })),
    4,
    retry ? "openai-codex" : "faux",
  );
  const bench = { tasks: [], request: { log } };
  const review = async (signal = new AbortController().signal, last = "b-1") =>
    await auditPractice({
      log,
      repoRoot: join(import.meta.dir, ".."),
      sharedDir,
      contract: { objective: { quantity: "loss", direction: "lower" } },
      place: after ? "after" : "before",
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
        sleep: async () => {},
        models: (_home, _shutdown, _cwd, id) => {
          seats.add(id);
          return reviewer.models();
        },
      },
    });
  try {
    await review(aborted ? AbortSignal.abort() : halted.signal);
    if (again) await review();
    if (retry) {
      fault = "WebSocket closed 1000";
      await review(undefined, "b-2");
    }
    return { events: read(log), views: views.filter(() => true), seats };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("the Practice Auditor", () => {
  const RELEASED = event("task.state", { version: "a", state: "released" });
  const CAMPAIGN = { reference: ["PP", "PF", "PP"], other: ["PP", "PP", "FF"], comparisons: 1, extra: 0 };

  const seedOf = (campaign: Partial<Campaign>) => {
    solves = 0;
    return [...logOf({ ...CAMPAIGN, ...campaign }), RELEASED];
  };
  const notesIn = (events: readonly LogEvent[]) =>
    events.flatMap(({ kind, data }) => (kind === "referee.practice" ? [data] : []));

  it("reads released work, withholds compared results and shows the Examiner’s critic no built harness", async () => {
    const earlier = event("referee.practice", { reader: "earlier", to: "builder", message: "Check units." });
    const { events, views, seats } = await reviewed([...seedOf({}), earlier], { again: true });
    expect(seats).toEqual(new Set(["critic-builder", "critic-examiner"]));
    const notes = notesIn(events)
      .slice(1)
      .map(({ reader, to, message, crash, cut }) => JSON.stringify([reader, to, message, crash, cut]));
    expect(notes.toSorted((a, b) => a.localeCompare(b))).toEqual([
      '["practice-b-1-before-builder","builder","Seen 8.",null,false]',
      '["practice-b-1-before-examiner","examiner","Seen 4.",null,false]',
    ]);
    const [forExaminer = [], forBuilder = []] = views;
    for (const [opening = "", ...calls] of views) {
      expect(opening).toContain("Build a harness.");
      expect(opening).toContain("up to 1:15");
      expect(opening).toContain("2 tasks released, 2 not.");
      expect(opening.match(/compared, result withheld/gu)?.length).toBe(opening === forExaminer[0] ? 2 : 4);
      expect(opening).toContain("reference h1 · pass.");
      expect(opening).not.toMatch(/task [bc] /u);
      expect(calls[0]).toContain("ending: pass");
      expect(calls[1]).not.toContain("ending:");
      expect(calls[2]).toContain("is not a solve of one of this session's practice tasks");
    }
    expect(forExaminer.join("\n")).not.toContain("h2");
    expect(forBuilder[0]).toContain("candidate h2 · compared");
    expect([forExaminer, forBuilder].map(([opening]) => opening?.includes("Check units."))).toEqual([
      false,
      true,
    ]);
    expect([forExaminer, forBuilder].map((view) => view[4]?.includes("nbin"))).toEqual([false, true]);
    expect(practiceAdvice(events, "builder")).toBe("Check units.\n\nSeen 8.");
    expect(practiceAdvice([...events, event("build.turn", {})], "builder")).toBe("");
    const written = [...events, event("exam.started", { session: "x-1" }), event("exam.turn", {})];
    expect(practiceAdvice(written, "examiner")).toBe("Seen 4.");
    const next = [...written, event("comparison.started", { session: "g-2" })];
    expect(practiceAdvice(next, "examiner")).toBe("");
    const later = event("referee.practice", { to: "both", message: "Later." });
    expect(practiceAdvice([...next, later], "examiner")).toBe("Later.");
  });

  it("shows answer keys and points to the Examiner’s critic alone", async () => {
    const [first = [], second = []] = await Promise.all(
      [41, 42].map(async (key) => (await reviewed(seedOf({}), { key })).views),
    );
    const [[forExaminer = [], forBuilder = []], [changed = [], same = []]] = [first, second];
    expect(same).toEqual(forBuilder);
    expect(changed.slice(0, 4)).toEqual(forExaminer.slice(0, 4));
    expect(forExaminer[4]).toMatch(/checks.*key[^0-9]*41.*valid/u);
    expect(changed[4]).toMatch(/checks.*key[^0-9]*42.*valid/u);
    expect(forBuilder.join("")).not.toMatch(/key|valid/u);
  });

  it("has only the Builder's critic read a comparison that is over", async () => {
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
    const { events, views } = await reviewed([...seed, ...used], { after: true });
    const took = (performance.now() - began) / 1000;
    expect(views).toHaveLength(1);
    expect(views[0]?.[0]).toMatch(
      /Comparison b-1 is over.*The Solver’s work:.*s-1 · task .* bash \(error\), read/u,
    );
    const [{ reader, billed, seconds, solves: seen } = {}, ...rest] = notesIn(events);
    expect([reader, seen, rest]).toEqual(["practice-b-1-after-builder", 1, []]);
    expect(numberOf(billed)).toBeWithin(1e-6, 0.5);
    expect(numberOf(seconds)).toBeWithin(0, took);
  });

  it("delivers a warning sent just before the host died", async () => {
    const sent = (isError: boolean, message: string) =>
      event("referee.call", {
        reader: "practice-b-1-before-builder",
        tool: "send_message",
        args: { message },
        isError,
      });
    const { events } = await reviewed([...seedOf({}), sent(true, "Refused."), sent(false, "Too easy.")]);
    const told = notesIn(events).filter(({ to }) => to === "builder");
    expect(told.map(({ message }) => message)).toEqual(["Too easy.\n\nSeen 8."]);
  });

  it("keeps compared results from the Builder’s critic and the other harness’s from the Examiner’s", async () => {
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
    const [first, second, third] = runs.map(({ views }) => views[0]);
    expect(kinds(runs.map(({ views }) => views[1]))).toBe(1);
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
    expect(kinds(failing.slice(0, 2).map(({ views }) => views[0]?.slice(0, 1)))).toBe(1);
  });

  it("bills a retried attempt to the later visit that made it", async () => {
    const { events } = await reviewed(seedOf({}), { retry: true });
    const ownOf = (reader: string) => {
      const own = events.filter(({ data }) => data.reader === reader);
      const answers = own.map(({ data }) => numberOf(asRecord(asRecord(data.usage)?.cost)?.total));
      return numberOf(own.at(-1)?.data.billed) - answers.reduce((sum, cost) => sum + cost, 0);
    };
    expect(ownOf("practice-b-1-before-builder")).toBeCloseTo(0, 9);
    expect(ownOf("practice-b-2-before-examiner")).toBeCloseTo(0, 9);
    expect(ownOf("practice-b-2-before-builder")).toBeGreaterThan(0.0001);
  });

  it("waits out the login's limit within the same review", async () => {
    const { events } = await reviewed(seedOf({}), { limit: true });
    expect(notesIn(events).map(({ crash, cut }) => [crash, cut])).toEqual([
      [null, false],
      [null, false],
    ]);
    const waits = events.filter(({ kind }) => kind === "campaign.waited");
    expect(waits.map(({ data }) => [data.for, data.referee])).toEqual([
      ["provider", "practice-b-1-before-builder"],
    ]);
  });

  it("records a crash as the review it was, repeats a stopped one, and spends nothing without budget", async () => {
    const crashed = notesIn((await reviewed(seedOf({}), { crash: true, again: true })).events);
    expect(crashed).toHaveLength(2);
    for (const note of crashed) expect(note).toMatchObject({ crash: "the provider is gone", cut: true });
    expect(notesIn((await reviewed(seedOf({}), { dollars: 1 })).events)).toHaveLength(0);
    expect(notesIn((await reviewed(seedOf({}), { aborted: true })).events)).toHaveLength(0);
    expect(notesIn((await reviewed(seedOf({}), { halt: true })).events)).toHaveLength(0);
    const older = event("referee.practice", { reader: "practice-b-0-before-builder", crash: "gone" });
    const { events } = await reviewed([...seedOf({}), older], { halt: true, again: true });
    const [, ...resumed] = notesIn(events);
    expect(resumed.map(({ crash }) => crash)).toEqual([null, null]);
    const reader = "practice-b-1-before-builder";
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

  it("releases whole every family the reference left credit in or never met, and all of them once it lost nothing", () => {
    const room = { b1: [0.7, 0.8] };
    expect(picked(comparedOnce(room))).toEqual(["b1", "b2", "spare"]);
    expect(picked(comparedOnce(room), 0)).toEqual([]);
    expect(picked(comparedOnce({ ...room, a1: [0.996, 1] }))).toEqual(["b1", "b2", "spare"]);
    expect(picked(comparedOnce(room, {}, { refused: "c1" }))).toEqual(["b1", "b2", "c1", "spare"]);
    expect(picked(comparedOnce({}))).toEqual(Object.keys(FAMILIES).toSorted());
  });

  it("ignores the other harness, also once that one is promoted", () => {
    const [room, others] = [{ b1: [0.7, 0.8] }, { a1: [0, 0], a2: [0.1, 0.2] }];
    expect(picked(comparedOnce(room, others))).toEqual(picked(comparedOnce(room)));
    const promoted = event("harness.promoted", { harness: OTHER, session: "g-1" });
    expect(picked([...comparedOnce(room, others), promoted])).toEqual(["b1", "b2", "spare"]);
  });

  it("never lets credit above the author's answer hide a loss, and counts one of exactly the tie's width", () => {
    const none = { b1: [0, 0], b2: [0, 0] };
    for (const [measure, log] of [
      [0.5, comparedOnce({ b1: [0.9, 0.1] })],
      [0.01, comparedOnce(none, none)],
    ] as const) {
      const authored = ["b1", "b2"].map((version) =>
        event("task.feasible", { version, objective: { measure, direction: "higher" } }),
      );
      expect(picked([...log.slice(0, -1), ...authored, ...log.slice(-1)])).toEqual(["b1", "b2", "spare"]);
    }
  });

  it("releases every task written while no candidate waits", () => {
    const log = comparedOnce({ b1: [0.7, 0.8] });
    const opening = log.slice(0, 1 + 2 * Object.keys(FAMILIES).length);
    expect(picked(opening)).toEqual(Object.keys(FAMILIES).toSorted());
    expect(picked([...log, ...heldOut("asked")])).toEqual(["asked", "b1", "b2", "spare"]);
  });

  it("leaves what an earlier comparison withheld out of practice", () => {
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
    expect(picked([...first, release, ...second])).toEqual(["d1"]);
  });

  it("releases nothing twice, while a candidate waits or after faulty checks", () => {
    const log = comparedOnce({ b1: [0.7, 0.8] });
    const release = event("task.state", { versions: ["b1", "b2", "spare"], state: "released" });
    const frozen = event("build.checkpoint", { session: "b-1", harness: "h3", incumbent: REFERENCE });
    for (const events of [
      [...log, release],
      [...log, release, event("task.state", { version: "b1", state: "disputed" })],
      [...log, frozen],
      comparedOnce({ b1: [0.7, 0.8] }, {}, { reading: "check-defects" }),
    ])
      expect(picked(events)).toEqual([]);
    expect(
      practiceDue(log, 6, 0.05)
        ?.picked.map(([version]) => version)
        .toSorted(),
    ).toEqual(["b1", "b2", "spare"]);
    expect(practiceDue([...log, release], 6, 0.05)).toBeNull();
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

  it("keeps practice selection invariant when private judge criteria and hidden task fields vary", () => {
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
      const picked = practiceDue(events, 6, 0.1, 10, `${publicContractHash(contract)}:practice`);
      expect(picked).not.toBeNull();
      const chosenIds = (picked?.picked ?? []).map(([version]) => versionToId.get(version) ?? version);
      expect(chosenIds.length).toBeGreaterThan(0);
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
      const events: LogEvent[] = [event("campaign.opened", { starter: REFERENCE })];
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
      return { events, allVersions, idByVersion };
    };
    for (let seed = 0; seed < 20; seed += 1) {
      const selections = new Set<string>();
      for (const candidateAside of [false, true]) {
        const { events, allVersions, idByVersion } = buildLog(seed, candidateAside);
        const picked = releaseOrder(events, allVersions, 2, `seed-${String(seed)}`).map(([version, why]) => [
          idByVersion.get(version) ?? version,
          why,
        ]);
        expect(picked).toHaveLength(2);
        const promoted = event("harness.promoted", { harness: OTHER, session: "g-1" });
        const current = [
          event("campaign.opened", { freshIncumbent: true, starter: REFERENCE }),
          ...events.slice(1),
        ];
        for (const log of [current, [...current, promoted]]) {
          const spent = freshPractice(log, 2).map((v) => idByVersion.get(v) ?? v);
          expect(spent).toEqual(["t0", "t1", "t2", "t3"]);
          selections.add(JSON.stringify([picked, spent]));
        }
      }
      expect(selections.size).toBe(1);
    }
    const acrossVariants = new Set<string>();
    for (let variant = 0; variant < 20; variant += 1) {
      const { events, allVersions, idByVersion } = buildLog(variant, true);
      const picked = releaseOrder(events, allVersions, 2, "fixed-seed").map(
        ([version]) => idByVersion.get(version) ?? version,
      );
      acrossVariants.add(JSON.stringify(picked));
    }
    expect(acrossVariants.size).toBe(1);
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
      const events: LogEvent[] = [event("campaign.opened", { starter: REFERENCE })];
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
      const initial = practiceDue(events, 4, 0.1, 10, `${pubSeed}:practice`);
      for (const [version] of initial?.picked ?? []) {
        events.push(event("task.state", { version, state: "released" }));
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
      const next = practiceDue(events, 6, 0.1, 10, `${pubSeed}:practice`);
      expect(next?.picked.length).toBeGreaterThan(0);
      selections.add(
        JSON.stringify(
          (next?.picked ?? []).map(([version, why]) => [idByVersion.get(version) ?? version, why]),
        ),
      );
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
          append(log, "campaign.opened", { starter: REFERENCE });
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
          const initial = practiceDue(read(log), 2, 0.1, 6, `${pubSeed}:practice`);
          for (const [version] of initial?.picked ?? []) {
            append(log, "task.state", { version, state: "released" });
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
          const next = practiceDue(read(log), 4, 0.1, 6, `${pubSeed}:practice`);
          expect(next?.picked.length).toBeGreaterThan(0);
          selections.add(
            JSON.stringify(
              (next?.picked ?? []).map(([version, why]) => [idByVersion.get(version) ?? version, why]),
            ),
          );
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

it("keeps the Builder route and patience fixed across 448 placements of a single Judge win", () => {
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
  const judge = { code: 0, judge: 1, step: 1 };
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
    const ballots = tasks.flatMap((task) => {
      const outcome = full.includes(task) ? "PPPP" : "PPFF";
      const arm = (harness: string) => {
        const events = solved(session, task, harness, outcome, []);
        history.push(...events);
        return events.flatMap(({ kind, data }) =>
          kind === "solve.started" && isString(data.solve) ? [data.solve] : [],
        );
      };
      const ids = { old: arm(REFERENCE), fresh: arm(OTHER) };
      const passes = outcome.split("").map((letter) => letter === "P");
      return judgedPairs(`${session}:${task}`, ids, { old: passes, fresh: passes }).map(([f, o], i) => ({
        task,
        solve: ids.fresh[f] ?? "",
        old: ids.old[o] ?? "",
        positive: i === 0 || !full.includes(task),
      }));
    });
    for (const winner of tasks) {
      const events = [
        ...history,
        ...ballots.map(({ positive, ...pair }) => {
          const vote = pair.task === winner && positive ? 1 : 0;
          return event("referee.pair", { comparison: session, ...pair, judge: vote, holistic: vote });
        }),
      ];
      const result = compared(
        events,
        { id: session, ...terms, judge, objective: undefined, test: "wilcoxon" },
        NO_LABELS,
      );
      expect(result.scored).toMatchObject({ wins: 1, losses: 0, ties: 7, p: 0.5 });
      expect(result.scored.differences[tasks.indexOf(winner)]).toBe(250);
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
      for (const side of [REFERENCE, OTHER])
        expect(referenceRoom(comparisonsOf(events), side)?.status).toBe("open");
      expect(stopRule(events)).toEqual({ sinceStep: 1, stop: false });
      const decided = nextAction(events, plan);
      const selection = selectComparison({
        events,
        plan,
        decided,
        working: "new",
        reference: REFERENCE,
        contractHash: () => "public",
        hasExaminer: true,
        examiningSession: null,
      });
      const summary = formatComparisonHistory(campaignOf(events).steps);
      expect(decided.move).toBe("build");
      expect(summary.length).toBeGreaterThan(0);
      routes.add(JSON.stringify([decided, selection, summary]));
      cases += 1;
    }
  }
  expect(cases).toBe(448);
  expect(routes.size).toBe(1);
});

it("keeps post-comparison spent-family public draw invariant across hidden, check, judge, and outcome perturbations", () => {
  const publicContract: Contract = {
    scope: "Domain analysis.",
    conventions: "",
    rules: [{ id: "r1", statement: "Valid." }],
  };
  const drawVariant = (variant: {
    readonly hidden: JsonObject;
    readonly checks: string;
    readonly judge: string;
    readonly outcome: "PP" | "FF";
    readonly reportedVersions: readonly string[];
    readonly aside: readonly string[];
  }) => {
    const contract: Contract = {
      ...publicContract,
      objective: {
        quantity: "quality",
        direction: "higher",
        scale: "unit",
        items: [{ id: "j", weight: 1, kind: "judge", criterion: variant.judge }],
      },
    };
    const families = ["fam-a", "fam-b", "fam-c", "fam-d"];
    const events: LogEvent[] = [event("campaign.opened", { starter: REFERENCE, freshIncumbent: true })];
    const versions: string[] = [];
    const idByVersion = new Map<string, string>();
    for (const [idx, fam] of families.entries()) {
      for (const sub of [1, 2]) {
        const taskId = `${fam}-${String(sub)}`;
        const publicInput = { idx, sub };
        const version = taskVersion({
          taskId,
          family: fam,
          publicInput,
          hidden: variant.hidden,
          ruleIds: ["r1"],
          checks: variant.checks,
        });
        versions.push(version);
        idByVersion.set(version, taskId);
        events.push(
          event("task.proposed", {
            version,
            taskId,
            family: fam,
            task: { taskId, family: fam, publicInput, hidden: variant.hidden },
          }),
          event("task.gate", { version, gate: 1, outcome: "passed" }),
        );
      }
    }
    const drawn = [versions[0] ?? "", versions[2] ?? "", versions[4] ?? "", versions[6] ?? ""];
    events.push(
      event("comparison.started", {
        session: "g-1",
        starter: REFERENCE,
        old: REFERENCE,
        fresh: OTHER,
        tasks: drawn,
      }),
      ...solved("g-1", drawn[0] ?? "", OTHER, variant.outcome, [1, 1]),
      event("comparison.reported", {
        session: "g-1",
        starter: REFERENCE,
        old: REFERENCE,
        fresh: OTHER,
        reading: "no-step",
        versions: variant.reportedVersions.map((i) => versions[Number(i)] ?? ""),
        aside: variant.aside.map((i) => versions[Number(i)] ?? ""),
        solves: 2,
        setting: SETTING,
        scored: { wins: 0, losses: 0, ties: 4 },
      }),
    );
    const seed = `${publicContractHash(contract)}:practice`;
    return publicDraw(events, drawn, seed).map((v) => idByVersion.get(v) ?? v);
  };
  const base = drawVariant({
    hidden: { secret: "alpha" },
    checks: "checks-a",
    judge: "Criterion A",
    outcome: "PP",
    reportedVersions: ["0", "2", "4", "6"],
    aside: [],
  });
  const perturbed = drawVariant({
    hidden: { secret: "completely-different-hidden-value" },
    checks: "checks-b",
    judge: "Different Judge Criterion B",
    outcome: "FF",
    reportedVersions: ["6"],
    aside: ["0", "2"],
  });
  expect(base).toHaveLength(4);
  expect(perturbed).toEqual(base);
});
