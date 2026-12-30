import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { REPORTED } from "../src/campaign/comparison.ts";
import { LOG_FILE, type LogEvent, read } from "../src/kernel/log.ts";
import { admissionsOf, taskSets } from "../src/kernel/task.ts";
import { cutSessions, unfinished } from "../src/kernel/trace.ts";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { isString } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { capturedExecPath, runtimeProcess } from "../src/meta/process.ts";
import { join, resolve } from "../src/meta/path.ts";
import { PACK_TASKS } from "./helpers/killed-campaign.ts";
import { lay } from "./helpers/lay.ts";

interface Point {
  readonly kind: LogEvent["kind"];
  readonly count: number;
}

const REPO = resolve(import.meta.dir, "..");
const STEM = `test-kill-${String(runtimeProcess.pid)}`;
const root = realpathSync(mkdtempSync(join(tmpdir(), "ana-kill-")));
const names: string[] = [];
let preparedTemplate: Promise<string> | null = null;
const TORN = `{"at":"2026-11-13T00:00:00.000Z","kind":"solve.call","data":{"text":"caf`;

setDefaultTimeout(600_000);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  for (const name of names) rmSync(join(REPO, ".ana", "d2", name), { recursive: true, force: true });
});

const logOf = (name: string): string => join(REPO, ".ana", "d2", name, LOG_FILE);
const held = (log: string, { kind, count }: Point): boolean =>
  existsSync(log) && readFileSync(log, "utf8").split(`","kind":"${kind}","data"`).length > count;

async function once(name: string, moves: number, point: Point | null) {
  const log = logOf(name);
  const child = Bun.spawn(
    [capturedExecPath, join(REPO, "test", "helpers", "killed-campaign.ts"), root, name, String(moves)],
    { cwd: REPO, stdout: "ignore", stderr: "pipe" },
  );
  let killed = false;
  const watch = async (at: Point) => {
    while (child.exitCode === null && !killed) {
      if (held(log, at)) {
        child.kill("SIGKILL");
        killed = true;
      } else await Bun.sleep(1);
    }
  };
  const watched = point === null ? Promise.resolve() : watch(point);
  const said = await new Response(child.stderr).text();
  const code = await child.exited;
  await watched;
  return { killed, code, said };
}

function preparedFolder(): Promise<string> {
  return (preparedTemplate ??= (async () => {
    const template = `${STEM}-tpl`;
    names.push(template);
    const folder = join(REPO, ".ana", "d2", template);
    lay(folder, { "seed.json": `${JSON.stringify({ from: null, events: 0 })}\n` });
    const result = await once(template, 2, null);
    expect({ code: result.code, said: result.code === 0 ? "" : result.said.slice(-3000) }).toEqual({
      code: 0,
      said: "",
    });
    return folder;
  })());
}

async function killedAt(point: Point, again: number, torn: boolean, waits = false, fromPrepared = true) {
  const name = `${STEM}-${point.kind.replace(".", "-")}-${String(point.count)}`;
  names.push(name);
  const folder = join(REPO, ".ana", "d2", name);
  if (fromPrepared) {
    cpSync(await preparedFolder(), folder, { recursive: true });
  } else {
    lay(folder, { "seed.json": `${JSON.stringify({ from: null, events: 0 })}\n` });
  }
  const hold = join(root, `${name}.hold`);
  if (waits) writeFileSync(hold, "");
  const first = await once(name, 12, point);
  rmSync(hold, { force: true });
  expect({ killed: first.killed, code: first.code }).toEqual({ killed: true, code: 137 });
  const before = read(logOf(name));
  if (torn) appendFileSync(logOf(name), TORN);
  const second = await once(name, again, null);
  expect({ code: second.code, said: second.code === 0 ? "" : second.said.slice(-3000) }).toEqual({
    code: 0,
    said: "",
  });
  return { before, after: read(logOf(name)) };
}

const word = (value: unknown): string => (isString(value) ? value : "");

const openSolves = (events: readonly LogEvent[]) =>
  unfinished(events).flatMap(({ of, id }) => (of === "solve" ? [id] : []));

function expectContinued({ before, after }: Awaited<ReturnType<typeof killedAt>>): void {
  expect(after.slice(0, before.length)).toEqual(before);
  const later = after.slice(before.length);
  for (const { of, session } of cutSessions(before)) {
    if (of === "build") {
      expect(after.filter(({ kind }) => kind === "build.started")).toHaveLength(1);
      expect(later.some(({ kind, data }) => kind === "build.finished" && data.ended === "killed")).toBe(
        false,
      );
      continue;
    }
    const ends = later.filter(({ kind, data }) => kind === `${of}.finished` && data.session === session);
    expect(ends.map(({ data }) => data.ended)).toEqual(["killed"]);
  }
  expect(cutSessions(after).filter(({ of }) => of !== "build")).toEqual([]);
  expect(openSolves(after)).toEqual(openSolves(before));
  const sets = taskSets(after);
  expect(admissionsOf(after).size).toBeGreaterThanOrEqual(PACK_TASKS.length);
  expect(sets.held.length + sets.released.length).toBeGreaterThanOrEqual(PACK_TASKS.length);
  const reports = after.filter(({ kind }) => kind === REPORTED);
  expect(new Set(reports.map(({ data }) => data.session)).size).toBe(reports.length);
  for (const { data: report } of reports) {
    const terms = after.find(
      ({ kind, data }) => kind === "comparison.started" && data.session === report.session,
    );
    const tasks = Array.isArray(terms?.data.tasks) ? terms.data.tasks.length : -1;
    expect(report.tasks).toBe(tasks);
    const mine = new Map(
      after.flatMap(({ kind, data }) =>
        kind === "solve.started" && data.comparison === report.session
          ? [[data.solve, `${word(data.task)} ${word(data.condition)}`] as const]
          : [],
      ),
    );
    const ended = new Map<string, number>();
    for (const { kind, data } of after) {
      const pair = kind === "solve.finished" ? mine.get(data.solve) : undefined;
      if (pair !== undefined) ended.set(pair, (ended.get(pair) ?? 0) + 1);
    }
    const sides = report.old === report.fresh ? 1 : 2;
    expect([...ended.values()]).toEqual(Array.from({ length: tasks * sides }, () => Number(report.solves)));
  }
  const promoted = after.flatMap(({ kind, data }) => (kind === "harness.promoted" ? [data.harness] : []));
  expect(new Set(promoted).size).toBe(promoted.length);
}

const readings = (events: readonly LogEvent[]) =>
  events.flatMap(({ kind, data }) =>
    kind === REPORTED ? [`${word(data.session)} ${word(data.reading)}`] : [],
  );

describe.concurrent("a campaign killed and run again", () => {
  it("puts to its gate every task a kill inside the pack's set-up left, torn line and all", async () => {
    const cut = await killedAt({ kind: "task.proposed", count: 9 }, 1, true, false, false);
    expectContinued(cut);
    const sets = taskSets(cut.after);
    expect([sets.held.length, sets.released.length]).toEqual([0, PACK_TASKS.length]);
  });

  it("resumes the original Builder after a kill at its opening", async () => {
    const cut = await killedAt({ kind: "build.started", count: 1 }, 3, false);
    expectContinued(cut);
    expect(cutSessions(cut.before).map(({ session }) => session)).toEqual(["b-1"]);
    expect(readings(cut.after).slice(0, 1)).toEqual(["g-1 step"]);
    expect(cut.after.filter(({ kind }) => kind === "harness.promoted")).toHaveLength(1);
  });

  it("resumes only unfinished reference tasks after a kill among its first solves", async () => {
    const { before, after } = await killedAt({ kind: "solve.finished", count: 1 }, 1, false);
    expect(before.some(({ kind }) => kind === "build.turn")).toBe(false);
    const startedBefore = new Map(
      before.flatMap(({ kind, data }) =>
        kind === "solve.started" ? [[word(data.solve), word(data.task)] as const] : [],
      ),
    );
    const finishedBefore = new Set(
      before.flatMap(({ kind, data }) => {
        const task = startedBefore.get(word(data.solve));
        return kind === "solve.finished" && task !== undefined ? [task] : [];
      }),
    );
    expect(finishedBefore.size).toBeGreaterThanOrEqual(1);
    const later = after.slice(before.length);
    const turn = later.findIndex(({ kind }) => kind === "build.turn");
    const tried = later
      .slice(0, turn)
      .flatMap(({ kind, data }) => (kind === "solve.started" ? [word(data.task)] : []));
    expect(turn).toBeGreaterThan(0);
    const open = before.find(({ kind }) => kind === "build.started")?.data.tasks;
    if (!Array.isArray(open)) throw new Error("the Builder's start names no open task");
    expect(taskSets(before).released).toHaveLength(open.length);
    expect(tried.some((task) => finishedBefore.has(task))).toBe(false);
    expect(tried).toHaveLength(open.length - finishedBefore.size);
    expect(new Set([...finishedBefore, ...tried]).size).toBe(open.length);
  });

  it("recovers a tool call and the working file after SIGKILL without repeating the edit", async () => {
    const cut = await killedAt({ kind: "build.call", count: 1 }, 9, false);
    expectContinued(cut);
    const calls = cut.after.filter(({ kind, data }) => kind === "build.call" && data.tool === "bash");
    expect(calls).toHaveLength(2);
    expect(word(calls[1]?.data.text).match(/A rehearsal added this line\./gu)).toHaveLength(1);
    const before = cut.before.filter(({ kind }) => kind === "build.turn").length;
    expect(calls[1]?.data.turn).toBe(before + 1);
    const turns = cut.after.filter(({ kind }) => kind === "build.turn");
    expect(turns.map(({ data }) => data.turn)).toEqual(turns.map((_, i) => i + 1));
  });

  it("goes on in the same Builder conversation after a kill while the model was answering", async () => {
    const name = `${STEM}-answering`;
    names.push(name);
    cpSync(await preparedFolder(), join(REPO, ".ana", "d2", name), { recursive: true });
    expect(await once(name, 9, null)).toMatchObject({ code: 137 });
    const before = read(logOf(name));
    const again = await once(name, 9, null);
    expect({ code: again.code, said: again.code === 0 ? "" : again.said.slice(-3000) }).toEqual({
      code: 0,
      said: "",
    });
    const after = read(logOf(name));
    expectContinued({ before, after });
    const resumed = after.slice(before.length);
    expect(
      resumed.filter(({ kind, data }) => kind === "campaign.move" && data.move === "build"),
    ).toHaveLength(1);
    const calls = after.filter(({ kind, data }) => kind === "build.call" && data.tool === "bash");
    expect(word(calls.at(-1)?.data.text).match(/A rehearsal added this line\./gu)).toHaveLength(1);
    const turns = after.filter(({ kind }) => kind === "build.turn");
    expect(turns.map(({ data }) => data.turn)).toEqual(turns.map((_, i) => i + 1));
  });

  it("goes on with a comparison a kill cut with solves in flight, under its id and its terms", async () => {
    const cut = await killedAt({ kind: "solve.finished", count: PACK_TASKS.length + 10 }, 2, true);
    expectContinued(cut);
    expect(readings(cut.before)).toEqual([]);
    expect(cut.before.filter(({ kind }) => kind === "comparison.started")).toHaveLength(1);
    expect(cut.after.filter(({ kind }) => kind === "comparison.started")).toHaveLength(1);
    expect(readings(cut.after)).toEqual(["g-1 step"]);
    expect(cut.after.filter(({ kind }) => kind === "harness.promoted")).toHaveLength(1);
  });

  it("promotes once the harness whose step a kill left reported and not promoted", async () => {
    const cut = await killedAt({ kind: REPORTED, count: 1 }, 2, false);
    expectContinued(cut);
    expect(readings(cut.after).slice(0, 1)).toEqual(["g-1 step"]);
    expect(cut.after.filter(({ kind }) => kind === "harness.promoted")).toHaveLength(1);
  });

  it("ends an Examiner session a kill cut and writes the tasks in a new one", async () => {
    const cut = await killedAt({ kind: "exam.started", count: 1 }, 1, true, true);
    expectContinued(cut);
    expect(cutSessions(cut.before).map(({ session }) => session)).toContain("x-1");
    const ended = cut.after.flatMap(({ kind, data }) =>
      kind === "exam.finished" ? [`${word(data.session)} ${word(data.ended)}`] : [],
    );
    expect(ended.slice(0, 1)).toEqual(["x-1 killed"]);
    expect(ended).toHaveLength(2);
  });
});
