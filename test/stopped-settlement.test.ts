import { recordCondition, settingId } from "../src/kernel/solves.ts";
import { afterAll, expect, it, spyOn } from "bun:test";
import {
  compared,
  type Report as ComparisonReport,
  coverageOf,
  fixedIn,
  judgingLeft,
  NOTHING,
  passesIn,
  reported,
  REPORTED,
  solvesUnder,
  STARTED,
  swapped,
  toLabel,
  UNSETTLED,
  wrongAsFailed,
} from "../src/campaign/comparison.ts";
import { epochsOf } from "../src/campaign/climb.ts";
import { checkpoint, type CheckpointRequest, settleReading } from "../src/campaign/round.ts";
import { scored } from "../src/kernel/compare.ts";
import { append, read } from "../src/kernel/log.ts";
import { stopRule } from "../src/campaign/admission.ts";
import { lastReports, pairsReported } from "../src/kernel/reports.ts";
import type { Ending } from "../src/kernel/solve.ts";
import { taskStates } from "../src/kernel/task.ts";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import { parseJsonAs } from "../src/meta/json-runtime.ts";
import { asRecord, asString, isString, type JsonObject, type JsonValue } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { runtimeProcess } from "../src/meta/process.ts";
import { join, resolve } from "../src/meta/path.ts";
import { agreement, clears, type Ruling, settledLabels } from "../src/audit/agreement.ts";
import { labelLines, settleCommand } from "../tools/campaign/settle.ts";
import { safeguardTriggers } from "../tools/wri/climb.ts";
import { indexOf } from "../tools/wri/folds.ts";
import { conditionOf } from "./helpers/logged-round.ts";
import { fixtureTasks, layOutPack } from "./helpers/fixture-pack.ts";
import { arrayWith, present } from "./helpers/matchers.ts";
import { logged } from "./helpers/logged.ts";

type Outcomes = Readonly<Record<string, readonly [string, string]>>;
const STOPPED = "check-defects";
const ID = "g-1";
const ENDINGS = new Map<string, Ending>(
  Object.entries({
    P: { outcome: "pass" },
    L: { outcome: "fail", kind: "turns-ended" },
    D: { outcome: "fail", kind: "rejected" },
    R: { outcome: "fail", kind: "rejected" },
  } satisfies Record<string, Ending>),
);
const PREFIX = {
  "ex-001": ["PPLL", "PPPP"],
  "ex-002": ["PPPL", "PPPP"],
  "ex-003": ["PPPL", "PPPP"],
  "ex-004": ["DDRL", "DDDD"],
  "ex-005": ["DDRL", "DDDD"],
  "ex-006": ["PLL", "PPP"],
  "ex-007": ["RLL", "DP"],
  "ex-008": ["", ""],
  "ex-009": ["L", ""],
  "ex-010": ["", "D"],
} satisfies Outcomes;
const REPO = resolve(import.meta.dir, "..");
const scratches: string[] = [];

afterAll(() => {
  for (const dir of scratches) rmSync(dir, { recursive: true, force: true });
});

function fixture(
  outcomes: Outcomes = PREFIX,
  stop: "defect" | "cap" = "defect",
  defects = stop === "cap" ? 100 : 0,
) {
  const root = mkdtempSync(join(tmpdir(), "ana-stopped-"));
  scratches.push(root);
  const log = join(root, "log.jsonl");
  const tasks = Object.keys(outcomes);
  const setting = settingId(conditionOf("any", "any"));
  const cap = stop === "cap" ? { dollars: 1, reserve: 1 } : undefined;
  const request: CheckpointRequest = {
    log,
    id: ID,
    old: { dir: root, digest: "old" },
    fresh: { dir: root, digest: "fresh" },
    starter: { dir: root, digest: "old" },
    setting,
    tasks,
    solves: 4,
    level: 0.02,
    concurrency: 1,
    defects,
    cap,
    solve: () => {
      throw new Error("a reported comparison must start no further solve");
    },
  };
  for (const task of tasks) {
    append(log, "task.proposed", { version: task, family: "fixture" });
    append(log, "task.gate", { version: task, gate: 1, outcome: "passed" });
  }
  append(log, STARTED, {
    session: ID,
    old: "old",
    fresh: "fresh",
    starter: "old",
    setting,
    tasks,
    solves: 4,
    level: 0.02,
    defects,
    cap: cap ?? null,
  });
  const labels = new Map<string, Ruling>();
  let count = 0;
  const slots = Object.entries(outcomes).flatMap(([task, sides]) =>
    sides.flatMap((letters, side) => letters.split("").map((letter) => ({ task, side, letter }))),
  );
  for (const { task, side, letter } of slots) {
    count += 1;
    const solve = `solve-${String(count)}`;
    const ending = ENDINGS.get(letter);
    if (ending === undefined) throw new Error(`unknown outcome ${letter}`);
    const condition = recordCondition(log, conditionOf(task, side === 0 ? "old" : "fresh"));
    append(log, "solve.started", { solve, condition, comparison: ID });
    if (letter === "P" || letter === "D" || letter === "R") {
      append(log, "verdict", {
        solve,
        task,
        kind: letter === "P" ? "pass" : "fail",
        answer: { answer: "42" },
        blocking: letter === "P" ? [] : ["check-a"],
      });
    }
    append(log, "solve.finished", { solve, ending, billed: 1 });
    if (letter === "D" || letter === "R") {
      const ruling = letter === "D" ? "check-defect" : "solver-fail";
      labels.set(solve, ruling);
      append(log, "referee.finding", { solve, ruling });
    }
  }
  return { root, log, request, labels };
}

function unscored(report: ComparisonReport, reading = STOPPED, capped = false) {
  expect(report).toMatchObject({
    reading,
    capped,
    versions: [],
    scored: null,
    frontier: null,
    retained: null,
    families: null,
    valid: null,
    billed: null,
    noise: null,
    counted: null,
    points: null,
    turns: null,
  });
}

it("reviews a stopped draw with five short tasks and seventeen rejected answers without scoring its prefix", async () => {
  const s = fixture();
  const report = await checkpoint(s.request);
  unscored(report);
  expect(report.short).toEqual(["ex-006", "ex-007", "ex-008", "ex-009", "ex-010"]);
  expect(report.aside).toEqual(["ex-004", "ex-005", "ex-007", "ex-010"]);
  expect(report.short.filter((task) => report.aside.includes(task))).toHaveLength(2);
  expect(report).toMatchObject({ settled: UNSETTLED, disputed: [], withdrawn: [] });
  const events = read(s.log);
  const fixed = present(fixedIn(events, ID));
  const covered = coverageOf(events, fixed);
  expect(fixed.tasks).toHaveLength(10);
  expect(covered.pairs.map(({ task }) => task)).toEqual(["ex-001", "ex-002", "ex-003", "ex-004", "ex-005"]);
  const observed = solvesUnder(events, fixed);
  expect(observed).toHaveLength(53);
  expect(observed.every(({ counts }) => counts)).toBe(true);
  const reference = Map.groupBy(
    observed.filter(({ under }) => under.harness === "old"),
    ({ under }) => under.task,
  );
  const mixed = [...reference.values()].filter(
    (solves) =>
      solves.some(({ ending }) => ending?.outcome === "pass") &&
      solves.some(({ ending }) => ending?.outcome === "fail"),
  );
  expect(mixed).toHaveLength(4);
  expect(mixed.flat().filter(({ ending }) => ending?.outcome === "pass")).toHaveLength(9);
  expect(mixed.flat().filter(({ ending }) => ending?.outcome === "fail")).toHaveLength(6);
  const pool = toLabel(events, ID);
  expect(pool.aside).toHaveLength(14);
  expect(pool.others).toHaveLength(3);
  const passes = new Map(
    passesIn(events, ID)
      .slice(0, 3)
      .map((id) => [id, "sound"] as const),
  );
  expect(passesIn(events, ID)).toHaveLength(25);
  const settled = settleReading(s.log, ID, s.labels, passes);
  unscored(settled);
  expect(settled.aside).toEqual([]);
  expect(settled.short).toEqual(report.short);
  expect(settled.settled).toMatchObject({
    labelled: 17,
    defects: 14,
    restored: [],
    passes: Object.fromEntries(passes),
  });
  expect(taskStates(read(s.log)).get("ex-007")).toBe("disputed");
  const labels = settledLabels(read(s.log));
  expect(labels.size).toBe(17);
  const measured = agreement(read(s.log), labels);
  expect(measured.table["check-defect"]["check-defect"]).toBe(14);
  expect(measured.table["solver-fail"]["solver-fail"]).toBe(3);
  expect(clears(measured, { caught: 0.75, voided: 0.1 })).toBe(false);
  expect(swapped(read(s.log), ID)).toBeNull();
  const { length } = read(s.log);
  expect(settleReading(s.log, ID, s.labels, passes)).toEqual(settled);
  expect(read(s.log)).toHaveLength(length);
  expect(() => settleReading(s.log, ID, new Map(), passes)).toThrow("settled already");
  expect(await checkpoint(s.request)).toEqual(settled);
  expect(read(s.log)).toHaveLength(length);
  append(s.log, "solve.started", {
    solve: "later",
    condition: recordCondition(s.log, conditionOf("ex-008", "old")),
    comparison: "g-2",
  });
  append(s.log, "solve.finished", { solve: "later", ending: { outcome: "pass" } });
  expect(coverageOf(read(s.log), fixed)).toEqual(covered);
});

it("refuses labels outside the stopped comparison and keeps unreported and unfixed comparisons ineligible", async () => {
  const s = fixture();
  expect(toLabel(read(s.log), ID)).toEqual({ aside: [], others: [] });
  expect(() => settleReading(s.log, ID, s.labels)).toThrow("no report");
  await checkpoint(s.request);
  const before = read(s.log).length;
  expect(() => settleReading(s.log, ID, new Map([["stray", "solver-fail"]]))).toThrow("no rejected answer");
  expect(() => settleReading(s.log, ID, s.labels, new Map([["stray", "sound"]]))).toThrow(
    "no answer that passed",
  );
  expect(read(s.log)).toHaveLength(before);
  append(s.log, REPORTED, { session: "unchanged", ...NOTHING, reading: "no-change" });
  expect(toLabel(read(s.log), "unchanged")).toEqual({ aside: [], others: [] });
  expect(() => settleReading(s.log, "unchanged", new Map())).toThrow("nothing to settle");
});

it("recovers completion omitted by an older stopped report at its original cutoff", () => {
  const s = fixture();
  append(s.log, REPORTED, {
    session: ID,
    old: "old",
    fresh: "fresh",
    starter: "old",
    ...NOTHING,
    aside: ["ex-004", "ex-005", "ex-007", "ex-010"],
    reading: STOPPED,
  });
  const fixed = present(fixedIn(read(s.log), ID));
  const original = coverageOf(read(s.log), fixed);
  expect(original.short).toHaveLength(5);
  const condition = recordCondition(s.log, conditionOf("ex-008", "old"));
  append(s.log, "solve.started", { solve: "after-report", condition, comparison: ID });
  append(s.log, "solve.finished", { solve: "after-report", ending: present(ENDINGS.get("D")) });
  expect(toLabel(read(s.log), ID).aside).toHaveLength(14);
  const settled = settleReading(
    s.log,
    ID,
    new Map([...s.labels.keys()].map((solve) => [solve, "solver-fail"] as const)),
  );
  unscored(settled);
  expect(settled.short).toEqual(original.short);
  expect(settled.settled).toMatchObject({ restored: [] });
  expect(coverageOf(read(s.log), fixed)).toEqual(original);
});

it("keeps a winning completed prefix unscored after earned labels for both defect and cap stops", async () => {
  const wins = Object.fromEntries(
    Array.from({ length: 6 }, (_, n) => [`win-${String(n)}`, ["LLLL", "PPPP"] as const]),
  );
  for (const stop of ["defect", "cap"] as const) {
    const s = fixture({ ...wins, broken: ["D", ""] }, stop);
    const first = await checkpoint(s.request);
    const fixed = present(fixedIn(read(s.log), ID));
    const labels = new Map([...s.labels.keys()].map((solve) => [solve, "solver-fail"] as const));
    expect(compared(read(s.log), fixed, labels).reading).toBe("step");
    const settled = settleReading(s.log, ID, labels);
    unscored(settled, stop === "cap" ? "not-scored" : STOPPED, stop === "cap");
    expect(settled.short).toEqual(first.short);
    expect(settled.aside).toEqual([]);
    expect(settled.settled).toMatchObject({ restored: [] });
    expect(swapped(read(s.log), ID)).toBeNull();
    expect(stopRule(read(s.log))).toMatchObject({ sinceStep: 0 });
    expect(epochsOf(read(s.log))[0]?.falsePromotion.attempts).toBe(0);
    expect(await checkpoint(s.request)).toEqual(settled);
  }
});

it("keeps ordinary settlement and swapped readings for a completed scored comparison", async () => {
  const s = fixture({ complete: ["PPPR", "PPPP"] });
  const report = await checkpoint(s.request);
  expect(report.scored).not.toBeNull();
  expect(report.versions).toEqual(["complete"]);
  const settled = settleReading(s.log, ID, s.labels);
  expect(settled.scored).toEqual(report.scored);
  expect(swapped(read(s.log), ID)?.decided).toBe(report.reading);
});

it("reads promotion tallies with restored, removed and wrong answers from the settled packet", async () => {
  for (const label of ["solver-fail", "unclear", "check-defect"] as const) {
    const s = fixture({ restored: ["DDDD", "PPPP"], stable: ["LLLL", "PPPP"] }, "defect", 100);
    const original = await checkpoint(s.request);
    const passes = new Map([[present(passesIn(read(s.log), ID).at(-1)), "wrong"]] as const);
    const settled = settleReading(
      s.log,
      ID,
      new Map([...s.labels.keys()].map((solve) => [solve, label])),
      passes,
    );
    expect(original.versions).toEqual(["stable"]);
    expect(settled.versions).toEqual(label === "solver-fail" ? ["restored", "stable"] : ["stable"]);
    expect(settled.scored).not.toEqual(original.scored);
    append(s.log, "harness.promoted", { from: "old", harness: "fresh" });
    const events = read(s.log);
    const report = present(lastReports(events)[0]);
    const reading = scored(pairsReported(events, report));
    const { wins, losses, ties, p } = present(settled.scored);
    expect(reading).toMatchObject({ wins, losses, ties, p });
  }
});

it("uses the promotion reader's settled wrong passes in safeguard nine", async () => {
  const wins = Object.fromEntries(
    Array.from({ length: 7 }, (_, n) => [`win-${String(n)}`, ["PPPP", "PPPP"] as const]),
  );
  const s = fixture(wins);
  await checkpoint(s.request);
  const reference = new Set(
    solvesUnder(read(s.log), present(fixedIn(read(s.log), ID))).flatMap(({ id, under }) =>
      under.harness === "old" ? [id] : [],
    ),
  );
  const billed = read(s.log).map((event) =>
    event.kind === STARTED
      ? { ...event, data: { ...event.data, objective: { direction: "lower" } } }
      : event.kind === "verdict" && isString(event.data.solve)
        ? { ...event, data: { ...event.data, objective: reference.has(event.data.solve) ? 10 : 2 } }
        : event,
  );
  const fixed = present(fixedIn(billed, ID));
  const passes = { [present(passesIn(billed, ID)[4])]: "wrong" };
  const failed = wrongAsFailed(billed, new Map(), passes);
  const settled = compared(failed.events, fixed, failed.labels);
  const events = billed.map((event) =>
    event.kind === REPORTED
      ? { ...event, data: { ...event.data, ...asRecord(settled), settled: { labels: {}, passes } } }
      : event,
  );
  events.push(
    logged("2026-10-26T00:00:00.000Z", "harness.promoted", {
      from: "old",
      harness: "fresh",
      rests: [{ comparison: ID }],
    }),
  );
  const safeguard = safeguardTriggers(indexOf(events)).find(({ name }) => name.startsWith("SAFEGUARD-9"));
  expect(safeguard?.detail).toContain("0-1 p 1.000 on validity alone");
  expect(safeguard?.detail).toMatch(/\d-\d p [\d.]+ by the current score/u);
});

it("reads a settled flip against this tree's unlabelled reading, apart from the reading on record", async () => {
  const s = fixture({ complete: ["PPPR", "PPPP"] });
  const report = await checkpoint(s.request);
  settleReading(s.log, ID, s.labels);
  const other = report.reading === "step" ? "no-step" : "step";
  let first = true;
  const older = read(s.log).map((event) => {
    if (event.kind !== "comparison.reported" || !first) return event;
    first = false;
    return { ...event, data: { ...event.data, reading: other } };
  });
  expect(swapped(older, ID)).toMatchObject({ decided: other, unlabelled: report.reading });
  expect(labelLines(older).at(-1)).toContain("it holds");
});

it("draws and settles the stopped comparison through the blind packet command", async () => {
  const s = fixture();
  await checkpoint(s.request);
  const root = mkdtempSync(join(tmpdir(), "ana-stopped-settle-"));
  const name = `test-stopped-settle-${String(runtimeProcess.pid)}`;
  const folder = join(REPO, ".ana", "d2", name);
  scratches.push(root, folder);
  layOutPack(folder, fixtureTasks(10));
  appendFileSync(join(folder, "log.jsonl"), readFileSync(s.log));
  const args = ["--name", name, "--session", ID];
  const said = spyOn(console, "log");
  const run = async () => {
    said.mockClear();
    await settleCommand(args);
    return said.mock.calls.flat().join("\n");
  };
  await run();
  const dir = join(folder, `settle-${ID}`);
  const file = join(dir, "labels.json");
  const packet = parseJsonAs<{ rejections: Record<string, string>; passes: Record<string, string> }>(
    readFileSync(file, "utf8"),
  );
  expect(Object.keys(packet.rejections)).toHaveLength(17);
  expect(Object.keys(packet.passes)).toHaveLength(3);
  for (const solve of [...Object.keys(packet.rejections), ...Object.keys(packet.passes)]) {
    const evidence = parseJsonAs<{
      task: { publicInput: { base: number } };
      contract: JsonObject;
      answer: JsonValue;
      refusedBy: string[] | null;
      solve: string;
    }>(readFileSync(join(dir, `${solve}.json`), "utf8"));
    expect(Object.keys(evidence).toSorted()).toEqual(["answer", "contract", "refusedBy", "solve", "task"]);
    expect(evidence.task.publicInput.base).toBeGreaterThan(0);
    expect(Object.keys(evidence.contract)).toEqual(
      arrayWith(["scope", "conventions", "rules", "answerFormat"]),
    );
    expect(evidence.answer).toEqual({ answer: "42" });
    expect(evidence.refusedBy).toEqual(s.labels.has(solve) ? ["check-a"] : []);
  }
  expect(await run()).toContain("answers still to read");
  const [one = ""] = Object.keys(packet.rejections);
  packet.rejections[one] = "ernd";
  writeFileSync(file, JSON.stringify(packet));
  await expect(run()).rejects.toThrow("holds what is no label");
  writeFileSync(
    file,
    JSON.stringify({
      rejections: Object.fromEntries(Object.keys(packet.rejections).map((solve) => [solve, "solver-fail"])),
      passes: Object.fromEntries(Object.keys(packet.passes).map((solve) => [solve, "sound"])),
    }),
  );
  expect(await run()).toContain("17 labelled rejections");
  said.mockRestore();
  const settled = present(reported(read(join(folder, "log.jsonl")), ID));
  unscored(settled);
  expect(settled.settled).toMatchObject({ labelled: 17, restored: [] });
});

function judgedLog(weights: JsonObject, ruling = "solver-fail"): string {
  const root = mkdtempSync(join(tmpdir(), "ana-settle-judge-aa-"));
  scratches.push(root);
  const log = join(root, "log.jsonl");
  const tasks = Array.from({ length: 8 }, (_, idx) => `t-${String(idx)}`);
  const setting = settingId(conditionOf("any", "any"));
  for (const task of tasks) {
    append(log, "task.proposed", { version: task, family: "fixture" });
    append(log, "task.gate", { version: task, gate: 1, outcome: "passed" });
  }
  const judge = { weights, reviewer: "claude/claude-opus-5-5" };
  append(log, STARTED, {
    session: ID,
    old: "old",
    fresh: "fresh",
    starter: "old",
    setting,
    tasks,
    solves: 2,
    level: 0.02,
    cap: null,
    judge,
  });
  let seq = 0;
  for (const [tIdx, task] of tasks.entries()) {
    for (const side of ["old", "fresh"] as const) {
      for (let slot = 0; slot < 2; slot += 1) {
        seq += 1;
        const solve = `${side}-${String(tIdx)}-${String(slot)}-${String(seq)}`;
        const condition = recordCondition(log, conditionOf(task, side));
        append(log, "solve.started", { solve, condition, comparison: ID });
        append(log, "verdict", {
          solve,
          task,
          kind: tIdx === 0 && side === "fresh" && slot === 0 ? "fail" : "pass",
          answer: { ok: true },
          blocking: tIdx === 0 && side === "fresh" && slot === 0 ? ["c1"] : [],
        });
        append(log, "solve.finished", {
          solve,
          ending:
            tIdx === 0 && side === "fresh" && slot === 0
              ? { outcome: "fail", kind: "rejected" }
              : { outcome: "pass" },
          billed: 1,
        });
        if (tIdx === 0 && side === "fresh" && slot === 0) {
          append(log, "referee.finding", { solve, ruling });
        }
      }
    }
  }
  return log;
}

const reportJudged = (log: string, reading: ReturnType<typeof compared>) =>
  append(log, REPORTED, {
    session: ID,
    old: "old",
    fresh: "fresh",
    starter: "old",
    setting: settingId(conditionOf("any", "any")),
    solves: 2,
    level: 0.02,
    ...asRecord(reading),
    disputed: [],
    capped: false,
    settled: UNSETTLED,
  });
const solveNamed = (log: string, name: string) =>
  asString(
    read(log).find(({ kind, data }) => kind === "verdict" && asString(data.solve)?.startsWith(name) === true)
      ?.data.solve,
  ) ?? "";

it("refuses settlement when a label leaves an unjudged pair in an older log with votes", () => {
  const log = judgedLog({ code: 0, judge: 1 });
  const events = read(log);
  reportJudged(log, compared(events, present(fixedIn(events, ID)), new Map()));
  expect(() =>
    settleReading(
      log,
      ID,
      new Map([[solveNamed(log, "fresh-0-0"), "solver-fail"]]),
      new Map([[solveNamed(log, "old-0-0"), "wrong"]]),
    ),
  ).toThrow("cannot settle: relabelling leaves 1 answer unjudged");
  expect(taskStates(read(log)).get("t-0")).not.toBe("disputed");
});

it("marks a task that an open rejection sets aside, so a person can still settle it", () => {
  const log = judgedLog({ code: 0, judge: 1, marks: true }, "unclear");
  const events = read(log);
  const fixed = present(fixedIn(events, ID));
  const pending = [...judgingLeft(events, fixed).values()];
  expect(pending).toHaveLength(7 * 4 + 3);
  for (const { task, solve } of pending)
    append(log, "referee.marks", { comparison: ID, task, solve, share: 0.5, marks: [] });
  const reading = compared(read(log), fixed, new Map());
  expect(reading.aside).toEqual(["t-0"]);
  expect(reading.valid.informative).toEqual({ old: 8, fresh: 7 });
  reportJudged(log, reading);
  const refused = solveNamed(log, "fresh-0-0");
  expect(settleReading(log, ID, new Map([[refused, "solver-fail"]]))).toMatchObject({
    aside: [],
    scored: { wins: 0, losses: 1 },
    settled: { labels: { [refused]: "solver-fail" } },
  });
});

it("marks every valid answer, and preserves A/A parity across disputed tasks", () => {
  const log = judgedLog({ code: 0, judge: 1, marks: true });
  const beforeEvents = read(log);
  const fixed = present(fixedIn(beforeEvents, ID));
  const pending = [...judgingLeft(beforeEvents, fixed).values()];
  expect(pending.filter(({ task }) => task === "t-0").map(({ solve }) => solve.slice(0, 5))).toEqual([
    "fresh",
    "old-0",
    "old-0",
  ]);
  expect(pending).toHaveLength(7 * 4 + 3);
  for (const { task, solve } of pending) {
    const [side = "", , slot = ""] = solve.split("-");
    const share = side === "fresh" ? 0.9 : slot === "0" ? 0.6 : 0.4;
    append(log, "referee.marks", { comparison: ID, task, solve, share, marks: [] });
  }
  const completeEvents = read(log);
  expect(judgingLeft(completeEvents, fixed).size).toBe(0);
  const initial = compared(completeEvents, fixed, new Map());
  reportJudged(log, initial);
  const apart = (tally: { readonly wins: number; readonly losses: number } | null) =>
    present(tally).wins + present(tally).losses;
  expect(apart(initial.noise)).toBe(8);

  const settled = settleReading(
    log,
    ID,
    new Map([[solveNamed(log, "fresh-0-0"), "check-defect"]]),
    new Map([[solveNamed(log, "fresh-1-0"), "wrong"]]),
  );
  expect(settled.disputed).toEqual(["t-0"]);
  expect(apart(settled.noise)).toBe(7);
  const after = read(log);
  const aaPairs = pairsReported(after, present(lastReports(after).at(-1)), "old");
  expect(settled.noise).toMatchObject({ wins: scored(aaPairs).wins, losses: scored(aaPairs).losses });
});
