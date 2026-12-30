import { settingId } from "../src/kernel/solves.ts";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { FULL_CREDIT, wakeMessage } from "../src/examiner/prompt.ts";
import { markedLines, plainWork, reviewsOf, taskHistory } from "../src/examiner/record.ts";
import { poolOf, shownFamiliesOf } from "../src/kernel/reports.ts";
import { examine } from "../src/examiner/session.ts";
import { writing } from "../src/examiner/write.ts";
import { append, type EventKind, type LogEvent, read } from "../src/kernel/log.ts";
import type { Ending } from "../src/kernel/solve.ts";
import { ROOM_GATE } from "../src/kernel/task.ts";
import { keepAnswerFiles, textFiles } from "../src/kernel/answer-files.ts";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "../src/meta/filesystem.ts";
import { parseJsonAs } from "../src/meta/json-runtime.ts";
import { isNumber, isString, type JsonObject, keyIfDefined } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { hashJsonValue, requireJsonValue } from "../src/meta/digest.ts";
import { condition, finish, propose, seat, sweep } from "./helpers/examiner-seat.ts";

const TASK_ADMISSION = "task.gate";
const PROPOSED = "task.proposed";
const TASK_STATE = "task.state";
const SOLVER = "solver-canary-7f3a";
const PASS: Ending = { outcome: "pass" };
const REJECTED: Ending = { outcome: "fail", kind: "rejected" };
const WALLED: Ending = { outcome: "fail", kind: "wall-ended" };

const NONE = "no valid answer on record";
type Told = ReturnType<typeof taskHistory>;

function logged() {
  const events: LogEvent[] = [];
  const add = (kind: EventKind, data: JsonObject) =>
    events.push({ at: "2026-11-04T00:00:00.000Z", kind, data });
  let solves = 0;
  return {
    events,
    add,
    hold: (ids: readonly string[], family = "fixture") => {
      for (const taskId of ids) {
        const task = { taskId, family, publicInput: {}, hidden: null };
        add(PROPOSED, { version: `v-${taskId}`, taskId, task, session: "x-w" });
        add(TASK_ADMISSION, { version: `v-${taskId}`, gate: 1, outcome: "passed" });
      }
    },
    refuse: (taskId: string, reason: string) => {
      const task = { taskId, family: "fixture", publicInput: {}, hidden: null };
      add(PROPOSED, { version: `v-${taskId}`, taskId, task });
      add(TASK_ADMISSION, { version: `v-${taskId}`, gate: 1, outcome: "refused", reason });
      add(TASK_STATE, { version: `v-${taskId}`, state: "refused" });
    },
    solved: (
      comparison: string | undefined,
      taskId: string,
      harness: string,
      valid: readonly (boolean | number | null)[],
      turns: readonly number[] = [],
    ) => {
      const ran = condition(`v-${taskId}`, harness);
      add("condition.recorded", { id: hashJsonValue(ran), condition: requireJsonValue(ran) });
      for (const [nth, pass] of valid.entries()) {
        solves += 1;
        const solve = `t-${String(solves)}`;
        add("solve.started", {
          solve,
          condition: hashJsonValue(ran),
          ...keyIfDefined("comparison", comparison),
        });
        if (pass !== null) {
          const objective = isNumber(pass) ? pass : undefined;
          const kind = pass === false ? "fail" : "pass";
          add("verdict", {
            solve,
            task: taskId,
            kind,
            answer: { answer: SOLVER },
            ...keyIfDefined("objective", objective),
          });
        }
        add("solve.finished", {
          solve,
          ending: pass === null ? WALLED : pass === false ? REJECTED : PASS,
          turns: turns[nth] ?? 11,
        });
      }
    },
    reported: (
      session: string,
      [old, fresh]: readonly [string, string],
      ids: readonly string[],
      more: {
        aside?: readonly string[];
        differences?: readonly number[];
        noise?: JsonObject;
        objective?: JsonObject;
      } = {},
    ) =>
      add("comparison.reported", {
        session,
        reading: "no-step",
        old,
        fresh,
        starter: "h1",
        solves: 2,
        setting: settingId(condition("any", "any")),
        versions: ids.map((id) => `v-${id}`),
        aside: (more.aside ?? []).map((id) => `v-${id}`),
        scored: { differences: [...(more.differences ?? ids.map(() => 0))] },
        noise: more.noise ?? null,
        ...keyIfDefined("objective", more.objective),
      }),
  };
}
const fixture = (taskId: string) => ({ taskId, family: "fixture" });
const wokenHistory = (
  events: Parameters<typeof taskHistory>[0],
  tasks: Parameters<typeof taskHistory>[1],
  wakeAfter: number,
) => {
  const { wake } = taskHistory(events, tasks, { wakeAfter });
  if (wake === undefined) throw new Error("no history for a wake");
  return wake;
};
function block(told: Told, word: string): Record<string, string> {
  const found = told.groups.filter(({ heading }) => heading.includes(word));
  expect(found).toHaveLength(1);
  return Object.fromEntries(
    (found[0]?.lines ?? []).map((line) => [line.split(" (fixture)")[0] ?? "", line] as const),
  );
}

describe("the tasks a writing session hears", () => {
  const log = logged();
  const tasks = [
    "some",
    "none",
    "every",
    "unsolved",
    "practice",
    "aside",
    "new",
    "faulted",
    "refused",
    "earlier",
  ].map(fixture);
  beforeAll(() => {
    log.hold(tasks.map(({ taskId }) => taskId));
    log.solved("b-0", "earlier", "h7", [false, false]);
    log.solved("b-0", "earlier", "h8", [true, true]);
    log.reported("b-0", ["h7", "h8"], ["earlier"]);
    log.solved("b-1", "some", "h1", [true, false], [7, 1]);
    log.solved("b-1", "some", "h2", [true, true]);
    log.solved("b-1", "none", "h1", [false, false]);
    log.solved("b-1", "none", "h2", [true, true]);
    log.solved("b-1", "every", "h1", [true, true], [3, 3]);
    log.solved("b-1", "every", "h2", [true, true]);
    log.solved("b-1", "unsolved", "h1", [false, false]);
    log.solved("b-1", "unsolved", "h2", [false, false]);
    log.reported("b-1", ["h1", "h2"], ["some", "none", "every", "unsolved"], {
      aside: ["aside"],
      differences: [300, 600, 0, 0],
    });
    log.add("comparison.reported", { session: "l-1", ladder: true, old: "h1", fresh: "h2", versions: [] });
    log.add(TASK_STATE, { version: "v-practice", state: "released" });
    log.add(TASK_STATE, { version: "v-faulted", state: "disputed" });
    log.add(TASK_STATE, { version: "v-refused", state: "refused" });
  });

  it("groups each task under the reference's outcome, with the turns its valid answers took, and whether a valid answer is on record", () => {
    const told = taskHistory(log.events, tasks);
    const order = [
      "Failed every",
      "Passed some",
      "Passed every",
      "Not yet compared",
      "Awaiting human review",
      "Quarantined",
      "earlier harnesses",
      "practice",
    ];
    expect(told.latestComparison).toContain("Latest comparison (b-1)");
    expect(told.groups.map(({ heading }) => order.findIndex((word) => heading.includes(word)))).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7,
    ]);
    const none = block(told, "Failed every");
    expect(Object.keys(none)).toEqual(["none", "unsolved"]);
    for (const [line, facts] of [
      [none.none, [NONE]],
      [none.unsolved, [NONE]],
      [block(told, "Passed some").some, ["in 7 turns"]],
      [block(told, "Passed every").every, ["in 3, 3 turns"]],
      [block(told, "Not yet compared").new, [NONE]],
      [block(told, "Awaiting human review").aside, [NONE]],
      [block(told, "Quarantined").faulted, []],
    ] as const) {
      expect(line).toBeDefined();
      for (const fact of facts) expect(line).toContain(fact);
    }
    for (const { lines } of told.groups) {
      for (const line of lines)
        expect(line).not.toMatch(/valid in (?:every|some|no) solve|not yet compared/u);
    }
    expect(block(told, "practice")).toEqual({ practice: "practice (fixture)" });
    expect(block(told, "earlier harnesses")).toEqual({ earlier: "earlier (fixture)" });
    expect(JSON.stringify(told)).not.toContain("refused (fixture)");
    expect(JSON.stringify(told)).not.toMatch(/measured|across 1 comparison/u);
  });

  it("opens a session with the last comparison, then the tasks, then the refusals, naming no harness, no answer and no verdict of the author's work", async () => {
    const s = seat("write", [finish, finish]);
    for (const event of log.events) append(s.log, event.kind, event.data);
    append(s.log, PROPOSED, {
      version: "v-bent",
      taskId: "bent",
      task: { ...fixture("bent"), publicInput: {} },
    });
    append(s.log, TASK_ADMISSION, {
      version: "v-bent",
      gate: 1,
      outcome: "refused",
      reason: "it names no base",
    });
    append(s.log, TASK_STATE, { version: "v-bent", state: "refused" });
    await examine({ ...s.request, tasks: tasks.map((task) => ({ ...task, publicInput: {}, hidden: null })) });
    const opening = s.sent[0] ?? "";
    const told = taskHistory(log.events, tasks);
    const at = (text: string) => opening.indexOf(JSON.stringify(text).slice(1, -1));
    const places = [told.latestComparison ?? "", ...told.groups.map(({ heading }) => heading)].map(at);
    expect(places).not.toContain(-1);
    expect(places).toEqual(places.toSorted((a, b) => a - b));
    for (const line of told.groups.flatMap(({ lines }) => lines)) expect(at(line)).toBeGreaterThan(-1);
    for (const absent of ["h1", "h2", SOLVER, "too easy", "| family |", "gate 1 of", "said at its finish"]) {
      expect(opening).not.toContain(absent);
    }
    expect(opening).toContain("it names no base: bent (fixture)");
  });
});

describe("the last comparison the reference stood in", () => {
  const compared = () => {
    const log = logged();
    log.hold(["a", "b", "c", "d"]);
    log.solved("c-1", "a", "h1", [true, false]);
    log.solved("c-1", "a", "h2", [true, true]);
    log.solved("c-1", "b", "h1", [true, true]);
    log.solved("c-1", "b", "h2", [true, true]);
    log.solved("c-1", "c", "h1", [false, false]);
    log.solved("c-1", "c", "h2", [false, false]);
    return log;
  };

  it("shows validity and the reference control without the cross-arm tally", () => {
    const log = compared();
    log.reported("c-1", ["h1", "h2"], ["a", "b", "c"], {
      aside: ["d"],
      differences: [300, 0, 0],
      noise: { differences: [0, 600, -120] },
    });
    const tasks = ["a", "b", "c"].map(fixture);
    const told = taskHistory(log.events, tasks);
    for (const fact of ["c-1", "scored 3 tasks", "Ref validity: 3/6", "Ref A/A: 2/3 differed."]) {
      expect(told.latestComparison).toContain(fact);
    }
    const first = log.events.length;
    log.solved("c-0", "b", "h3", [false, false], [9, 9]);
    log.solved("c-0", "b", "h4", [true, true]);
    log.reported("c-0", ["h3", "h4"], ["b"], { differences: [600] });
    const control = log.events.splice(first);
    const held = log.events.findLastIndex(({ kind }) => kind === TASK_ADMISSION) + 1;
    expect(taskHistory(log.events.toSpliced(held, 0, ...control), tasks).latestComparison).toBe(
      told.latestComparison,
    );
    expect(taskHistory([...log.events, ...control], tasks).latestComparison).toBe(told.latestComparison);
    expect(JSON.stringify(told)).not.toMatch(/\bh[1-4]\b/u);
  });

  it("reads the tally from the fresh side where the reference was promoted on that comparison, and tells no A/A of the side it replaced", () => {
    const log = compared();
    log.reported("c-1", ["h1", "h2"], ["a", "b", "c"], {
      differences: [600, 300, -600],
      noise: { differences: [0, 600, -120] },
    });
    log.add("harness.promoted", { harness: "h2", from: "h1", rests: [{ comparison: "c-1" }] });
    const told = taskHistory(log.events, ["a", "b", "c"].map(fixture));
    expect(told.latestComparison).toContain("Ref validity: 4/6");
    expect(told.latestComparison).not.toContain("candidate");
    expect(told.latestComparison).not.toContain("differed");
  });

  it("shows reference variation without counting candidate margins", () => {
    const cases = [
      [700, 50, -650],
      [600, -600, 0],
      [601, -601, 599],
    ] as const;
    for (const differences of cases) {
      const log = compared();
      log.reported("c-1", ["h1", "h2"], ["a", "b", "c"], {
        differences,
        noise: { differences: [0, 600, -120] },
      });
      expect(taskHistory(log.events, ["a", "b", "c"].map(fixture)).latestComparison).toContain(
        "Ref A/A: 2/3 differed.",
      );
    }
  });
});

describe("the reference's measures on a task", () => {
  it("are told beside its turns, from the reference's side alone, so that a ceiling reads as a fact", () => {
    const log = logged();
    log.hold(["capped", "spread"]);
    log.solved("c-1", "capped", "h1", [1, 1], [6, 6]);
    log.solved("c-1", "capped", "h2", [0.25, 0.5]);
    log.solved("c-1", "spread", "h1", [0.875, false], [4, 9]);
    log.solved("c-1", "spread", "h2", [0.125, 0.375]);
    log.reported("c-1", ["h1", "h2"], ["capped", "spread"]);
    const told = taskHistory(log.events, ["capped", "spread"].map(fixture));
    expect(block(told, "Passed every").capped).toContain("in 6, 6 turns; measured 1, 1");
    expect(block(told, "Passed some").spread).toContain("in 4 turns; measured 0.875");
    expect(block(told, "Passed every").capped).not.toContain("author");
    for (const unsaid of ["0.25", "0.5", "0.125", "0.375", "harder"]) {
      expect(JSON.stringify(told)).not.toContain(unsaid);
    }
  });
});

describe("a check ruled at fault on a task", () => {
  it("is named on the task's line, open or in practice, and an earned, unclear or overruled one names none", () => {
    const log = logged();
    log.hold(["open", "practice", "solver-fail"]);
    log.add(TASK_STATE, { version: "v-practice", state: "released" });
    const ruled = (task: string, ruling: string, check: string | null) =>
      log.add("referee.finding", { solve: `s-${task}-${ruling}`, task, ruling, check, reason: SOLVER });
    ruled("open", "check-defect", "check-manifest");
    ruled("open", "check-defect", "check-manifest");
    ruled("practice", "check-defect", "check-unit");
    ruled("solver-fail", "solver-fail", null);
    ruled("solver-fail", "unclear", null);
    const later = { solve: "s-later", task: "solver-fail", reason: SOLVER };
    log.add("referee.finding", { ...later, ruling: "check-defect", check: "check-later" });
    log.add("referee.finding", { ...later, ruling: "solver-fail", check: null });
    const told = taskHistory(log.events, ["open", "practice", "solver-fail"].map(fixture));
    const fault = "check fault: ";
    expect(block(told, "Not yet compared").open).toEndWith(`; ${fault}check-manifest`);
    expect(block(told, "practice").practice).toBe(`practice (fixture); ${fault}check-unit`);
    expect(block(told, "Not yet compared")["solver-fail"]).not.toContain(fault);
    expect(JSON.stringify(told)).not.toContain(SOLVER);
  });

  it("reads a person's label over the ruling, so a check labelled faithful is no longer named", () => {
    const log = logged();
    log.hold(["cleared", "blamed", "kept"]);
    const finding = (task: string, ruling: string, check: string) =>
      log.add("referee.finding", { solve: `s-${task}`, task, ruling, check });
    finding("cleared", "check-defect", "check-cleared");
    finding("blamed", "unclear", "check-blamed");
    finding("kept", "check-defect", "check-kept");
    const fault = "check fault: ";
    const named = () => {
      const lines = block(
        taskHistory(log.events, ["cleared", "blamed", "kept"].map(fixture)),
        "Not yet compared",
      );
      return ["cleared", "blamed", "kept"].map((task) => lines[task]?.includes(fault) === true);
    };
    expect(named()).toEqual([true, false, true]);
    log.reported("g-1", ["h1", "h2"], []);
    log.add("comparison.reported", {
      ...log.events.findLast(({ kind }) => kind === "comparison.reported")?.data,
      settled: { labels: { "s-cleared": "solver-fail", "s-blamed": "check-defect" } },
    });
    expect(named()).toEqual([false, true, true]);
  });
});

describe("after a promotion", () => {
  it("says the reference was promoted, and at an opening alone the drafts the gate has refused since", () => {
    const log = logged();
    log.hold(["old"]);
    log.refuse("before", "it names no base");
    log.add("harness.promoted", { harness: "h2", from: "h1", rests: [{ comparison: "g-9" }] });
    log.hold(["new", "newer"]);
    const tasks = ["old", "new", "newer"].map(fixture);
    log.refuse("bent", "it names no base");
    log.refuse("twisted", "it names no base");
    log.refuse("short", "its hidden values are missing");
    const told = taskHistory(log.events, tasks);
    expect(told.promoted).toContain("g-9");
    const afterStarter = [
      ...log.events,
      {
        at: log.events[0]?.at ?? "2026-11-26T00:00:00.000Z",
        kind: "comparison.started" as const,
        data: { session: "g-10", old: "h2", fresh: "h1", starter: "h1" },
      },
      {
        at: log.events[0]?.at ?? "2026-11-26T00:00:00.000Z",
        kind: "comparison.reported" as const,
        data: {
          session: "g-10",
          old: "h2",
          fresh: "h1",
          starter: "h1",
          reading: "no-step",
          scored: { differences: [-1, -1, -1, -1, -1, -1] },
          level: 0.02,
        },
      },
    ];
    expect(taskHistory(afterStarter, tasks).promoted).not.toContain("Starter confirmation pending");
    expect(told.refused).toEqual([
      "it names no base: bent (fixture), twisted (fixture)",
      "its hidden values are missing: short (fixture)",
    ]);
    const unpromoted = taskHistory(
      log.events.filter(({ kind }) => kind !== "harness.promoted"),
      tasks,
    );
    expect(unpromoted.promoted).toBeNull();
    const at = log.events.findIndex(({ kind }) => kind === "harness.promoted");
    const woken = wokenHistory(log.events, tasks, at - 1);
    expect(woken.promoted).toContain("g-9");
    expect(wokenHistory(log.events, tasks, at).promoted).toBe(woken.promoted);
    expect(wokenHistory(log.events, tasks, at + 1).promoted).toBeNull();
    expect(woken.refused).toEqual([]);
  });
});

describe("a draft a pre-v0.14 session tried on the reference", () => {
  it("is told on no line: session-tagged solves in older logs never reach the wake message", () => {
    const log = logged();
    log.hold(["tried"]);
    const before = taskHistory(log.events, [fixture("tried")]);
    log.add("exam.started", { session: "x-1" });
    log.add("solve.started", { solve: "x-1-p1", task: "tried", comparison: "x-1" });
    log.add("verdict", { solve: "x-1-p1", task: "tried", kind: "pass", answer: { answer: SOLVER } });
    log.add("solve.finished", { solve: "x-1-p1", ending: PASS, turns: 4, billed: 1 });
    expect(taskHistory(log.events, [fixture("tried")])).toEqual(before);
  });
});

describe("a wake", () => {
  it("tells a comparison and a promotion that reported while the ask before it wrote, and tells them once", async () => {
    const s = seat("write", [propose(2), finish, propose(3), finish, propose(4), finish]);
    const log = logged();
    const onRecord = () => {
      for (const { kind, data } of log.events.splice(0)) append(s.log, kind, data);
    };
    log.hold(["run", "mixed"]);
    log.solved("b-1", "mixed", "h1", [true, true]);
    log.solved("b-1", "mixed", "h2", [false, false]);
    log.reported("b-1", ["h1", "h2"], ["mixed"]);
    onRecord();
    const tasks = ["run", "mixed"].map((id) => ({ ...fixture(id), publicInput: {}, hidden: null }));
    const later = (id: string) => ({ ...s.request, id, tasks, wanted: 1 });
    const asks = [later("x-2"), later("x-3")];
    await examine({
      ...s.request,
      tasks,
      wanted: 1,
      turning: () => {
        if (log.events.some(({ data }) => data.session === "b-2")) return;
        log.solved("b-2", "run", "h1", [false, false]);
        log.solved("b-2", "run", "h2", [true, true]);
        log.reported("b-2", ["h1", "h2"], ["run"]);
        log.add("harness.promoted", { harness: "h2", from: "h1", rests: [{ comparison: "b-2" }] });
        onRecord();
      },
      rest: async () => asks.shift() ?? null,
    });
    const wakes = s
      .of("exam.call")
      .flatMap(({ tool, text }) => (tool === "steer" && isString(text) ? [text] : []));
    expect(wakes).toHaveLength(2);
    const [first, second] = wakes;
    expect(first).toContain("b-2");
    expect(first).toContain("run (fixture)");
    const promotion = taskHistory(read(s.log), [fixture("run")]).promoted ?? "no promotion line";
    expect(first).toContain(promotion);
    expect(second).not.toContain(promotion);
    expect(first).not.toContain("mixed (fixture)");
    expect(second).not.toContain("b-2");
    expect(second).not.toContain("run (fixture)");
  });

  it("keeps each comparison's reference measurements when a wake covers repeated tasks", () => {
    const log = logged();
    log.hold(["run"]);
    const since = log.events.length;
    for (const turns of [20, 5]) {
      const id = `g-${String(turns)}`;
      log.solved(id, "run", "h1", [true, true], [turns, turns]);
      log.solved(id, "run", "h2", [true, true]);
      log.reported(id, ["h1", "h2"], ["run"]);
    }
    const wake = wokenHistory(log.events, [fixture("run")], since).latestComparison ?? "";
    expect(wake.match(/Ref median turns: \d+/gu)).toEqual(["Ref median turns: 20", "Ref median turns: 5"]);
  });

  it("tells a wake every comparison the reference stood in since, and an opening only the last", () => {
    const log = logged();
    log.hold(["run", "mixed"]);
    const since = log.events.length;
    log.reported("g-3", ["h1", "h2"], ["run"], { differences: [600] });
    log.reported("g-4", ["h2", "h3"], ["mixed"], { differences: [600] });
    log.reported("g-5", ["h1", "h3"], ["mixed"], { differences: [-300] });
    const tasks = ["run", "mixed"].map(fixture);
    expect(wokenHistory(log.events, tasks, since).groups.flatMap(({ lines }) => lines)).toHaveLength(2);
    expect(wokenHistory(log.events, tasks, since + 1).groups.flatMap(({ lines }) => lines)).toHaveLength(1);
    const woken = wokenHistory(log.events, tasks, since).latestComparison ?? "";
    const told = woken.split("\n\n");
    expect(told.map((line) => line.split(" scored")[0])).toEqual(["Comparison g-3", "Comparison g-5"]);
    expect(woken).not.toContain("candidate");

    expect(woken).not.toContain("g-4");
    const opening = taskHistory(log.events, tasks).latestComparison ?? "";
    expect(opening).toStartWith("Latest comparison (g-5) scored 0 tasks.");
    expect(opening).not.toContain("g-3");
  });

  it("tells only comparisons that tested the standing reference, ignoring unpromoted opponents", () => {
    const log = logged();
    log.add("campaign.opened", { starter: "h1", freshIncumbent: true });
    log.hold(["run", "mixed"]);
    const since = log.events.length;
    log.solved("g-1", "run", "h1", [true, false]);
    log.solved("g-1", "run", "h2", [true, true]);
    log.reported("g-1", ["h1", "h2"], ["run"]);
    log.solved("g-2", "mixed", "h2", [true, true], [9, 9]);
    log.solved("g-2", "mixed", "h3", [true, true], [4, 4]);
    log.reported("g-2", ["h2", "h3"], ["mixed"]);
    const told = wokenHistory(log.events, ["run", "mixed"].map(fixture), since);
    expect(told.latestComparison).toContain("Comparison g-1 scored 1 task. ");
    expect(told.latestComparison).toContain("Ref validity: 1/2");
    expect(told.latestComparison).not.toContain("g-2");
  });

  it("tells only the comparisons reported after the conversation was last told, and the tasks they scored", () => {
    const log = logged();
    log.hold(["run", "mixed"]);
    log.add("comparison.started", { session: "b-1", starter: "h1" });
    for (const task of ["run", "mixed"]) {
      log.solved("b-1", task, "h1", [true, true]);
      log.solved("b-1", task, "h2", [false, false]);
    }
    log.reported("b-1", ["h1", "h2"], ["run", "mixed"]);
    const since = log.events.length;
    log.solved("b-2", "run", "h1", [true, false]);
    log.solved("b-2", "run", "h2", [false, false]);
    log.reported("b-2", ["h1", "h2"], ["run"]);
    log.add("referee.finding", { solve: "t-10", task: "run", ruling: "check-defect", check: "check-unit" });
    const tasks = ["run", "mixed"].map(fixture);
    const woken = wokenHistory(log.events, tasks, since);
    expect(woken.latestComparison).toContain("b-2");
    expect(woken.latestComparison).not.toContain("b-1");
    expect(woken.reviews).toContain("reviews.json");
    const lines = woken.groups.flatMap((group) => group.lines);
    expect(lines.map((line) => line.split(" ")[0])).toEqual(["run"]);
    expect(lines).toEqual(taskHistory(log.events, [fixture("run")]).groups.flatMap((group) => group.lines));
    expect(lines[0]).toEndWith("; check fault: check-unit");
    const quiet = wokenHistory(log.events, tasks, log.events.length);
    expect(quiet).toMatchObject({
      latestComparison: null,
      reviews: quiet.health,
      groups: [],
      promoted: null,
      refused: [],
    });
  });
});

describe("a resumed comparison at a wake", () => {
  it("tells no task of a comparison first reported before the conversation was last told, as it tells no reading", () => {
    const log = logged();
    log.hold(["run"]);
    log.solved("b-1", "run", "h1", [true, true]);
    log.solved("b-1", "run", "h2", [false, false]);
    log.reported("b-1", ["h1", "h2"], ["run"]);
    const since = log.events.length;
    log.reported("b-1", ["h1", "h2"], ["run"]);
    const quiet = wokenHistory(log.events, [fixture("run")], since);
    expect(quiet).toMatchObject({
      latestComparison: null,
      reviews: quiet.health,
      groups: [],
      promoted: null,
      refused: [],
    });
  });
});

describe("the largest family of a comparison the reference stood in", () => {
  it("is counted over the tasks that comparison scored, whatever else the exam holds", () => {
    const log = logged();
    log.hold(["a", "b", "c", "unscored"], "wide");
    log.hold(["d"], "narrow");
    for (const task of ["a", "b", "c", "d"]) {
      log.solved("c-1", task, "h1", [true, true]);
      log.solved("c-1", task, "h2", [true, true]);
    }
    log.reported("c-1", ["h1", "h2"], ["a", "b", "c", "d"]);
    const told = taskHistory(log.events, []).latestComparison;
    expect(told).toContain("scored 4 tasks");
    expect(told).toContain("Largest family: 3.");
    log.hold(["later"], "wide");
    expect(taskHistory(log.events, []).latestComparison).toBe(told);
  });
});

describe("the author's answer to a task", () => {
  it("is told by its best measure beside the reference's, so that a closed gap reads as a fact", () => {
    const log = logged();
    log.hold(["closed", "open", "half"]);
    for (const [version, measure] of [
      ["v-closed", 0.9],
      ["v-closed", 0.95],
      ["v-open", 0.5],
      ["v-half", 0.8],
    ] as const) {
      log.add("task.feasible", { version, session: "x-1", objective: { measure, direction: "higher" } });
    }
    log.solved("c-1", "closed", "h1", [0.94, 0.94], [4, 9]);
    log.solved("c-1", "closed", "h2", [0.25, 0.25]);
    log.solved("c-1", "open", "h1", [false, false]);
    log.solved("c-1", "open", "h2", [false, false]);
    log.solved("c-1", "half", "h1", [0.7, false]);
    log.solved("c-1", "half", "h2", [false, false]);
    log.reported("c-1", ["h1", "h2"], ["closed", "open", "half"], {
      objective: { direction: "higher" },
      differences: [-0.5, 0.25, 0],
      noise: { differences: [0.25] },
    });
    const told = taskHistory(log.events, ["closed", "open", "half"].map(fixture));
    expect(block(told, "Passed every").closed).toContain("measured 0.94, 0.94; author 0.95");
    expect(block(told, "Passed some").half).toContain("measured 0.7; author 0.8");
    expect(JSON.stringify(told)).not.toContain("measured 0.5");
    expect(told.latestComparison).toBe(
      "Latest comparison (c-1) scored 3 tasks. Named families seen once in this draw: 0/1. Largest family: 3. Ref validity: 3/6 (50%; 1/3 all-pass). Ref code headroom: 2/2. Ref median turns: 9. Ref code mean 0.82 (headroom 0.0677632). Ref A/A: 1/1 differed.",
    );
  });
});

describe("a task the reference passed every attempt on", () => {
  it("reports its turns against the solve's budget under Passed every attempt", () => {
    const log = logged();
    log.add("campaign.setting", { modelTurns: 20, minutes: 30, solves: 2 });
    log.hold(["shut", "open"]);
    log.solved("c-1", "shut", "h1", [true, true], [7, 6]);
    log.solved("c-1", "shut", "h2", [true, true]);
    log.solved("c-1", "open", "h1", [true, false]);
    log.solved("c-1", "open", "h2", [true, true]);
    log.reported("c-1", ["h1", "h2"], ["shut", "open"]);
    log.add("comparison.reported", { ...log.events.at(-1)?.data, session: "l-1", ladder: true });
    const told = taskHistory(log.events, ["shut", "open"].map(fixture));
    expect(block(told, "Passed every").shut).toContain("in 6, 7 of 20 turns");
    expect(block(told, "Passed every").open).toBeUndefined();
    expect(block(told, "Passed some").open).toBe("open (fixture); in 11 of 20 turns");
    expect(told.latestComparison).toBe(
      "Latest comparison (c-1) scored 2 tasks. Named families seen once in this draw: 0/1. Largest family: 2. Ref validity: 3/4 (75%; 1/2 all-pass). Ref median turns: 7/20 (65% unused).",
    );
    log.solved("c-3", "shut", "h7", [false, false]);
    log.solved("c-3", "shut", "h8", [false, false]);
    log.reported("c-3", ["h7", "h8"], ["shut"]);
    const turns = taskHistory(log.events, [fixture("shut")]).metrics.tasks[0]?.turns;
    expect(Array.isArray(turns) ? turns.toSorted((a, b) => Number(a) - Number(b)) : turns).toEqual([6, 7]);
    log.add(TASK_STATE, { version: "v-shut", state: "released" });
    expect(block(taskHistory(log.events, [fixture("shut")]), "practice").shut).toContain(
      "in 6, 7 of 20 turns; reference passed 2/2 attempts",
    );
  });

  it("tells the median of unsorted turns past the budget as none unused, and tells no pace without a valid solve", () => {
    const log = logged();
    log.add("campaign.setting", { modelTurns: 20, minutes: 30, solves: 2 });
    log.hold(["valid", "scored"]);
    log.solved("c-1", "valid", "h1", [true, true], [30, 21]);
    log.solved("c-1", "valid", "h2", [false, false]);
    log.solved("c-1", "scored", "h1", [0.9, 0.9], [40, 22]);
    log.solved("c-1", "scored", "h2", [0.5, 0.5]);
    log.reported("c-1", ["h1", "h2"], ["valid", "scored"], { objective: { direction: "higher" } });
    const told = taskHistory(log.events, ["valid", "scored"].map(fixture)).latestComparison;
    expect(told).not.toContain("Outcomes:");
    expect(told).toContain("Ref median turns: 26/20 (0% unused)");
    for (const task of ["valid", "scored"]) {
      log.solved("c-2", task, "h1", [false, false]);
      log.solved("c-2", task, "h2", [true, true]);
    }
    log.reported("c-2", ["h1", "h2"], ["valid", "scored"]);
    expect(taskHistory(log.events, ["valid", "scored"].map(fixture)).latestComparison).not.toContain(
      "Ref median turns",
    );
  });

  it("reports mean per-item rubric scores with best author baselines and surfaces all faulty rubric modes", () => {
    const log = logged();
    log.hold(["graded", "missed", "broken"]);
    log.add("task.feasible", {
      version: "v-graded",
      session: "x-1",
      objective: { measure: 0.6, direction: "higher", scores: { accuracy: 0.6, calibration: 0.6 } },
    });
    log.add("task.feasible", {
      version: "v-graded",
      session: "x-1",
      objective: { measure: 0.95, direction: "higher", scores: { accuracy: 1, calibration: 0.8 } },
    });
    const ran = condition("v-graded", "h1");
    log.add("condition.recorded", { id: hashJsonValue(ran), condition: requireJsonValue(ran) });
    for (const [idx, scores] of [
      { accuracy: 1, calibration: 0.2 },
      { accuracy: 0.8, calibration: 0.6 },
    ].entries()) {
      const solve = `rs-${String(idx + 1)}`;
      log.add("solve.started", { solve, condition: hashJsonValue(ran), comparison: "c-r" });
      log.add("verdict", {
        solve,
        task: "graded",
        kind: "pass",
        answer: { answer: SOLVER },
        objective: 0.7,
        scores,
      });
      log.add("solve.finished", { solve, ending: PASS, turns: 5 });
    }
    log.solved("c-r", "graded", "h2", [0.5, 0.5]);
    log.solved("c-r", "missed", "h1", [false, false]);
    log.solved("c-r", "missed", "h2", [false, false]);
    for (const [suffix, reason] of [
      ["ret", "score calibration returned 1.5 (expected finite number in [0, 1])"],
      ["miss", "score accuracy is missing from the check program"],
    ] as const) {
      log.add("verdict", {
        solve: `rs-fault-${suffix}`,
        task: "broken",
        kind: "faulty",
        check: "objective",
        reason,
      });
    }
    log.add(TASK_STATE, { version: "v-broken", state: "disputed" });
    log.reported("c-r", ["h1", "h2"], ["graded", "missed"]);
    const told = taskHistory(log.events, ["graded", "missed", "broken"].map(fixture));
    expect(block(told, "Passed every").graded).toContain(
      "rubric accuracy=0.9 (author 1), calibration=0.4 (author 0.8)",
    );
    expect(block(told, "Failed every").missed).not.toContain("rubric");
    expect(block(told, "Quarantined").broken).toContain(
      "check fault: objective (calibration), objective (accuracy)",
    );
    expect(told.latestComparison).toContain("Ref items: accuracy=0.9, calibration=0.4.");
  });

  it("shows one current-reference solve as referenceTrace, a valid one where any passed, and no unpromoted Builder candidate solve", () => {
    const log = logged();
    log.hold(["t1", "t2"]);
    log.add("comparison.started", { session: "g-1", starter: "h1", old: "h1", fresh: "h-built" });
    log.solved("g-1", "t1", "h1", [true, false], [3, 5]);
    log.add("solve.call", { solve: "t-1", tool: "bash", args: { command: "python3 solve.py" } });
    log.add("solve.call", { solve: "t-2", tool: "bash", args: { command: "cat  notes.txt" } });
    log.solved("g-1", "t1", "h-built", [true], [1]);
    log.add("solve.call", {
      solve: "t-3",
      tool: "SECRET_BUILDER_TOOL",
      args: { command: "SECRET_BUILDER_CMD" },
    });
    log.solved("g-1", "t2", "h1", [false, false], [4, 6]);
    const long = `run ${"x".repeat(130)}`;
    for (const command of [long, "two", "three", "four", "five"]) {
      log.add("solve.call", { solve: "t-5", tool: "bash", args: { command } });
    }
    log.add("solve.call", { solve: "t-5", tool: "bash", args: {} });
    const unfinished = condition("v-t2", "h1");
    log.add("solve.started", { solve: "t-open", condition: hashJsonValue(unfinished), comparison: "g-1" });
    const practice = { ...condition("v-t2", "h1"), side: "strong" as const };
    log.add("condition.recorded", { id: hashJsonValue(practice), condition: requireJsonValue(practice) });
    log.add("solve.started", { solve: "t-practice", condition: hashJsonValue(practice) });
    log.add("solve.finished", { solve: "t-practice", ending: PASS, turns: 2 });
    const told = taskHistory(log.events, [fixture("t1"), fixture("t2")]);
    const [first, second] = told.metrics.tasks;
    expect([first?.referenceTrace, second?.referenceTrace]).toEqual([
      { valid: true, turns: 3 },
      { valid: false, turns: 6 },
    ]);
    expect([told.metrics.turnBudget, second]).toStrictEqual([
      null,
      {
        taskId: "t2",
        family: "fixture",
        state: "held",
        inDrawPool: true,
        outcome: "Not yet compared",
        feasible: true,
        turns: [],
        measures: [],
        bestAuthor: null,
        itemMeans: {},
        referenceTrace: second?.referenceTrace ?? null,
      },
    ]);
    expect(JSON.stringify(told.metrics)).not.toContain("python3 solve.py");
    expect(JSON.stringify([first, second])).not.toContain("SECRET_BUILDER_CMD");
    log.add("harness.promoted", { harness: "h-built", from: "h1", rests: [{ comparison: "g-1" }] });
    log.solved("g-2", "t1", "h-cand2", [true], [1]);
    log.add("solve.call", { solve: "t-7", tool: "bash", args: { command: "UNPROMOTED_CAND2_CMD" } });
    const afterPromo = taskHistory(log.events, [fixture("t1"), fixture("t2")]);
    expect(afterPromo.metrics.tasks[0]?.referenceTrace).toEqual({ valid: true, turns: 1 });
    expect(afterPromo.metrics.tasks[1]?.referenceTrace).toBeNull();
    expect(JSON.stringify(afterPromo.metrics)).not.toMatch(/SECRET_BUILDER_(CMD|TOOL)/u);
    expect(JSON.stringify(afterPromo.metrics.tasks)).not.toContain("UNPROMOTED_CAND2_CMD");
    log.add("verdict", {
      solve: "t-3",
      files: [
        { path: "secret-tool-output.csv", bytes: 42, sha256: "a".repeat(64) },
        { path: "second-output.csv", bytes: 7, sha256: "c".repeat(64) },
        { path: "blank.txt", bytes: 0, sha256: "b".repeat(64) },
      ],
    });
    const withFiles = taskHistory(log.events, [fixture("t1")]);
    expect(withFiles.metrics.tasks[0]?.referenceTrace).toMatchObject({
      deliveredFiles: 3,
      emptyDeliverables: 1,
    });
    expect(JSON.stringify(withFiles.metrics.tasks)).not.toContain("secret-tool-output.csv");
    log.add("verdict", { solve: "t-3", files: [{ path: "one.csv", bytes: 10, sha256: "a".repeat(64) }] });
    expect(taskHistory(log.events, [fixture("t1")]).metrics.tasks[0]?.referenceTrace).toMatchObject({
      deliveredFiles: 1,
    });
  });

  it("names the plain agent's work anew at each try that ends, in any order, and at each marking", () => {
    const log = logged();
    const conditions = ["ex-001", "ex-002"].map((taskId) => {
      const trial = { ...condition(`v-${taskId}`, "h1"), side: "calibrate" as const };
      log.add("task.proposed", { version: `v-${taskId}`, taskId, family: taskId });
      log.add("condition.recorded", { id: hashJsonValue(trial), condition: requireJsonValue(trial) });
      log.add("solve.started", { solve: `s-${taskId}`, task: taskId, condition: hashJsonValue(trial) });
      return taskId;
    });
    const named: (string | undefined)[] = [];
    for (const taskId of conditions.toReversed()) {
      log.add("solve.finished", { solve: `s-${taskId}`, ending: { outcome: "pass" }, billed: 1 });
      named.push(plainWork(log.events)?.session);
    }
    log.add("referee.marks", { solve: "s-ex-001", comparison: "x-1", share: 0.5, marks: [] });
    named.push(plainWork(log.events)?.session);
    expect(new Set(named).size).toBe(3);
    expect(plainWork(log.events)?.tasks.map(({ taskId }) => taskId)).toEqual(["ex-001", "ex-002"]);
  });

  it("lays out what the reference delivered on the examples and then in the last comparison, each try with its own score, and no candidate's work", () => {
    const s = seat("write", [finish]);
    const asked = s.request;
    const home = mkdtempSync(join(tmpdir(), "ana-exam-plain-home-"));
    const log = logged();
    let told = 0;
    const record = () => {
      for (const { kind, data } of log.events.slice(told)) append(s.log, kind, data);
      told = log.events.length;
    };
    const solved = (session: string, task: string, harness: string, scores: readonly number[]) => {
      log.solved(session, task, harness, scores);
      const ids = log.events.slice(-3 * scores.length).filter(({ kind }) => kind === "solve.started");
      for (const [nth, { data }] of ids.entries())
        log.add("verdict", {
          solve: data.solve ?? "",
          task,
          kind: "pass",
          answer: null,
          objective: scores[nth] ?? 0,
          files: keepAnswerFiles(
            s.log,
            textFiles([{ path: "out/memo.md", text: `${session} ${harness} ${String(nth)}` }]),
          ).map((file) => ({ ...file })),
        });
    };
    const laid = () =>
      readdirSync(join(home, "plain-answers"), { recursive: true, encoding: "utf8" })
        .filter((path) => /\.(?:md|json)$/u.test(path))
        .toSorted((a, b) => a.localeCompare(b));
    const laidText = (path: string) => readFileSync(join(home, "plain-answers", path), "utf8");
    const memo = (path: string) => laidText(path.replace("<files>", "out/memo.md"));
    try {
      const trial = { ...condition("v-ex", "h1"), side: "calibrate" as const };
      log.add("condition.recorded", { id: hashJsonValue(trial), condition: requireJsonValue(trial) });
      for (const taskId of ["ex-001", "ex-002"])
        log.add("task.proposed", { version: `v-${taskId}`, taskId, family: taskId });
      for (const [solve, objective, task] of [
        ["c-1", 0.2, "ex-001"],
        ["c-2", 0.6, "ex-001"],
        ["c-3", null, "ex-002"],
        ["c-4", null, "ex-001"],
        ["c-5", 0.7, "ex-withdrawn"],
      ] as const) {
        log.add("solve.started", { solve, task, condition: hashJsonValue(trial) });
        const files = keepAnswerFiles(s.log, textFiles([{ path: "out/memo.md", text: solve }]));
        if (objective !== null)
          log.add("verdict", {
            solve,
            task,
            kind: "pass",
            answer: null,
            objective,
            files: files.map((file) => ({ ...file })),
          });
        if (objective !== null) log.add("solve.finished", { solve, ending: { outcome: "pass" } });
      }
      log.add("referee.marks", {
        solve: "c-2",
        share: 0.75,
        marks: [{ point: 1, met: true, place: "memo" }],
      });
      record();
      writing(asked, undefined, { home });
      expect([laid(), memo("ex-001/1/<files>")]).toEqual([
        ["ex-001/1/out/memo.md", "ex-001/scores.json"],
        "c-2",
      ]);
      expect(parseJsonAs<JsonObject[]>(laidText("ex-001/scores.json"))).toMatchObject([
        { valid: true, computed: 0.6, points: { share: 0.75, marks: [] } },
      ]);

      log.hold(["a", "b"]);
      log.add("comparison.started", { session: "g-1", starter: "h1", old: "h1", fresh: "h-built" });
      solved("g-1", "a", "h1", [0.4, 0.9]);
      solved("g-1", "a", "h-built", [1, 1]);
      log.reported("g-1", ["h1", "h-built"], ["a"]);
      record();
      const mode = writing(asked, undefined, { home });
      expect(laid()).toHaveLength(3);
      expect([memo("a/1/<files>"), memo("a/2/<files>")]).toEqual(["g-1 h1 0", "g-1 h1 1"]);
      expect(laidText("a/scores.json")).toMatch(/"computed": 0\.4[^]*"computed": 0\.9/u);

      const fresh = { ...trial, task: "v-new" };
      log.add("condition.recorded", { id: hashJsonValue(fresh), condition: requireJsonValue(fresh) });
      log.add("task.proposed", { version: "v-new", taskId: "x-new", family: "x-new" });
      for (const text of ["c-6", "c-7"]) {
        log.add("solve.started", { solve: text, task: "x-new", condition: hashJsonValue(fresh) });
        const files = keepAnswerFiles(s.log, textFiles([{ path: "out/memo.md", text }]));
        log.add("verdict", {
          solve: text,
          task: "x-new",
          kind: "pass",
          answer: null,
          objective: 1,
          files: files.map((file) => ({ ...file })),
        });
        log.add("solve.finished", { solve: text, ending: { outcome: "pass" } });
        const marks = [{ point: 1, met: false, place: text }];
        log.add("referee.marks", { solve: text, share: 0.5, marks });
        record();
        mode.ask(asked);
        expect([laid(), memo("x-new/1/<files>")]).toEqual([
          ["x-new/1/out/memo.md", "x-new/scores.json"],
          text,
        ]);
        expect(parseJsonAs<JsonObject[]>(laidText("x-new/scores.json"))).toMatchObject([
          { points: { share: 0.5, marks } },
        ]);
      }

      solved("g-2", "b", "h1", [0.7, 0.7]);
      solved("g-2", "b", "h-next", [1, 1]);
      log.solved("g-2", "a", "h1", [false, true]);
      log.solved("g-2", "a", "h-next", [true, true]);
      const [lost, whole] = log.events.flatMap(({ kind, data }, at) =>
        kind === "verdict" && data.task === "a" && at > told ? [at] : [],
      );
      expect(whole).toBeGreaterThan(lost ?? 0);
      log.events.splice(lost ?? 0, 1);
      log.reported("g-2", ["h1", "h-next"], ["b", "a"]);
      record();
      mode.ask(asked);
      expect([memo("b/1/<files>"), laid().filter((path) => path.startsWith("a"))]).toEqual([
        "g-2 h1 0",
        ["a/scores.json"],
      ]);
      expect(laidText("a/scores.json")).toMatch(
        /"valid": false,\s+"handedIn": false[^]*"valid": true,\s+"computed"/u,
      );
      log.add("harness.promoted", { harness: "h-next", from: "h1", rests: [{ comparison: "g-2" }] });
      solved("g-3", "a", "h-next", [1, 1]);
      solved("g-3", "a", "h-last", [1, 1]);
      log.reported("g-3", ["h-next", "h-last"], ["a"]);
      log.add("comparison.reported", { session: "g-4", old: "h1", fresh: "h-last", scored: null });
      record();
      mode.ask(asked);
      expect([laid(), memo("a/1/<files>")]).toEqual([
        ["a/1/out/memo.md", "a/2/out/memo.md", "a/scores.json"],
        "g-3 h-next 0",
      ]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps the task writer's history fixed under candidate successes, code gaps and winner changes", () => {
    const view = (ref: number, candidate: number | false) => {
      const log = logged();
      log.hold(["rank", "none"]);
      log.solved("g-1", "rank", "h1", [ref, ref]);
      log.solved("g-1", "rank", "h2", [candidate, candidate]);
      log.solved("g-1", "none", "h1", [false, false]);
      log.solved("g-1", "none", "h2", [candidate, candidate]);
      log.reported("g-1", ["h1", "h2"], ["rank", "none"], {
        objective: { direction: "higher", scale: "unit" },
        differences: [candidate === false ? -1000 : (candidate - ref) * 1000, candidate === false ? 0 : 1000],
      });
      return taskHistory(log.events, [fixture("rank"), fixture("none")], { wakeAfter: 0 });
    };
    expect(view(0.7, 1)).toEqual(view(0.7, 0.2));
    expect(view(0.7, false)).toEqual(view(0.7, 1));
    expect(view(0.8, 1)).not.toEqual(view(0.7, 1));
  });

  it("shows the reference and author measurements without drawing up a retirement list", () => {
    const log = logged();
    log.hold(["t-sat", "t-open", "t-beaten-author", "t-quiet", "t-split"]);
    log.add("task.feasible", { version: "v-t-sat", objective: { measure: 1, direction: "higher" } });
    log.add("task.feasible", { version: "v-t-open", objective: { measure: 1, direction: "higher" } });
    log.add("task.feasible", {
      version: "v-t-beaten-author",
      objective: { measure: 0.7, direction: "higher" },
    });
    log.add("task.feasible", { version: "v-t-quiet", objective: { measure: 1, direction: "higher" } });
    log.add("task.feasible", { version: "v-t-split", objective: { measure: 0.8, direction: "higher" } });
    log.solved("g-1", "t-sat", "h1", [1, 1], [4, 4]);
    log.solved("g-1", "t-sat", "h2", [1, 1], [5, 5]);
    log.solved("g-1", "t-open", "h1", [0.5, 0.5], [6, 6]);
    log.solved("g-1", "t-open", "h2", [0.8, 0.8], [6, 6]);
    log.solved("g-1", "t-beaten-author", "h1", [0.8, 0.8], [6, 6]);
    log.solved("g-1", "t-beaten-author", "h2", [0.9, 0.9], [6, 6]);
    log.solved("g-1", "t-quiet", "h1", [0.5, 0.5], [6, 6]);
    log.solved("g-1", "t-quiet", "h2", [0.7, 0.7], [6, 6]);
    log.solved("g-1", "t-split", "h1", [0.785, 0.799], [6, 6]);
    log.solved("g-1", "t-split", "h2", [0.799, 0.799], [6, 6]);
    log.reported("g-1", ["h1", "h2"], ["t-sat", "t-open", "t-beaten-author", "t-quiet", "t-split"], {
      objective: { direction: "higher", scale: "unit" },
      noise: { differences: [10, 100, 0, 99, 10] },
    });
    const told = taskHistory(log.events, [
      fixture("t-sat"),
      fixture("t-open"),
      fixture("t-beaten-author"),
      fixture("t-quiet"),
      fixture("t-split"),
    ]);
    expect(block(told, "Passed every")["t-sat"]).toContain("measured");
    expect(block(told, "Passed every")["t-open"]).not.toContain("saturated");
    expect(block(told, "Passed every")["t-beaten-author"]).toContain("author 0.7");
    expect(JSON.stringify(told)).not.toContain("saturated");
    expect(told.reviews ?? "").not.toContain("Saturated held");
    expect(told.reviews).toContain("High-variance held (1): t-split.");
    expect(told.reviews).not.toContain("t-quiet");
    log.solved("g-2", "t-split", "h1", [0.799, 0.799], [6, 6]);
    log.solved("g-2", "t-split", "h2", [0.799, 0.799], [6, 6]);
    log.reported("g-2", ["h1", "h2"], ["t-split"], {
      objective: { direction: "higher", scale: "unit" },
      noise: { differences: [0] },
    });
    const afterSecond = taskHistory(log.events, [
      fixture("t-sat"),
      fixture("t-open"),
      fixture("t-beaten-author"),
      fixture("t-quiet"),
      fixture("t-split"),
    ]);
    expect(afterSecond.reviews ?? "").not.toContain("High-variance held");

    const concLog = logged();
    for (let i = 1; i <= 6; i += 1) {
      concLog.add(PROPOSED, {
        session: "x-2",
        version: `v-c-${String(i)}`,
        taskId: `c-${String(i)}`,
        task: { taskId: `c-${String(i)}`, family: "alpha", publicInput: {}, hidden: null },
      });
      concLog.add(TASK_ADMISSION, { version: `v-c-${String(i)}`, gate: 1, outcome: "passed" });
    }
    concLog.hold(["b-1", "b-2"], "beta");
    concLog.solved("g-2", "c-1", "h1", [true, true]);
    concLog.solved("g-2", "c-1", "h2", [true, true]);
    concLog.solved("g-2", "b-1", "h1", [true, true]);
    concLog.solved("g-2", "b-1", "h2", [true, true]);
    concLog.reported("g-2", ["h1", "h2"], ["c-1", "b-1"]);
    const concTasks = [
      ...Array.from({ length: 6 }, (_, idx) => ({ taskId: `c-${String(idx + 1)}`, family: "alpha" })),
      { taskId: "b-1", family: "beta" },
      { taskId: "b-2", family: "beta" },
    ];
    const concTold = taskHistory(concLog.events, concTasks);
    expect(concTold.reviews ?? "").not.toContain("First-compare saturation");
    expect(concTold.reviews).toContain("Family concentration: alpha 6/8 (2 families).");
    concLog.add("harness.promoted", { harness: "h2", from: "h1" });
    expect(taskHistory(concLog.events, concTasks).reviews ?? "").not.toContain("Family concentration");
    concLog.hold(["b-3"], "beta");
    const afterPromotion = [...concTasks, { taskId: "b-3", family: "beta" }];
    expect(taskHistory(concLog.events, afterPromotion).reviews ?? "").not.toContain("Family concentration");

    const roomLog = logged();
    roomLog.add(PROPOSED, {
      session: "x-2",
      version: "v-r-1",
      taskId: "r-1",
      task: { taskId: "r-1", family: "alpha", publicInput: {}, hidden: null },
    });
    roomLog.add(TASK_ADMISSION, { version: "v-r-1", gate: 1, outcome: "passed" });
    roomLog.add("task.feasible", { version: "v-r-1", objective: { measure: 0.7776, direction: "higher" } });
    roomLog.solved("g-2", "r-1", "h1", [0.7841, 0.7821]);
    roomLog.solved("g-2", "r-1", "h2", [0.7937, 0.7939]);
    roomLog.reported("g-2", ["h1", "h2"], ["r-1"], {
      objective: { quantity: "score", direction: "higher", scale: "unit" },
    });
    const roomTold = taskHistory(roomLog.events, [{ taskId: "r-1", family: "alpha" }]);
    expect(roomTold.latestComparison).toContain("headroom 0.001)");

    const promoLog = logged();
    promoLog.add(PROPOSED, {
      session: "x-1",
      version: "v-p-1",
      taskId: "p-1",
      task: { taskId: "p-1", family: "alpha", publicInput: {}, hidden: null },
    });
    promoLog.add(TASK_ADMISSION, { version: "v-p-1", gate: 1, outcome: "passed" });
    promoLog.add("task.feasible", { version: "v-p-1", objective: { measure: 0.7, direction: "higher" } });
    promoLog.add("comparison.started", {
      session: "g-1",
      old: "h1",
      fresh: "h2",
      starter: "h1",
      judge: { weights: { code: 1, judge: 1, tieBreak: true } },
    });
    promoLog.solved("g-1", "p-1", "h1", [0.4, 0.4]);
    promoLog.solved("g-1", "p-1", "h2", [0.7, 0.7]);
    promoLog.add("comparison.reported", {
      session: "g-1",
      reading: "step",
      old: "h1",
      fresh: "h2",
      starter: "h1",
      solves: 2,
      setting: settingId(condition("any", "any")),
      versions: ["v-p-1"],
      aside: [],
      scored: { differences: [300] },
      valid: { old: [0, 0, 1], fresh: [0, 0, 1], informative: { old: 1, fresh: 1 } },
      objective: { quantity: "score", direction: "higher", scale: "unit" },
    });
    promoLog.add("harness.promoted", { harness: "h2", from: "h1", rests: [{ comparison: "g-1" }] });
    const promoTold = taskHistory(promoLog.events, [{ taskId: "p-1", family: "alpha" }], { wakeAfter: 0 });
    for (const summary of [
      promoTold.latestComparison,
      promoTold.metrics.summary,
      promoTold.wake?.latestComparison,
    ]) {
      expect(summary).toContain("Ref code mean 0.7 (headroom 0)");
      expect(summary).not.toContain("Ref headroom:");
    }
    expect(promoTold.reviews).toBe(promoTold.health);
    expect(promoTold.groups.flatMap((group) => group.lines).join("\n")).not.toContain("saturated");
  });

  it("surfaces reference-harness flagged reasons to Examiner while hiding candidate-harness flags", () => {
    const log = logged();
    log.hold(["t-ref-flag", "t-cand-flag"]);
    log.add("comparison.started", { session: "g-1", starter: "h1", old: "h1", fresh: "h2" });
    const recordFlag = (task: string, harness: string, solve: string, reason: string) => {
      const cond = condition(`v-${task}`, harness);
      const id = hashJsonValue(cond);
      log.add("condition.recorded", { id, condition: requireJsonValue(cond) });
      log.add("solve.started", { solve, condition: id, comparison: "g-1" });
      log.add("solve.finished", { solve, ending: { outcome: "flagged", reason }, turns: 2 });
    };
    const missing = "Input CSV is missing required column".padEnd(161, ".");
    recordFlag("t-ref-flag", "h1", "s-ref", missing);
    recordFlag("t-cand-flag", "h2", "s-cand", "SECRET_CANDIDATE_FLAG_REASON");
    const told = taskHistory(log.events, [fixture("t-ref-flag"), fixture("t-cand-flag")]);
    expect(block(told, "Not yet compared")["t-ref-flag"]).toContain(
      `flagged by ref: ${missing.slice(0, 160)}`,
    );
    expect(block(told, "Not yet compared")["t-ref-flag"]).not.toContain(missing);
    expect(block(told, "Not yet compared")["t-cand-flag"]).not.toContain("flagged by ref");
    expect(JSON.stringify(told)).not.toContain("SECRET_CANDIDATE_FLAG_REASON");
    expect(told.metrics.tasks[0]).toMatchObject({
      taskId: "t-ref-flag",
      flaggedReason: missing.slice(0, 160),
    });
    expect(told.metrics.tasks[1]).not.toHaveProperty("flaggedReason");
  });

  it("reports factual reference validity and headroom without numeric targets, keeps full-pool wake health, and skips stale draft audits on wake", () => {
    const log = logged();
    log.add("referee.draft", { session: "d-1", pass: 1, verdict: "sound", summary: "ok", findings: [] });
    log.hold(["old-sat", "fresh-hard"]);
    log.add("task.feasible", {
      version: "v-old-sat",
      session: "x-1",
      objective: { measure: 1, direction: "higher" },
    });
    log.solved("c-1", "old-sat", "h1", [1, 1], [3, 4]);
    log.solved("c-1", "old-sat", "h2", [1, 1], [3, 4]);
    log.reported("c-1", ["h1", "h2"], ["old-sat"], { objective: { direction: "higher", scale: "unit" } });
    const cut = log.events.length;
    log.add("exam.started", { session: "x-2" });
    log.solved("c-2", "fresh-hard", "h1", [true, false], [10]);
    log.solved("c-2", "fresh-hard", "h2", [true, true], [8, 9]);
    log.reported("c-2", ["h1", "h2"], ["fresh-hard"]);
    const low = taskHistory(log.events, [fixture("old-sat"), fixture("fresh-hard")], { wakeAfter: cut });
    expect(low.wake?.reviews ?? "").not.toContain("Saturated held");
    expect(low.wake?.reviews ?? "").not.toContain("draft audit");
    const quiet = taskHistory(log.events, [fixture("old-sat")], { wakeAfter: log.events.length }).wake;
    expect(quiet?.reviews).toBe(quiet?.health);
    if (low.wake === undefined) throw new Error("expected wake view");
    expect(wakeMessage(low.wake, { wallSeconds: 600, turns: 10, puts: 5 })).not.toContain(">80%");

    const hi = logged();
    hi.hold(["easy-1"]);
    hi.hold(["easy-2"], "contrast");
    for (const task of ["easy-1", "easy-2"]) {
      hi.solved("c-1", task, "h1", [true, true], [3, 4]);
      hi.solved("c-1", task, "h2", [true, true], [3, 4]);
    }
    hi.reported("c-1", ["h1", "h2"], ["easy-1", "easy-2"]);
    const highView = taskHistory(hi.events, [fixture("easy-1"), { taskId: "easy-2", family: "contrast" }]);
    expect(highView.latestComparison).toContain("Ref validity: 4/4 (100%; 2/2 all-pass).");
    const next = wakeMessage(highView, { wallSeconds: 600, turns: 10, puts: 5 });
    expect(next).toContain("Named families seen once in this draw: 2/2");
    expect(next).toContain(FULL_CREDIT);
    expect(next).not.toContain(">80%");
    const asks = (refused: string[]) =>
      wakeMessage({ ...highView, latestComparison: null, refused }, { wallSeconds: 600, turns: 10, puts: 5 });
    expect([asks(["No room: x-1"]), asks([])].map((said) => said.includes(FULL_CREDIT))).toEqual([
      true,
      false,
    ]);
  });
});

describe("Examiner review projection (reviewsOf & reviews.json)", () => {
  afterAll(sweep);
  const [CANARY_ANSWER, CANARY_FIND, CANARY_REPLACE] = [
    "canary-answer-patch-91f8",
    "canary-find-text-4b2c",
    "canary-replace-text-7d1e",
  ];
  const [HARNESS_OLD, HARNESS_FRESH] = ["h-ref-canary-1111", "h-cand-canary-2222"];
  const LONG_SUMMARY = "Vacuous pass found on t-1. ".padEnd(601, "x");
  const solveFor = (
    log: ReturnType<typeof logged>,
    id: string,
    taskId: string,
    harness: string,
    opts: { readonly comparison?: string; readonly pass?: boolean } = {},
  ) => {
    const { comparison = "c-1", pass = true } = opts;
    const cond = condition(`v-${taskId}`, harness);
    const cid = hashJsonValue(cond);
    log.add("condition.recorded", { id: cid, condition: requireJsonValue(cond) });
    log.add("solve.started", { solve: id, condition: cid, comparison });
    log.add("verdict", {
      solve: id,
      task: taskId,
      kind: pass ? "pass" : "fail",
      answer: { answer: CANARY_ANSWER },
    });
    log.add("solve.finished", { solve: id, ending: pass ? PASS : REJECTED, turns: 4 });
  };

  it("projects findings and drafts newest-first while hiding votes, unfinished comparisons and stripped internals", () => {
    const log = logged();
    log.hold(["t-1", "t-2"]);
    log.add("comparison.started", { session: "c-1", starter: HARNESS_OLD });
    solveFor(log, "s-old-1", "t-1", HARNESS_OLD);
    solveFor(log, "s-fresh-1", "t-1", HARNESS_FRESH);
    solveFor(log, "s-old-2", "t-1", HARNESS_OLD);
    solveFor(log, "s-fail-1", "t-2", HARNESS_OLD, { pass: false });
    solveFor(log, "s-fail-2", "t-2", HARNESS_FRESH, { pass: false });
    solveFor(log, "s-fail-3", "t-2", HARNESS_OLD, { pass: false });
    solveFor(log, "s-orphan-reuse", "t-2", HARNESS_FRESH, { pass: false });
    solveFor(log, "s-open-1", "t-1", HARNESS_OLD, { comparison: "c-open" });
    solveFor(log, "s-open-2", "t-1", HARNESS_FRESH, { comparison: "c-open" });

    log.add("referee.pair", {
      comparison: "c-1",
      task: "t-1",
      solve: "s-old-1",
      old: "s-old-2",
      reader: "judge-secret-aa",
      readers: ["judge-secret-aa:clarity:ab", "judge-secret-aa:clarity:ba"],
      judge: 0,
      holistic: 1,
      criteria: { clarity: 0, depth: -0.123456, breadth: 0.5, holistic: 1 },
      disagreed: ["clarity"],
      extracts: { files: 3, empty: 1, truncated: 2 },
    });
    log.add("referee.finding", {
      solve: "s-open-1",
      task: "t-1",
      ruling: "check-defect",
      check: "check-hidden-unfinished",
      reason: "unfinished comparison secret",
    });
    log.add("referee.finding", {
      solve: "s-fail-1",
      task: "t-2",
      ruling: "check-defect",
      check: "check-units",
      reason: "Check rejects valid ISO unit notation allowed by R2.",
      probeRows: [
        {
          id: 1,
          original: { kind: "fail", blocking: ["check-units"] },
          changed: { kind: "pass" },
          moved: ["check-units"],
          changes: [
            { path: "$.answer", value: CANARY_ANSWER, edit: { find: CANARY_FIND, replace: CANARY_REPLACE } },
          ],
        },
      ],
    });
    log.add("referee.finding", {
      solve: "s-fail-2",
      task: "t-2",
      ruling: "check-defect",
      check: "check-units",
      reusedFrom: "s-fail-1",
      reason: "reused check-defect on check-units from earlier solve s-fail-1 in comparison c-1",
    });
    log.add("referee.finding", {
      solve: "s-fail-3",
      task: "t-2",
      ruling: "check-defect",
      check: "check-units",
      reusedFrom: "s-fail-1",
    });
    log.add("referee.finding", {
      solve: "s-orphan-reuse",
      task: "t-2",
      ruling: "solver-fail",
      check: "check-unseen-primary",
      reusedFrom: "s-missing-primary",
      reason: "reused earned from unseen primary",
    });
    log.add("referee.draft", {
      session: "d-1",
      pass: 1,
      verdict: "defects",
      summary: LONG_SUMMARY,
      findings: [
        {
          kind: "vacuous-pass",
          task: "t-1",
          check: "check-units",
          probe: 1,
          reason: "Corrupted unit string still passed.",
        },
      ],
      probeRows: [
        {
          id: 1,
          original: { kind: "pass" },
          changed: { kind: "pass" },
          moved: [],
          changes: [{ path: "$.answer", value: CANARY_ANSWER }],
        },
      ],
    });
    log.add("referee.draft", {
      session: "d-1",
      pass: 2,
      verdict: "skipped",
      summary: "draft audit skipped: provider timeout",
      findings: [],
      probeRows: [],
    });
    log.add("comparison.reported", {
      session: "c-1",
      reading: "no-step",
      old: HARNESS_OLD,
      fresh: HARNESS_FRESH,
      starter: HARNESS_OLD,
      solves: 2,
      setting: settingId(condition("any", "any")),
      versions: ["v-t-1", "v-t-2"],
      aside: [],
      scored: { differences: [0, 0] },
      noise: null,
      settled: { labels: { "s-fail-1": "solver-fail" } },
    });

    const reviews = reviewsOf(log.events);
    const all = reviews.map(({ text }) => text).join("\n\n");
    log.add("referee.finding", {
      solve: "s-fail-1",
      task: "t-2",
      ruling: "solver-fail",
      reusedFrom: "s-fail-2",
    });
    expect(reviewsOf(log.events)).toEqual(reviews);
    expect(reviews).toHaveLength(3);
    expect(all).not.toMatch(/\[pair\]|check-unseen-primary|evidence=reused/u);
    for (const line of [
      "ruling=check-defect | standing=solver-fail | check=check-units | evidence=replayed (+1 reused)",
      "probe #1: fail->pass moved=[check-units]",
      "[draft] d-1 pass=1 | verdict=defects | probes=1",
      "[draft] d-1 pass=2 | verdict=skipped",
      "summary: draft audit skipped",
    ]) {
      expect([line, all.includes(line)]).toEqual([line, true]);
    }
    expect(all.indexOf("[draft] d-1 pass=2")).toBeLessThan(all.indexOf("[draft] d-1 pass=1"));
    const primary = reviews.find(({ source }) => source === "finding");
    expect(primary?.outcomes.toSorted()).toEqual(["originally-check-defect", "replayed", "solver-fail"]);
    expect(primary?.text).toContain("Check rejects valid ISO unit notation allowed by R2.");
    expect(primary?.text).toContain("c-1");
    const [skipped, audited] = reviews.filter(({ source }) => source === "draft");
    expect(skipped?.text).not.toContain("probes=");
    const vacuous = audited?.text
      .split("\n")
      .find((line) => line.includes("Corrupted unit string still passed."));
    expect(vacuous).toContain("probe #1");
    expect(audited?.text).toContain(LONG_SUMMARY);
    for (const forbidden of [
      CANARY_ANSWER,
      CANARY_FIND,
      CANARY_REPLACE,
      HARNESS_OLD,
      HARNESS_FRESH,
      "s-fresh-1",
      "s-old-1",
      "s-fail-1",
      "judge-secret",
      "c-open",
      "check-hidden-unfinished",
      "unfinished comparison secret",
      "provider timeout",
      ":ab",
      ":ba",
    ]) {
      expect([forbidden, all.includes(forbidden)]).toEqual([forbidden, false]);
    }
    log.add("referee.finding", {
      solve: "s-orphan-without-start",
      task: "t-2",
      ruling: "check-defect",
      check: "check-orphan",
      reason: "orphan truncated finding",
    });
    expect(
      reviewsOf(log.events)
        .map(({ text }) => text)
        .join("\n"),
    ).not.toContain("check-orphan");
  });

  it("shows the rulings on the harness that each candidate met, and none on a candidate", () => {
    const log = logged();
    log.hold(["t-1"]);
    log.add("comparison.started", { session: "c-1", starter: HARNESS_OLD });
    for (const [comparison, met, candidate] of [
      ["c-1", HARNESS_OLD, HARNESS_FRESH],
      ["c-2", HARNESS_FRESH, "h-next"],
    ] as const) {
      for (const harness of [met, candidate]) {
        const solve = `${comparison}-${harness}`;
        solveFor(log, solve, "t-1", harness, { comparison, pass: false });
        log.add("referee.finding", { solve, task: "t-1", ruling: "solver-fail", reason: `on ${solve}.` });
      }
      log.reported(comparison, [met, candidate], ["t-1"]);
    }
    const told = reviewsOf(log.events).map(({ text }) => /on (c-\d-[\w-]+)\./u.exec(text)?.[1]);
    expect(told).toEqual([`c-2-${HARNESS_FRESH}`, `c-1-${HARNESS_OLD}`]);
  });

  it("shows a ruling on practice under the reference of that moment, before and after a promotion", () => {
    const log = logged();
    log.hold(["t-1"]);
    log.add("build.started", { session: "b-1", reference: HARNESS_OLD });
    const practise = (id: string, harness: string) => {
      const cond = condition("v-t-1", harness);
      const cid = hashJsonValue(cond);
      log.add("condition.recorded", { id: cid, condition: requireJsonValue(cond) });
      log.add("solve.started", { solve: id, condition: cid });
      log.add("solve.finished", { solve: id, ending: REJECTED, turns: 4 });
      log.add("referee.finding", { solve: id, task: "t-1", ruling: "check-defect", reason: `on ${id}.` });
    };
    practise("p-first", HARNESS_OLD);
    practise("p-candidate", HARNESS_FRESH);
    log.add("comparison.started", { session: "c-1", starter: HARNESS_OLD });
    log.reported("c-1", [HARNESS_OLD, HARNESS_FRESH], ["t-1"]);
    log.add("harness.promoted", { harness: HARNESS_FRESH, from: HARNESS_OLD });
    practise("p-promoted", HARNESS_FRESH);
    const told = reviewsOf(log.events).map(({ text }) => /on (p-\w+)\./u.exec(text)?.[1]);
    expect(told).toEqual(["p-promoted", "p-first"]);
  });

  it("is byte-identical under stripped-identifier/payload/sign perturbations, summarizes review telemetry, and writes reviews.json", async () => {
    const build = (v: {
      sf: string;
      so: string;
      hf: string;
      ho: string;
      reader: string;
      patch: string;
      flip: boolean;
    }) => {
      const log = logged();
      log.hold(["t-1"]);
      log.add("comparison.started", { session: "c-1", starter: v.ho });
      solveFor(log, v.so, "t-1", v.ho);
      solveFor(log, v.sf, "t-1", v.hf);
      const sign = v.flip ? -1 : 1;
      log.add("referee.pair", {
        comparison: "c-1",
        task: "t-1",
        solve: v.sf,
        old: v.so,
        reader: v.reader,
        readers: [`${v.reader}:depth:ab`, `${v.reader}:depth:ba`],
        judge: sign,
        holistic: sign,
        criteria: { depth: sign, holistic: sign },
        disagreed: [],
      });
      log.add("referee.finding", {
        solve: v.so,
        task: "t-1",
        ruling: "solver-fail",
        rule: "R1",
        field: "$.answer",
        reason: "Violates R1.",
        probeRows: [
          {
            id: 1,
            original: { kind: "fail" },
            changed: { kind: "pass" },
            moved: ["check-product"],
            changes: [{ path: "$.answer", value: v.patch }],
          },
        ],
      });
      log.reported("c-1", [v.ho, v.hf], ["t-1"]);
      return JSON.stringify(reviewsOf(log.events));
    };
    const base = build({
      sf: "s-a",
      so: "s-b",
      hf: "h-fresh-1",
      ho: "h-old-1",
      reader: "judge-1",
      patch: "one",
      flip: false,
    });
    expect(
      build({
        sf: "s-xyz",
        so: "s-uvw",
        hf: "h-9",
        ho: "h-8",
        reader: "judge-other",
        patch: "two",
        flip: true,
      }),
    ).toBe(base);

    const log = logged();
    log.hold(["t-1", "t-skip", "prac"]);
    log.add("comparison.started", { session: "c-1", starter: HARNESS_OLD });
    log.add(TASK_STATE, { version: "v-prac", state: "released" });
    for (const id of ["t-1", "t-skip", "prac"]) {
      solveFor(log, `so-${id}`, id, HARNESS_OLD, { pass: id !== "t-1" });
      solveFor(log, `sf-${id}`, id, HARNESS_FRESH);
    }
    log.add("referee.draft", {
      session: "d-1",
      pass: 1,
      verdict: "sound",
      summary: "ok",
      findings: [],
      probeRows: [],
    });
    log.add("referee.finding", {
      solve: "so-t-1",
      task: "t-1",
      ruling: "check-defect",
      check: "check-units",
      reason: "Off by one.",
    });
    log.add("referee.pair", {
      comparison: "c-1",
      task: "t-skip",
      solve: "sf-t-skip",
      old: "so-t-skip",
      judge: 0,
      holistic: 0,
      criteria: { holistic: 0 },
      disagreed: [],
      swap: "skipped",
    });
    log.add("referee.pair", {
      comparison: "c-1",
      task: "prac",
      solve: "sf-prac",
      old: "so-prac",
      judge: 0.5,
      holistic: -1,
      criteria: { clarity: 1, holistic: -1 },
      disagreed: ["clarity"],
    });
    log.add("comparison.reported", {
      session: "c-1",
      reading: "check-defects",
      old: HARNESS_OLD,
      fresh: HARNESS_FRESH,
      starter: HARNESS_OLD,
      solves: 2,
      setting: settingId(condition("any", "any")),
      versions: ["v-t-1", "v-t-skip"],
      aside: ["v-t-1"],
      scored: { differences: [] },
      noise: null,
    });
    const revOut = reviewsOf(log.events);
    expect(revOut.map(({ text }) => text).join("\n")).not.toContain("holistic: tie, swap-skipped");
    const told = taskHistory(log.events, ["t-1", "t-skip", "prac"].map(fixture));
    expect(told.latestComparison).toBe("Latest comparison (c-1) scored 0 tasks. Stopped on check defects.");
    expect(told.reviews).toStartWith(
      `reviews.json (newest first): 1 finding (1 check-defect), 1 draft audit.\n${told.health}\nPractised families: fixture. Tasks in the pool that return to one: 0/0.`,
    );
    const empty = taskHistory([], []);
    expect(empty.reviews).toBe(empty.health);

    const s = seat("write", [finish, finish]);
    append(s.log, "referee.draft", {
      session: "d-1",
      pass: 1,
      verdict: "sound",
      summary: "All code and judge probes checked out.",
      findings: [],
      probeRows: [],
    });
    const home = mkdtempSync(join(tmpdir(), "ana-exam-reviews-home-"));
    try {
      const mode = writing(s.request, undefined, { home });
      expect(mode.tools.map(({ name }) => name)).not.toContain("read_reviews");
      expect(readFileSync(join(home, "reviews.json"), "utf8")).toContain(
        "All code and judge probes checked out.",
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("reports reference code headroom without exposing cross-arm judge eligibility", () => {
    const unitObjective = { quantity: "score", direction: "higher", scale: "unit" };
    const tieBreakJudge = { code: 1, judge: 1, step: 0.05, tieBreak: true };
    const setting = settingId(condition("any", "any"));
    const addMixed = (
      ids: readonly string[],
      scores: readonly (readonly [readonly (boolean | number)[], readonly (boolean | number)[]])[],
      opts: { reading?: string; differences?: readonly number[]; promoted?: boolean } = {},
    ) => {
      const log = logged();
      log.hold(ids);
      log.add("comparison.started", {
        session: "g-1",
        old: "h1",
        fresh: "h2",
        starter: "h1",
        judge: { weights: tieBreakJudge },
      });
      for (const [at, id] of ids.entries()) {
        const [oldScores, freshScores] = scores[at] ?? [[], []];
        log.add("task.feasible", { version: `v-${id}`, objective: { measure: 1, direction: "higher" } });
        log.solved("g-1", id, "h1", oldScores);
        log.solved("g-1", id, "h2", freshScores);
      }
      log.add("comparison.reported", {
        session: "g-1",
        reading: opts.reading ?? "no-step",
        old: "h1",
        fresh: "h2",
        starter: "h1",
        solves: 2,
        setting,
        versions: ids.map((id) => `v-${id}`),
        aside: [],
        scored: { differences: [...(opts.differences ?? ids.map(() => 0))] },
        valid: {
          old: [0, 0, ids.length],
          fresh: [0, 0, ids.length],
          informative: { old: ids.length, fresh: ids.length },
        },
        objective: unitObjective,
      });
      if (opts.promoted === true) {
        log.add("harness.promoted", { harness: "h2", from: "h1", rests: [{ comparison: "g-1" }] });
      }
      return taskHistory(log.events, ids.map(fixture));
    };

    const allSat = addMixed(
      ["m-1", "m-2"],
      [
        [
          [1, 1],
          [1, 1],
        ],
        [
          [1, 1],
          [1, 1],
        ],
      ],
    );
    expect(allSat.latestComparison).toContain("Ref code headroom: 0/2.");
    expect(allSat.latestComparison).not.toContain("Ref headroom:");

    const postPromoCodeGap = addMixed(
      ["m-gap"],
      [
        [
          [0.7, 0.7],
          [1, 1],
        ],
      ],
      { reading: "step", differences: [300], promoted: true },
    );
    expect(postPromoCodeGap.latestComparison).toContain("Ref code headroom: 0/1.");
    expect(postPromoCodeGap.latestComparison).not.toContain("Ref headroom:");

    const partial = addMixed(
      ["m-open", "m-sat"],
      [
        [
          [0.8, 0.8],
          [0.8, 0.8],
        ],
        [
          [1, 1],
          [1, 1],
        ],
      ],
    );
    expect(partial.latestComparison).toContain("Ref code headroom: 1/2.");

    const allInvalid = addMixed(
      ["m-fail"],
      [
        [
          [false, false],
          [false, false],
        ],
      ],
    );
    expect(allInvalid.latestComparison).not.toContain("Judge eligible:");
    expect(allInvalid.latestComparison).not.toContain("Ref code headroom:");
    expect(allInvalid.latestComparison).not.toContain("Ref headroom:");

    const mixedBoundaries = addMixed(
      ["m-tol", "m-sub", "m-val", "m-inv"],
      [
        [
          [0.99, 0.99],
          [0.99, 0.99],
        ],
        [
          [0.991, 0.991],
          [0.991, 0.991],
        ],
        [
          [0.8, false],
          [0.8, 0.8],
        ],
        [
          [false, false],
          [false, false],
        ],
      ],
    );
    expect(mixedBoundaries.latestComparison).toContain("Ref code headroom: 2/3.");

    const emptyScored = addMixed([], []);
    expect(emptyScored.latestComparison).not.toContain("headroom:");
    expect(emptyScored.latestComparison).not.toContain("Judge eligible:");

    const pureLog = logged();
    pureLog.hold(["c-1"]);
    pureLog.add("task.feasible", { version: "v-c-1", objective: { measure: 1, direction: "higher" } });
    pureLog.solved("g-1", "c-1", "h1", [1, 1]);
    pureLog.solved("g-1", "c-1", "h2", [1, 1]);
    pureLog.add("comparison.reported", {
      session: "g-1",
      reading: "no-step",
      old: "h1",
      fresh: "h2",
      starter: "h1",
      solves: 2,
      setting,
      versions: ["v-c-1"],
      aside: [],
      scored: { differences: [0] },
      valid: { old: [0, 0, 1], fresh: [0, 0, 1], informative: { old: 0, fresh: 0 } },
      objective: unitObjective,
    });
    const pureTold = taskHistory(pureLog.events, [fixture("c-1")]);
    expect(pureTold.latestComparison).not.toContain("Ref headroom:");
    expect(pureTold.latestComparison).not.toContain("judge eligible");

    const pureJudgeLog = logged();
    pureJudgeLog.hold(["j-1"]);
    pureJudgeLog.add("comparison.started", {
      session: "g-1",
      old: "h1",
      fresh: "h2",
      starter: "h1",
      judge: { weights: { code: 0, judge: 1, step: 1 } },
    });
    pureJudgeLog.solved("g-1", "j-1", "h1", [true, true]);
    pureJudgeLog.solved("g-1", "j-1", "h2", [true, true]);
    pureJudgeLog.add("comparison.reported", {
      session: "g-1",
      reading: "no-step",
      old: "h1",
      fresh: "h2",
      starter: "h1",
      solves: 2,
      setting,
      versions: ["v-j-1"],
      aside: [],
      scored: { differences: [0] },
      valid: { old: [0, 0, 1], fresh: [0, 0, 1], informative: { old: 1, fresh: 1 } },
    });
    const pureJudgeTold = taskHistory(pureJudgeLog.events, [fixture("j-1")]);
    expect(pureJudgeTold.latestComparison).not.toContain("Ref headroom:");
    expect(pureJudgeTold.latestComparison).not.toContain("judge eligible");
  });

  it("words every mark of a practice answer, and closes only the kinds of work whose practice was marked", () => {
    const log = logged();
    log.add("campaign.opened", { starter: "h1", freshIncumbent: true });
    log.hold(["p-1", "p-2"], "Bed plan");
    log.hold(["t-1"], "Route plan");
    const point = (text: string, weight: number) => ({ point: text, shown: "memo", source: "files", weight });
    const hidden = {
      points: [point("States the cost.", 1), point("Orders 40.", 2), point("Names the risk.", 1)],
    };
    const items = [
      { id: "plan", weight: 1, kind: "code" as const },
      { id: "reasons", weight: 1, kind: "judge" as const, criterion: "Reads the reasons." },
    ];
    const objective = { quantity: "quality", direction: "higher" as const, scale: "unit" as const, items };
    log.solved("g-1", "t-1", "h1", [0.5]);
    log.solved(undefined, "p-1", "h1", [0.6]);
    const marks = [
      { point: 1, met: true, place: "Page 1." },
      { point: 2, met: false, place: "It orders 25." },
      { point: 3, met: true, place: "Page 2." },
    ];
    expect(markedLines(log.events, objective, { hidden }, "t-2")).toEqual([]);
    log.add("referee.marks", { solve: "t-1", comparison: "g-1", share: 0.5, marks });
    log.add("referee.marks", { solve: "t-2", comparison: "b-1", share: 0.5, marks });
    expect(shownFamiliesOf(log.events)).toEqual(new Set());
    expect(poolOf(log.events).frontier).toContain("v-p-2");
    const before = log.events.length - 1;
    log.add("referee.marks", { solve: "t-2", comparison: "b-1", share: 0.5, marks, shown: true });
    expect(shownFamiliesOf(log.events)).toEqual(new Set(["bed plan"]));
    expect(shownFamiliesOf(log.events, before)).toEqual(new Set());
    expect(poolOf(log.events).frontier).not.toContain("v-p-2");
    const said = markedLines(log.events, objective, { hidden }, "t-2");
    expect(said[0]).toContain("Marked as in a comparison: 0.55 of 1");
    expect(said.slice(1)).toEqual([
      "- met, weight 1: States the cost. Marker: Page 1.",
      "- MISSED, weight 2: Orders 40. Marker: It orders 25.",
      "- met, weight 1: Names the risk. Marker: Page 2.",
    ]);
    log.add("task.state", { versions: ["v-p-1", "v-p-2", "v-t-1"], state: "released" });
    const { reviews } = taskHistory(log.events, []);
    expect(reviews).toContain("Practised families: route plan.");
    expect(reviews).toMatch(/refuses another task of them: bed plan\./u);
  });

  it("tells a woken Examiner which of its tasks went back for want of room, and no older refusal", () => {
    const log = logged();
    log.add("campaign.opened", { starter: "h1", freshIncumbent: true });
    log.refuse("t-0", "its answer fails");
    const cut = log.events.length;
    log.hold(["t-1", "t-2"]);
    const reason = "the plain agent scored 0.95 on it";
    log.add(TASK_ADMISSION, { version: "v-t-1", gate: ROOM_GATE, outcome: "refused", reason });
    const { wake } = taskHistory(log.events, ["t-1", "t-2"].map(fixture), { wakeAfter: cut });
    const said = wake === undefined ? "" : wakeMessage(wake, { wallSeconds: 600, turns: 10, puts: 5 });
    expect(said).toContain(`${reason}: t-1 (fixture)`);
    expect(said).not.toMatch(/t-0|t-2 \(/u);
  });

  it("asks for fresh tasks before a candidate is frozen as after it, and counts no compared task", () => {
    const log = logged();
    log.add("campaign.opened", { starter: "h1", freshIncumbent: true });
    log.add("campaign.setting", { target: 12, solves: 2 });
    const tasks = ["t-1", "t-2", "t-3"].map(fixture);
    const wake = () => wakeMessage(taskHistory(log.events, tasks), { wallSeconds: 600, turns: 10, puts: 5 });
    log.add("campaign.move", { move: "examine", code: "tasks" });
    expect(wake()).toContain("0 of 12 new tasks ready. Write fresh tasks for the next comparison");
    log.hold(["t-1", "t-2"]);
    log.hold(["t-3"], "released");
    expect(wake()).toContain("3 of 12 new tasks ready");
    log.add("comparison.started", { session: "g-1", tasks: ["v-t-1"] });
    log.solved("g-1", "t-1", "h1", [true, true]);
    log.solved("g-1", "t-1", "h2", [true, true]);
    log.add("comparison.reported", {
      session: "g-1",
      reading: "no-step",
      old: "h1",
      fresh: "h2",
      starter: "h1",
      solves: 2,
      setting: settingId(condition("any", "any")),
      versions: ["v-t-1"],
      aside: [],
      scored: { differences: [0] },
      valid: { old: [0, 0, 1], fresh: [0, 0, 1], informative: { old: 1, fresh: 1 } },
    });
    expect(wake()).toContain("2 of 12 new tasks ready. Write fresh tasks");
    for (const comparison of ["g-2", "g-3"]) {
      log.add("comparison.started", { session: comparison, tasks: ["v-t-2", "v-t-3"] });
      for (const task of ["t-2", "t-3"]) {
        log.solved(comparison, task, "h1", [true, true]);
        log.solved(comparison, task, "h2", [true, true]);
      }
      log.reported(comparison, ["h1", "h2"], ["t-2", "t-3"]);
    }
    log.add(TASK_STATE, { version: "v-t-3", state: "released" });

    log.add("build.checkpoint", { session: "b-1", harness: "h3", incumbent: "h1" });
    const drawing = wake();
    expect(drawing).toContain("0 of 12 new tasks ready");
    expect(drawing).toContain("2 held, 0 without a recorded outcome, 1 in practice.");
    expect(drawing).toContain("Write fresh tasks for the next comparison");
    for (let count = 1; count <= 13; count++) {
      log.hold([`fresh-${String(count)}`]);
      const history = taskHistory(log.events, tasks);
      const message = wakeMessage(history, { wallSeconds: 600, turns: 10, puts: 5 });
      for (const text of [history.health, message]) {
        expect(text).toContain(`${String(count)} of 12 new tasks ready`);
        expect(text.includes("Write fresh tasks")).toBe(count < 12);
        expect(text.includes("finish")).toBe(count >= 12);
      }
    }
    for (const version of ["v-fresh-1", "v-fresh-2"]) log.add(TASK_STATE, { version, state: "refused" });
    expect(wake()).toContain("11 of 12 new tasks ready. Write fresh tasks");
    expect(wake()).toContain("13 held, 11 without a recorded outcome, 1 in practice.");
  });
});
