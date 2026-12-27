import { describe, expect, it } from "bun:test";
import { drawLines } from "#skills/comparison-reading/scripts/size.ts";
import { wilcoxonP } from "../src/kernel/compare.ts";
import { LOG_FILE, type LogEvent } from "../src/kernel/log.ts";
import { mkdtempSync, writeFileSync } from "../src/meta/filesystem.ts";
import { capturedJsonStringify } from "../src/meta/json-runtime.ts";
import { type JsonObject, keyIfDefined, keyIfNotNull } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { capturedExecPath } from "../src/meta/process.ts";
import { join } from "../src/meta/path.ts";
import { decodeOutput, runSync } from "../src/meta/subprocess.ts";
import { roundSolves } from "./helpers/logged-round.ts";
import { logged } from "./helpers/logged.ts";

const STARTER = "a".repeat(64);
const NEW = "b".repeat(64);
const AT = "2026-10-30T00:00:00.000Z";

function scores(wins: number, losses: number, margin = 600): number[] {
  return [...Array.from({ length: wins }, () => margin), ...Array.from({ length: losses }, () => -margin)];
}

function set(differences: readonly number[], unbilled: readonly number[] | null): JsonObject {
  const count = (sign: number) => differences.filter((one) => Math.sign(one) === sign).length;
  return {
    wins: count(1),
    losses: count(-1),
    ties: count(0),
    p: wilcoxonP(differences),
    differences: [...differences],
    ...keyIfNotNull("unbilled", unbilled === null ? null : [...unbilled]),
  };
}

describe("a promotion's starter read, split by what its tasks had been through", () => {
  const gate = (version: string, session?: string): LogEvent[] => [
    logged(AT, "task.proposed", {
      version,
      taskId: version,
      task: { taskId: version, family: "fixture", publicInput: {}, hidden: null },
      ...keyIfDefined("session", session),
    }),
    logged(AT, "task.gate", { version, gate: 1, outcome: "passed" }),
  ];
  const comparison = (
    session: string,
    sides: readonly [string, string],
    outcomes: Readonly<Record<string, string>>,
    tested: { reading: string; differences: readonly number[] },
  ): LogEvent[] => {
    const { events, terms } = roundSolves(session, sides, outcomes);
    const [old, fresh] = sides;
    return [
      logged(AT, "comparison.started", { session, old, fresh, starter: STARTER }),
      ...events,
      logged(AT, "comparison.reported", {
        session,
        old,
        fresh,
        starter: STARTER,
        level: 0.02,
        reading: tested.reading,
        noise: null,
        scored: set(tested.differences, null),
        ...terms,
      }),
    ];
  };
  const chose = Array.from({ length: 7 }, (_, nth) => `chose-${String(nth)}`);
  const log: LogEvent[] = [
    ...[...chose, "undrawn"].flatMap((task) => gate(task)),
    ...comparison("g-1", [STARTER, NEW], Object.fromEntries(chose.map((task) => [task, "FF PP"])), {
      reading: "step",
      differences: scores(7, 0),
    }),
    logged(AT, "harness.promoted", { harness: NEW, from: STARTER, rests: [] }),
    ...gate("lost", "x-1"),
    ...gate("tied", "x-2"),
    ...comparison(
      "g-2",
      [NEW, STARTER],
      {
        ...Object.fromEntries(chose.map((task) => [task, "PP FF"])),
        undrawn: "PP FF",
        lost: "FF PP",
        tied: "PP PP",
      },
      { reading: "step", differences: [...scores(1, 8), 0] },
    ),
  ];

  it("says so and exits clean on a log with no promotion, since the derived readers run it on every log", () => {
    const folder = mkdtempSync(join(tmpdir(), "starter-reads-"));
    const promoted = mkdtempSync(join(tmpdir(), "starter-reads-"));
    const promotedAt = log.findIndex(({ kind }) => kind === "harness.promoted");
    const unpromoted = log.slice(0, promotedAt).map((event) => capturedJsonStringify(event));
    writeFileSync(join(folder, LOG_FILE), `${unpromoted.join("\n")}\n`);
    writeFileSync(
      join(promoted, LOG_FILE),
      `${log.map((event) => capturedJsonStringify(event)).join("\n")}\n`,
    );
    const reads = join(import.meta.dir, "..", ".claude/skills/comparison-reading/scripts/starter-reads.ts");
    const ran = runSync([capturedExecPath, reads, folder]);
    expect(ran.exitCode).toBe(0);
    expect(decodeOutput(ran.stdout)).toContain("no promotion");
    const several = runSync([capturedExecPath, reads, folder, promoted]);
    expect(several.exitCode).toBe(0);
    expect(decodeOutput(several.stdout)).toContain("all of them");
    expect(decodeOutput(several.stdout)).toContain("in 1 campaign");
  });
});

describe("what the next comparison would score", () => {
  const HIDDEN = "hidden-canary-5e4";

  function exam(held: number, released: number, familyOf?: (at: number) => string | undefined): LogEvent[] {
    const events: LogEvent[] = [];
    const add = (kind: LogEvent["kind"], data: JsonObject) =>
      events.push({ at: `2026-10-30T00:${String(events.length).padStart(2, "0")}:00.000Z`, kind, data });
    add("contract.frozen", { contract: "c1", checker: "k1" });
    add("checker.read", { faults: [] });
    for (let at = 0; at < held + released; at += 1) {
      const [version, taskId] = [`v-${String(at)}`, `task-${String(at)}`];
      const task = {
        taskId,
        ...keyIfDefined("family", familyOf?.(at)),
        publicInput: {},
        hidden: { value: HIDDEN },
      };
      add("task.proposed", { version, taskId, task });
      add("task.gate", {
        version,
        gate: 1,
        outcome: "passed",
        reference: { valid: 1, solves: 3, billed: 0 },
      });
      add("task.state", { version, state: at < released ? "released" : "held" });
    }
    return events;
  }

  it("reports held-short below the floor without exposing task data", () => {
    const lines = drawLines(exam(5, 2), { target: 24, level: 0.02 });
    expect(lines.find((line) => line.startsWith("admission "))).toContain("refused held-short");
    for (const canary of [HIDDEN, "task-", "v-"]) expect(lines.join("\n")).not.toContain(canary);
  });

  it("threads --test sign through size.ts and surfaces test=sign + screened in reading.ts", () => {
    const sizeScript = join(import.meta.dir, "..", ".claude/skills/comparison-reading/scripts/size.ts");
    const readingScript = join(import.meta.dir, "..", ".claude/skills/comparison-reading/scripts/reading.ts");
    const scoresArg = "2,2,2,2,2,2,-2,1,1,1,-1,-1,-1,0,0,0,0,0,0";
    const wilcoxon = runSync([capturedExecPath, sizeScript, "--level", "0.05", "--scores", scoresArg]);
    const sign = runSync([
      capturedExecPath,
      sizeScript,
      ..."--level 0.05 --test sign --scores".split(" "),
      scoresArg,
    ]);
    const defaultLevel = runSync([capturedExecPath, sizeScript, "--scores", scoresArg]);
    expect([wilcoxon.exitCode, sign.exitCode, defaultLevel.exitCode]).toEqual([0, 0, 0]);
    expect(decodeOutput(wilcoxon.stdout)).toContain("(wilcoxon):");
    expect(decodeOutput(wilcoxon.stdout)).toContain("clears 0.05");
    expect(decodeOutput(sign.stdout)).toContain("(sign):");
    expect(decodeOutput(sign.stdout)).toContain("does not clear 0.05");
    expect(decodeOutput(defaultLevel.stdout)).toContain("clears 0.15");

    const dir = mkdtempSync(join(tmpdir(), "reading-sign-"));
    const diffs = [1000, 1000, 1000, 1000, 1000, 1000, -100, -100];
    const events: LogEvent[] = [
      logged(AT, "comparison.started", { session: "g-1", old: STARTER, fresh: NEW, test: "sign" }),
      logged(AT, "comparison.reported", {
        session: "g-1",
        old: STARTER,
        fresh: NEW,
        level: 0.02,
        reading: "no-step",
        screened: true,
        noise: null,
        scored: { wins: 6, losses: 2, ties: 0, p: 0.1445, differences: diffs },
      }),
    ];
    writeFileSync(join(dir, LOG_FILE), `${events.map((e) => capturedJsonStringify(e)).join("\n")}\n`);
    const ran = runSync([capturedExecPath, readingScript, dir]);
    expect(ran.exitCode).toBe(0);
    const out = decodeOutput(ran.stdout);
    expect(out).toContain("test=sign, screened after stage 1");
    expect(out).not.toContain("re-read under");

    const vetoDir = mkdtempSync(join(tmpdir(), "reading-veto-"));
    const vetoDiffs = [...Array<number>(16).fill(50), ...Array<number>(4).fill(-20)];
    const vetoEvents: LogEvent[] = [
      logged(AT, "comparison.started", { session: "g-veto", old: STARTER, fresh: NEW, test: "sign" }),
      logged(AT, "comparison.reported", {
        session: "g-veto",
        old: STARTER,
        fresh: NEW,
        level: 0.05,
        reading: "no-step",
        scored: { wins: 16, losses: 4, ties: 0, p: 0.0059, differences: vetoDiffs, vetoed: true },
        noise: { wins: 16, losses: 4, ties: 0, p: 0.0059, differences: vetoDiffs, flips: 0, vetoed: true },
      }),
    ];
    writeFileSync(join(vetoDir, LOG_FILE), `${vetoEvents.map((e) => capturedJsonStringify(e)).join("\n")}\n`);
    const vetoRan = runSync([capturedExecPath, readingScript, vetoDir]);
    expect(vetoRan.exitCode).toBe(0);
    const vetoOut = decodeOutput(vetoRan.stdout);
    expect(vetoOut).toContain("isStepResult, vetoed): no-step, as recorded");
    expect(vetoOut).toContain("no step (vetoed by material regression)");
    expect(vetoOut).toContain("no false positive");
    expect(vetoOut).not.toContain("wins to spare");
    expect(vetoOut).not.toContain("0 of its largest losses");

    const thriftDir = mkdtempSync(join(tmpdir(), "reading-thrift-"));
    const flatDiffs = Array<number>(16).fill(0);
    const thriftEvents: LogEvent[] = [
      logged(AT, "comparison.started", {
        session: "g-thrift",
        old: STARTER,
        fresh: NEW,
        priced: true,
        margin: true,
        thrift: true,
      }),
      logged(AT, "comparison.reported", {
        session: "g-thrift",
        old: STARTER,
        fresh: NEW,
        level: 0.15,
        reading: "step",
        scored: { wins: 0, losses: 0, ties: 16, p: 1, differences: flatDiffs, thrifty: true },
        noise: { wins: 0, losses: 0, ties: 16, p: 1, differences: flatDiffs, flips: 0, thrifty: true },
      }),
    ];
    writeFileSync(
      join(thriftDir, LOG_FILE),
      `${thriftEvents.map((e) => capturedJsonStringify(e)).join("\n")}\n`,
    );
    const thriftRan = runSync([capturedExecPath, readingScript, thriftDir]);
    expect(thriftRan.exitCode).toBe(0);
    const thriftOut = decodeOutput(thriftRan.stdout);
    expect(thriftOut).toContain("isStepResult, thrifty): step, as recorded");
    expect(thriftOut).toContain("a step (cheaper, no loss seen)");
    expect(thriftOut).toContain("false positive");
  });
});
