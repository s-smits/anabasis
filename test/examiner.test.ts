import { proposalsOf, solvesIn, writtenTasks } from "../src/kernel/solves.ts";
import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  type FauxResponseStep,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import { draftOf } from "../src/campaign/opening.ts";
import { taskHistory } from "../src/examiner/record.ts";
import { CLIMB, SOUND_ROOM } from "../src/examiner/difficulty.ts";
import { type Ask, examine } from "../src/examiner/session.ts";
import { inExaminerSandbox } from "../src/examiner/shell.ts";
import { EXAMINER_HOMES, examinerDirs } from "../src/sandbox/policy.ts";
import { writing } from "../src/examiner/write.ts";
import { DELIVERABLES } from "../src/kernel/answer-files.ts";
import { append, read } from "../src/kernel/log.ts";
import { billedAll } from "../src/kernel/meter.ts";
import { poolOf } from "../src/kernel/reports.ts";
import { taskSets } from "../src/kernel/task.ts";
import type { Verifier } from "../src/kernel/verify.ts";
import { hashJsonValue, requireJsonValue, sha256OfFile } from "../src/meta/digest.ts";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { parseJsonAs } from "../src/meta/json-runtime.ts";
import {
  asArray,
  asRecord,
  isNumber,
  isString,
  type JsonObject,
  type JsonValue,
  textOf,
} from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { dirname, join } from "../src/meta/path.ts";
import {
  AIM,
  bash,
  call,
  condition,
  EXAMPLE,
  failed,
  finish,
  HANDED,
  handed,
  instance,
  invoke,
  KIND,
  MODES,
  NOTE,
  posed,
  propose,
  PUT,
  REPO,
  seat,
  SOUND,
  sweep,
  toolOf,
  WALL,
  withFirstTurnCompaction,
} from "./helpers/examiner-seat.ts";
import { conditionOf } from "./helpers/logged-round.ts";
import { scriptedModel } from "./helpers/fixture-pack.ts";
import { present } from "./helpers/matchers.ts";
import { lay } from "./helpers/lay.ts";

const CALLED = "exam.call";
const TASK_ADMISSION = "task.gate";
const PROPOSED = "task.proposed";
const TASK_STATE = "task.state";
const EXAM_FINISHED = "exam.finished";
const PROPOSE = "update_taskset";
const SOLVER = "solver-canary-7f3a";
const GOOD = { files: [HANDED] };
const WHOLE = "planted!".repeat(8);
const ENTERS = {
  draft:
    "A draft enters the exam through draft_exam, and .toolchain/ in your home is frozen beside it for declared verifier tools; nothing else in your home enters the exam",
  write: "Nothing in your home enters the exam: a task enters it through update_taskset alone",
} as const;
const verify: Verifier = async (_task, _answer, _signal, files) =>
  files?.some(({ text }) => text === "42" || text === WHOLE) === true
    ? { kind: "pass" }
    : { kind: "fail", blocking: ["check-product"] };
const DEFAULT_HIDDEN: JsonValue = { seed: 1 };
const proving = (base: number, given = "42", hidden: JsonValue = DEFAULT_HIDDEN) => ({
  ...instance(base),
  hidden,
  ...handed(given),
});

setDefaultTimeout(120_000);
afterAll(sweep);

function billing(models: ReturnType<ReturnType<typeof seat>["request"]["models"]>, cost: number) {
  // SAFETY: the inherited instance supplies every method; streamSimple alone is replaced.
  const metered = Object.create(models) as typeof models;
  metered.streamSimple = (...asked: Parameters<typeof models.streamSimple>) => {
    const streamed = createAssistantMessageEventStream();
    (async () => {
      for await (const event of models.streamSimple(...asked)) {
        if (event.type !== "done") {
          streamed.push(event);
          continue;
        }
        const output = Math.ceil((cost * 1_000_000) / asked[0].cost.output);
        const { usage } = event.message;
        streamed.push({
          ...event,
          message: {
            ...event.message,
            usage: { ...usage, output, totalTokens: usage.totalTokens - usage.output + output },
          },
        });
      }
    })().catch(() => undefined);
    return streamed;
  };
  return metered;
}

describe("a session of any mode", () => {
  it("records and bills its first turn before its draft reader or its checks of an answer run", async () => {
    for (const mode of MODES) {
      const put = mode === "draft" ? PUT.draft : call(PROPOSE, { add: [proving(7)] });
      const s = seat(mode, [put, finish, finish]);
      const observed: JsonObject[] = [];
      const record = () => {
        if (observed.length > 0) return;
        observed.push({
          turn: s.of(`${KIND[mode]}.turn`).at(-1)?.turn ?? null,
          billed: billedAll(read(s.log)),
        });
      };
      const request =
        s.request.mode === "draft"
          ? {
              ...s.request,
              reading: async () => {
                record();
                return { faults: [], notes: [] };
              },
            }
          : {
              ...s.request,
              verify: async (...given: Parameters<Verifier>) => {
                record();
                return await verify(...given);
              },
            };
      await examine(request);
      expect(observed).toHaveLength(1);
      expect(observed[0]?.turn).toBe(1);
      expect(observed[0]?.billed).toBeGreaterThan(0);
    }
  });

  it("ends at finish, or at its turns, its deadline, a kill, a failed turn or a spent budget, and its result and last event say which", async () => {
    for (const mode of MODES) {
      const environment_notes = ["No compiler."];
      const finished = seat(mode, [call("finish", { note: NOTE, environment_notes }), finish]);
      const before = billedAll(read(finished.log));
      expect(await examine(finished.request)).toEqual({ ended: "finished", puts: 0, held: [], refused: [] });
      expect(finished.of(`${KIND[mode]}.started`)).toMatchObject([
        { session: finished.request.id, effort: "medium", limits: { wallSeconds: 600, turns: 12 } },
      ]);
      expect(finished.of(`${KIND[mode]}.finished`)).toMatchObject([
        {
          session: finished.request.id,
          ended: "finished",
          note: NOTE,
          environmentNotes: environment_notes,
          crash: null,
        },
      ]);
      expect(billedAll(read(finished.log))).toBeGreaterThan(before);
      expect(finished.sent[0]).not.toContain('{"name":"bash"');
      expect(finished.sent[0]).not.toContain("Nothing in your home enters the exam");

      const turned = seat(mode, [PUT[mode], finish]);
      const { limits } = turned.request;
      const faulted = {
        ...turned.request,
        reading: async () => ({ faults: ["a fault"], notes: [] }),
        limits: { ...limits, turns: 1 },
      };
      expect(await examine(faulted)).toMatchObject({ ended: "turns", puts: 1 });
      expect(turned.of(`${KIND[mode]}.finished`)).toMatchObject([{ ended: "turns", turns: 1, crash: null }]);

      const slow: FauxResponseStep = () =>
        new Promise((resolve) => {
          const timer = setTimeout(() => resolve(finish), 5000);
          timer.unref();
        });
      const walled = seat(mode, [slow, finish]);
      expect(await examine({ ...walled.request, limits: { ...limits, wallSeconds: 0.2 } })).toMatchObject({
        ended: "wall",
      });
      expect(walled.of(`${KIND[mode]}.finished`)).toMatchObject([{ ended: "wall", crash: null }]);

      const kill = new AbortController();
      const killed = seat(mode, [
        () => {
          kill.abort();
          return fauxAssistantMessage("Thinking.");
        },
        finish,
      ]);
      expect(await examine({ ...killed.request, kill: kill.signal })).toMatchObject({ ended: "killed" });

      const limit = "You've hit your session limit";
      const crashed = seat(mode, [failed(limit)]);
      expect(await examine(crashed.request)).toMatchObject({ ended: "crashed", puts: 0 });
      expect(crashed.of(`${KIND[mode]}.finished`)).toMatchObject([
        { ended: "crashed", crash: limit, note: null },
      ]);

      const worked = mode === "draft" ? [] : [PUT[mode]];
      const limited = seat(mode, [
        ...worked,
        failed(`${limit} (limit reached|${String(Math.floor(Date.now() / 1000) + 60)})`),
        finish,
        finish,
      ]);
      const slept: number[] = [];
      const sleep = async (ms: number) => {
        slept.push(ms);
      };
      await examine({ ...limited.request, sleep });
      expect(limited.of(`${KIND[mode]}.finished`)).toMatchObject([{ crash: null }]);
      expect(slept).toHaveLength(1);
      expect(limited.of("campaign.waited")).toMatchObject([{ for: "provider", exam: limited.request.id }]);
      expect(limited.of(`${KIND[mode]}.started`)).toHaveLength(1);
      const [cut = [], resumed = []] = limited.sent
        .slice(worked.length)
        .map((sent) => asArray(asRecord(JSON.parse(sent))?.messages));
      expect(cut.length).toBeGreaterThan(worked.length);
      expect(resumed.slice(0, cut.length)).toEqual([...cut]);

      const spent = seat(mode, [fauxAssistantMessage("One turn."), fauxAssistantMessage("Never asked for.")]);
      append(spent.log, "campaign.opened", { budget: { dollars: 0.1, reserve: 0.1 } });
      const metered = billing(spent.request.models(), 0.15);
      expect(await examine({ ...spent.request, models: () => metered })).toMatchObject({ ended: "stopped" });
      expect(spent.sent).toHaveLength(1);
      expect(spent.of(`${KIND[mode]}.finished`)).toMatchObject([{ ended: "stopped", crash: null, turns: 1 }]);
    }
  });

  it("starts nothing for a run stopped before it began, nor for an id the log already holds", async () => {
    for (const mode of MODES) {
      const stopped = seat(mode, [PUT[mode], finish]);
      await expect(examine({ ...stopped.request, kill: AbortSignal.abort() }, WALL)).rejects.toThrow(
        `session ${stopped.request.id} was stopped before it began`,
      );
      expect(existsSync(stopped.log)).toBe(false);
      expect(existsSync(examinerDirs(stopped.log, stopped.request.id).root)).toBe(false);
      expect(stopped.sent).toEqual([]);

      const s = seat(mode, [finish, finish, finish]);
      await examine(s.request);
      await expect(examine(s.request, WALL)).rejects.toThrow(
        `session ${s.request.id} is in the log already; a session's id names one session`,
      );
      expect(s.of(`${KIND[mode]}.started`)).toHaveLength(1);
      expect(existsSync(examinerDirs(s.log, s.request.id).root)).toBe(false);
    }
  });

  it("has a shell in a walled home of its own, closed to the repository, and is told how the exam is entered", async () => {
    const outside = join(REPO, "examined-outside.txt");
    for (const mode of MODES) {
      const s = seat(mode, [
        bash("echo noted > note.txt"),
        call("read", { path: "note.txt" }),
        bash(`cat ${join(REPO, "package.json")} >/dev/null 2>&1 && echo read || echo refused`),
        bash(`(echo x > ${outside}) 2>/dev/null && echo written || echo refused`),
        call("read", { path: join(REPO, "package.json") }),
        call("write", { path: outside, content: "x" }),
        PUT[mode],
        finish,
        finish,
      ]);
      expect((await examine(s.request, WALL)).ended).toBe(mode === "write" ? "finished" : "stands");
      const calls = s.of(`${KIND[mode]}.call`);
      expect(calls.slice(0, 4).map(({ tool, isError }) => [tool, isError])).toEqual(
        ["bash", "read", "bash", "bash"].map((tool) => [tool, false]),
      );
      expect(calls.slice(1, 4).map(({ text }) => text)).toEqual(["noted", "refused", "refused"]);
      expect(calls.slice(4, 6).map(({ tool, isError }) => [tool, isError])).toEqual([
        ["read", true],
        ["write", true],
      ]);
      expect(existsSync(outside)).toBe(false);
      expect(existsSync(examinerDirs(s.log, s.request.id).host)).toBe(false);
      const told = s.sent[0] ?? "";
      expect(told).toContain("but no repository or private data");
      expect(told).toMatch(/It has (?:no )?network access: a package index (?:was|could not be) reached/u);
      expect(told).toContain(`${ENTERS[mode]}.`);
    }
  });
});

describe("the home a wall keeps for a campaign's writing sessions", () => {
  it("carries a relative link as it stands, into the home and out of it", async () => {
    const s = seat("write", []);
    const keep = join(dirname(s.log), "examiner-home");
    lay(keep, { "python3.14": "python\n" });
    symlinkSync("python3.14", join(keep, "python"));
    const seen = await inExaminerSandbox(s.request, { ...WALL, keep }, async ({ shell }) => {
      symlinkSync("python3.14", join(shell.dirs.home, "python3"));
      append(s.log, EXAM_FINISHED, { session: s.request.id, ended: "finished" });
      return readlinkSync(join(shell.dirs.home, "python"));
    });
    expect([seen, readlinkSync(join(keep, "python")), readlinkSync(join(keep, "python3"))]).toEqual([
      "python3.14",
      "python3.14",
      "python3.14",
    ]);
  });

  it("carries a session's home into the next, whole, a drafting session's too", async () => {
    const s = seat("write", [bash("rm kept.txt; echo half > half.txt"), finish, bash("ls"), finish]);
    const keep = join(dirname(s.log), "examiner-home");
    lay(keep, { "kept.txt": "kept\n" });
    await examine(s.request, { ...WALL, keep });
    await examine({ ...s.request, id: "x-2" }, { ...WALL, keep });
    expect(s.of(CALLED).filter(({ tool }) => tool === "bash")[1]?.text).toBe(
      "half.txt\nmetrics.json\nopening.md\nreviews.json\ntasks",
    );
    expect(readdirSync(keep).toSorted()).toEqual([
      "half.txt",
      "metrics.json",
      "opening.md",
      "reviews.json",
      "tasks",
    ]);

    const drafted = seat("draft", [bash("ls; echo gen > generate.py"), PUT.draft, finish]);
    await examine(drafted.request, { ...WALL, keep });
    expect(drafted.of("draft.call")[0]?.text).toBe("half.txt\nmetrics.json\nopening.md\nreviews.json\ntasks");
    expect(drafted.sent[0]).toContain(JSON.stringify(readFileSync(join(keep, "opening.md"), "utf8").trim()));
    expect(readdirSync(keep).toSorted()).toEqual([
      "generate.py",
      "half.txt",
      "metrics.json",
      "opening.md",
      "reviews.json",
      "tasks",
    ]);
  });

  it("replaces a metrics.json link in the home with its own file, holding the starter's tool calls, and leaves the link's target as it was", async () => {
    const s = seat("write", [finish]);
    const keep = join(dirname(s.log), "examiner-home");
    const outside = join(dirname(s.log), "outside.txt");
    mkdirSync(keep);
    writeFileSync(outside, "host\n");
    symlinkSync(outside, join(keep, "metrics.json"));
    mkdirSync(join(keep, "opening.md"));
    const ran = condition("v-e", "h1");
    append(s.log, "task.proposed", { version: "v-e", taskId: EXAMPLE.taskId, task: { ...EXAMPLE } });
    append(s.log, "comparison.started", { session: "g-1", starter: "h1", old: "h1", fresh: "h2" });
    append(s.log, "condition.recorded", { id: hashJsonValue(ran), condition: requireJsonValue(ran) });
    append(s.log, "solve.started", { solve: "t-1", condition: hashJsonValue(ran), comparison: "g-1" });
    append(s.log, "solve.call", { solve: "t-1", tool: "bash", args: { command: "ls" } });
    append(s.log, "solve.finished", {
      solve: "t-1",
      ending: { outcome: "fail", kind: "rejected" },
      turns: 2,
    });
    await examine(s.request, { ...WALL, keep });
    expect([readFileSync(outside, "utf8"), lstatSync(join(keep, "metrics.json")).isFile()]).toEqual([
      "host\n",
      true,
    ]);
    expect(readdirSync(keep).toSorted()).toEqual(["metrics.json", "opening.md", "reviews.json", "tasks"]);
    const metrics = parseJsonAs<{ tasks: JsonObject[] }>(readFileSync(join(keep, "metrics.json"), "utf8"));
    expect(metrics.tasks[0]?.referenceTrace).toEqual({ valid: false, turns: 2 });
  });

  it("keeps an ask's home at its rest, before the conversation it rests in ends", async () => {
    const s = seat("write", [bash("echo first > first.txt"), propose(2), finish]);
    const keep = join(dirname(s.log), "examiner-home");
    mkdirSync(keep);
    const atRest: string[][] = [];
    await examine(
      {
        ...s.request,
        wanted: 1,
        rest: async () => {
          atRest.push(readdirSync(keep).toSorted());
          return null;
        },
      },
      { ...WALL, keep },
    );
    expect(atRest).toEqual([["first.txt", "metrics.json", "opening.md", "reviews.json", "tasks"]]);
    expect(existsSync(join(dirname(s.log), EXAMINER_HOMES, `${s.request.id}.json`))).toBe(true);

    const wrap = seat("write", [
      propose(2),
      fauxAssistantMessage("taking notes"),
      finish,
      propose(3),
      finish,
    ]);
    let wakes = 0;
    await examine({
      ...wrap.request,
      wanted: 1,
      limits: { ...wrap.request.limits, turns: 3 },
      rest: async () => {
        wakes += 1;
        return wakes === 1 ? { ...wrap.request, id: "x-2", wanted: 1 } : null;
      },
    });
    expect(wakes).toBe(2);
    expect(wrap.of("exam.started").map(({ session }) => session)).toEqual(["x-1", "x-2"]);
    expect(wrap.of("exam.finished").map(({ ended }) => ended)).toEqual(["supplied", "supplied"]);
  });
});

describe("a session that drafts an exam", () => {
  it("is told the faults of what it put, mends it, and ends at the first that stands", async () => {
    const s = seat("draft", [PUT.draft, PUT.draft, finish]);
    let readings = 0;
    const reading = async () => {
      readings += 1;
      return readings === 1
        ? {
            faults: ["the accept control of t-1 did not pass: fail check-product"],
            notes: ["[flat:fit] a note"],
          }
        : { faults: [], notes: [] };
    };
    const examined = await examine({ ...s.request, reading });
    expect(examined).toEqual({ ended: "stands", puts: 2, held: [], refused: [] });
    expect(s.of("draft.call").map(({ text }) => text)).toEqual([
      "The draft does not stand. 1 fault:\n- the accept control of t-1 did not pass: fail check-product\nNotes, which refuse nothing alone:\n- [flat:fit] a note\nCorrect the faults or retry an inconclusive audit.",
      "The draft stands: it is the campaign's exam. The session ends here.",
    ]);
    expect(s.of("draft.finished")).toMatchObject([{ ended: "stands", stands: true, tries: 2 }]);
    expect(s.of("draft.started")).toMatchObject([
      { limits: { wallSeconds: 600, turns: 12, tries: 4 }, prompt: "A fixture." },
    ]);
    expect(draftOf(read(s.log))).toEqual(SOUND);
    expect(s.sent[0]).toContain("This session has 10 minutes, 12 turns and 4 drafts.");
  });

  it("keeps its turns after a reading that outlasts its wall, since the host's reading is not its time", async () => {
    const s = seat("draft", [PUT.draft, finish]);
    const reading = async () => {
      await Bun.sleep(500);
      return { faults: ["a fault"], notes: [] };
    };
    const { limits } = s.request;
    const examined = await examine({ ...s.request, reading, limits: { ...limits, wallSeconds: 0.4 } });
    expect(examined).toMatchObject({ ended: "finished", puts: 1 });
    expect(s.of("draft.finished")).toMatchObject([{ ended: "finished", stands: false, tries: 1 }]);
  });
});

function admissionSaid(text: JsonValue | undefined): (string | number | null)[][] {
  return (isString(text) ? text : "").split("\n").flatMap((line) => {
    const said = /^(\S+): (held out|refused)(?:.*? validly in (\d+) of)?/u.exec(line);
    if (said === null) {
      return line === "" ||
        line.includes("proposed in this session (room for ") ||
        /^\d+ held, /u.test(line) ||
        /^\d+ of \d+ new tasks? ready\.(?: |$)/u.test(line) ||
        line.startsWith("Draft limit reached ")
        ? []
        : [["", "", null]];
    }
    const [, id = "", outcome = "", valid] = said;
    return [[id, outcome, valid === undefined ? null : Number(valid)]];
  });
}

const triedBy = (log: string, version: string, objective: number) => {
  const tried = { ...conditionOf(version, "starter-h"), side: "calibrate" as const };
  const [id, solve] = [hashJsonValue(tried), `s-${version}`];
  append(log, "condition.recorded", { id, condition: requireJsonValue(tried) });
  const task = proposalsOf(read(log)).find((row) => row.version === version)?.taskId ?? version;
  append(log, "solve.started", { solve, condition: id, comparison: "x-1", task });
  append(log, "verdict", { solve, kind: "pass", objective });
  append(log, "solve.finished", { solve, ending: { outcome: "pass" }, billed: 1 });
};

describe("a session that writes tasks", () => {
  it("refuses another task of a kind of work whose points the Builder has read, however its name is written", async () => {
    const s = seat("write", []);
    const { log } = s.request;
    const shown = s.versionOf("x-0-001", 9);
    append(log, "task.proposed", {
      version: shown,
      taskId: "x-0-001",
      session: "x-0",
      task: { taskId: "x-0-001", family: "Bed plan", publicInput: {}, hidden: {} },
    });
    append(log, "task.gate", { version: shown, gate: 1, outcome: "passed" });
    append(log, "task.state", { version: shown, state: "released" });
    const ran = condition(shown, "h1");
    append(log, "condition.recorded", { id: hashJsonValue(ran), condition: requireJsonValue(ran) });
    append(log, "solve.started", { solve: "s-1", condition: hashJsonValue(ran) });
    append(log, "solve.finished", { solve: "s-1", ending: { outcome: "pass" } });
    const handedIn: Verifier = async (_task, _answer, _signal, files) =>
      files?.length === 1 ? { kind: "pass" } : { kind: "fail", blocking: ["check-product"] };
    const mode = writing({ ...s.request, verify: handedIn }, undefined);
    const put = async (base: number, family: string) =>
      JSON.stringify(
        (await invoke(toolOf(mode, PROPOSE), "put", { add: [{ ...proving(base), family }] })).output,
      );
    expect(await put(7, "bed plan")).toContain("x-1-001: held out.");
    append(log, "referee.marks", { solve: "s-1", comparison: "b-1", share: 0.5, marks: [], shown: true });
    expect(await put(8, " BED plan ")).toContain(
      "x-1-002: refused: the Builder has read the points of this kind of work; set another kind",
    );
    expect(await put(10, "Route plan")).toContain("x-1-003: held out.");
  });

  it("takes a task once by its content, and proves it on the answer and the files that come with it", async () => {
    const reads: Verifier = async (_task, _answer, _signal, files) =>
      files?.length === 2 && files[1]?.text === "ok"
        ? { kind: "pass", objective: 0.75, scores: { cost: 0.5, fit: 1 } }
        : { kind: "fail", blocking: ["check-product"] };
    for (const [scored, said] of [
      [false, "x-1-002: held out.\\n"],
      [true, "x-1-002: held out. Your answer measures 0.75 (cost=0.5, fit=1).\\n"],
    ] as const) {
      const s = seat("write", []);
      const objective = { objective: { quantity: "score", direction: "higher" as const } };
      const contract = { ...s.request.contract, ...(scored ? objective : {}) };
      const mode = writing({ ...s.request, contract, verify: reads }, undefined);
      expect(mode.tools.map(({ name }) => name)).toEqual([PROPOSE]);
      const put = async (...add: JsonObject[]) =>
        JSON.stringify((await invoke(toolOf(mode, PROPOSE), "put", { add })).output);
      const files = [...handed("42").files, { path: "report.md", text: "ok" }];
      expect(await put(proving(7))).toContain("x-1-001: refused: author witness failed");
      expect(await put({ ...instance(8), hidden: '{"seed": 1}', files })).toContain(said);
      expect(await put({ ...instance(8), files })).toContain("was not taken again");
      expect(mode.result()).toMatchObject({ puts: 2, held: [s.versionOf("x-1-002", 8)] });
      expect(s.of("task.feasible")).toMatchObject([{ answer: { files: [HANDED, "report.md"] } }]);
    }
  });

  it("is given the contract, the checks and the campaign's tasks, and nothing of a solver", async () => {
    const s = seat("write", [fauxAssistantMessage("Hm."), finish, finish]);
    const home = join(dirname(s.log), "write-home");
    mkdirSync(home);
    const mode = writing(s.request, undefined, { home });
    expect(readFileSync(join(home, "tasks", "e-1.json"), "utf8")).toContain('"seed": 5');
    expect(mode.opening).toContain("- e-1 (fixture); no valid answer on record");
    const shown = (tasks: typeof s.request.tasks) => {
      mode.ask({ ...s.request, tasks });
      return readdirSync(join(home, "tasks")).toSorted();
    };
    writeFileSync(join(home, "tasks", "own.json"), "{}");
    expect([shown([]), shown(s.request.tasks)]).toEqual([["own.json"], ["e-1.json", "own.json"]]);
    rmSync(join(home, "tasks", "e-1.json"));
    expect(shown([])).toEqual(["own.json"]);
    await examine(s.request);
    const opening = s.sent[0] ?? "";
    for (const said of [
      "R1: The answer is the base times six.",
      "check-product: The answer is six times the base.",
      "- e-1 (fixture); no valid answer on record",
      "This session has 10 minutes, 12 turns and 4 proposals.",
    ]) {
      expect(opening).toContain(said);
    }
    for (const unsaid of [
      "Every solve of a task is held to",
      "Objective:",
      "leave no room",
      "write_controls",
      "stronger solver",
      "said at its finish",
      "Counted from the same comparisons",
    ]) {
      expect(opening).not.toContain(unsaid);
    }
    expect(opening.replaceAll(/"timestamp":\d+/gu, "")).not.toContain("24");
    expect(s.sent[1]).toContain("You have not called finish. Update the task set, or call finish.");
    expect(s.of("exam.started")).toMatchObject([
      {
        session: "x-1",
        limits: { wallSeconds: 600, turns: 12, proposals: 4, tasks: 24 },
        checks: ["check-product", "check-unit"],
        examples: ["e-1"],
        engines: [],
      },
    ]);
    expect(s.of("exam.started")[0]?.tried).toBeUndefined();
    expect(s.of(EXAM_FINISHED)).toMatchObject([{ proposed: 0, held: [], refused: [] }]);

    const writer = seat("write", [propose(7), finish, finish]);
    await examine(writer.request);
    const next = seat("write", [finish, finish]);
    await examine({
      ...next.request,
      id: "x-2",
      log: writer.log,
      tasks: [...next.request.tasks, ...writtenTasks(read(writer.log))],
      budget: { modelTurns: 3, minutes: 8, solves: 2 },
    });
    expect(next.sent[0]).toMatch(
      /held to 3 turns of the solver's own[^.]*, and 8 minutes, and a comparison solves each task 2 times under each harness\./u,
    );
    expect(next.sent[0]).toContain("Allow room for the full job and independent verification");
    expect(next.sent[0]).toContain("x-1-001 (fixture)");
    for (const unsaid of ["said at its finish", NOTE, "graded", "by its author"]) {
      expect(next.sent[0]).not.toContain(unsaid);
    }
  });

  it("lets the author finish early or add useful work beyond the shortage within the same draft limit", async () => {
    for (const wanted of [0, 1, 7]) {
      const s = seat("write", [propose(2), propose(3), finish]);
      const examined = await examine({ ...s.request, wanted });
      expect(examined.held).toHaveLength(2);
      expect(examined.ended).toBe(wanted === 1 ? "supplied" : "finished");
      expect(s.of("exam.turn")).toHaveLength(3);
      expect(read(s.log).find(({ kind }) => kind === CALLED)?.data.text).toEndWith("; 3 proposals left.");
      expect(JSON.stringify(s.of(CALLED))).not.toMatch(/target met|target not yet met|replacement credit/iu);
    }
    const full = seat("write", [propose(2, 3, 4, 5), finish]);
    const { limits } = full.request;
    expect(await examine({ ...full.request, wanted: 1, limits: { ...limits, turns: 1 } })).toMatchObject({
      ended: "turns",
    });
    expect(full.of(CALLED)[0]?.text).toContain("Draft limit reached.");
  });

  it("runs the checks on the answer that comes with an instance, and keeps of a pass only that the instance has a valid answer", async () => {
    const s = seat("write", [
      call(PROPOSE, { add: [proving(7), proving(8, "1"), proving(9, "42", '{"seed": 1}'), instance(10)] }),
      finish,
      finish,
    ]);
    const checked: string[] = [];
    await examine({
      ...s.request,
      verify: (task, answer, signal, files = []) => {
        checked.push(`${task.taskId} ${JSON.stringify(task.hidden)} ${String(files.length)}`);
        return verify(task, answer, signal, files);
      },
    });
    expect(checked.toSorted()).toEqual([
      'x-1-001 {"seed":1} 0',
      'x-1-001 {"seed":1} 1',
      'x-1-002 {"seed":1} 1',
      'x-1-003 {"seed":1} 0',
      'x-1-003 {"seed":1} 1',
    ]);
    expect(s.of(CALLED)[0]?.text).toContain(
      "x-1-002: refused: author witness failed under x-1-002: Refused by check-product",
    );
    const proved = [s.versionOf("x-1-001", 7), s.versionOf("x-1-003", 9)];
    expect(s.of("task.feasible")).toMatchObject(
      proved.map((version) => ({ version, session: "x-1", answer: GOOD })),
    );
    const [unread] = taskHistory(read(s.log), writtenTasks(read(s.log))).groups;
    expect(unread?.heading).toContain("Not yet compared");
    expect(unread?.lines[0]).toBe("x-1-001 (fixture); a valid answer on record");
  });

  it("keeps the objective's measure of its author's valid answer where the contract declares one, and none where it declares none", async () => {
    const run = async (declared: boolean) => {
      const s = seat("write", [call(PROPOSE, { add: [proving(7)] }), finish, finish]);
      await examine({
        ...s.request,
        contract: declared
          ? { ...s.request.contract, objective: { quantity: "mass", direction: "lower" } }
          : s.request.contract,
        verify: async (...given) => {
          const verdict = await verify(...given);
          return verdict.kind === "pass" ? { kind: "pass", objective: 3.25 } : verdict;
        },
      });
      return s;
    };
    const declared = await run(true);
    const version = declared.versionOf("x-1-001", 7);
    expect(declared.of("task.feasible")).toMatchObject([
      {
        version,
        session: "x-1",
        answer: GOOD,
        objective: { quantity: "mass", direction: "lower", measure: 3.25 },
      },
    ]);
    const undeclared = await run(false);
    expect(undeclared.of("task.feasible")).toMatchObject([{ version, session: "x-1", answer: GOOD }]);
    expect(undeclared.of("task.feasible")[0]).not.toHaveProperty("objective");
    expect(declared.of(CALLED)[0]?.text).toContain("x-1-001: held out. Your answer measures 3.25.\n");
    expect(undeclared.of(CALLED)[0]?.text).toContain("x-1-001: held out.\n");
  });

  it("refuses a task that carries a planted answer whole, in its public input or its hidden values", async () => {
    const s = seat("write", [
      call(PROPOSE, {
        add: [
          { ...instance(2), hidden: { seed: 1, witness: WHOLE } },
          { ...instance(3), public_input: posed(3, { given: [WHOLE] }) },
          proving(2, WHOLE),
        ],
      }),
      finish,
      finish,
    ]);
    for (const [version, admission] of [
      ["v-earlier-1", { outcome: "passed", proved: true }],
      ["v-earlier-2", { outcome: "refused", reason: "no inputs", proved: false }],
      ["v-pack", { outcome: "passed" }],
    ] as const) {
      append(s.log, PROPOSED, { version, taskId: version });
      append(s.log, TASK_ADMISSION, { version, gate: 1, ...admission });
    }
    const examined = await examine({ ...s.request, verify });
    expect(admissionSaid(s.of(CALLED)[0]?.text)).toEqual([
      ["x-1-001", "refused", null],
      ["x-1-002", "refused", null],
      ["x-1-003", "held out", null],
    ]);
    expect(examined.held).toEqual([s.versionOf("x-1-003", 2)]);
  });

  it("lets a practised family return on new files and says so to the Examiner", async () => {
    const s = seat("write", [
      call(PROPOSE, {
        add: [
          { ...instance(2), family: "closed-fam" },
          { ...instance(3), family: "fresh-fam" },
        ],
      }),
      finish,
      finish,
    ]);
    append(s.log, PROPOSED, {
      version: "v-prac",
      taskId: "t-prac",
      task: { taskId: "t-prac", family: "closed-fam", publicInput: {}, hidden: null },
    });
    append(s.log, TASK_ADMISSION, { version: "v-prac", gate: 1, outcome: "passed" });
    append(s.log, "task.state", { version: "v-prac", state: "released" });
    const examined = await examine({ ...s.request, verify });
    expect(examined.refused).toHaveLength(0);
    expect(examined.held).toHaveLength(2);
    const events = read(s.log);
    expect(poolOf(events).frontier.toSorted()).toEqual([...examined.held].toSorted());
    append(s.log, "task.state", { version: examined.held[0] ?? "", state: "released" });
    expect(poolOf(read(s.log)).frontier).toEqual(examined.held.slice(1));
  });

  it("keeps released public inputs out of the draw without quarantining discarded tasks", async () => {
    const s = seat("write", []);
    const limits = { ...s.request.limits, puts: 3 };
    const update = toolOf(writing({ ...s.request, limits }, undefined, { home: dirname(s.log) }));
    const withFile = (file: JsonObject) => ({
      ...instance(7),
      public_input: posed(7, { files: [{ path: "tides.csv", ...file }] }),
    });
    const copy = { ...withFile({ base64: btoa("1\n") }), family: "another", hidden: { seed: 2 } };
    await invoke(update, "first", { add: [withFile({ text: "1\n" }), instance(8)] });
    const [firstVersion = "", secondVersion = ""] = taskSets(read(s.log)).held;
    await invoke(update, "remove", { remove: ["x-1-002"] });
    append(s.log, PROPOSED, { version: "v-host", taskId: "e-1", family: "example" });
    append(s.log, TASK_ADMISSION, { version: "v-host", gate: 1, outcome: "passed" });
    append(s.log, "task.state", { versions: [firstVersion, "v-host"], state: "released" });
    const dup = await invoke(update, "copy", { add: [copy] });
    expect(JSON.stringify(dup.output)).toContain("released for practice");
    const hostDup = await invoke(update, "host-copy", {
      add: [{ ...instance(99), public_input: s.request.tasks[0]?.publicInput ?? posed(1) }],
    });
    expect(JSON.stringify(hostDup.output)).toContain("released for practice");
    await invoke(update, "reuse-discarded", { add: [{ ...instance(8), family: "another" }] });
    const over = await invoke(update, "over", { add: [{ ...instance(9), family: "another" }] });
    expect(JSON.stringify(over.output)).toContain("this session can propose no further task");
    const state = taskSets(read(s.log));
    expect(state.released).toEqual([firstVersion, "v-host"]);
    expect(state.states.get(secondVersion)).toBe("refused");
    expect(state.held).toHaveLength(1);
  });

  it("tells the Examiner how each try went beside its forecast, and lets it remove any task it holds", async () => {
    const s = seat("write", []);
    const objective = { quantity: "score", direction: "higher", scale: "unit" } as const;
    const contract = { ...s.request.contract, objective };
    const limits = { ...s.request.limits, puts: 3 };
    let written = 0;
    const counting = () => {
      written += 1;
    };
    const mode = writing({ ...s.request, contract, limits, wanted: 3, written: counting }, undefined);
    const update = toolOf(mode);
    await invoke(update, "add", { add: [7, 8, 9].map((base) => instance(base)) });
    expect(mode.supplied()).toBe(false);
    const [short = "", solved = "", untried = ""] = taskSets(read(s.log)).held;
    triedBy(s.log, short, 0.5);
    triedBy(s.log, solved, 1);
    expect(taskSets(read(s.log)).held).toEqual([short, solved, untried]);
    const news = mode.news().split("\n");
    expect(news).toHaveLength(3);
    for (const line of news.slice(0, 2)) expect(line).toContain(`and expected: ${AIM.slip}`);
    expect(news[0]).toStartWith("x-1-001 stays: the plain agent fell short on it.");
    expect(news[0]).toContain(SOUND_ROOM);
    expect(news[1]).toStartWith("x-1-002 stays for now as one of the easier tasks");
    expect(news[1]).toContain(CLIMB);
    expect(news[2]).toBe("Tasks that stand because the plain agent fell short: rung 5, 1 of 2.");
    expect(mode.news()).toBe("");
    append(s.log, TASK_ADMISSION, { version: solved, gate: 3, outcome: "refused", reason: "No room: 1.00" });
    append(s.log, "task.state", { version: solved, state: "refused", session: "x-1" });
    expect(mode.supplied()).toBe(false);
    const heard = JSON.stringify((await invoke(update, "rest", { remove: ["x-1-002", "x-1-003"] })).output);
    expect(heard).toContain("x-1-002 went back. No room: 1.00. You put it on rung 5");
    expect(heard).not.toContain("x-1-001");
    expect(taskSets(read(s.log)).held).toEqual([short]);
    await expect(invoke(update, "heard", { remove: ["x-1-002"] })).rejects.toThrow("x-1-002 is refused");
    const again = JSON.stringify((await invoke(update, "again", { add: [instance(9)] })).output);
    expect(again).not.toMatch(/went back|fell short/u);
    expect(written).toBe(3);
    const [later = ""] = taskSets(read(s.log)).held.slice(1);
    append(s.log, "referee.batch", { reviewed: [short, later] });
    await expect(invoke(update, "reviewed", { remove: ["x-1-001"] })).rejects.toThrow(
      "the Auditor has confirmed",
    );
    expect(taskSets(read(s.log)).held).toContain(short);
  });

  it("brings the news of a try with the next answer of any tool, and lays the plain agent's work beside it", async () => {
    const s = seat("write", [propose(7), bash("true"), bash("ls plain-answers"), finish, finish]);
    const objective = { quantity: "score", direction: "higher", scale: "unit" } as const;
    let calls = 0;
    const examined = await examine(
      {
        ...s.request,
        contract: { ...s.request.contract, objective },
        verify,
        turning: () => {
          calls += 1;
          if (calls === 2) triedBy(s.log, taskSets(read(s.log)).held[0] ?? "", 0.5);
        },
      },
      WALL,
    );
    expect(examined.held).toHaveLength(1);
    const said = s.of(CALLED).map(({ text }) => textOf(text));
    expect(said.map((one) => one.includes("x-1-001 stays: the plain agent fell short"))).toEqual(
      said.map((_, at) => at === 1),
    );
    expect(said[2]).toStartWith("x-1-001");
  });

  it("takes every rung of the scale, keeps the forecast out of the task and refuses an unformed one", async () => {
    const s = seat("write", []);
    const mode = writing(s.request, undefined);
    const update = toolOf(mode);
    const rungs = [0, 3, 7];
    await invoke(update, "same", { add: rungs.map((rung) => ({ ...proving(rung), aim: { ...AIM, rung } })) });
    expect(mode.counted()).toMatchObject({ proposed: 3, refused: [] });
    expect(s.of(PROPOSED).map(({ aim }) => aim)).toEqual(rungs.map((rung) => ({ ...AIM, rung })));
    for (const task of s.of(PROPOSED)) expect(JSON.stringify(task.task)).not.toContain(AIM.slip);
    const unfit: readonly JsonObject[] = [{}, { rung: 5 }, { rung: 8, slip: "x" }, { rung: 5, slip: " " }];
    for (const aim of unfit)
      expect((): unknown =>
        validateToolArguments(update, {
          type: "toolCall",
          id: "unaimed",
          name: PROPOSE,
          arguments: { add: [{ ...proving(9), aim }] },
        }),
      ).toThrow("aim");
  });

  it("discards no task that went back while the additions of the same call were checked", async () => {
    const s = seat("write", []);
    const objective = { quantity: "score", direction: "higher", scale: "unit" } as const;
    const contract = { ...s.request.contract, objective };
    const limits = { ...s.request.limits, puts: 5 };
    let meanwhile = () => {};
    const interrupted: Verifier = async (...given) => {
      meanwhile();
      return verify(...given);
    };
    const mode = writing({ ...s.request, contract, limits, verify: interrupted }, undefined);
    const update = toolOf(mode);
    await invoke(update, "add", { add: [7, 8, 9].map((base) => proving(base)) });
    const [back = "", short = "", idle = ""] = taskSets(read(s.log)).held;
    meanwhile = () => {
      meanwhile = () => {};
      append(s.log, "task.state", { version: back, state: "refused", session: "x-1" });
      triedBy(s.log, short, 0.5);
    };
    const said = JSON.stringify(
      (await invoke(update, "swap", { add: [proving(10)], remove: ["x-1-001", "x-1-002", "x-1-003"] }))
        .output,
    );
    expect(said).toContain("Discarded x-1-002, x-1-003.");
    expect(said).not.toContain("x-1-002 stays");
    append(s.log, "task.state", { version: taskSets(read(s.log)).held[0] ?? "", state: "held" });
    triedBy(s.log, taskSets(read(s.log)).held[0] ?? "", 0.5);
    expect(mode.news()).toEndWith("Tasks that stand because the plain agent fell short: rung 5, 1 of 2.");
    const { held, states } = taskSets(read(s.log));
    expect(held).toHaveLength(1);
    expect([back, short, idle].map((version) => states.get(version))).toEqual([
      "refused",
      "refused",
      "refused",
    ]);
  });

  it("gives back the places of a batch that a comparison cuts short", async () => {
    const s = seat("write", []);
    let busy = true;
    const cut: Verifier = async () => {
      if (busy) return { kind: "non-result", reason: "busy" };
      append(s.log, "comparison.started", { session: "g-1" });
      return { kind: "pass" };
    };
    const mode = writing({ ...s.request, verify: cut }, undefined);
    const add = [7, 8].map((base) => proving(base));
    await invoke(toolOf(mode, PROPOSE), "busy", { add: add.slice(0, 1) });
    busy = false;
    await expect(invoke(toolOf(mode, PROPOSE), "cut", { add })).rejects.toThrow("registered comparison");
    expect(mode.counted()).toEqual({ proposed: 1, held: [], refused: [] });
  });

  it("discards held tasks atomically with add and preserves existing tasks on refusal", async () => {
    const s = seat("write", []);
    const home = dirname(s.log);
    const mode = writing({ ...s.request, limits: { ...s.request.limits, puts: 40 } }, undefined, { home });
    const update = toolOf(mode);
    append(s.log, "campaign.opened", { freshIncumbent: true });
    const add = Array.from({ length: 31 }, (_, i) => ({
      ...instance(i + 10),
      family: i < 3 ? "siblings" : `family-${String(i)}`,
    }));
    for (const count of [29, 30, 31]) {
      const result = await invoke(update, "add", {
        add: count === 29 ? add.slice(0, 29) : [add[count - 1] ?? instance(77)],
      });
      expect(JSON.stringify(result.output)).toContain(
        `${String(count)} held, ${String(count)} without a recorded outcome`,
      );
      expect(JSON.stringify(result.output)).not.toContain("soft limit");
      expect(taskSets(read(s.log)).held).toHaveLength(count);
    }
    const before = taskSets(read(s.log));
    expect(() => {
      validateToolArguments(update, {
        type: "toolCall",
        id: "reject-practice",
        name: update.name,
        arguments: { practice: ["x-1-001"] },
      });
    }).toThrow();
    await expect(invoke(update, "invalid", { remove: ["unknown"] })).rejects.toThrow();
    await invoke(update, "failed", { add: [instance(null)], remove: ["x-1-003"] });
    expect(taskSets(read(s.log)).held).toEqual(before.held);
    writeFileSync(join(home, "update.json"), JSON.stringify({ add: [instance(99)], remove: ["x-1-003"] }));
    await invoke(update, "edit", { from_file: "update.json" });
    const after = taskSets(read(s.log));
    expect(after.states.get(before.held[2] ?? "")).toBe("refused");
    expect(after.held).toEqual([
      ...before.held.slice(0, 2),
      ...before.held.slice(3),
      s.versionOf("x-1-033", 99),
    ]);
    expect(mode.result().held).toEqual([...after.held]);
    append(s.log, "task.state", { versions: before.held.slice(0, 2), state: "released" });
    await expect(invoke(update, "released", { remove: ["x-1-001"] })).rejects.toThrow("is released");
    append(s.log, "task.state", { version: s.versionOf("x-1-033", 99), state: "disputed" });
    await expect(invoke(update, "disputed", { remove: ["x-1-033"] })).rejects.toThrow("is disputed");
    const locked = taskSets(read(s.log));
    append(s.log, "comparison.started", { session: "g-1" });
    await expect(invoke(update, "locked", { remove: ["x-1-004"] })).rejects.toThrow("registered comparison");
    expect(taskSets(read(s.log))).toEqual(locked);

    const met = seat("write", []);
    append(met.log, "campaign.opened", { freshIncumbent: true });
    append(met.log, "campaign.setting", { target: 2, solves: 2 });
    append(met.log, "build.checkpoint", { harness: "h1", incumbent: "h0" });
    const metUpdate = toolOf(
      writing({ ...met.request, limits: { ...met.request.limits, puts: 10 } }, undefined, {
        home: dirname(met.log),
      }),
    );
    const metOut = JSON.stringify(
      (await invoke(metUpdate, "reach-target", { add: [instance(1), instance(2)] })).output,
    );
    expect(metOut).toContain("2 proposed in this session (room for 8 more).");
    expect(metOut).toContain("Target met, and now the best part!");

    const live = seat("write", []);
    const scaled = {
      ...live.request.contract,
      objective: { quantity: "value", direction: "higher", scale: "unit" } as const,
    };
    append(live.log, "campaign.opened", { freshIncumbent: true });
    append(live.log, "campaign.setting", { target: 2, solves: 2 });
    append(live.log, "build.checkpoint", { harness: "h1", incumbent: "h0" });
    const liveMode = writing(
      {
        ...live.request,
        contract: scaled,
        limits: { ...live.request.limits, puts: 10 },
        wanted: 2,
        written: () => {},
      },
      undefined,
      { home: dirname(live.log) },
    );
    const liveUpdate = toolOf(liveMode);
    const pendingOut = JSON.stringify(
      (await invoke(liveUpdate, "pending-target", { add: [instance(1), instance(2)] })).output,
    );
    expect(pendingOut).toContain("0 of 2 new tasks measured (2 plain solves in flight).");
    expect(pendingOut).not.toContain("Target met, and now the best part!");
    expect(liveMode.supplied()).toBe(false);
    const [first = "", second = ""] = taskSets(read(live.log)).held;
    triedBy(live.log, first, 1);
    liveMode.news();
    expect(liveMode.supplied()).toBe(false);
    expect(liveMode.opening).toContain("0 of 2 new tasks measured (1 plain solve in flight).");
    triedBy(live.log, second, 0.5);
    liveMode.news();
    expect(liveMode.supplied()).toBe(false);
    expect(liveMode.opening).toContain("1 of 2 new tasks ready.");
    expect(liveMode.opening).not.toContain("Target met, and now the best part!");
    await invoke(liveUpdate, "third-task", { add: [instance(3)] });
    const third = taskSets(read(live.log)).held.at(-1) ?? "";
    triedBy(live.log, third, 0.6);
    liveMode.news();
    expect(liveMode.supplied()).toBe(true);
    expect(liveMode.opening).toContain("2 of 2 new tasks ready. Target met, and now the best part!");
  });

  it("writes a draft of this session into tasks/ once the gate has read it", async () => {
    const s = seat("write", []);
    append(s.log, "exam.started", { session: s.request.id });
    const home = join(dirname(s.log), "draft-home");
    mkdirSync(home);
    const mode = writing(s.request, undefined, { home });
    await invoke(toolOf(mode), "put", { add: [instance(2)] });
    const [draft] = writtenTasks(read(s.log));
    if (draft === undefined) throw new Error("the draft was not written");
    expect(mode.result().held).toEqual([s.versionOf(draft.taskId, 2)]);
    expect(
      parseJsonAs<typeof draft>(readFileSync(join(home, "tasks", `${draft.taskId}.json`), "utf8")),
    ).toEqual(draft);
  });

  it("holds a task out on its package's shape alone, starts no solve of it, and is told of no room solve", async () => {
    const s = seat("write", [propose(2, null), finish, finish]);
    const examined = await examine({ ...s.request, verify });
    expect(admissionSaid(s.of(CALLED)[0]?.text)).toEqual([
      ["x-1-001", "held out", null],
      ["x-1-002", "refused", null],
    ]);
    expect(examined.held).toEqual([s.versionOf("x-1-001", 2)]);
    expect(s.of(TASK_ADMISSION)).toMatchObject([
      { gate: 1, outcome: "passed" },
      { gate: 1, outcome: "refused" },
    ]);
    expect(s.of(TASK_ADMISSION).filter((gate) => "reference" in gate || "proved" in gate)).toEqual([]);
    expect(solvesIn(read(s.log))).toEqual([]);
    expect(s.of(EXAM_FINISHED)[0]).not.toHaveProperty("hostSeconds");
    const mode = writing({ ...s.request, id: "x-2", verify }, undefined);
    expect(mode.tools.map(({ name }) => name)).toEqual([PROPOSE]);
    expect(mode.tools[0]?.description).toContain("See metrics.json for IDs and reference outcomes.");
    for (const unsaid of [
      "try_task",
      "solved by the reference harness",
      "wait returns",
      "the gate measures",
    ]) {
      expect(mode.system).not.toContain(unsaid);
    }
    expect(mode.started).not.toHaveProperty("tried");
  });

  it("takes again no content an earlier log's gate read, a gate that refused it unmeasured among them", async () => {
    const s = seat("write", []);
    const task = { taskId: "x-1-001", family: "fixture", publicInput: posed(7), hidden: { seed: 1 } };
    const version = s.versionOf(task.taskId, 7);
    append(s.log, PROPOSED, { version, taskId: task.taskId, session: "x-1", task });
    append(s.log, TASK_ADMISSION, {
      version,
      gate: 1,
      outcome: "refused",
      reason: "the reference harness answered it in 2 of 3 solves, so it is not measured",
      reference: { valid: 2, solves: 2, ran: 3, billed: 0 },
    });
    append(s.log, TASK_STATE, { version, state: "refused", session: "x-1" });
    const next = writing({ ...s.request, id: "x-2", tasks: [] }, undefined);
    await invoke(toolOf(next), "again", { add: [instance(7)] });
    expect(next.result().puts).toBe(0);
    expect(next.opening).not.toContain("gate not measured");
  });

  it("is told where no objective leaves room, asked for no account of a draft, quotes no archive count, and finishes with a sentence for the log", () => {
    const mode = writing(seat("write", []).request, undefined);
    for (const said of ["Without an objective, valid answers always tie"]) {
      expect(mode.system).toContain(said);
    }
    for (const unsaid of ["314", "1,373", "you hear nothing more of it", "## What you put"]) {
      expect(mode.system).not.toContain(unsaid);
    }
    expect(mode.finish).toContain("private note to the operator");
  });

  it("runs in its shell the engine a check names, from where it lies, and no other program of its tree", async () => {
    let pack = "";
    const s = seat("write", [
      bash("fixeng"),
      bash("command -v solver-x || echo absent"),
      () => bash(`cat ${join(pack, "hidden.json")} 2>/dev/null || echo refused`),
      bash(`(echo x > "$(command -v fixeng)") 2>/dev/null && echo written || echo refused`),
      bash("grep -o fixeng checks/brief.json | head -1"),
      bash("(echo x > checks/brief.json) 2>/dev/null && echo written || echo refused"),
      finish,
      finish,
    ]);
    pack = join(dirname(s.log), "pack");
    const tools = join(pack, ".toolchain");
    mkdirSync(join(pack, "checks"), { recursive: true });
    const brief = parseJsonAs<{ truthChecks: { execution: { requiredToolIds?: string[] } }[] }>(
      readFileSync(join(s.program, "brief.json"), "utf8"),
    );
    present(brief.truthChecks[0]).execution.requiredToolIds = ["fixeng"];
    writeFileSync(join(pack, "checks", "brief.json"), JSON.stringify(brief));
    lay(tools, {
      "share/fixeng.dat": "engine data\n",
      "bin/fixeng": ['#!/bin/sh\ncat "$(dirname "$0")/../share/fixeng.dat"\n', 0o755],
      "bin/solver-x": ["#!/bin/sh\necho solved\n", 0o755],
    });
    writeFileSync(join(pack, "hidden.json"), `{"secret": "${SOLVER}"}\n`);
    await examine(s.request, {
      ...WALL,
      otherTrees: [pack],
      engines: { checks: join(pack, "checks"), tools },
    });
    expect(
      s
        .of(CALLED)
        .slice(0, 6)
        .map(({ text }) => text),
    ).toEqual(["engine data", "absent", "refused", "refused", "fixeng", "refused"]);
    expect(s.of("exam.started")).toMatchObject([
      { engines: [{ name: "fixeng", sha256: sha256OfFile(join(tools, "bin", "fixeng")) }] },
    ]);
    expect(s.sent[0]).toContain("run by name: fixeng.");
    expect(s.sent[0]).toContain("checks/ holds the frozen check program, read-only");
    expect(s.sent[0]).not.toContain("solver-x");
  });

  it("keeps an admitted task eligible when the Examiner reports a defect privately at finish", async () => {
    const note = "x-1-001 has a reproducible defect in the supplied unit.";
    const s = seat("write", [propose(2), call("finish", { note })]);
    const result = await examine({ ...s.request, wanted: 1 });
    expect(s.of("exam.finished")).toMatchObject([{ note }]);
    expect(s.of("task.state")).toEqual([]);
    expect(result.held).toHaveLength(1);
    expect(writing(s.request, undefined).tools.some((tool) => tool.name === "retire_tasks")).toBe(false);
  });

  it("verifies inline witnesses in update_taskset under their final task id, with their score, a safe retry and no target told", async () => {
    const wsHome = realpathSync(mkdtempSync(join(tmpdir(), "ana-inline-ws-")));
    try {
      writeFileSync(join(wsHome, "report.md"), "# inline witness report\n");
      const ws = seat("write", []);
      let transient = true;
      const wsMode = writing(
        {
          ...ws.request,
          wanted: 5,
          contract: { ...ws.request.contract, objective: { quantity: "score", direction: "higher" } },
          requireWitness: true,
          verify: async (task, _answer, _signal, files) => {
            if (task.taskId.endsWith("-001") && transient) {
              transient = false;
              return { kind: "non-result", reason: "busy" };
            }
            if (task.taskId.endsWith("-002")) return { kind: "fail", blocking: ["check-product"] };
            return files?.[0]?.text === "# inline witness report\n"
              ? { kind: "pass", objective: 0.85 }
              : { kind: "fail", blocking: ["check-product"] };
          },
        },
        undefined,
        { home: wsHome },
      );
      const wsPropose = toolOf(wsMode, PROPOSE);
      const prepared = wsPropose.prepareArguments?.({
        add: [
          instance(9),
          { ...instance(9), files: [{ path: "../escape.md", text: "bad" }] },
          { ...instance(9), files: [{ path: "report.md", text: { from_file: "report.md" } }] },
          { ...instance(10), files: [{ path: "report.md", text: { from_file: "report.md" } }] },
        ],
      });
      // SAFETY: prepared arguments for update_taskset.
      const firstRun = JSON.stringify((await invoke(wsPropose, "ws-1", prepared as JsonObject)).output);
      expect([
        firstRun.includes("Add your own complete answer to this task as its witness"),
        firstRun.includes("invalid answer file path"),
        firstRun.includes(`${ws.request.id}-001: verifier unavailable (busy)`),
        firstRun.includes(`${ws.request.id}-002: refused: author witness failed`),
        firstRun.includes("2 proposed in this session (room for 2 more)."),
        firstRun.includes("of 5"),
        wsMode.counted().proposed,
      ]).toEqual([true, true, true, true, true, false, 2]);
      const retried = JSON.stringify((await invoke(wsPropose, "ws-2", { add: [instance(9)] })).output);
      expect([
        retried.includes(`${ws.request.id}-001: held out.`),
        wsMode.counted().proposed,
        ws.of("task.feasible").map(({ files }) => asArray(files).map((file) => asRecord(file)?.path)),
      ]).toEqual([true, 2, [["report.md"]]]);
      const taskId = `${ws.request.id}-001`;
      expect(ws.of("task.feasible")).toMatchObject([
        {
          version: ws.versionOf(taskId, 9),
          answer: { files: ["report.md"] },
          objective: { quantity: "score", direction: "higher", measure: 0.85 },
        },
      ]);
      const [refused, held] = ws.of(PROPOSED);
      expect(refused?.taskId).toBe(`${ws.request.id}-002`);
      expect(held).toEqual({
        version: ws.versionOf(taskId, 9),
        taskId,
        session: ws.request.id,
        task: { taskId, family: "fixture", publicInput: posed(9), hidden: { seed: 1 } },
        aim: AIM,
      });
    } finally {
      rmSync(wsHome, { recursive: true, force: true });
    }
  });

  it("blocks planted inline witnesses across a batch in either order without poisoning from failed witnesses", async () => {
    const failing = "missed!".repeat(10);
    for (const reverse of [false, true]) {
      const s = seat("write", []);
      const mode = writing({ ...s.request, limits: { ...s.request.limits, puts: 10 }, verify }, undefined);
      const clean = proving(7, WHOLE);
      const leaker = { ...instance(8), public_input: posed(8, { leak: WHOLE }) };
      const selfPlanter = proving(9, WHOLE, { seed: 1, leak: WHOLE });
      const badWitness = proving(10, failing);
      const innocent = { ...instance(11), public_input: posed(11, { note: failing }) };
      const tasks = reverse
        ? [leaker, clean, selfPlanter, innocent, badWitness]
        : [clean, leaker, selfPlanter, badWitness, innocent];
      const out = await invoke(toolOf(mode, PROPOSE), "batch", { add: tasks });
      const rows = admissionSaid(out.output?.[0]?.type === "text" ? out.output[0].text : undefined);
      expect(rows.map(([, outcome]) => outcome)).toEqual(
        reverse
          ? ["refused", "held out", "refused", "held out", "refused"]
          : ["held out", "refused", "refused", "refused", "held out"],
      );
      expect(mode.result().held).toHaveLength(2);
    }

    const ws = seat("write", []);
    const wsMode = writing(
      {
        ...ws.request,
        verify: async (_t, _a, _s, files) =>
          files && files.length > 0
            ? { kind: "pass" as const }
            : { kind: "fail" as const, blocking: ["check-product"] },
      },
      undefined,
    );
    const shortText = "short-ok";
    const wsReply = JSON.stringify(
      await invoke(toolOf(wsMode, PROPOSE), "ws-planted", {
        add: [
          { ...instance(1), public_input: posed(1, { leak: WHOLE }) },
          { ...instance(2), public_input: posed(2, { hint: shortText }) },
          {
            ...instance(3),
            files: [
              { path: "small.txt", text: shortText },
              { path: "full.txt", text: WHOLE },
            ],
          },
        ],
      }),
    );
    expect([
      wsReply.includes("-001: refused: it carries, whole, an answer that passes"),
      wsReply.includes("-002: held out."),
      wsReply.includes("-003: held out."),
    ]).toEqual([true, true, true]);
  });
});

describe("one Examiner conversation across the host's asks", () => {
  it("wakes the same conversation at the next ask, told only the readings since, and ends at the host's close", async () => {
    const s = seat("write", [propose(2), finish, propose(3), finish]);
    const metered = billing(s.request.models(), 0.15);
    const models = () => metered;
    const turned: string[] = [];
    const turning = (id: string) => () => {
      turned.push(id);
    };
    const asks: Ask[] = [{ ...s.request, models, id: "x-2", wanted: 17, turning: turning("x-2") }];
    const rested: string[] = [];
    const began = performance.now();
    const examined = await examine({
      ...s.request,
      models,
      wanted: 1,
      turning: turning("x-1"),
      rest: async (ask) => {
        rested.push(ask.ended);
        append(s.log, "harness.promoted", { harness: "h2", from: "h1", rests: [{ comparison: "c-1" }] });
        return asks.shift() ?? null;
      },
    });
    expect(rested).toEqual(["supplied", "finished"]);
    expect(turned).toEqual(["x-1", "x-1", "x-2", "x-2"]);
    expect(examined).toMatchObject({ ended: "finished", puts: 1 });
    expect(s.of("exam.started").map(({ session, conversation }) => [session, conversation ?? null])).toEqual([
      ["x-1", null],
      ["x-2", "x-1"],
    ]);
    expect(s.of("exam.started")[1]).toMatchObject({ limits: { tasks: 17 } });
    expect(s.of("exam.finished").map(({ session, ended, turns }) => [session, ended, turns])).toEqual([
      ["x-1", "supplied", 2],
      ["x-2", "finished", 2],
    ]);
    const took = (performance.now() - began) / 1000;
    for (const { reportedCost, billed, seconds } of s.of("exam.finished")) {
      expect(reportedCost).not.toBeUndefined();
      expect(Number(billed)).toBeCloseTo(0.3, 1);
      expect(Number(seconds)).toBeWithin(0, took);
    }
    expect(s.of("exam.turn").map(({ session }) => session)).toEqual(["x-1", "x-1", "x-2", "x-2"]);
    expect(s.of(CALLED).map(({ session, tool }) => [session, tool])).toEqual([
      ["x-1", PROPOSE],
      ["x-1", "finish"],
      ["x-2", "steer"],
      ["x-2", PROPOSE],
      ["x-2", "finish"],
    ]);
    expect(
      s
        .of(CALLED)
        .filter(({ tool }) => tool !== "steer")
        .every(({ ms }) => isNumber(ms) && ms >= 0),
    ).toBe(true);
    const events = read(s.log);
    for (const id of ["x-1", "x-2"]) {
      const finishedAt = events.findIndex((e) => e.kind === EXAM_FINISHED && e.data.session === id);
      const lastCallAt = events.findLastIndex((e) => e.kind === CALLED && e.data.session === id);
      expect(lastCallAt).toBeLessThan(finishedAt);
    }
    expect(s.of("task.proposed").map(({ taskId }) => taskId)).toEqual(["x-1-001", "x-2-001"]);
    const [opening = "", , woken = ""] = s.sent;
    const called = s.of(CALLED).find(({ tool }) => tool === "steer")?.text;
    const told = isString(called) ? called : "";
    expect(woken).toContain(JSON.stringify(told.split("\n\n").at(-1)).slice(1, -1));
    expect(opening).toContain("## Frozen Contract");
    expect(woken).toContain("## Frozen Contract");
    expect(told).toContain("The reference harness was promoted on the step of comparison c-1");
    expect(told).toContain("New request. No comparison has ended since the previous one.");
    for (const unsaid of ["17", "harder", "wanted"]) expect(told).not.toContain(unsaid);
  });

  it("retains the conversation after an empty ask and accepts new tasks on wake", async () => {
    const s = seat("write", [finish, propose(2), finish]);
    const asks: Ask[] = [{ ...s.request, id: "x-2", wanted: 1 }];
    await examine({ ...s.request, wanted: 0, rest: async () => asks.shift() ?? null });
    expect(s.of("exam.finished").map(({ session, ended }) => [session, ended])).toEqual([
      ["x-1", "finished"],
      ["x-2", "supplied"],
    ]);
    expect(s.of("exam.started")[1]).toMatchObject({ session: "x-2", conversation: "x-1" });
  });

  it("writes opening.md with the current ask's record and limits, updating across wakes", async () => {
    const s = seat("write", [bash("cat opening.md"), propose(2), finish, bash("cat opening.md"), finish]);
    const keep = join(dirname(s.log), "opening-home");
    mkdirSync(keep);
    const asks: Ask[] = [{ ...s.request, id: "x-2", wanted: 1, limits: { ...s.request.limits, turns: 7 } }];
    await examine(
      {
        ...s.request,
        wanted: 1,
        rest: async () => {
          append(s.log, "harness.promoted", { harness: "h2", from: "h1", rests: [{ comparison: "c-1" }] });
          return asks.shift() ?? null;
        },
      },
      { ...WALL, keep },
    );
    const served = s.of(CALLED).flatMap(({ tool, text }) => (tool === "bash" ? [text] : []));
    expect(served).toHaveLength(2);
    expect(s.of("exam.finished").map(({ ended }) => ended)).toEqual(["supplied", "finished"]);
    const [first, second] = served.map((text) => (isString(text) ? text : ""));
    const promotion = "The reference harness was promoted on the step of comparison c-1";
    expect(first).toContain("12 turns");
    expect(first).not.toContain(promotion);
    expect(second).toContain("## Frozen Contract");
    expect(second).toContain("7 turns");
    expect(second).not.toContain("12 turns");
    expect(second).toContain(promotion);
  });

  it("tells a conversation opening afresh the drafts the gate refused, where a wake tells none", async () => {
    const s = seat("write", [propose(null), propose(2), finish, finish]);
    const asks: Ask[] = [{ ...s.request, id: "x-2", wanted: 1 }];
    await examine({ ...s.request, wanted: 1, rest: async () => asks.shift() ?? null });
    const refusal = "## Refused Drafts (Not in Exam)";
    expect(s.of(TASK_ADMISSION).map(({ outcome }) => outcome)).toContain("refused");
    expect(s.sent[0]).not.toContain(refusal);
    const wake = s.of(CALLED).find(({ tool }) => tool === "steer");
    expect(wake).toBeDefined();
    expect(JSON.stringify(wake)).not.toContain(refusal);
    const next = seat("write", [finish, finish]);
    await examine({ ...next.request, log: s.log, id: "x-3" });
    expect(next.sent[0]).toContain(refusal);
    expect(next.sent[0]).toContain("x-1-001 (fixture)");
  });

  it("ends where it crashed, and the next session opens afresh from the log", async () => {
    const s = seat("write", [propose(2), finish, failed("You've hit your session limit")]);
    const examined = await examine({
      ...s.request,
      wanted: 1,
      rest: async () => ({ ...s.request, id: "x-2", wanted: 1 }),
    });
    expect(examined).toMatchObject({ ended: "crashed" });
    expect(s.of("exam.finished").map(({ session, ended }) => [session, ended])).toEqual([
      ["x-1", "supplied"],
      ["x-2", "crashed"],
    ]);
    const next = seat("write", [finish, finish]);
    const tasks = [...writtenTasks(read(s.log)), ...s.request.tasks];
    await examine({ ...next.request, log: s.log, id: "x-3", tasks });
    expect(next.sent[0]).toContain("x-1-001 (fixture)");
  });

  it("closes a supplied ask without waiting for another when cancelled at the home snapshot", async () => {
    const s = seat("write", [propose(2), finish]);
    const kill = new AbortController();
    let waits = 0;
    const result = await examine(
      {
        ...s.request,
        get id() {
          if (s.of("exam.finished").length > 0) kill.abort();
          return s.request.id;
        },
        kill: kill.signal,
        wanted: 1,
        rest: async () => {
          waits += 1;
          return null;
        },
      },
      { ...WALL, keep: join(dirname(s.log), "rest-home") },
    );
    expect(existsSync(join(dirname(s.log), EXAMINER_HOMES, `${s.request.id}.json`))).toBe(true);
    expect([kill.signal.aborted, result.ended, waits]).toEqual([true, "supplied", 0]);
    expect(s.of("exam.finished")).toHaveLength(1);
  });

  it("honours a later ask's own kill signal when waking a resting conversation", async () => {
    const firstKill = new AbortController();
    const secondKill = new AbortController();
    const s = seat("write", [propose(2), finish, propose(3), finish]);
    const examined = await examine({
      ...s.request,
      kill: firstKill.signal,
      wanted: 1,
      rest: async () => {
        secondKill.abort();
        return { ...s.request, id: "x-2", wanted: 1, kill: secondKill.signal };
      },
    });
    expect(examined.ended).toBe("killed");
    expect(s.of("exam.finished").map(({ session, ended }) => [session, ended])).toEqual([
      ["x-1", "supplied"],
      ["x-2", "killed"],
    ]);
  });

  it("delivers the ask opening record once on the first post-compaction turn and skips trailing calls on a new ask", async () => {
    const multiFinishThenTrailing = fauxAssistantMessage(
      [fauxToolCall("finish", { note: NOTE }), fauxToolCall(PROPOSE, { add: [instance(4)] })],
      { stopReason: "toolUse" },
    );
    const s = seat("write", [propose(2), propose(5), propose(3), multiFinishThenTrailing, finish]);
    const compactedModels = withFirstTurnCompaction(s.request.models());
    const asks: Ask[] = [{ ...s.request, id: "x-2", wanted: 2, models: () => compactedModels }];
    await examine({
      ...s.request,
      models: () => compactedModels,
      wanted: 3,
      rest: async () => asks.shift() ?? null,
    });
    const texts = s.of(CALLED).map(({ text }) => (isString(text) ? text : ""));
    const cue = "Context compacted. Opening record and limits for this ask:";
    expect(texts[0]).toContain(cue);
    expect(texts[0]).toContain("## Frozen Contract");
    expect(texts[0]).toContain("- x-1-001 (fixture)");
    expect(texts[1]).not.toContain(cue);
    expect(texts[2]).not.toContain(cue);
    expect(texts[4]).toContain("The previous ask ended; any further work waits for the next ask.");
    expect(s.of(CALLED)[4]?.isError).toBe(true);

    const keep = join(dirname(s.log), "examiner-home");
    const outsideDir = join(dirname(s.log), "outside-tasks");
    mkdirSync(keep, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(outsideDir, join(keep, "tasks"));
    const draftJson = JSON.stringify({ add: [instance(2)] });
    const withHome = seat("write", [
      bash(`cat <<'EOF' > tasks/pending.json\n${draftJson}\nEOF`),
      fauxAssistantMessage([fauxToolCall(PROPOSE, { from_file: "tasks/pending.json" })], {
        stopReason: "toolUse",
      }),
      finish,
    ]);
    const homeCompacted = withFirstTurnCompaction(withHome.request.models());
    const homeExamined = await examine(
      { ...withHome.request, id: "x-compact", wanted: 2, models: () => homeCompacted },
      { ...WALL, keep },
    );
    expect(homeExamined.held).toHaveLength(1);
    expect(readdirSync(outsideDir)).toEqual([]);
    expect(existsSync(join(keep, "tasks", "pending.json"))).toBe(true);
    const homeTexts = withHome.of(CALLED).map(({ text }) => (isString(text) ? text : ""));
    expect(homeTexts[0]).toContain(cue);
    expect(homeTexts[0]).toContain("Ask x-compact: 0 held out, 0 proposed (room for 4 more).");
    expect(homeTexts[0]).toContain("opening.md, reviews.json, metrics.json, and tasks/<id>.json");
    expect(homeTexts[0]).not.toContain("## Frozen Contract");
    expect(homeTexts[0]).not.toContain("Unresolved refused drafts");
    expect(homeTexts[1]).toContain("held out.");
    expect(readFileSync(join(keep, "opening.md"), "utf8")).toContain("## Frozen Contract");
  });

  it("skips trailing calls in a multi-tool turn when rest closes the conversation", async () => {
    const multiFinishThenTrailing = fauxAssistantMessage(
      [fauxToolCall("finish", { note: NOTE }), fauxToolCall(PROPOSE, { add: [instance(3)] })],
      { stopReason: "toolUse" },
    );
    const s = seat("write", [propose(2), multiFinishThenTrailing]);
    const examined = await examine({
      ...s.request,
      wanted: 1,
      rest: async () => {
        await Bun.sleep(80);
        return null;
      },
    });
    expect(examined.ended).toBe("supplied");
    expect(examined.held).toHaveLength(1);
    const texts = s.of(CALLED).map(({ text }) => (isString(text) ? text : ""));
    expect(texts[2]).toContain("The previous ask ended; any further work waits for the next ask.");
    const events = read(s.log);
    const finishedAt = events.findIndex((e) => e.kind === EXAM_FINISHED && e.data.session === "x-1");
    const lastCallAt = events.findLastIndex((e) => e.kind === CALLED && e.data.session === "x-1");
    expect(lastCallAt).toBeLessThan(finishedAt);
    const finishCall = s.of(CALLED).find(({ tool }) => tool === "finish");
    expect(isNumber(finishCall?.ms) && finishCall.ms < 60).toBe(true);
  });

  it("aborts immediately as crashed on model drift on Ask 1 or Ask 2, ignores error turns and renaming providers, keeps date aliases and empty served models, and refreshes the opening without losing earlier tasks", async () => {
    const withServed = (
      models: ReturnType<ReturnType<typeof seat>["request"]["models"]>,
      served: readonly string[],
    ) => {
      let turnIndex = 0;
      // SAFETY: inherits all model methods; streamSimple alone injects `responseModel` on done turns.
      const wrapped = Object.create(models) as typeof models;
      wrapped.streamSimple = (...asked: Parameters<typeof models.streamSimple>) => {
        const responseModel = served[Math.min(turnIndex, served.length - 1)] ?? "";
        turnIndex += 1;
        const streamed = createAssistantMessageEventStream();
        (async () => {
          for await (const event of models.streamSimple(...asked)) {
            streamed.push(
              event.type === "done" || event.type === "error"
                ? event.type === "done"
                  ? { ...event, message: { ...event.message, responseModel } }
                  : { ...event, error: { ...event.error, responseModel } }
                : event,
            );
          }
        })().catch(() => undefined);
        return streamed;
      };
      return wrapped;
    };

    const ask2Drifted = seat("write", [propose(2), finish, propose(3), finish]);
    const driftRested: string[] = [];
    const ask2Models = withServed(ask2Drifted.request.models(), [
      `${ask2Drifted.request.model.id}-2026-04-01`,
      `${ask2Drifted.request.model.id}-2026-04-01`,
      "claude-opus-4-8",
    ]);
    const ask2Queue: Ask[] = [{ ...ask2Drifted.request, id: "x-2", wanted: 1, models: () => ask2Models }];
    const driftDone = await examine({
      ...ask2Drifted.request,
      models: () => ask2Models,
      wanted: 1,
      rest: async (ask) => {
        driftRested.push(ask.ended);
        return ask2Queue.shift() ?? { ...ask2Drifted.request, id: "x-3", wanted: 1 };
      },
    });
    expect(driftDone.ended).toBe("crashed");
    expect(driftDone.held).toEqual([]);
    expect(driftRested).toEqual(["supplied"]);
    expect(ask2Drifted.of("exam.started").map(({ session }) => session)).toEqual(["x-1", "x-2"]);
    expect(ask2Drifted.of(EXAM_FINISHED).at(-1)).toMatchObject({
      session: "x-2",
      ended: "crashed",
      turns: 1,
      held: [],
      crash: `provider served claude-opus-4-8 instead of ${ask2Drifted.request.model.id}`,
    });
    expect(ask2Drifted.sent).toHaveLength(3);

    const ask1Drifted = seat("write", [propose(2), finish]);
    const ask1Rested: string[] = [];
    const ask1Models = withServed(ask1Drifted.request.models(), ["claude-opus-4-8"]);
    const ask1Done = await examine({
      ...ask1Drifted.request,
      models: () => ask1Models,
      wanted: 1,
      rest: async (ask) => {
        ask1Rested.push(ask.ended);
        return null;
      },
    });
    expect(ask1Done.ended).toBe("crashed");
    expect(ask1Done.held).toEqual([]);
    expect(ask1Rested).toEqual([]);
    expect(ask1Drifted.sent).toHaveLength(1);

    const finishDrifted = seat("write", [propose(2), finish]);
    const finishRested: string[] = [];
    const finishModels = withServed(finishDrifted.request.models(), [
      finishDrifted.request.model.id,
      "claude-opus-4-8",
    ]);
    const finishDone = await examine({
      ...finishDrifted.request,
      models: () => finishModels,
      wanted: 1,
      rest: async (ask) => {
        finishRested.push(ask.ended);
        return null;
      },
    });
    expect(finishDone.ended).toBe("crashed");
    expect(finishRested).toEqual([]);
    expect(finishDrifted.of(EXAM_FINISHED).at(-1)).toMatchObject({
      ended: "crashed",
      note: null,
      crash: `provider served claude-opus-4-8 instead of ${finishDrifted.request.model.id}`,
    });

    const draftDrifted = seat("draft", [PUT.draft, finish]);
    const draftModels = withServed(draftDrifted.request.models(), ["claude-opus-4-8"]);
    const draftDone = await examine({
      ...draftDrifted.request,
      reading: async () => ({ faults: [], notes: [] }),
      models: () => draftModels,
    });
    expect(draftDone.ended).toBe("crashed");
    expect(draftOf(read(draftDrifted.log))).toBeNull();

    const renamed = seat("write", []);
    const openrouter = scriptedModel(
      [
        [PROPOSE, { add: [instance(2)] }],
        ["finish", { note: NOTE }],
      ],
      0,
      "openrouter",
    );
    const renamedModels = withServed(openrouter.models(), ["another-backend-model"]);
    const renamedDone = await examine({
      ...renamed.request,
      model: openrouter.model,
      models: () => renamedModels,
      wanted: 1,
    });
    expect(renamedDone.ended).toBe("supplied");

    const errored = seat("write", [
      fauxAssistantMessage("x".repeat(90_000)),
      propose(2),
      failed("prompt is too long: 250000 tokens > 200000 maximum"),
      fauxAssistantMessage("Compacted summary."),
      finish,
    ]);
    const erroredModels = withServed(errored.request.models(), [
      errored.request.model.id,
      errored.request.model.id,
      "claude-opus-4-8",
      errored.request.model.id,
      errored.request.model.id,
    ]);
    const erroredDone = await examine({ ...errored.request, models: () => erroredModels, wanted: 1 });
    expect(erroredDone.ended).toBe("supplied");
    expect(errored.of("exam.turn").some(({ stopReason }) => stopReason === "error")).toBe(true);

    const aliased = seat("write", [propose(2), finish, propose(3), finish]);
    const aliasRested: string[] = [];
    const aliasModels = withServed(aliased.request.models(), ["", `${aliased.request.model.id}-20260401`]);
    const aliasAsks: Ask[] = [{ ...aliased.request, id: "x-2", wanted: 1, models: () => aliasModels }];
    await examine({
      ...aliased.request,
      models: () => aliasModels,
      wanted: 1,
      rest: async (ask) => {
        aliasRested.push(ask.ended);
        return aliasAsks.shift() ?? null;
      },
    });
    expect(aliasRested).toEqual(["supplied", "supplied"]);

    const retiring = seat("write", [
      propose(2),
      bash("cat opening.md"),
      propose(3),
      bash("cat opening.md"),
      finish,
    ]);
    const retireKeep = join(dirname(retiring.log), "retire-home");
    mkdirSync(retireKeep);
    append(retiring.log, "task.proposed", {
      version: "v-stale",
      taskId: "t-stale",
      task: { taskId: "t-stale", family: "fixture", publicInput: {} },
    });
    append(retiring.log, TASK_ADMISSION, { version: "v-stale", gate: 1, outcome: "passed" });
    append(retiring.log, "task.state", { version: "v-stale", state: "held" });
    await examine({ ...retiring.request, wanted: 2 }, { ...WALL, keep: retireKeep });
    const reads = retiring
      .of(CALLED)
      .filter(({ tool }) => tool === "bash")
      .map(({ text }) => (isString(text) ? text : ""));
    expect(reads).toHaveLength(2);
    expect(reads[0]).toContain("t-stale");
    expect(reads[0]).toContain("x-1-001");
    expect(reads[1]).toContain("t-stale");
    expect(reads[1]).toContain("x-1-002");
  });

  it("preserves bash structuredOutput before the Examiner explicitly finishes an ask", async () => {
    const multiWrapBash = fauxAssistantMessage(
      [
        fauxToolCall("bash", { command: "echo wrap-final" }),
        fauxToolCall("bash", { command: "echo trailing-after-wake" }),
      ],
      { stopReason: "toolUse" },
    );
    const s = seat("write", [propose(2), bash("echo wrap-1"), multiWrapBash, finish, propose(3), finish]);
    const asks: Ask[] = [{ ...s.request, id: "x-2", wanted: 1 }];
    const examined = await examine({ ...s.request, wanted: 1, rest: async () => asks.shift() ?? null }, WALL);
    expect(examined.ended).toBe("supplied");
    expect(s.of("exam.finished").map(({ session, ended, crash }) => [session, ended, crash])).toEqual([
      ["x-1", "supplied", null],
      ["x-2", "supplied", null],
    ]);
  });

  it("resolves from_file arguments safely, blocks planted workspace deliverables, and enforces requireWitness retry-safe admission", async () => {
    const [home, outside] = [
      realpathSync(mkdtempSync(join(tmpdir(), "ana-from-file-"))),
      realpathSync(mkdtempSync(join(tmpdir(), "ana-from-file-out-"))),
    ];
    try {
      const large = {
        ...instance(7),
        public_input: posed(7, { rows: Array.from({ length: 1000 }, (_, n) => n * 1.5) }),
      };
      const files = [{ path: "out/report.md", text: "x".repeat(60_000) }];
      const rawBin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
      lay(home, {
        "task.json": JSON.stringify(large),
        "files.json": JSON.stringify(files),
        "misshapen.json": JSON.stringify([{ name: "out/report.md", body: "y".repeat(60_000) }]),
        "chart.png": rawBin,
        "data.csv": "a,b\n1,2\n",
        "design.json": '{"joints":[[0,0,0]]}',
        "literal.json": '{"from_file":"loop.json"}',
        "public.json": JSON.stringify({
          files: [
            { path: "data.csv", text: { from_file: "data.csv" } },
            { path: "design.json", text: { from_file: "design.json" } },
            { path: "literal.json", text: { from_file: "literal.json" } },
            { path: "chart.png", base64: { from_file: "chart.png" } },
          ],
        }),
        "loop.json": JSON.stringify({ from_file: "loop.json" }),
        "broken.json": "{ not json",
        "folder.json": null,
        "large.json": `"${"x".repeat(DELIVERABLES.bytes)}"`,
        "dataset.json": `"${"x".repeat(5_000_000)}"`,
      });
      writeFileSync(join(outside, "task.json"), JSON.stringify(large));
      symlinkSync(join(outside, "task.json"), join(home, "linked.json"));

      const handing = (at: string | null = home) =>
        toolOf(writing(seat("write", []).request, undefined, { home: at ?? undefined }));
      const prepared = (args: JsonObject, at: string | null = home) =>
        asArray(asRecord(handing(at).prepareArguments?.({ add: [args] }))?.add)?.[0];
      const tool = handing();
      const check = (args: JsonObject): void => {
        validateToolArguments(tool, {
          type: "toolCall",
          id: "",
          name: tool.name,
          arguments: { add: [args] },
        });
      };

      const byFile = { ...large, files: { from_file: "files.json" } };
      expect(() => check(byFile)).toThrow("files");
      const filled = prepared(byFile);
      expect(filled).toMatchObject({ files });
      // SAFETY: prepared arguments of a JSON-object tool call.
      expect(() => check(filled as JsonObject)).not.toThrow();
      expect(
        prepared({ ...large, files: [{ path: "chart.png", base64: { from_file: "chart.png" } }] }),
      ).toMatchObject({ files: [{ path: "chart.png", base64: rawBin.toString("base64") }] });
      expect(prepared({ ...large, public_input: { from_file: "public.json" } })).toMatchObject({
        public_input: {
          files: [
            { path: "data.csv", text: "a,b\n1,2\n" },
            { path: "design.json", text: '{"joints":[[0,0,0]]}' },
            { path: "literal.json", text: '{"from_file":"loop.json"}' },
            { path: "chart.png", base64: rawBin.toString("base64") },
          ],
        },
      });
      expect(() =>
        prepared({
          ...large,
          files: [{ path: "design.json", text: { from_file: { text: "design.json" } } }],
        }),
      ).toThrow("from_file must be a relative path string");
      expect(prepared({ ...large, hidden: { from_file: "task.json", extra: 1 } })).toMatchObject({
        hidden: { from_file: "task.json", extra: 1 },
      });
      expect(() => prepared({ ...large, hidden: { from_file: "loop.json" } })).toThrow("4 files deep");
      expect(() => prepared({ ...large, hidden: { from_file: "dataset.json" } })).not.toThrow();
      let refusal = "";
      try {
        prepared({ ...large, files: { from_file: "misshapen.json" } });
      } catch (error) {
        refusal = String(error);
      }
      expect([refusal.includes("files.0.path"), refusal.includes("yyyy"), refusal.length < 2000]).toEqual([
        true,
        false,
        true,
      ]);
      for (const [path, why] of [
        ["../outside.json", "outside your home"],
        [join(outside, "task.json"), "outside your home"],
        ["linked.json", "links outside your home"],
        ["absent.json", "no such file"],
        ["folder.json", "not a regular file"],
        ["large.json", `over the ${String(DELIVERABLES.bytes)}-byte limit`],
        ["broken.json", "not valid JSON"],
      ] as const) {
        expect(() => prepared({ ...large, hidden: { from_file: path } })).toThrow(why);
      }
      expect(() => prepared({ ...large, hidden: { from_file: "task.json" } }, null)).toThrow("no home");
      expect([
        handing().description.includes("from_file"),
        handing(null).description.includes("from_file"),
      ]).toEqual([true, false]);
    } finally {
      for (const dir of [home, outside]) rmSync(dir, { recursive: true, force: true });
    }

    const s = seat("write", []);
    const mode = writing(
      {
        ...s.request,
        verify: async (_task, _answer, _signal, delivered = []) =>
          delivered.length > 0
            ? { kind: "pass" as const }
            : { kind: "fail" as const, blocking: ["check-product"] },
      },
      undefined,
    );
    const shortText = "short-ok";
    const longText = "planted-solution-payload-".repeat(4);
    const longBin = Buffer.alloc(72, 0xab).toString("base64");
    const witness = [
      { path: "small.txt", text: shortText },
      { path: "full.txt", text: longText },
      { path: "blob.bin", base64: longBin },
    ];
    const own = { ...instance(11), hidden: { reference: longText }, files: witness };
    expect(JSON.stringify(await invoke(toolOf(mode, PROPOSE), "p0", { add: [own] }))).toContain(
      "-001: refused: it carries, whole, an answer that passes",
    );
    const reply = JSON.stringify(
      await invoke(toolOf(mode, PROPOSE), "p1", {
        add: [
          { ...instance(12), public_input: posed(12, { hint: shortText }) },
          { ...instance(13), public_input: posed(13, { leak: longText }) },
          { ...instance(14), hidden: { leak: longBin } },
        ],
      }),
    );
    expect([
      reply.includes("-002: held out."),
      reply.includes("-003: refused: it carries, whole, an answer that passes"),
      reply.includes("-004: refused: it carries, whole, an answer that passes"),
    ]).toEqual([true, true, true]);

    let [verifyCalls, transient] = [0, true];
    const strictSeat = seat("write", []);
    const witnessed = writing(
      {
        ...strictSeat.request,
        requireWitness: true,
        verify: async (task, _answer, _signal, files) => {
          verifyCalls += 1;
          if (task.taskId.endsWith("-001") && transient) {
            transient = false;
            return { kind: "non-result" as const, reason: "busy" };
          }
          return task.taskId.endsWith("-002") || !files || files.length === 0
            ? { kind: "fail" as const, blocking: ["check-product"] }
            : { kind: "pass" as const };
        },
      },
      undefined,
    );
    const wPropose = toolOf(witnessed, PROPOSE);
    expect(JSON.stringify(await invoke(wPropose, "p-raw", { add: [instance(20)] }))).toContain(
      "Add your own complete answer to this task as its witness",
    );
    expect(witnessed.counted().proposed).toBe(0);

    const taskOk = { ...instance(22), hidden: { target: 1.4 } };
    const sampleFiles = [{ path: "summary.csv", text: "model,est\nprimary,1.42\n" }];
    const withFiles = { ...taskOk, files: sampleFiles };
    const dupBatch = JSON.stringify(await invoke(wPropose, "p-dup-retry", { add: [withFiles, withFiles] }));
    expect([
      dupBatch.includes("verifier unavailable (busy); retry update_taskset"),
      dupBatch.includes("An instance proposed before was not taken again."),
      strictSeat.of(PROPOSED).length,
      witnessed.counted().proposed,
    ]).toEqual([true, true, 0, 1]);

    const retried = JSON.stringify(await invoke(wPropose, "p-retry-ok", { add: [taskOk] }));
    expect([
      retried.includes(`${strictSeat.request.id}-001: held out.`),
      witnessed.counted().proposed,
      strictSeat.of(PROPOSED).length,
      strictSeat.of("task.feasible").length,
    ]).toEqual([true, 1, 1, 1]);

    const taskBad = { ...instance(23), hidden: { target: 2 } };
    const failedFinal = JSON.stringify(
      await invoke(wPropose, "p-bad", { add: [{ ...taskBad, files: sampleFiles }] }),
    );
    expect([
      failedFinal.includes(`${strictSeat.request.id}-002: refused: author witness failed`),
      witnessed.counted().held.length,
      witnessed.counted().refused.length,
      verifyCalls,
    ]).toEqual([true, 1, 1, 4]);
  });

  it("mounts optional sharedDir read-only in the Examiner sandbox and excludes it from home snapshots", async () => {
    const sharedDir = realpathSync(mkdtempSync(join(tmpdir(), "ana-exam-pub-")));
    const keep = realpathSync(mkdtempSync(join(tmpdir(), "ana-exam-pub-keep-")));
    try {
      lay(keep, { "shared/private.txt": "draft notes" });
      lay(sharedDir, {
        "contract.json": '{"scope":"public-test"}\n',
        "practice/t-1.json": '{"taskId":"t-1"}\n',
      });
      const s = seat("write", [
        bash(
          [
            'cat "$HOME/shared/contract.json"',
            'cat "$HOME/shared/practice/t-1.json"',
            '(echo x > "$HOME/shared/contract.json") 2>/dev/null && echo c-wrote || echo c-denied',
            '(echo x > "$HOME/shared/evil.txt") 2>/dev/null && echo new-wrote || echo new-denied',
          ].join("\n"),
        ),
        call("read", { path: "shared/contract.json" }),
        call("write", { path: "shared/contract.json", content: "tamper" }),
        finish,
      ]);
      await examine(s.request, { ...WALL, keep, sharedDir });
      expect(s.of(CALLED).find(({ tool }) => tool === "read")?.text).toContain("public-test");
      expect(s.of(CALLED).find(({ tool }) => tool === "write")?.isError).toBe(true);
      const out = s.of(CALLED).find(({ tool }) => tool === "bash")?.text;
      expect(isString(out) ? out.trim().split("\n") : []).toEqual([
        '{"scope":"public-test"}',
        '{"taskId":"t-1"}',
        "c-denied",
        "new-denied",
      ]);
      expect(s.sent[0]).toContain("shared/ holds the read-only public contract");
      expect(existsSync(join(keep, "shared"))).toBe(false);
      const saved = readdirSync(keep).find((name) => name.startsWith("shared.local-"));
      expect(readFileSync(join(keep, saved ?? "", "private.txt"), "utf8")).toBe("draft notes");
      expect(readFileSync(join(sharedDir, "contract.json"), "utf8")).toBe('{"scope":"public-test"}\n');
      expect(existsSync(join(sharedDir, "evil.txt"))).toBe(false);
    } finally {
      rmSync(sharedDir, { recursive: true, force: true });
      rmSync(keep, { recursive: true, force: true });
    }
  });
});
