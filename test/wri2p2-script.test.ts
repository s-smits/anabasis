import { afterAll, describe, expect, it } from "bun:test";
import {
  forecastOf,
  LAUNCH_TEXTS,
  longRested,
  promptDrift,
  stepOf,
  unfrozen,
} from "#skills/run-improvement-campaign/scripts/wri2p2.ts";
import { pulse } from "#tools/runs/pulse.ts";
import { promptOpeningOf, type Run } from "#tools/runs/registry.ts";
import { reportLine, progressOf as rowOf, triggerOf } from "#tools/runs/summary.ts";
import { idsOf, openForecasts, outcomesOf } from "#tools/wri/findings.ts";
import type { LogEvent } from "../src/kernel/log.ts";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import { hashJsonValue } from "../src/meta/digest.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { capturedExecPath, capturedSpawn } from "../src/meta/process.ts";
import { join } from "../src/meta/path.ts";

const folders: string[] = [];
const live = { name: "r", host: "here", live: true };
const HOUR = 3_600_000;
const OPENED = Date.parse("2026-11-04T00:00:00.000Z");

afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

function scratch(): string {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-wri2p2-")));
  folders.push(folder);
  return folder;
}

const at = (hours: number) => new Date(OPENED + hours * HOUR).toISOString();
const event = (hours: number, kind: LogEvent["kind"], data: JsonObject = {}): LogEvent => ({
  at: at(hours),
  kind,
  data,
});
const opening = (hours = 0) => event(hours, "campaign.opened");
const reported = (hours: number, wins: number, losses: number, ties: number, reading = "no-step") =>
  event(hours, "comparison.reported", {
    session: `g-${String(hours)}`,
    reading,
    scored: { wins, losses, ties },
  });
const promotedEvents = (count: number) => [
  opening(),
  ...Array.from({ length: count }, (_, idx) =>
    event(idx + 1, "harness.promoted", { harness: String(idx + 1).repeat(8) }),
  ),
];

describe("the trigger across promotions 0..5 and non-promotion bounds", () => {
  it("opens at every promotion 1..5, at an all-tied comparison, or at 12 hours, and never before", () => {
    const now = OPENED + 3 * HOUR;
    const short = [opening(), reported(2, 3, 1, 4)];
    expect(triggerOf(rowOf(live, short, now))).toBeNull();
    expect(triggerOf(rowOf(live, promotedEvents(1), now))).toBe("1 promotion");
    for (const count of [2, 3, 4, 5]) {
      expect(triggerOf(rowOf(live, promotedEvents(count), now))).toBe(`${String(count)} promotions`);
    }
    const tied = rowOf(live, [opening(), reported(2, 0, 0, 8)], now);
    expect(triggerOf(tied)).toBe("all tasks tied in comparison");
    expect(triggerOf(rowOf(live, short, OPENED + 13 * HOUR))).toBe("13.0 h since opening");
  });

  it("reads a comparison that scored nothing as no tie, since it tested nothing", () => {
    const unscored = [opening(), reported(2, 0, 0, 0, "not-scored")];
    expect(triggerOf(rowOf(live, unscored, OPENED + 3 * HOUR))).toBeNull();
  });

  it("opens on an ablation pause or 2 comparisons with 0 promotions", () => {
    const now = OPENED + 5 * HOUR;
    const twoNoStep = [opening(), reported(1, 2, 1, 5), reported(2, 3, 2, 3)];
    expect(triggerOf(rowOf(live, twoNoStep, now))).toBe("2 comparisons with 0 promotions");
    const settledAndReverted = [
      opening(),
      event(1, "comparison.reported", {
        session: "g-1",
        reading: "no-step",
        scored: { wins: 2, losses: 1, ties: 5 },
      }),
      event(2, "comparison.reported", {
        session: "g-1",
        reading: "no-step",
        scored: { wins: 2, losses: 1, ties: 5 },
      }),
      event(2, "harness.promoted", { harness: "1".repeat(8) }),
      event(3, "harness.reverted", { harness: "0".repeat(8), from: "1".repeat(8) }),
    ];
    expect(rowOf(live, settledAndReverted, now)).toMatchObject({ compared: 1, promotions: 0 });

    const pausedLog = [
      opening(),
      event(1, "build.started", { session: "b-1" }),
      event(2, "campaign.word", {
        word: "pause",
        why: "--ablation (4 comparisons, 0 promotions)",
        after: "ablation",
      }),
      event(3, "build.finished", { session: "b-1", ended: "stopped" }),
    ];
    const pausedRow = rowOf(live, pausedLog, now);
    expect(pausedRow.ablationPaused).toBe(true);
    expect(triggerOf(pausedRow)).toBe("ablation pause");

    const endedAfterPause = [...pausedLog, event(4, "campaign.ended", { ending: "stop" })];
    expect(rowOf({ ...live, live: false }, endedAfterPause, now).ablationPaused).toBe(false);
    expect(triggerOf(rowOf({ ...live, live: false }, endedAfterPause, now))).toBeNull();
    const draftedAfterPause = [...pausedLog, event(4, "draft.started", { session: "d-2" })];
    expect(rowOf(live, draftedAfterPause, now).ablationPaused).toBe(false);
  });

  it("opens on a run that closed after a comparison, and not on one that never compared", () => {
    const closed = [opening(), reported(1, 1, 1, 0), event(2, "campaign.ended", { ending: "stop" })];
    expect(triggerOf(rowOf({ ...live, live: false }, closed, OPENED))).toBe("closed (stop)");
    const empty = [opening(), event(1, "campaign.ended", { ending: "exam" })];
    expect(triggerOf(rowOf({ ...live, live: false }, empty, OPENED))).toBeNull();
  });
});

describe("the step a run is due", () => {
  const row = { name: "r1", live: true, compared: 1 };
  const read = { path: "p.md", open: [], unread: [] };
  const rested = { ...row, live: false };

  it("names each comparison nobody wrote a reading for, on a live and on a rested run", () => {
    const unread = { ...read, unread: ["g-1 8-3-9"] };
    const line = 'read · r1 · g-1 8-3-9 · no "Read" line for it in predictions/p.md';
    for (const each of [row, rested, { ...row, ablationPaused: true }])
      expect(stepOf(each, "1 promotion", unread)).toBe(line);
    expect(stepOf(row, null, unread)).toBe(line);
    expect(stepOf(row, "1 promotion", read)).toBeNull();
  });

  it("asks to look at a live run that is slow to its first comparison, and at no other", () => {
    expect(stepOf({ ...row, compared: 0 }, "13.0 h since opening", read)).toBe(
      "look · r1 · 13.0 h since opening, no comparison yet",
    );
    expect(stepOf({ ...row, compared: 0 }, null, read)).toBeNull();
    expect(stepOf(row, "13.0 h since opening", read)).toBeNull();
  });

  it("asks to look once a drafting session ended without an accepted exam, until one is accepted", () => {
    const drafted = (count: number) => [
      opening(),
      ...Array.from({ length: count }, (_, idx) => event(idx + 1, "draft.finished")),
    ];
    const line = (events: LogEvent[]) => stepOf({ ...row, compared: 0 }, unfrozen(events), read);
    expect(line(drafted(0))).toBeNull();
    expect(line(drafted(1))).toBe(
      "look · r1 · 1 drafting session ended without an accepted exam, no comparison yet",
    );
    expect(line(drafted(2))).toContain("2 drafting sessions ended");
    expect(line([...drafted(2), event(3, "contract.frozen")])).toBeNull();
  });

  it("asks a rested run for its open forecasts, says when it can read none, and is quiet once they are settled", () => {
    const open = { ...read, open: ["f1", "f3"] };
    const settle = "settle · r1 · ablation pause · f1, f3 still open in predictions/p.md";
    expect(stepOf(rested, "ablation pause", open)).toBe(settle);
    expect(stepOf({ ...row, ablationPaused: true }, "ablation pause", open)).toBe(settle);
    expect(stepOf(rested, "ablation pause", read)).toBeNull();
    expect(stepOf(rested, "closed (stop)", { ...read, open: null })).toBe(
      "settle · r1 · closed (stop) · no forecast this command can read in predictions/p.md",
    );
    expect(stepOf(row, "1 promotion", open)).toBeNull();
    expect(stepOf(rested, null, open)).toBe("settle · r1 · closed · f1, f3 still open in predictions/p.md");
  });

  it("asks a run that closed without a comparison for the forecasts it has, and for no missing file", () => {
    const early = { ...rested, compared: 0 };
    expect(stepOf(early, null, { ...read, open: ["f1"] })).toBe(
      "settle · r1 · closed · f1 still open in predictions/p.md",
    );
    expect(stepOf(early, null, { ...read, open: null })).toBeNull();
  });
});

describe("the forecast of a run", () => {
  const events = [opening(), reported(1, 8, 3, 9), reported(2, 11, 4, 5)];
  const claim = "**f1.** It holds.\n\nOutcome: pending\n";

  it("is the file of its name, else the one whose Runs line names it, never one that only mentions it", () => {
    const folder = scratch();
    const own = join(folder, "r1.md");
    expect(forecastOf(folder, "r1", events)).toEqual({
      path: own,
      open: null,
      unread: ["g-1 8-3-9", "g-2 11-4-5"],
    });
    writeFileSync(join(folder, "earlier.md"), `Runs: \`r1-r2\`\nBetter than \`r1\`?\n${claim}`);
    expect(forecastOf(folder, "r1", events).path).toBe(own);
    const joint = join(folder, "joint.md");
    writeFileSync(joint, `Runs: \`r0\`, \`r1\`\n${claim}`);
    expect(forecastOf(folder, "r1", events)).toMatchObject({ path: joint, open: ["f1"] });
    writeFileSync(own, "| Claim | Chance |\n| --- | --- |\n| It holds | 55% |\n");
    expect(forecastOf(folder, "r1", events)).toMatchObject({ path: own, open: null });
    expect(forecastOf(join(folder, "none"), "r1", []).open).toBeNull();
  });

  it("asks a run that rested for days only for the forecasts somebody wrote and left open", () => {
    const folder = scratch();
    expect(longRested(folder, "r1")).toEqual([]);
    writeFileSync(join(folder, "joint.md"), `Runs: \`r0\`, \`r1\`\n${claim}`);
    expect(longRested(folder, "r1")).toEqual([
      "settle · r1 · closed · f1 still open in predictions/joint.md",
    ]);
    writeFileSync(join(folder, "r1.md"), claim.replace("pending", "refuted, 2 of 9"));
    expect(longRested(folder, "r1")).toEqual([]);
  });

  it("counts a comparison as read once a line names it and the run, not another run or comparison", () => {
    const folder = scratch();
    const unread = (text: string) => {
      writeFileSync(join(folder, "r1.md"), text);
      return forecastOf(folder, "r1", events).unread;
    };
    expect(unread("Read g-1 of `r1`: go on, because it has room.\n")).toEqual(["g-2 11-4-5"]);
    expect(unread("Read g-1 of `r2`: go on.\nWe read g-2 of `r1`.\n")).toHaveLength(2);
    expect(unread("Read g-10 of `r1`: go on.\n")).toHaveLength(2);
    expect(unread("Read g-1 of `r1`: go on.\nRead g-2 of `r1`: it rests.\n")).toEqual([]);
  });
});

describe("a domain's prompt", () => {
  it("warns when the text to launch is not the one the newest run of its domain opened with", () => {
    const folder = scratch();
    const run = (name: string, hours: number, prompt: string, project?: string): Run => {
      const path = join(folder, `${name}.jsonl`);
      const data = { prompt, ...(project === undefined ? {} : { project }) };
      writeFileSync(path, `${JSON.stringify(event(hours, "campaign.opened", data))}\n`);
      return { name, tree: folder, path };
    };
    const runs = [
      run("jobstat-fresh-opus-r2-x", 2, "new"),
      run("jobstat-fresh-opus-r1-x", 1, "old"),
      run("sim-jobstat-fresh-x", 3, "tried"),
      run("jobstat-fresh-opus-r4-x", 5, "other work", "truss-fresh"),
      run("buffer-fresh-opus-r1-x", 1, "same"),
    ];
    const drift = (...texts: [string, string][]) => promptDrift(runs, new Map(texts));
    expect(drift(["jobstat", "new"], ["buffer", "same"], ["truss", "never ran"])).toEqual([]);
    const lines = drift(["jobstat", "old"], ["buffer", "same"]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toStartWith("prompt-drift · jobstat · the text to launch (");
    expect(lines[0]).toContain("is not the one jobstat-fresh-opus-r2-x opened with (");
    expect([...LAUNCH_TEXTS.keys()]).toContain("jobstat");

    const bigLog = join(scratch(), "big.jsonl");
    const bigPrompt = "x".repeat(70_000);
    writeFileSync(bigLog, `${JSON.stringify(event(0, "campaign.opened", { prompt: bigPrompt }))}\n`);
    const parsed = promptOpeningOf(bigLog);
    expect(parsed?.opened).toBe(OPENED);
    expect(parsed?.promptHash).toMatch(/^[0-9a-f]{64}$/u);
  });
});

describe("prediction forms", () => {
  type Form = (id: string, outcome: string, outside: boolean) => string;
  const table: Form = (id, outcome, outside) =>
    `| id | group | claim | outcome |\n| --- | --- | --- | --- |\n| ${id} | ${outside ? "outside" : "first"} | holds | ${outcome} |\n`;
  const written =
    (mark: string): Form =>
    (id, outcome, outside) =>
      `${mark}**${id}.** The work gets better.\nWrong if: it does not.\n\nOutcome${outside ? " (outside)" : ""}: ${outcome}\n`;
  const forms = [table, written(""), written("- "), written("2. "), written("### ")];

  it("reads the same forecasts from a table, a paragraph, a list or headings, alone or mixed", () => {
    for (const form of forms) {
      for (const other of forms) {
        const text = [
          form("f1", "confirmed, 5 of 8 at 14:02 UTC", false),
          other("f2", "pending", true),
          form("f3", "not observed", false),
        ].join("\n");
        expect(idsOf(text).toSorted()).toEqual(["f1", "f2", "f3"]);
        expect(Object.fromEntries(outcomesOf(text))).toEqual({
          f1: "confirmed",
          f2: "pending",
          f3: "not-observed",
        });
        expect(openForecasts(text, 0)).toEqual([]);
        expect(openForecasts(text, 9)).toEqual(["f3"]);
        expect(openForecasts(`${text}\nLog events at resolution: 9\n`, 9)).toEqual([]);
      }
    }
  });

  it("keeps a forecast open until its outcome is one of the four settled words", () => {
    for (const [outcome, open] of [
      ["pending", true],
      ["probably", true],
      ["", true],
      ["held, 7 of 7", false],
      ["holds, 0 of 25", false],
      ["falsified", false],
      ["inconclusive ($66 between $55 and $75)", false],
      ["**refuted**", false],
    ] as const) {
      for (const form of forms) {
        expect(openForecasts(form("f1", outcome, false), 5)).toEqual(open ? ["f1"] : []);
        expect(openForecasts(form("f1", outcome, true), 5)).toEqual([]);
      }
    }
  });

  it("reads a forecast whose title stands inside the bold mark", () => {
    const text = "**t1. Stronger rivals.** A median of 0.80.\n\nOutcome: pending\n";
    expect(openForecasts(text, 0)).toEqual(["t1"]);
  });

  it("leaves a bold id without its own outcome as prose", () => {
    expect(idsOf("- **B7** (an earlier repair) is unread\n\n**f1.** No outcome follows.\n")).toEqual([]);
    expect(idsOf("**f1.** Claim.\n\n## Notes\nOutcome: pending\n")).toEqual([]);
  });
});

const UNTIL = join(import.meta.dir, "../.claude/skills/run-improvement-campaign/scripts/until.ts");

describe("pulse per-promotion surfacing and until.ts :next chaining", () => {
  it("surfaces every promotion 1..4 as a decision point and 5 as investigation due without re-firing", () => {
    const root = scratch();
    const log = join(root, "camp", "log.jsonl");
    const run: Run = { name: "camp", path: log, tree: root };
    const life = { writing: true, kept: false };

    const e0 = [opening()];
    const l0 = pulse(run, e0, life, undefined, { now: OPENED + HOUR });
    expect(l0.seen.due).toBe(false);

    const e1 = promotedEvents(1);
    const l1 = pulse(run, e1, life, l0.seen, { now: OPENED + 2 * HOUR });
    expect(l1.said.join("\n")).toContain("⚠ decision point, 1 promotion:");
    expect(l1.seen.due).toBe("1 promotion");

    const l1Repeat = pulse(run, e1, life, l1.seen, { now: OPENED + 3 * HOUR });
    expect(l1Repeat.said.join("\n")).not.toContain("decision point");

    const e4 = promotedEvents(4);
    const l4 = pulse(run, e4, life, l1Repeat.seen, { now: OPENED + 4 * HOUR });
    expect(l4.said.join("\n")).toContain("⚠ decision point, 4 promotions:");

    const e5 = promotedEvents(5);
    const l5 = pulse(run, e5, life, l4.seen, { now: OPENED + 5 * HOUR });
    expect(l5.said.join("\n")).toContain("⚠ investigation due, 5 promotions:");

    const eReverted = [...e1, event(2, "harness.reverted", { harness: "0".repeat(8), from: "1".repeat(8) })];
    expect(pulse(run, eReverted, life, undefined, { now: OPENED + 6 * HOUR }).status).not.toContain(
      "1 promoted",
    );
  });

  it("shows how many tasks wait for the comparison, and says once when the plain agent leaves little room", () => {
    const run: Run = { name: "camp-room", path: join(scratch(), "log.jsonl"), tree: "/" };
    const life = { writing: true, kept: false };
    const plain = (version: string) => ({
      task: version,
      side: "calibrate",
      harness: "s",
      model: "m",
      prices: { m: {} },
    });
    const task = (version: string, session: string | undefined, score: number | null): LogEvent[] => [
      event(0.3, "task.proposed", {
        version,
        taskId: version,
        ...(session === undefined ? {} : { session }),
      }),
      event(0.3, "task.gate", { version, gate: 1, outcome: "passed" }),
      ...(score === null
        ? []
        : [
            event(0.35, "condition.recorded", {
              id: hashJsonValue(plain(version)),
              condition: plain(version),
            }),
            event(0.4, "solve.started", {
              solve: `s-${version}`,
              comparison: session ?? "d-1",
              task: version,
              condition: hashJsonValue(plain(version)),
            }),
            event(0.4, "verdict", { solve: `s-${version}`, task: version, kind: "pass", objective: score }),
            event(0.4, "solve.finished", { solve: `s-${version}`, ending: { outcome: "pass" } }),
          ]),
    ];
    const written = (scores: readonly (number | null)[], scale = "unit") => [
      opening(),
      event(0.05, "campaign.setting", { target: 8 }),
      event(0.1, "draft.started", { session: "d-1" }),
      event(0.1, "exam.drafted", {
        session: "d-1",
        draft: { objective: { quantity: "share", direction: "higher", scale } },
      }),
      ...task("example", undefined, 0.2),
      event(0.2, "contract.frozen"),
      event(0.2, "task.state", { version: "example", state: "released" }),
      event(0.25, "exam.started", { session: "x-1" }),
      ...scores.flatMap((score, nth) => task(`t-${String(nth)}`, "x-1", score)),
    ];
    const look = (scores: readonly (number | null)[], before?: Parameters<typeof pulse>[3]) =>
      pulse(run, written(scores), life, before, { now: OPENED + HOUR });

    expect(look([]).status).toContain("0 of 8 tasks ready to compare (0 hard, 0 easy, 0 untried) · $");
    const three = look([0.4, 0.95, 0.9, null]);
    expect(three.status).toContain(
      "4 of 8 tasks ready to compare (1 hard, 2 easy, 1 untried), the plain agent fell short on 1 of 3 new tasks",
    );
    expect(three.said.join("\n")).not.toContain("little room");
    expect(look([0.4, 1, 1, 1], three.seen).said.join("\n")).not.toContain("little room");
    const little = look([0.95, 1, 1, 1], three.seen);
    expect(little.said).toContain("⚠ little room: the plain agent fell short on 0 of 4 new tasks");
    expect(look([0.95, 1, 1, 1, 1], little.seen).said).toEqual([]);
    const roomier = look([0.4, 0.4, 1, 1], little.seen);
    expect(look([0.4, 1, 1, 1, 1], roomier.seen).said).toEqual([]);

    const later = (tail: readonly LogEvent[], before = little.seen) =>
      pulse(run, [...written([0.4, 0.4, 1, 1]), ...tail], life, before, { now: OPENED + 3 * HOUR });
    const compared = [
      event(1, "comparison.started", { session: "g-1" }),
      event(1.1, "comparison.reported", { session: "g-1", reading: "no-step" }),
    ];
    const second = [1, 1, 1, 0.2, 1].flatMap((score, nth) => task(`u-${String(nth)}`, "x-2", score));
    expect(later(compared).status).not.toContain("new task");
    expect(later(compared.slice(0, 1)).status).not.toContain("ready to compare");
    expect(later([...compared, ...second]).said).toContain(
      "⚠ little room: the plain agent fell short on 1 of 5 new tasks",
    );
    const repaired = event(1.3, "referee.repair", { from: "u-3", to: "u-4" });
    expect(later([...compared, ...second, repaired]).status).toContain("fell short on 0 of 4 new tasks");

    const unscaled = pulse(run, written([null, null], "none"), life, undefined, { now: OPENED + HOUR });
    expect(unscaled.status).toContain("· 2 of 8 tasks ready to compare · $");
    expect(
      pulse(run, written([0.4]), { writing: false, kept: false }, undefined, { now: OPENED }).status,
    ).not.toContain("ready to compare");
  });

  it("names the last event only after five silent minutes, and the lead beside a comparison's tally", () => {
    const run: Run = { name: "camp-lead", path: join(scratch(), "log.jsonl"), tree: "/" };
    const after = (minutesLater: number) =>
      pulse(run, [opening()], { writing: true, kept: false }, undefined, {
        now: OPENED + (minutesLater * HOUR) / 60,
      }).status;
    expect(after(4.9)).not.toContain("last event");
    expect(after(5)).toContain("0.1 h since the start · 5m since the last event");
    const closed = pulse(
      run,
      [opening(), event(2, "build.started")],
      { writing: false, kept: false },
      undefined,
      { now: OPENED + 9 * HOUR },
    );
    expect(closed.status).toContain("ran 2.0 h · 420m since the last event");
    expect(pulse(run, [], { writing: false, kept: false }, undefined, { now: OPENED }).status).toContain(
      "no events",
    );
    const read = (
      old: string | undefined,
      differences: readonly number[],
      starter: string | undefined = "s",
    ) =>
      reportLine({
        reading: "no-step",
        ...(old === undefined ? {} : { old }),
        ...(starter === "" ? {} : { starter }),
        level: 0.15,
        scored: { wins: 1, losses: 1, ties: 0, differences },
      });
    expect(read("s", [100, -40])).toContain("mean lead +0.030 over the plain agent");
    expect(read("h", [40, -100])).toContain("mean lead -0.030 over the reference harness");
    expect(read("s", [-1, 0, 0])).toContain("mean lead +0.000 over the plain agent");
    expect(read(undefined, [100, -40], "")).toContain("over the reference harness");
    expect(reportLine({ reading: "no-step", scored: { wins: 0, losses: 0, ties: 0 } })).not.toContain("lead");
  });

  it("keeps showing a Builder that a restart resumed, and leaves out a session that a restart left behind", () => {
    const folder = scratch();
    const run: Run = { name: "camp-again", path: join(folder, "log.jsonl"), tree: folder };
    const stage = (relaunched: number) => {
      writeFileSync(join(folder, "launch-run-2.json"), JSON.stringify({ at: at(relaunched) }));
      const log = [
        opening(),
        event(0.1, "build.started", { session: "b-1" }),
        event(0.1, "exam.started", { session: "x-1" }),
        event(0.2, "exam.turn", { session: "x-1" }),
        event(1, "campaign.move", { move: "build" }),
        event(1.1, "build.turn", { session: "b-1" }),
      ];
      return pulse(run, log, { writing: true, kept: false }, undefined, { now: OPENED + 2 * HOUR }).status;
    };
    expect(stage(0)).toContain("camp-again  build b-1 turn 1 + exam x-1 turn 1 ·");
    expect(stage(0.9)).toContain("camp-again  build b-1 turn 1 ·");
    expect(stage(1.1)).toContain("camp-again  build b-1 turn 1 ·");
    expect(stage(1.5)).toContain("camp-again  working ·");
  });

  it("reports exact stage, concurrent sessions, comparison progress, armed pauses, troubles, and harness footprint", () => {
    const root = scratch();
    const runDir = join(root, "camp-stage");
    const log = join(runDir, "log.jsonl");
    const digest = "abcdef0123456789";
    mkdirSync(join(runDir, "states", digest, ".toolchain", "bin"), { recursive: true });
    mkdirSync(join(runDir, "states", digest, ".toolchain", "docs"), { recursive: true });
    writeFileSync(join(runDir, "states", digest, ".toolchain", "bin", "calc"), "#!/bin/sh\necho ok\n", {
      mode: 0o755,
    });
    writeFileSync(join(runDir, "states", digest, ".toolchain", "docs", "guide.md"), "# guide\n");
    const run: Run = { name: "camp-stage", path: log, tree: root };
    const liveLife = { writing: true, kept: false };

    const draftEvents = [
      opening(),
      event(0.1, "draft.started", { session: "d-1", model: "claude/opus" }),
      event(0.2, "draft.turn", { session: "d-1" }),
      event(0.3, "draft.turn", { session: "d-1" }),
    ];
    expect(pulse(run, draftEvents, liveLife, undefined, { now: OPENED + HOUR }).status).toContain(
      "camp-stage  draft d-1 turn 2",
    );

    const calibratingEvents = [
      ...draftEvents,
      event(0.32, "solve.started", { solve: "cal-1", comparison: "d-1", task: "ex-1", condition: "c0" }),
      event(0.33, "solve.finished", { solve: "cal-1", ending: { outcome: "pass" } }),
      event(0.34, "solve.started", { solve: "cal-2", comparison: "d-1", task: "ex-2", condition: "c0" }),
    ];
    const calLook = pulse(run, calibratingEvents, liveLife, undefined, { now: OPENED + HOUR });
    expect(calLook.status).toContain("draft d-1 turn 2 (calibrating 1) · cal 1 pass, 1 running");

    const auditingEvents = [
      ...calibratingEvents,
      event(0.35, "solve.finished", { solve: "cal-2", ending: { outcome: "pass" } }),
      event(0.36, "draft.call", {
        session: "d-1",
        tool: "draft_exam",
        text: "The draft does not stand. 1 fault:\n- [headroom] Unaided baseStarter already matched or saturated accept controls on 2/3 calibrated draft tasks",
      }),
      event(0.37, "referee.turn", { reader: "draft-d-1-1", turn: 1 }),
    ];
    const auditLook = pulse(run, auditingEvents, liveLife, calLook.seen, { now: OPENED + HOUR });
    expect(auditLook.status).toContain("draft d-1 turn 2 (auditing) · cal 2 pass");
    expect(auditLook.said).toContain("⚠ draft d-1 headroom blocked (2/3 saturated)");

    const buildAndExam = [
      ...draftEvents,
      event(0.4, "draft.finished", { session: "d-1", ended: "stands", seconds: 60, billed: 0.5 }),
      event(0.5, "build.started", { session: "b-1", model: "claude/opus" }),
      event(0.6, "build.turn", { session: "b-1" }),
      event(0.7, "exam.started", { session: "x-1", model: "claude/opus" }),
      event(0.8, "exam.turn", { session: "x-1" }),
      event(0.9, "build.turn", { session: "b-1" }),
    ];
    expect(pulse(run, buildAndExam, liveLife, undefined, { now: OPENED + HOUR }).status).toContain(
      "camp-stage  build b-1 turn 2 + exam x-1 turn 1",
    );

    const afterExamAndCompare = [
      ...buildAndExam,
      event(1, "exam.finished", { session: "x-1", proposed: 2, held: ["t1"], refused: ["t2"] }),
      event(1.1, "comparison.started", {
        session: "g-1",
        old: "starter",
        fresh: digest,
        starter: "starter",
        tasks: ["t1", "t2"],
        solves: 1,
        level: 0.02,
      }),
      event(1.2, "solve.started", { solve: "s-1", comparison: "g-1", task: "t1", condition: "c1" }),
      event(1.3, "solve.finished", { solve: "s-1", ending: { outcome: "pass", kind: "valid" } }),
      event(1.4, "solve.started", { solve: "s-2", comparison: "g-1", task: "t1", condition: "c2" }),
      event(1.5, "solve.finished", {
        solve: "s-2",
        ending: { outcome: "non-result", kind: "provider", reason: "529" },
      }),
      event(1.6, "campaign.word", { word: "pause", after: "reported", base: 0 }),
    ];
    const beforePause = afterExamAndCompare.slice(0, -1);
    const prevLook = pulse(run, beforePause, liveLife, undefined, { now: OPENED + 2 * HOUR });
    expect(prevLook.status).toContain("camp-stage  compare g-1 1/4");
    expect(prevLook.status).not.toContain("pause armed");

    const duringCompare = pulse(run, afterExamAndCompare, liveLife, prevLook.seen, {
      now: OPENED + 2 * HOUR,
    });
    expect(duringCompare.status).toContain("camp-stage  compare g-1 1/4");
    expect(duringCompare.status).toContain("pause armed (reported)");
    expect(duringCompare.said).toContain("· pause armed (reported)");

    const nextPauseEvents = [
      ...beforePause,
      event(1.55, "campaign.setting", { minutes: 8, turns: 60 }),
      event(1.6, "campaign.word", { word: "pause", why: "runs pause --after next" }),
    ];
    const nextPauseActive = pulse(run, nextPauseEvents, liveLife, prevLook.seen, {
      now: OPENED + 1.65 * HOUR,
    });
    expect(nextPauseActive.status).toContain("pause armed (next)");
    expect(nextPauseActive.said).toContain("· pause armed (next)");
    const nextPauseExpired = pulse(run, nextPauseEvents, liveLife, nextPauseActive.seen, {
      now: OPENED + 1.9 * HOUR,
    });
    expect(nextPauseExpired.status).not.toContain("pause armed");
    expect(nextPauseExpired.seen.pause).toBeUndefined();

    const laterReportedPause = [
      ...nextPauseEvents,
      event(1.95, "campaign.word", { word: "pause", after: "reported", base: 0 }),
      event(2, "comparison.reported", {
        session: "g-1",
        reading: "no-step",
        scored: { wins: 1, losses: 0, ties: 1 },
      }),
    ];
    const afterLaterReport = pulse(run, laterReportedPause, liveLife, nextPauseExpired.seen, {
      now: OPENED + 2.01 * HOUR,
    });
    expect(afterLaterReport.status).not.toContain("pause armed");
    expect(afterLaterReport.seen.pause).toBeUndefined();

    const waitingEvents = [
      ...afterExamAndCompare,
      event(1.7, "campaign.waited", { for: "provider", ms: 3.3 * HOUR, build: "b-1" }),
    ];
    expect(pulse(run, waitingEvents, liveLife, undefined, { now: OPENED + 2 * HOUR }).status).toContain(
      "camp-stage  waiting for provider until 2026-11-04T05:00Z",
    );

    const resumedBuild = [
      ...afterExamAndCompare,
      event(1.8, "comparison.reported", {
        session: "g-1",
        reading: "no-step",
        scored: { wins: 1, losses: 0, ties: 1 },
      }),
      event(1.85, "comparison.reported", {
        session: "g-1",
        reading: "no-step",
        settled: { labelled: 1, defects: 0 },
        scored: { wins: 1, losses: 0, ties: 1 },
      }),
      event(1.9, "build.turn", { session: "b-1" }),
    ];
    const afterReport = pulse(run, resumedBuild, liveLife, undefined, { now: OPENED + 2 * HOUR });
    expect(afterReport.status).toContain("camp-stage  build b-1 turn 3");
    expect(afterReport.status).toContain("1 compared");
    expect(afterReport.status).not.toContain("2 compared");
    expect(afterReport.status).not.toContain("pause armed (reported)");

    const badDigest = "deadbeef12345678";
    mkdirSync(join(runDir, "states", badDigest, ".toolchain"), { recursive: true });
    writeFileSync(join(runDir, "states", badDigest, ".toolchain", "bin"), "not-a-directory\n");

    const troubleEvents = [
      ...resumedBuild,
      event(2, "build.compacted", { session: "b-1" }),
      event(2.1, "exam.compacted", { session: "x-1", error: "prompt too long" }),
      event(2.2, "referee.finding", { task: "t1", ruling: "check-defect", reason: "bad assert" }),
      event(2.3, "referee.finding", { task: "t2", ruling: "solver-fail", reason: "wrong output" }),
      event(2.4, "referee.draft", { session: "d-1", verdict: "defects", summary: "broken check" }),
      event(2.42, "referee.refused", { task: "t3", why: "missing probe" }),
      event(2.44, "referee.draft.refused", {
        session: "d-1",
        why: "missing evidence",
        reason: "proposed verdict",
      }),
      event(2.45, "referee.draft.refused", { session: "d-2", reason: "timeout" }),
      event(2.46, "harness.reverted", { harness: "starter", from: digest }),
      event(2.5, "task.gate", { version: "v1", outcome: "refused" }),
      event(2.6, "task.gate", { version: "v2", outcome: "refused" }),
      event(2.7, "task.gate", { version: "v3", outcome: "refused" }),
      event(2.75, "build.finished", { session: "b-0", ended: "finished", changed: true, harness: badDigest }),
      event(2.8, "build.finished", {
        session: "b-1",
        ended: "finished",
        changed: true,
        harness: digest,
        environmentNotes: ["uv cache missing"],
      }),
    ];
    const troublePulse = pulse(run, troubleEvents, liveLife, afterReport.seen, { now: OPENED + 3 * HOUR });
    const joined = troublePulse.said.join("\n");
    expect(joined).toContain("⚠ compaction failed: exam ×1");
    expect(joined).toContain("⚠ environment note (build: uv cache missing)");
    expect(joined).toContain("⚠ 3 tasks refused at gate");
    expect(joined).toContain("⚠ Referee ruled check-defect on t1: bad assert");
    expect(joined).toContain("· Referee on t2: wrong output");
    expect(joined).toContain("⚠ Referee audited draft d-1 (defects): broken check");
    expect(joined).toContain("⚠ Referee refused on t3: missing probe");
    expect(joined).toContain("⚠ Referee draft audit refused on d-1: missing evidence");
    expect(joined).toContain("⚠ Referee draft audit refused on d-2: timeout");
    expect(joined).toContain("⚠ harness reverted to starter (from abcdef01)");
    expect(joined).toContain("◆ harness abcdef01 footprint: 1 program, 1 doc");
    expect(joined).not.toContain("deadbeef");

    const reportedWithTally = pulse(
      run,
      [
        ...afterExamAndCompare,
        event(1.8, "comparison.reported", {
          session: "g-1",
          reading: "step",
          scored: { wins: 8, losses: 1, ties: 11 },
        }),
      ],
      liveLife,
      duringCompare.seen,
      { now: OPENED + 2 * HOUR },
    );
    expect(reportedWithTally.said.join("\n")).toContain("◆ reported step 8-1-11");
  });

  it("until.ts --quiet wakes on a log without a new event, and leaves one that still moves to the hour limit", async () => {
    const dir = join(scratch(), "silent-run");
    mkdirSync(dir, { recursive: true });
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const waited = async (file: string, lastMinutesAgo: number, ...more: JsonObject[]) => {
      const log = join(dir, file);
      const rows = [
        { at: ago(120), kind: "campaign.opened", data: {} },
        { at: ago(lastMinutesAgo), kind: "build.started", data: { session: "b-1" } },
        ...more,
      ];
      writeFileSync(log, `${rows.map((each) => JSON.stringify(each)).join("\n")}\n`);
      const flags = ["--at", "comparison.reported:1", "--quiet", "45", "--hours", "1"];
      const ran = capturedSpawn([capturedExecPath, UNTIL, log, ...flags], { stdout: "pipe", stderr: "pipe" });
      const out = await new Response(ran.stdout).text();
      expect(await ran.exited).toBe(0);
      return out;
    };
    const now = new Date().toISOString();
    const limit = { for: "provider", ms: 180 * 60_000 };
    const just = { for: "provider", ms: 68 * 60_000 };
    const [silent, moving, paused, limited, freed] = await Promise.all([
      waited("silent.jsonl", 50),
      waited("moving.jsonl", 40),
      waited("paused.jsonl", 50, { at: now, kind: "campaign.word", data: { word: "pause", why: "asked" } }),
      waited("limited.jsonl", 80, { at: ago(70), kind: "campaign.waited", data: limit }),
      waited("freed.jsonl", 80, { at: ago(70), kind: "campaign.waited", data: just }),
    ]);
    expect(silent).toContain("reached 45 minutes without a new event");
    expect(paused).toContain("reached 45 minutes without a new event");
    expect(moving).toContain("reached 1 raw hours with no bound reached");
    expect(limited).toContain("reached 1 raw hours with no bound reached");
    expect(freed).toContain("reached 1 raw hours with no bound reached");
  });

  it("until.ts --at harness.promoted:next wakes immediately when count already exceeds start + 1 on explicit count and rejects invalid targets", async () => {
    const root = scratch();
    const dir = join(root, "demo-run");
    mkdirSync(dir, { recursive: true });
    const log = join(dir, "log.jsonl");
    writeFileSync(
      log,
      `${promotedEvents(2)
        .map((each) => JSON.stringify(each))
        .join("\n")}\n`,
    );
    const hit = capturedSpawn([capturedExecPath, UNTIL, log, "--at", "harness.promoted:2"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = await new Response(hit.stdout).text();
    expect(await hit.exited).toBe(0);
    expect(out).toContain(
      "demo-run reached 2 harness.promoted; 2 harness.promoted (2 promoted in 0 compared, 3 events)",
    );
    expect(out).toContain(
      "Read the comparison and settle the forecasts it can settle, then continue or pause.",
    );

    const endedLog = join(dir, "ended.jsonl");
    writeFileSync(
      endedLog,
      `${[...promotedEvents(1), event(2, "campaign.ended", { ending: "stop" })]
        .map((each) => JSON.stringify(each))
        .join("\n")}\n`,
    );
    const nextHit = capturedSpawn([capturedExecPath, UNTIL, endedLog, "--at", "harness.promoted:next"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const nextOut = await new Response(nextHit.stdout).text();
    expect(await nextHit.exited).toBe(0);
    expect(nextOut).toContain("reached an ending before any bound; 1 harness.promoted");

    const ablatedLog = join(dir, "ablated.jsonl");
    writeFileSync(
      ablatedLog,
      `${[
        ...promotedEvents(0),
        event(1, "build.started", { session: "b-1" }),
        event(2, "campaign.word", {
          word: "pause",
          why: "--ablation (4 comparisons, 0 promotions)",
          after: "ablation",
        }),
        event(3, "build.finished", { session: "b-1", ended: "stopped" }),
      ]
        .map((each) => JSON.stringify(each))
        .join("\n")}\n`,
    );
    const ablatedHit = capturedSpawn([capturedExecPath, UNTIL, ablatedLog, "--at", "harness.promoted:next"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const ablatedOut = await new Response(ablatedHit.stdout).text();
    expect(await ablatedHit.exited).toBe(0);
    expect(ablatedOut).toContain("reached an ablation pause before any bound; 0 harness.promoted");
    expect(ablatedOut).toContain("settle its forecasts");

    const resumedLog = join(dir, "resumed.jsonl");
    writeFileSync(
      resumedLog,
      `${[
        ...promotedEvents(0),
        event(1, "campaign.word", {
          word: "pause",
          why: "--ablation (4 comparisons, 0 promotions)",
          after: "ablation",
        }),
        event(2, "campaign.opened", {}),
        event(3, "campaign.ended", { ending: "stop" }),
      ]
        .map((each) => JSON.stringify(each))
        .join("\n")}\n`,
    );
    const resumedHit = capturedSpawn([capturedExecPath, UNTIL, resumedLog, "--at", "harness.promoted:next"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const resumedOut = await new Response(resumedHit.stdout).text();
    expect(await resumedHit.exited).toBe(0);
    expect(resumedOut).toContain("reached an ending before any bound; 0 harness.promoted");
    expect(resumedOut).not.toContain("ablation pause");

    const bad = capturedSpawn([capturedExecPath, UNTIL, log, "--at", "harness.promoted:zero"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await bad.exited).not.toBe(0);
  });
});
