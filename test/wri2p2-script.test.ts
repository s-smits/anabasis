import { afterAll, describe, expect, it } from "bun:test";
import { forecastOf, promptDrift, stepOf } from "#skills/run-improvement-campaign/scripts/wri2p2.ts";
import { pulse } from "#tools/runs/pulse.ts";
import { promptOpeningOf, type Run } from "#tools/runs/registry.ts";
import { progressOf as rowOf, triggerOf } from "#tools/runs/summary.ts";
import { idsOf, openForecasts, outcomesOf } from "#tools/wri/findings.ts";
import type { LogEvent } from "../src/kernel/log.ts";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { capturedExecPath } from "../src/meta/process.ts";
import { join } from "../src/meta/path.ts";
import { runCaptured } from "../src/meta/subprocess.ts";
import { lay } from "./helpers/lay.ts";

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
const PAUSED = event(2, "campaign.word", {
  word: "pause",
  why: "--ablation (4 comparisons, 0 promotions)",
  after: "ablation",
});
const ENDED = event(4, "campaign.ended", { ending: "stop" });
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
      reported(1, 2, 1, 5),
      { ...reported(1, 2, 1, 5), at: at(2) },
      event(2, "harness.promoted", { harness: "1".repeat(8) }),
      event(3, "harness.reverted", { harness: "0".repeat(8), from: "1".repeat(8) }),
    ];
    expect(rowOf(live, settledAndReverted, now)).toMatchObject({ compared: 1, promotions: 0 });

    const pausedLog = [
      opening(),
      event(1, "build.started", { session: "b-1" }),
      PAUSED,
      event(3, "build.finished", { session: "b-1", ended: "stopped" }),
    ];
    const pausedRow = rowOf(live, pausedLog, now);
    expect(pausedRow.ablationPaused).toBe(true);
    expect(triggerOf(pausedRow)).toBe("ablation pause");

    const endedAfterPause = [...pausedLog, ENDED];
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
  it("warns when the newest run opened under another prompt than the newest that promoted", () => {
    const folder = scratch();
    const run = (
      name: string,
      hours: number,
      promotions: number,
      prompt: string,
      also: { readonly project?: string; readonly more?: readonly LogEvent[] } = {},
    ): Run => {
      const path = join(folder, `${name}.jsonl`);
      const data = { prompt, ...(also.project === undefined ? {} : { project: also.project }) };
      const events = [
        event(hours, "campaign.opened", data),
        ...promotedEvents(promotions).slice(1),
        ...(also.more ?? []),
      ];
      writeFileSync(path, events.map((each) => `${JSON.stringify(each)}\n`).join(""));
      return { name, tree: folder, path, end: "comparison.reported" };
    };
    const domains = new Set(["jobstat", "buffer", "truss"]);
    const drifted = [
      run("jobstat-fresh-opus-v12-x", 1, 2, "old"),
      run("jobstat-fresh-opus-r2-x", 2, 0, "new"),
      run("sim-jobstat-fresh-x", 3, 0, "tried"),
      run("buffer-fresh-opus-r1-x", 1, 2, "same"),
      run("buffer-fresh-opus-r2-x", 2, 0, "same"),
      run("truss-fresh-opus-r1-x", 1, 0, "never promoted"),
    ];
    const lines = promptDrift(drifted, domains);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toStartWith("prompt-drift · jobstat · jobstat-fresh-opus-r2-x prompt ");
    expect(lines[0]).toContain("newest promoted run jobstat-fresh-opus-v12-x");
    expect(promptDrift(drifted, new Set(["buffer"]))).toEqual([]);
    expect(promptDrift([...drifted, run("jobstat-fresh-opus-r3-x", 4, 1, "new")], domains)).toEqual([]);

    const other = run("jobstat-fresh-opus-r4-x", 5, 1, "other work", { project: "truss-fresh" });
    expect(promptDrift([...drifted, other], domains)).toEqual(lines);
    const reverted = event(9, "harness.reverted", { harness: "h-0" });
    const whole = run("jobstat-fresh-opus-r5-x", 6, 1, "new", { more: [reverted] });
    const copy = run("jobstat-fresh-opus-r5-copy", 6, 1, "new");
    for (const copies of [
      [whole, copy],
      [copy, whole],
    ])
      expect(promptDrift([...drifted, ...copies], domains)[0]).toContain("jobstat-fresh-opus-r5-x prompt");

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

describe("a run's pulse", () => {
  const looking = (name: string) => {
    const root = scratch();
    const run: Run = { name, path: join(root, name, "log.jsonl"), tree: root, end: "comparison.reported" };
    return {
      states: join(root, name, "states"),
      look: (events: readonly LogEvent[], hours: number, seen?: Parameters<typeof pulse>[3]) =>
        pulse(run, events, { writing: true, kept: false }, seen, { now: OPENED + hours * HOUR }),
    };
  };

  it("says each promotion once, the first four as a decision point and the fifth as an investigation due", () => {
    const { look } = looking("camp");
    let { seen } = look([opening()], 1);
    expect(seen.due).toBe(false);
    for (const [count, due, said] of [
      [1, "1 promotion", "⚠ decision point, 1 promotion:"],
      [1, "1 promotion", null],
      [4, "4 promotions", "⚠ decision point, 4 promotions:"],
      [5, "5 promotions", "⚠ investigation due, 5 promotions:"],
    ] as const) {
      const now = look(promotedEvents(count), 2, seen);
      const lines = now.said.join("\n");
      if (said === null) expect(lines).not.toContain("decision point");
      else expect(lines).toContain(said);
      expect(now.seen.due).toBe(due);
      ({ seen } = now);
    }
    const taken = event(2, "harness.reverted", { harness: "0".repeat(8), from: "1".repeat(8) });
    expect(look([...promotedEvents(1), taken], 6).status).not.toContain("1 promoted");
  });

  const digest = "abcdef0123456789";
  const drafting = [
    opening(),
    event(0.1, "draft.started", { session: "d-1", model: "claude/opus" }),
    event(0.2, "draft.turn", { session: "d-1" }),
    event(0.3, "draft.turn", { session: "d-1" }),
  ];
  const solveOf = (hours: number, solve: string, comparison: string, ending?: JsonObject) => [
    event(hours, "solve.started", { solve, comparison, task: `t-${solve}`, condition: "c0" }),
    ...(ending === undefined ? [] : [event(hours + 0.01, "solve.finished", { solve, ending })]),
  ];
  const building = [
    ...drafting,
    event(0.4, "draft.finished", { session: "d-1", ended: "stands", seconds: 60, billed: 0.5 }),
    event(0.5, "build.started", { session: "b-1", model: "claude/opus" }),
    event(0.6, "build.turn", { session: "b-1" }),
    event(0.7, "exam.started", { session: "x-1", model: "claude/opus" }),
    event(0.8, "exam.turn", { session: "x-1" }),
    event(0.9, "build.turn", { session: "b-1" }),
  ];
  const comparing = [
    ...building,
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
    ...solveOf(1.2, "s-1", "g-1", { outcome: "pass", kind: "valid" }),
    ...solveOf(1.4, "s-2", "g-1", { outcome: "non-result", kind: "provider", reason: "529" }),
  ];
  const armed = (hours: number) =>
    event(hours, "campaign.word", { word: "pause", after: "reported", base: 0 });
  const report = (hours: number, wins: number, losses: number, ties: number, more: JsonObject = {}) =>
    event(hours, "comparison.reported", {
      session: "g-1",
      reading: "no-step",
      scored: { wins, losses, ties },
      ...more,
    });
  const resumed = [
    ...comparing,
    armed(1.6),
    report(1.8, 1, 0, 1),
    report(1.85, 1, 0, 1, { settled: { labelled: 1, defects: 0 } }),
    event(1.9, "build.turn", { session: "b-1" }),
  ];

  it("names the stage each session is in, and how far its solves are", () => {
    const { look } = looking("camp-stage");
    const calibrating = [
      ...drafting,
      ...solveOf(0.32, "cal-1", "d-1", { outcome: "pass" }),
      ...solveOf(0.34, "cal-2", "d-1"),
    ];
    const waited = event(1.7, "campaign.waited", { for: "provider", ms: 3.3 * HOUR, build: "b-1" });
    for (const [events, status] of [
      [drafting, "camp-stage  draft d-1 turn 2"],
      [calibrating, "draft d-1 turn 2 (calibrating 1) · cal 1 pass, 1 running"],
      [building, "camp-stage  build b-1 turn 2 + exam x-1 turn 1"],
      [comparing, "camp-stage  compare g-1 1/4"],
      [[...comparing, armed(1.6), waited], "camp-stage  waiting for provider until 2026-11-04T05:00Z"],
      [resumed, "camp-stage  build b-1 turn 3"],
      [resumed, "1 compared"],
    ] as const)
      expect(look(events, 2).status).toContain(status);
    const full =
      "The draft does not stand. 1 fault:\n- [headroom] Unaided baseStarter already matched or saturated accept controls on 2/3 calibrated draft tasks";
    const audited = look(
      [
        ...calibrating,
        event(0.35, "solve.finished", { solve: "cal-2", ending: { outcome: "pass" } }),
        event(0.36, "draft.call", { session: "d-1", tool: "draft_exam", text: full }),
        event(0.37, "referee.turn", { reader: "draft-d-1-1", turn: 1 }),
      ],
      1,
      look(calibrating, 1).seen,
    );
    expect(audited.status).toContain("draft d-1 turn 2 (auditing) · cal 2 pass");
    expect(audited.said).toContain("⚠ draft d-1 headroom blocked (2/3 saturated)");
  });

  it("shows a pause while it is armed, and drops one that ran out or was kept", () => {
    const { look } = looking("camp-pause");
    const next = [
      ...comparing,
      event(1.55, "campaign.setting", { minutes: 8, turns: 60 }),
      event(1.6, "campaign.word", { word: "pause", why: "runs pause --after next" }),
    ];
    let { status, seen } = look(comparing, 2);
    expect(status).not.toContain("pause armed");
    const during = look([...comparing, armed(1.6)], 2, seen);
    for (const [events, hours, after] of [
      [[...comparing, armed(1.6)], 2, "reported"],
      [next, 1.65, "next"],
    ] as const) {
      const shown = look(events, hours, seen);
      expect(shown.status).toContain(`pause armed (${after})`);
      expect(shown.said).toContain(`· pause armed (${after})`);
    }
    ({ seen } = look(next, 1.65, seen));
    for (const [events, hours] of [
      [next, 1.9],
      [[...next, armed(1.95), report(2, 1, 0, 1)], 2.01],
      [resumed, 2],
    ] as const) {
      ({ status, seen } = look(events, hours, seen));
      expect(status).not.toContain("pause armed");
      expect(seen.pause).toBeUndefined();
    }
    const won = [...comparing, armed(1.6), report(1.8, 8, 1, 11, { reading: "step" })];
    expect(look(won, 2, during.seen).said.join("\n")).toContain("◆ reported step 8-1-11");
  });

  it("says each trouble and each new harness since the last look", () => {
    const { look, states } = looking("camp-trouble");
    const program = (text: string) => [`#!/bin/sh\n${text}\n`, 0o755] as const;
    const broken = "deadbeef12345678";
    lay(states, {
      [`${digest}/.toolchain/bin/calc`]: program("echo ok"),
      [`${digest}/.toolchain/hooks/before_submit`]: program("exit 0"),
      [`${digest}/.toolchain/docs/guide.md`]: "# guide\n",
      [`${broken}/.toolchain/bin`]: "not-a-directory\n",
    });
    const built = { ended: "finished", changed: true };
    const troubles = [
      ...resumed,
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
      ...["v1", "v2", "v3"].map((version) => event(2.5, "task.gate", { version, outcome: "refused" })),
      event(2.75, "build.finished", { ...built, session: "b-0", harness: broken }),
      event(2.8, "build.finished", {
        ...built,
        session: "b-1",
        harness: digest,
        environmentNotes: ["uv cache missing"],
      }),
    ];
    const { said } = look(troubles, 3, look(resumed, 2).seen);
    const lines = said.join("\n");
    for (const line of [
      "⚠ compacted: build ×1, exam ×1",
      "⚠ environment note (build: uv cache missing)",
      "⚠ 3 tasks refused at gate",
      "⚠ Referee ruled check-defect on t1: bad assert",
      "· Referee on t2: wrong output",
      "⚠ Referee audited draft d-1 (defects): broken check",
      "⚠ Referee refused on t3: missing probe",
      "⚠ Referee draft audit refused on d-1: missing evidence",
      "⚠ Referee draft audit refused on d-2: timeout",
      "⚠ harness reverted to starter (from abcdef01)",
      "◆ harness abcdef01 footprint: 1 program, before_submit, 1 doc",
    ])
      expect(lines).toContain(line);
    expect(lines).not.toContain("deadbeef");
  });
});

describe("a wait for a run's next event", () => {
  const UNTIL = join(import.meta.dir, "../.claude/skills/run-improvement-campaign/scripts/until.ts");
  const until = async (name: string, events: readonly LogEvent[], ...flags: readonly string[]) => {
    const folder = join(scratch(), name);
    lay(folder, { "log.jsonl": events.map((each) => `${JSON.stringify(each)}\n`).join("") });
    return await runCaptured([capturedExecPath, UNTIL, join(folder, "log.jsonl"), "--at", ...flags]);
  };

  it("wakes on a log without a new event, and leaves one that still moves to the hour limit", async () => {
    const ago = (minutes: number, kind: LogEvent["kind"], data: JsonObject = {}): LogEvent => ({
      at: new Date(Date.now() - minutes * 60_000).toISOString(),
      kind,
      data,
    });
    const waited = (minutes: number) => ago(70, "campaign.waited", { for: "provider", ms: minutes * 60_000 });
    const silent = "reached 45 minutes without a new event";
    const moving = "reached 1 raw hours with no bound reached";
    await Promise.all(
      (
        [
          ["silent", 50, [], silent],
          ["paused", 50, [ago(0, "campaign.word", { word: "pause", why: "asked" })], silent],
          ["moving", 40, [], moving],
          ["limited", 80, [waited(180)], moving],
          ["freed", 80, [waited(68)], moving],
        ] as const
      ).map(async ([name, last, more, said]) => {
        const events = [ago(120, "campaign.opened"), ago(last, "build.started", { session: "b-1" }), ...more];
        const flags = ["comparison.reported:1", "--quiet", "45", "--hours", "1"];
        const { exitCode, stdout } = await until(name, events, ...flags);
        expect([name, exitCode]).toEqual([name, 0]);
        expect(stdout).toContain(said);
      }),
    );
  });

  it("wakes at the count it was given, or before it at an ending or an ablation pause that still stands", async () => {
    const started = event(1, "build.started", { session: "b-1" });
    const stopped = event(3, "build.finished", { session: "b-1", ended: "stopped" });
    const ended = "reached an ending before any bound";
    await Promise.all(
      (
        [
          [
            "2",
            promotedEvents(2),
            "demo-run reached 2 harness.promoted; 2 harness.promoted (2 promoted in 0 compared, 3 events)",
            "settle the forecasts it can settle, then continue or pause.",
          ],
          ["next", [...promotedEvents(1), ENDED], `${ended}; 1 harness.promoted`, ""],
          [
            "next",
            [opening(), started, PAUSED, stopped],
            "reached an ablation pause before any bound; 0 harness.promoted",
            "settle its forecasts",
          ],
          ["next", [opening(), PAUSED, opening(3), ENDED], `${ended}; 0 harness.promoted`, ""],
        ] as const
      ).map(async ([count, events, reached, then]) => {
        const { exitCode, stdout } = await until("demo-run", events, `harness.promoted:${count}`);
        expect(exitCode).toBe(0);
        expect(stdout).toContain(reached);
        expect(stdout).toContain(then);
      }),
    );
    expect((await until("demo-run", promotedEvents(2), "harness.promoted:zero")).exitCode).not.toBe(0);
  });
});
