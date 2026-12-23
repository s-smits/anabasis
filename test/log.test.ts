import { afterAll, describe, expect, it } from "bun:test";
import { hashJsonValue } from "../src/meta/digest.ts";
import { asRecord, type JsonObject } from "../src/meta/json-shape.ts";
import {
  append,
  countLogLines,
  eachEvent,
  logIndexOf,
  publicTaskKey,
  read,
  readCompact,
  readEventAt,
  readFirstOfKind,
  readLog,
  TRACE_KINDS,
  truncatePartial,
} from "../src/kernel/log.ts";
import { lastReports, publicDraw } from "../src/kernel/reports.ts";
import { solvesIn } from "../src/kernel/solves.ts";
import { taskSets } from "../src/kernel/task.ts";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { waitFor } from "./helpers/processes.ts";
import { logged } from "./helpers/logged.ts";

const dir = mkdtempSync(join(tmpdir(), "ana-log-"));
let logs = 0;
const fresh = (): string => {
  logs += 1;
  return join(dir, `${String(logs)}.jsonl`);
};

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("the log", () => {
  it("refuses a line that is not one of the plan's events", () => {
    const path = fresh();
    appendFileSync(path, '{"at":"2026-10-07T00:00:00.000Z","kind":"solve.retried","data":{}}\n');
    expect(() => read(path)).toThrow(`${path}:1 is not a log event`);
    const short = fresh();
    writeFileSync(short, `${"x".repeat(30)}\n","kind":"solve.call","data":{}}\n`);
    expect(() => read(short, TRACE_KINDS)).toThrow(`${short}:1 is not a log event`);
  });

  it("leaves out the kinds a reader names, and still refuses a line that is no event", () => {
    const path = fresh();
    const started = append(path, "solve.started", { task: "t1" });
    append(path, "solve.call", { tool: "bash" });
    appendFileSync(path, '{"kind":"solve.call","at":"2026-10-30T00:00:00.000Z","data":{}}\n');
    const finished = append(path, "solve.finished", { outcome: "pass" });
    const calls = new Set(["solve.call"] as const);
    const kept = read(path, calls);
    expect(kept).toEqual([started, finished]);
    expect(kept.map(logIndexOf)).toEqual([0, 3]);
    eachEvent(path, (event, index) => expect(index).toBe(logIndexOf(event, -1)), calls);
    expect(read(path).map(({ kind }) => kind)).toEqual([
      "solve.started",
      "solve.call",
      "solve.call",
      "solve.finished",
    ]);
    for (const damage of ["", "x".repeat(300_000)])
      appendFileSync(path, `{"at":"2026-10-30T00:00:00.000Z","kind":"solve.call","data":{${damage}\n`);
    expect(read(path, calls)).toEqual([started, finished]);
    expect(() => read(path)).toThrow(`${path}:5 is not a log event`);
    appendFileSync(path, '{"at":"2026-10-30T00:00:00.000Z","kind":"solve.retried","data":{}}\n');
    expect(() => read(path, calls)).toThrow(`${path}:7 is not a log event`);
  });

  it("reads to the last whole line, and an append cuts what a killed writer left after it", () => {
    const path = fresh();
    const whole = append(path, "verdict", { pass: true });
    const kept = readFileSync(path, "utf8");
    const left = `{"at":"2026-10-07T00:00:00.000Z","kind":"solve.call","data":{"text":"${"é".repeat(40_000)}`;
    appendFileSync(path, left);
    expect(read(path)).toEqual([whole]);
    expect(read(path, new Set(["solve.call"] as const))).toEqual([whole]);
    expect(readFileSync(path, "utf8")).toBe(kept + left);
    const next = append(path, "solve.started", { task: "t1" });
    expect(readFileSync(path, "utf8")).toBe(`${kept}${JSON.stringify(next)}\n`);
    appendFileSync(path, left);
    const proposed = append(path, "task.proposed", { version: "v1" });
    expect(read(path)).toEqual([whole, next, proposed]);
    appendFileSync(path, '{"at":"2026-10-07T00:00:00.000Z","kind":"verd\n');
    expect(() => read(path)).toThrow(`${path}:4 is not a log event`);
    const only = fresh();
    appendFileSync(only, left);
    expect(read(only)).toEqual([]);
    const first = append(only, "verdict", { pass: true });
    expect(readFileSync(only, "utf8")).toBe(`${JSON.stringify(first)}\n`);
  });

  it("cuts a short append back, so the log still reads and takes the next event", () => {
    const path = fresh();
    const script = `${path}.ts`;
    writeFileSync(
      script,
      `
      import { append } from ${JSON.stringify(new URL("../src/kernel/log.ts", import.meta.url).pathname)};
      const [path] = process.argv.slice(2);
      append(path, "verdict", { pass: true });
      try {
        append(path, "verdict", { pass: false, pad: "x".repeat(4000) });
      } catch (error) {
        console.error(error.message);
      }
    `,
    );
    const limited = Bun.spawnSync(
      ["/bin/sh", "-c", `trap '' XFSZ; ulimit -f 2; exec "$0" "$@"`, process.execPath, script, path],
      { stderr: "pipe" },
    );
    expect(limited.stderr.toString()).toContain("the log line was not written whole");
    expect(read(path).map(({ data }) => data.pass)).toEqual([true]);
    append(path, "verdict", { pass: true });
    expect(read(path)).toHaveLength(2);
  });

  it("refuses, writing nothing, a task event that would leave the log unreadable", () => {
    const path = fresh();
    const proposed = append(path, "task.proposed", { version: "v1" });
    expect(() => append(path, "task.proposed", { version: "v1" })).toThrow("task v1 is proposed twice");
    expect(() => append(path, "task.state", { version: "v1", state: "released" })).toThrow(
      "task v1 cannot go from held to released before its gate passed",
    );
    expect(() => append(path, "task.gate", { version: "v2", gate: 1, outcome: "passed" })).toThrow(
      "task v2 is not proposed",
    );
    expect(read(path)).toEqual([proposed]);
    const gated = append(path, "task.gate", { version: "v1", gate: 1, outcome: "passed" });
    expect(() => append(path, "task.gate", { version: "v1", gate: 1, outcome: "passed" })).toThrow(
      "task v1 logs its gate twice",
    );
    expect(read(path)).toEqual([proposed, gated]);
  });

  it("refuses a release from another process after a concurrent dispute, keeping the log readable", async () => {
    const path = fresh();
    append(path, "task.proposed", { version: "v1" });
    append(path, "task.gate", { version: "v1", gate: 1, outcome: "passed" });
    const script = `${path}.ts`;
    writeFileSync(
      script,
      `
      import { append } from ${JSON.stringify(new URL("../src/kernel/log.ts", import.meta.url).pathname)};
      import { existsSync, writeFileSync } from "node:fs";
      const [path, state] = process.argv.slice(2);
      writeFileSync(path + "." + state + ".ready", "");
      try {
        append(path, "task.state", {
          version: "v1", state,
          // This JSON field is read after validation, before the line is written.
          get reason() {
            writeFileSync(path + "." + state + ".validated", "");
            const deadline = performance.now() + 5000;
            while (!existsSync(path + "." + state + ".go")) {
              if (performance.now() > deadline) throw new Error("append barrier timed out");
              Bun.sleepSync(5);
            }
            return "concurrent transition";
          }
        });
      } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
      }
    `,
    );
    const dispute = Bun.spawn([process.execPath, script, path, "disputed"], { stderr: "pipe" });
    const children = [dispute];
    try {
      await waitFor(() => existsSync(`${path}.disputed.validated`));
      const release = Bun.spawn([process.execPath, script, path, "released"], { stderr: "pipe" });
      children.push(release);
      await waitFor(() => existsSync(`${path}.released.ready`));
      const deadline = performance.now() + 250;
      while (!existsSync(`${path}.released.validated`) && performance.now() < deadline) await Bun.sleep(5);
      writeFileSync(`${path}.disputed.go`, "");
      expect(await dispute.exited).toBe(0);
      writeFileSync(`${path}.released.go`, "");
      const released = await release.exited;
      expect(() => taskSets(read(path))).not.toThrow();
      expect(released).toBe(1);
      expect(await new Response(release.stderr).text()).toContain("cannot go from disputed to released");
      expect(read(path)).toHaveLength(3);
      expect(taskSets(read(path)).states.get("v1")).toBe("disputed");
      append(path, "verdict", { pass: true });
      expect(read(path)).toHaveLength(4);
    } finally {
      for (const child of children) child.kill();
      await Promise.all(children.map((child) => child.exited));
    }
  });

  it("truncates trailing partial lines without writing whole read-only files or mutating sibling hard links", () => {
    const empty = fresh();
    writeFileSync(empty, "");
    expect(truncatePartial(empty)).toBe(0);

    const partialOnly = fresh();
    writeFileSync(partialOnly, '{"inFlight":true');
    const { ino } = lstatSync(partialOnly);
    expect(truncatePartial(partialOnly)).toBe(0);
    expect(readFileSync(partialOnly, "utf8")).toBe("");
    expect(lstatSync(partialOnly).ino).toBe(ino);
    expect(() => truncatePartial(`${partialOnly}.absent`)).toThrow();

    const wholePath = fresh();
    append(wholePath, "verdict", { pass: true });
    const wholeBytes = lstatSync(wholePath).size;
    const readOnlyLink = `${wholePath}.ro`;
    linkSync(wholePath, readOnlyLink);
    chmodSync(readOnlyLink, 0o444);
    try {
      expect(truncatePartial(readOnlyLink)).toBe(wholeBytes);
      expect(lstatSync(wholePath).ino).toBe(lstatSync(readOnlyLink).ino);
    } finally {
      chmodSync(readOnlyLink, 0o644);
    }

    const sharedA = fresh();
    append(sharedA, "verdict", { pass: true });
    const kept = readFileSync(sharedA, "utf8");
    const tail = `{"at":"2026-10-07T00:00:00.000Z","kind":"solve.call","data":{"text":"${"é".repeat(40_000)}`;
    appendFileSync(sharedA, tail);
    const sharedB = `${sharedA}.link`;
    linkSync(sharedA, sharedB);
    expect(lstatSync(sharedA).ino).toBe(lstatSync(sharedB).ino);
    expect(truncatePartial(sharedB)).toBe(Buffer.byteLength(kept));
    expect(lstatSync(sharedA).ino).not.toBe(lstatSync(sharedB).ino);
    expect(readFileSync(sharedB, "utf8")).toBe(kept);
    expect(readFileSync(sharedA, "utf8")).toBe(kept + tail);
  });

  it("reads compact events across chunk boundaries, falls back on unusual shapes, and refreshes on append, truncate, or replace", () => {
    const path = fresh();
    const pad = "x".repeat(300_000);
    append(path, "exam.drafted", {
      session: "d-1",
      draft: {
        domain: "stats",
        evaluator: pad,
        accept: [{ answer: pad }],
        tasks: [{ family: "survival", publicInput: pad }],
      },
    });
    append(path, "task.proposed", {
      version: "v-big",
      taskId: "t-1",
      session: "x-1",
      checker: "chk-1",
      task: { taskId: "t-1", family: "survival", publicInput: { blob: pad }, hidden: { secret: pad } },
    });
    append(path, "task.feasible", { version: "v-big", session: "x-1", answer: { blob: pad }, valid: true });
    append(path, "verdict", { solve: "s-1", valid: true, answer: { blob: pad } });
    append(path, "solve.call", { tool: "bash", text: pad });
    appendFileSync(
      path,
      `{"at":"2026-12-20T00:00:00.000Z","kind":"task.proposed","data":{"version":"v-tail","task":{"taskId":"t-2","family":"survey","publicInput":{"blob":"${pad}"}},"extra":"keep"}}\n`,
    );

    const compact = readCompact(path, TRACE_KINDS);
    expect(compact.map(({ kind }) => kind)).toEqual([
      "exam.drafted",
      "task.proposed",
      "task.feasible",
      "verdict",
      "task.proposed",
    ]);
    expect(compact.map((event) => logIndexOf(event, -1))).toEqual([0, 1, 2, 3, 5]);
    expect(compact[0]?.data.draft).toEqual({ domain: "stats", tasks: [{ family: "survival" }] });
    expect(compact[1]?.data).toEqual({
      version: "v-big",
      taskId: "t-1",
      session: "x-1",
      checker: "chk-1",
      task: { taskId: "t-1", family: "survival" },
    });
    expect(compact[2]?.data).toEqual({ version: "v-big", session: "x-1", valid: true });
    expect(compact[3]?.data).toEqual({ solve: "s-1", valid: true });
    expect(compact[4]?.data).toEqual({
      version: "v-tail",
      task: { taskId: "t-2", family: "survey" },
      extra: "keep",
    });
    expect(countLogLines(path)).toBe(6);
    expect(countLogLines(`${path}.absent`)).toBe(0);
    expect(readLog(path, null).events[4]?.data).toEqual({ tool: "bash" });

    for (const kind of ["verdict", "task.feasible"] as const)
      expect(readCompact(path, (one) => one !== kind).map((event) => event.kind)).toEqual([kind]);

    const edge = fresh();
    const frame = '{"at":"2026-12-20T00:00:00.000Z","kind":"verdict","data":{"pad":""}}';
    writeFileSync(edge, `${frame.replace('""', `"${"x".repeat(1_048_576 - frame.length)}"`)}\n`);
    expect([lstatSync(edge).size, readCompact(edge, null).length]).toEqual([1_048_577, 1]);

    const compactAll = readCompact(path, null);
    expect(compactAll).toHaveLength(6);
    expect(compactAll[4]?.data).toEqual({ tool: "bash" });
    expect(readEventAt(path, 4)?.data).toEqual({ tool: "bash", text: pad });
    expect(readEventAt(path, 1)?.data.task).toMatchObject({
      taskId: "t-1",
      publicInput: { blob: pad },
      hidden: { secret: pad },
    });
    expect(readEventAt(path, 99)).toBeNull();
    expect(readFirstOfKind(path, "exam.drafted")?.kind).toBe("exam.drafted");
    expect(readFirstOfKind(path, "task.proposed")?.data.version).toBe("v-big");
    const drafting = fresh();
    for (const tool of ["draft_exam", "bash"]) append(drafting, "draft.call", { tool, text: "t", args: {} });
    append(drafting, "build.call", { tool: "draft_exam", text: "t" });
    expect(readCompact(drafting, null).map(({ data }) => data)).toEqual([
      { tool: "draft_exam", text: "t" },
      { tool: "bash" },
      { tool: "draft_exam" },
    ]);
    expect(readFirstOfKind(path, "verdict")?.data).toEqual({
      solve: "s-1",
      valid: true,
      answer: { blob: pad },
    });
    expect(readFirstOfKind(path, "campaign.ended")).toBeNull();

    appendFileSync(path, '{"at":"2026-12-20T00:00:01.000Z","kind":"verdict","data":{"partial":');
    expect(readCompact(path, TRACE_KINDS)).toEqual(compact);
    append(path, "task.gate", { version: "v-big", gate: 1, outcome: "passed" });
    expect(readCompact(path, TRACE_KINDS).map(({ kind }) => kind)).toEqual([
      "exam.drafted",
      "task.proposed",
      "task.feasible",
      "verdict",
      "task.proposed",
      "task.gate",
    ]);
    expect(countLogLines(path)).toBe(7);

    const replacement = `${JSON.stringify(logged("2026-12-20T00:00:02.000Z", "verdict", { pass: true }))}\n`;
    writeFileSync(path, replacement);
    expect(readCompact(path, TRACE_KINDS).map(({ data }) => data)).toEqual([{ pass: true }]);
    expect(countLogLines(path)).toBe(1);
  });

  it("matches full parses across task.proposed shapes, invalidates same-size edits, and freezes cached events", async () => {
    const line = (sec: number, kind: string, data: JsonObject) =>
      `${JSON.stringify({ at: `2026-12-20T00:00:${String(sec).padStart(2, "0")}.000Z`, kind, data })}\n`;
    const path = fresh();
    const [medium, huge] = ["m".repeat(3000), "h".repeat(300_000)];
    const rows = [
      line(0, "task.proposed", {
        version: "v1",
        task: { taskId: "t1", publicInput: { blob: medium }, family: "late-med", hidden: { k: 1 } },
      }),
      line(1, "task.proposed", {
        version: "v2",
        task: { taskId: "t2", publicInput: { blob: huge }, family: "late-huge", hidden: { k: 2 } },
      }),
      line(2, "task.proposed", {
        version: "v3",
        task: {
          taskId: "t3",
          family: "rub",
          publicInput: { blob: medium },
          hidden: { k: 3 },
          rubric: { items: [{ id: "r1" }] },
        },
      }),
      line(3, "task.proposed", {
        version: "v4",
        task: { taskId: "t4", family: "claim", publicInput: { blob: medium }, hidden: { k: 4 } },
        claim: { id: "c1" },
      }),
      line(4, "task.proposed", {
        version: "v5",
        task: { taskId: "t5", family: "hid-first", hidden: { secret: 1 }, publicInput: { blob: medium } },
      }),
    ];
    writeFileSync(path, rows.join(""));
    const full = read(path).map((ev) => {
      const { task, ...rest } = ev.data;
      const { publicInput: _p, hidden: _h, ...restTask } = asRecord(task) ?? {};
      return { ...ev, data: { ...rest, task: restTask } };
    });
    const compact = readCompact(path, TRACE_KINDS);
    expect(compact).toEqual(full);
    const [first] = compact;
    expect([Object.isFrozen(first), Object.isFrozen(first?.data)]).toEqual([true, true]);
    expect(() => Object.assign(first?.data ?? {}, { version: "mutated" })).toThrow();
    expect(readCompact(path, TRACE_KINDS)[0]).toBe(first);
    appendFileSync(path, line(5, "campaign.word", { word: "stop" }));
    const grown = readCompact(path, TRACE_KINDS);
    expect([grown.length, grown[0] === first, grown[5]?.data.word]).toEqual([6, true, "stop"]);

    for (const [body, reader] of [
      [`publicInput":BROKEN${medium}`, (p: string) => readCompact(p, TRACE_KINDS)],
      [`publicInput":{bad:"${medium}"}`, (p: string) => eachEvent(p, () => {})],
    ] as const) {
      const bad = fresh();
      writeFileSync(
        bad,
        `{"at":"2026-12-20T00:00:00.000Z","kind":"task.proposed","data":{"version":"vb","task":{"taskId":"tb","family":"f","${body}}}}\n`,
      );
      expect(() => reader(bad)).toThrow("is not a log event");
    }

    const head = line(0, "campaign.word", { word: "head", pad: "a".repeat(35_000) });
    const tail = line(2, "campaign.word", { word: "tail", pad: "z".repeat(35_000) });
    const [midA, midB] = [
      line(1, "campaign.word", { word: "stop" }),
      line(1, "campaign.word", { word: "hold" }),
    ];
    const partial = '{"at":"2026-12-20T00:00:03.000Z","kind":"verdict","data":{"partial":';
    const nextLine = line(4, "campaign.word", { word: "tail2" });
    for (const [before, after] of [
      [`${head}${midA}${tail}${tail}`, `${head}${midB}${tail}${tail}`],
      [`${head}${midA}${tail}${partial}`, `${head}${midB}${tail}${partial}`],
      [`${head}${midA}${tail}`, `${head}${midB}${tail}${nextLine}`],
    ] as const) {
      const edited = fresh();
      writeFileSync(edited, before);
      expect(readCompact(edited, TRACE_KINDS)[1]?.data.word).toBe("stop");
      await Bun.sleep(20);
      writeFileSync(edited, after);
      expect(readCompact(edited, TRACE_KINDS)[1]?.data.word).toBe("hold");
    }

    const drawPath = fresh();
    const big = "b".repeat(4000);
    for (const [version, publicInput] of [
      ["v-small-1", { n: 1 }],
      ["v-small-2", { n: 2 }],
      ["v-big-1", { n: 1, pad: big }],
      ["v-big-2", { n: 2, pad: big }],
    ] as const)
      append(drawPath, "task.proposed", {
        version,
        task: { taskId: "same-id", family: "same-fam", publicInput },
      });
    const versions = ["v-small-1", "v-small-2", "v-big-1", "v-big-2"];
    expect(publicDraw(readCompact(drawPath, TRACE_KINDS), versions, "seed")).toEqual(
      publicDraw(read(drawPath), versions, "seed"),
    );

    const keyPath = fresh();
    const [family, publicInput, hidden] = ["fam", { n: 1 }, { answer: 2 }];
    const shapes: readonly (readonly [JsonObject, JsonObject | null])[] = [
      [{ task: { taskId: "t", family, publicInput, hidden } }, { taskId: "t", family, publicInput }],
      [{ task: { taskId: "t", publicInput } }, { taskId: "t", publicInput }],
      [
        { taskId: "t", family },
        { taskId: "t", family },
      ],
      [{ family }, null],
    ];
    for (const [at, [data]] of shapes.entries())
      append(keyPath, "task.proposed", { version: `v${String(at)}`, ...data });
    for (const events of [read(keyPath), readCompact(keyPath)])
      expect(events.map((event) => publicTaskKey(event, "v"))).toEqual(
        shapes.map(([, kept]) => (kept === null ? "v" : hashJsonValue(kept))),
      );

    append(drawPath, "comparison.reported", { session: "g-1" });
    append(drawPath, "solve.started", { solve: "s-1", task: "v-small-1", harness: "h-1" });
    const memoEvents = read(drawPath);
    expect([lastReports(memoEvents).pop() !== undefined, lastReports(memoEvents).length]).toEqual([true, 1]);
    expect([solvesIn(memoEvents).pop() !== undefined, solvesIn(memoEvents).length]).toEqual([true, 1]);

    const tornPath = fresh();
    const base = line(0, "campaign.word", { word: "pad", pad: "p".repeat(70_000) });
    const committed = line(1, "campaign.word", { word: "ok" });
    const sameLenTorn = `${committed.slice(0, -2)}  `;
    expect(Buffer.byteLength(sameLenTorn)).toBe(Buffer.byteLength(committed));
    writeFileSync(tornPath, `${base}${sameLenTorn}`);
    expect([readLog(tornPath, TRACE_KINDS).torn, readCompact(tornPath, TRACE_KINDS).length]).toEqual([
      true,
      1,
    ]);
    writeFileSync(tornPath, `${base}${committed}`);
    const healed = readLog(tornPath, TRACE_KINDS);
    expect([healed.torn, healed.events.map(({ data }) => data.word)]).toEqual([false, ["pad", "ok"]]);
  });
});
