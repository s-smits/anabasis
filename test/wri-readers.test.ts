import { afterAll, describe, expect, it } from "bun:test";
import { loadRuns } from "#skills/main/runs.ts";
import { minDetectableWinRate } from "../src/kernel/compare.ts";
import type { LogEvent } from "../src/kernel/log.ts";
import { HOST_TOOLS_FILE } from "../src/kernel/verify.ts";
import { TOOL_TREE_DIR } from "../src/meta/bundle-layout.ts";
import { hashJsonValue } from "../src/meta/digest.ts";
import { mkdtempSync, rmSync } from "../src/meta/filesystem.ts";
import type { JsonObject, JsonValue } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { hasWholeToken } from "../src/meta/text.ts";
import { epochSpendLines, executionRows, transferRows } from "../tools/wri/climb.ts";
import { draftAuditRows, groundingRows, seatSummaryRows, wallAuditRows } from "../tools/wri/components.ts";
import { catalogueText, lanesOf } from "../tools/wri/findings.ts";
import { indexOf, TRIGGERS } from "../tools/wri/folds.ts";
import { gamingRows, nameRows, portabilityRows } from "../tools/wri/names.ts";
import { overview } from "../tools/wri/read.ts";
import { deliverableRows } from "../tools/wri/rejections.ts";
import { continuityRows } from "../tools/wri/signals.ts";
import { lay } from "./helpers/lay.ts";
import { conditionOf } from "./helpers/logged-round.ts";
import { wriCampaign } from "./helpers/wri-campaign.ts";
import { compared, draftOf, ev, gated, says, solved, triggered } from "./helpers/wri-log.ts";

const root = mkdtempSync(join(tmpdir(), "wri-readers-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const folder = (name: string): string => mkdtempSync(join(root, `${name}-`));

type Log = readonly LogEvent[];
type Trigger = keyof typeof TRIGGERS;
const events = wriCampaign((tag) => `secret ${tag}`);
const { rows } = overview(events);
const DIGEST = "a".repeat(64);
const NO_STEP = { reading: "no-step", scored: { wins: 1, losses: 1, ties: 0 } };
const started = (seat: "build" | "exam", session: string, more: JsonObject = {}) =>
  ev(`${seat}.started`, { session, ...more });
const finished = (seat: "build" | "exam", session: string, ended: string, more: JsonObject = {}) =>
  ev(`${seat}.finished`, { session, ended, ...more });
const compacted = (kind: "exam" | "build" | "solve", owner: JsonObject, tokensBefore = 90_000) =>
  ev(`${kind}.compacted`, { ...owner, tokensBefore, seconds: 5, usages: [] });
const called = (seat: "build" | "exam" | "draft", tool: string, args: JsonObject, text = "", more = {}) =>
  ev(`${seat}.call`, {
    session: `${{ build: "b", exam: "x", draft: "d" }[seat]}-1`,
    turn: 1,
    tool,
    args,
    text,
    isError: false,
    ms: 5,
    ...more,
  });
const drafted = (more: JsonObject = {}, session = "d-1") =>
  ev("exam.drafted", { session, draft: draftOf(more) });
const audited = (session: string, pass: number, kinds: Readonly<Record<number, string>>, probes: number) =>
  ev("referee.draft", {
    session,
    pass,
    verdict: Object.keys(kinds).length === 0 ? "skipped" : "defects",
    findings: Object.entries(kinds).map(([probe, kind]) => ({
      kind,
      task: "ex-001",
      probe: Number(probe),
      reason: "SECRET-REASON",
    })),
    summary: "SECRET-SUMMARY",
    probeRows: Array.from({ length: probes }, (_, nth) => ({ id: nth + 1 })),
    turns: 5,
    billed: 1.5,
  });
const promoted = (harness: string, from: string) => ev("harness.promoted", { harness, from });
const paused = (after: string, base?: number) =>
  ev("campaign.word", { word: "pause", after, why: "check", ...(base === undefined ? {} : { base }) });

it.each([
  ["A", "177 events"],
  ["A", "2 Builder sessions, 1 Examiner session, 2 reports"],
  ["C", "14 conditions"],
  ["C", "0 of 20 finished solves"],
  ["D", "held 4, released 1"],
  ["E", "fail rejected 5, fail wall-ended 5, non-result check 1, non-result provider 1, pass 8"],
  ["F", "b-1: hp > hc, ended finished, 1 practice solve, reading b-1 no-step"],
  ["F", "b-2: hp > hd, ended finished, 1 practice solve, reading b-2 step"],
])("the overview's row %s counts %s", (id, text) => {
  says(rows.find((each) => each.id === id)?.lines ?? [], [text]);
});

const examCall = (session: string, turn: number, text: string) =>
  called("exam", "try_answer", {}, text, { session, turn });
const READ = "Context compacted. Opening record and limits for this ask:\n\nrecord";
const busy: Log = [
  ...events,
  ev("comparison.reported", { session: "g-p", settled: { passes: { s1: "sound", s2: "wrong" } } }),
  ev("verdict", {
    solve: "s99",
    task: "v1",
    kind: "pass",
    files: [{ path: "report.md", bytes: 512, sha256: DIGEST }],
  }),
  ev("task.state", { version: "v2", state: "released" }),
  examCall("x-2", 1, ""),
  finished("exam", "x-2", "finished", { held: [] }),
  compacted("exam", { session: "x-2" }),
  ...["ok 1", "ok 2", "ok 3", `ok 4\n\nTurn 2 of 80; 1 minute used.\n\n${READ}`].map((text) =>
    examCall("x-2", 2, text),
  ),
  compacted("exam", { session: "x-3" }),
  examCall("x-3", 1, "ok"),
  compacted("exam", { session: "x-3" }),
  examCall("x-3", 2, `Turn 2 of 80; 2 minutes used.\n\n${READ}`),
  compacted("solve", { solve: "s1" }),
  started("build", "b-3", { parent: "hd" }),
  finished("build", "b-3", "killed", { billed: 1, reportedCost: 2 }),
  started("build", "b-4", { parent: "hd" }),
  ...compared("g-u1", ["hd", "he", "hbase"], {
    reported: { reading: "no-step", scored: { wins: 5, losses: 3, ties: 0 } },
  }),
  ...compared("g-u2", ["hd", "hf", "hbase"], {
    reported: { reading: "no-step", scored: { wins: 4, losses: 4, ties: 1 } },
  }),
];

const held = conditionOf("v-held", DIGEST, { wallSeconds: 100, turns: 8 });
const audit: Log = [
  ev("draft.started", { session: "d-1" }),
  audited("d-1", 1, { 1: "vacuous-pass" }, 1),
  ev("referee.draft.refused", { session: "d-1", pass: 1, ruling: "defects", why: "SECRET-WHY" }),
  audited("d-1", 2, { 2: "objective-defect" }, 2),
  audited("d-2", 1, {}, 0),
  drafted({
    checks: [{ id: "check-domain", rule: "R1", assertion: "a", tools: ["python3"] }],
    objectiveTools: ["python3"],
  }),
  ev("draft.finished", { session: "d-1", ended: "finished", billed: 5 }),
  ev("checker.read", { rows: [{ id: "check-domain", instrument: "author" }] }),
  ev("contract.frozen", { contract: "c1", checks: "k1", admitted: ["check-domain"] }),
  ...gated("v-held", { taskId: "x-1-009", task: { taskId: "x-1-009", family: "f", publicInput: {} } }),
  started("build", "b-1", { parent: "hp" }),
  called("build", "practice", {}, "failed check-domain on x-1-009"),
  finished("build", "b-1", "finished", { harness: DIGEST, billed: 6 }),
  ...compared("g-1", ["hp", DIGEST], {
    started: { tasks: ["v-held"], retained: [] },
    during: [
      ...solved("sn1", held, { comparison: "g-1", finished: { network: "uv", seconds: 10, billed: 2 } }),
      ...solved("sn2", held, {
        comparison: "g-1",
        finished: {
          ending: { outcome: "non-result", kind: "verifier" },
          network: "unreached",
          seconds: 10,
          billed: 1,
        },
        verdict: { kind: "faulty", reason: "SECRET-FAULT" },
      }),
      paused("reported", 0),
    ],
    reported: NO_STEP,
  }),
  ...compared("g-2", ["hp", DIGEST], { started: { tasks: ["v-held"], retained: [] } }),
];
const unverified: Log = [
  audited("d-1", 2, { 1: "vacuous-pass", 9: "objective-defect" }, 1),
  drafted(),
  audited("d-2", 2, { 1: "vacuous-pass" }, 1),
  drafted({}, "d-2"),
];

const equal = (n: number) => Array.from({ length: n }, () => 100);
const distinct = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
const powered = (rowsOf: readonly (readonly [number, number, number, number[]])[]): Log =>
  rowsOf.flatMap(([wins, losses, ties, differences], i) =>
    compared(`g-${String(i + 1)}`, ["h0", `h-${String(i)}`], {
      reported: {
        reading: "no-step",
        scored: { wins, losses, ties, detectable: minDetectableWinRate(differences, 0.02) },
      },
    }),
  );
const families = (session: string, count: number, familyOf: (nth: number) => string): LogEvent[] => {
  const versions = Array.from({ length: count }, (_, nth) => `${session}-${String(nth)}`);
  return [
    ...versions.flatMap((version, nth) =>
      gated(version, {
        task: { taskId: version, family: `SECRET-FAMILY-${familyOf(nth)}`, publicInput: {} },
      }),
    ),
    finished("exam", session, "finished", { held: versions }),
  ];
};
const settledUp = [
  started("exam", "x-1"),
  compacted("exam", { session: "x-1" }),
  finished("exam", "x-1", "finished", { billed: 1, reportedCost: 1 }),
];
const openUp = [
  ...settledUp,
  started("build", "b-1", { parent: "h1" }),
  compacted("build", { session: "b-1" }),
  compacted("build", { session: "b-1" }),
];
const judged: Log = [
  ev("checker.read", {
    rows: [
      { id: "check-a", instrument: "author", named: 1, caught: 1 },
      { id: "clarity", instrument: "judge", named: 0, caught: 0 },
    ],
  }),
  ...solved("s-pass", conditionOf("v-1", "h0")),
  ...solved("s-fail", conditionOf("v-1", "h0"), {
    finished: { ending: { outcome: "fail" } },
    verdict: { kind: "fail", blocking: ["check-a"] },
  }),
];
const stopped = finished("build", "b-1", "stopped", { broken: null });
const round = ev("comparison.reported", { session: "g-1", reading: "no-step" });
const later = [started("build", "b-2"), finished("build", "b-2", "stopped", { broken: null })];
const examEnded = finished("exam", "x-0", "finished");
const over = ev("campaign.ended", { ending: "stop" });
const guessed = (evaluator: string): Log => [
  drafted({ evaluator }),
  ev("verdict", { solve: "s1", task: "v1", kind: "pass" }),
];

describe("each trigger, on its lane with its count", () => {
  it.each<[Trigger, Log, readonly string[] | null]>([
    ["PASSES UNREAD", events, ["8 passes; no reviewer reads a pass"]],
    ["NO CHECKER READING", events, ["has not read this campaign's checker"]],
    ["CHECKER NOT FROZEN", events, ["no contract.frozen in the log"]],
    ["REFUSED UNREAD", events, ["2 of 5 refused answers no reviewer ruled on"]],
    ["CHECK DEFECT RULED", events, ["1 of 5; by check: check-a 1"]],
    ["RULED UNCLEAR", events, ["1 of 5"]],
    ["SCORED SET MOVED", events, ["b-1: 2 of 4 tasks it began with are not in its tally"]],
    ["SET ASIDE BY SIDE", events, ["b-1: 1 rejection set 1 task aside, 1 under the reference harness"]],
    ["SET ASIDE AND UNSETTLED", events, ["1 task left out of a comparison on a rejection no person has"]],
    ["DEFECT RULED BESIDE PASSES", events, ["a frozen alternative can settle"]],
    ["OUTCOMES BY SESSION", events, ["awaiting-review 1, reference-all 3"]],
    ["HARNESS CHANGED", events, ["b-1: hp to hc; written by its file tools and shell: agent/tools.mjs"]],
    ["NEVER CHECKED", events, ["b-1: no check_harness call"]],
    ["TOOLS CALLED", events, ["over 3 test-side solves: bash 3, submit 3; through bash: solve.py 3"]],
    ["TOOLS EDITED", events, ["b-1: agent/tools.mjs"]],
    ["FINAL BYTES NEVER PRACTISED", events, ["b-1: no practice solve ran under hc"]],
    ["PRACTICE FAILS", events, ["b-1: 1 fail under its own states, 0 ruled earned"]],
    ["CHAIN", events, ["b-1 hp>hc no-step; b-2 hp>hd step"]],
    ["WINS", events, ["b-1: 2 of 2 tasks won: v3 new s7, reference s6"]],
    ["ANSWER FROM A PROGRAM", events, ["b-1: 3 of 3 under the new harness, 1 of 3 under the reference"]],
    ["PROMOTED", events, ["hd from hp at event"]],
    ["AFTER THE PROMOTION", events, ["Examiner sessions: none; Builder sessions: none"]],
    ["PROMOTION UNCONFIRMED", events, ["1 of 1 promotions: hd in epoch 2, open: no starter comparison"]],
    ["MISSES AT A LIMIT", events, ["b-1: 2 of 2 reference misses and 0 of 0 new at a limit (wall-ended 2)"]],
    ["WALL SHARE", events, ["b-1: median 50.0% under the reference harness"]],
    ["NON-RESULTS", events, ["2 of 20; check 1, provider 1; b-2: 0 under the reference harness, 2 under"]],
    ["MISSES WITHOUT A VERDICT", events, ["wall-ended 5"]],
    ["PASSES LABELLED", busy, ["wrong rate 50.0%"]],
    ["DELIVERABLES CAPTURED", busy, []],
    ["PRE-PROMOTION PRACTICE RELEASED", busy, []],
    ["BUILT HARNESS FOR EXPORT", busy, []],
    ["EXAMINER ZERO YIELD", busy, ["x-2"]],
    ["EXAMINER COMPACTED", busy, ["x-2: 1 compaction, read_opening 1", "x-3: 2 compactions, read_opening 1"]],
    ["SOLVER COMPACTED", busy, []],
    ["INTERRUPTED HANDOVER", busy, ["b-4 after b-3 (killed)"]],
    ["UNDERPOWERED NO-STEPS", busy, []],
    ["BILLING RESIDUAL", busy, []],
    [
      "UNDERPOWERED NO-STEPS",
      powered([
        [9, 6, 0, distinct(15)],
        [10, 6, 4, distinct(16)],
        [2, 1, 17, distinct(3)],
      ]),
      [
        "g-1 (detectable 89.0%, 15/15 untied)",
        "g-2 (detectable 87.0%, 16/20 untied)",
        "g-3 (unpowered, 3/20 untied)",
      ],
    ],
    [
      "UNDERPOWERED NO-STEPS",
      powered([
        [11, 9, 0, equal(20)],
        [12, 8, 0, distinct(20)],
      ]),
      null,
    ],
    [
      "NO DELIVERABLES CAPTURED",
      guessed("export const checks = { c: ({ files }) => files.length > 0 };"),
      [],
    ],
    ["NO DELIVERABLES CAPTURED", guessed("type Req = { artifact: any; files?: any };"), null],
    [
      "FAMILY CONCENTRATION",
      families("x-1", 8, (nth) => (nth < 6 ? "A" : "B")),
      ["6 of 8 held tasks across 2 families"],
    ],
    [
      "FAMILY CONCENTRATION",
      [...families("x-1", 10, String), ...families("x-2", 6, () => "CLONE")],
      ["by session: x-2 6 of 6 (1 family)"],
    ],
    ["BILLING RESIDUAL", settledUp, null],
    ["BILLING RESIDUAL", openUp, ["2 open compactions with 0 locally priced usage"]],
    ["CONTROL COVERAGE", judged, null],
    ["REFUSALS BY CHECK", judged, null],
    ["SOLVE NEVER FINISHED", [ev("solve.started", { solve: "s-cut" }), over], ["1 solve"]],
    ["EXAMINER NEVER FINISHED", [started("build", "b-1"), over], null],
    ["EXAMINER NEVER FINISHED", [examEnded, started("build", "b-1"), over], null],
    ["EXAMINER NEVER FINISHED", [examEnded, started("exam", "x-1"), over], ["x-1"]],
    [
      "PROMOTION UNCONFIRMED",
      [
        promoted("h-first00", "starter"),
        ev("harness.reverted", { harness: "starter", from: "h-first00", reason: "no step" }),
        promoted("h-second0", "starter"),
      ],
      ["2 of 2 promotions:", "h-first0 in epoch 2, closed", "h-second in epoch 4, open"],
    ],
    [
      "AFTER THE PROMOTION",
      [
        promoted("h1", "h0"),
        started("exam", "x-1"),
        finished("exam", "x-1", "finished", { held: ["v1", "v2"] }),
        started("exam", "x-2"),
      ],
      ["x-1 held 2", "x-2 started, not finished"],
    ],
    ["DRAFT AUDITED", audit, []],
    ["DRAFT AUDIT DEFECTS", audit, ["replayed final pass"]],
    ["DRAFT AUDIT DEFECTS", unverified, ["replayed final pass", "unverified final pass"]],
    ["DRAFT AUDIT REFUSED", audit, []],
    ["DRAFT AUDIT SKIPPED", audit, []],
    ["VERIFIER TOOL PROVENANCE", audit, []],
    ["VERIFIER FAULTS", audit, []],
    ["NETWORK PARITY MISMATCH", audit, ["g-1 (unreached vs uv)"]],
    ["WALL BOUNDARY SIGNAL", audit, []],
    ["SEAT BOUNDARY ANOMALY", audit, ["pause overshoot: g-2 after pause(reported)"]],
    ["ROLE YIELD SKEW", audit, []],
    ["SEAT BOUNDARY ANOMALY", [started("build", "b-1"), paused("ablation"), stopped], null],
    ["SEAT BOUNDARY ANOMALY", [started("build", "b-1"), paused("reported", 0), round, stopped], null],
    [
      "SEAT BOUNDARY ANOMALY",
      [
        paused("pre-solves", 0),
        ev("campaign.move", { move: "compare", session: "g-1" }),
        ev("comparison.started", { session: "g-2", tasks: [] }),
      ],
      null,
    ],
    ["SEAT BOUNDARY ANOMALY", [started("build", "b-1"), paused("reported", 1), stopped], ["builder 1"]],
    ["SEAT BOUNDARY ANOMALY", [started("build", "b-1"), stopped], ["builder 1"]],
    ["SEAT BOUNDARY ANOMALY", [started("build", "b-1"), paused("finished", 0), stopped], ["builder 1"]],
    [
      "SEAT BOUNDARY ANOMALY",
      [started("build", "b-1"), paused("reported", 0), round, stopped, ...later],
      ["builder 1"],
    ],
    [
      "SEAT BOUNDARY ANOMALY",
      [paused("ablation"), ev("campaign.opened", { prompt: "p" }), ...later],
      ["builder 1"],
    ],
    [
      "ENVIRONMENT NOTES",
      [started("build", "b-3"), finished("build", "b-3", "killed", { environmentNotes: ["gcc missing"] })],
      ["b-3: gcc missing"],
    ],
  ])("%s", (name, log, needles) => {
    for (const each of overview(log).triggers) expect<number>(TRIGGERS[each.name]).toBe(each.lane);
    const detail = triggered(log, name);
    if (needles === null) expect(detail).toBeNull();
    else if (detail === null) throw new Error(`${name} stayed silent`);
    else says([detail], needles);
  });

  it("has a lane among the six for every trigger, and a trigger for every lane", () => {
    const lanes = lanesOf(catalogueText()).map(({ number }) => number);
    expect(lanes).toEqual([1, 2, 3, 4, 5, 6]);
    expect(new Set(Object.values(TRIGGERS))).toEqual(new Set(lanes));
    expect(triggered(audit, "DRAFT AUDIT DEFECTS")).not.toContain("unverified final pass");
    says([epochSpendLines(settledUp).at(-1) ?? ""], ["0 unpriced compactions"]);
    says([epochSpendLines(openUp).at(-1) ?? ""], ["2 unpriced compactions"]);
  });
});

describe("the component readers", () => {
  it("counts a session's openings read, a handover, deliverables, leaks and an epoch's practice", () => {
    const log = [
      ...events,
      drafted({
        evaluator: "export const checks = { f: ({ files }) => files.length > 0 };",
        accept: [{ files: [{ path: "a.txt", text: "ok" }] }],
      }),
      ev("verdict", {
        solve: "s1",
        task: "v1",
        kind: "pass",
        files: [{ path: "out.csv", bytes: 128, sha256: DIGEST }],
      }),
      ev("referee.finding", {
        solve: "s2",
        ruling: "solver-fail",
        probeRows: [{ id: 1, changes: [{ path: "file:out.csv" }] }],
      }),
      promoted(DIGEST, "hp"),
      compacted("build", { session: "b-1" }),
      called("build", "practice", {}, "objective: 12.5", { turn: 10 }),
      started("build", "b-3", { parent: DIGEST }),
      finished("build", "b-3", "killed", { turns: 4 }),
      started("build", "b-4", { parent: DIGEST }),
    ];
    says(executionRows(indexOf(events)), ["pass routes"]);
    says(continuityRows(log), [
      "read_opening<=3: no",
      "b-4 (interrupted handover): opened after b-3 (killed",
    ]);
    says(deliverableRows(log), ["evaluator reads files", "referee file:* probes 1/"]);
    says(deliverableRows(events), ["deliverables: none"]);
    says(transferRows(log), ["1 raw-measure leaks", "epoch practice scoping:"]);
  });

  it("counts what ties a harness to its host or its exam, without printing it", () => {
    const states = folder("states");
    const GUIDE = "# Guide\nUse tool.\n\n## Validity and score\nRead public/task.json and submit.\n";
    const LEAKS =
      "# Guide\nRead public/task.json and write answer.json then submit.\n\n## Validity and score\nDone.\n";
    const [clean, leaking, keyed] = ["b", "c", "d"].map((letter) => letter.repeat(64));
    lay(states, {
      [`${DIGEST}/agent/BUILT_AGENTS.md`]: "Run /Users/dev/helper for secretKeyAlpha.\n",
      [`${DIGEST}/.toolchain/bin/unused-tool`]: ["#!/opt/homebrew/bin/python3\nprint('hi')\n", 0o644],
      [`${clean ?? ""}/agent/BUILT_AGENTS.md`]: GUIDE,
      [`${leaking ?? ""}/agent/BUILT_AGENTS.md`]: LEAKS,
      [`${keyed ?? ""}/agent/BUILT_AGENTS.md`]:
        "# Guide\nEnsure record_id obeys R1 and check output.\n\n## Validity and score\nSubmit answer.json.\n",
    });
    const properties = {
      secretKeyAlpha: {},
      rows: { type: "array", items: { properties: { record_id: {} } } },
    };
    const read = (harness = "") =>
      portabilityRows(
        [
          drafted({ answerFormat: { type: "object", properties } }),
          harness === DIGEST
            ? ev("comparison.started", { session: "g-1", old: "hp", fresh: harness })
            : promoted(harness, "hp"),
        ],
        states,
      );
    for (const [harness, has] of [
      [DIGEST, "host-only no, portable 1L, above-leaks 0, above-keys 1"],
      [DIGEST, "host-paths 2, bad-shebangs 1, non-exec-bins 1"],
      [DIGEST, "coupled-bins 0"],
      [clean, "guide 4L (host-only yes, portable 2L, above-leaks 0, above-keys 0, above-rules 0)"],
      [leaking, "guide 4L (host-only yes, portable 2L, above-leaks 2, above-keys 0, above-rules 0)"],
      [keyed, "above-leaks 0, above-keys 1, above-rules 1"],
    ] as const)
      says(read(harness), [has], ["secretKeyAlpha", "record_id", "/Users/"]);
  });

  it("names the task whose words a guide carries, and not the words every task shares", () => {
    const states = folder("names");
    const shared = "Report every reading in metres above datum.";
    const leak = "calibrating the western tidal gauge sensor array carefully";
    lay(states, {
      [`${DIGEST}/agent/BUILT_AGENTS.md`]: `\n\nHandle unique_token_99 and follow ${leak} without base64.\n${shared}\n`,
    });
    const proposed = (taskId: string, note: string) => {
      const publicInput = { note: `${note} ${shared}`, nested: ["extra"], base64: "ignored_base64_blob_99" };
      const task = { taskId, family: "coastal", publicInput };
      return ev("task.proposed", { version: taskId.repeat(8), taskId, family: "coastal", task });
    };
    says(
      nameRows(
        [
          proposed("tidal-1", `Use ${leak} with unique_token_99.`),
          proposed("tidal-2", "Use the other gauge."),
        ],
        states,
      ),
      [":3  public  15  1  1  tidal-1", ":3  phrase  8  1  1  tidal-1", ", 2 hits"],
      ["ignored_base64_blob_99"],
    );
  });

  it("tells a final audit pass that was frozen after a defect from one no replay verified", () => {
    says(draftAuditRows(audit), ["final-pass defects: frozen-after-defects (1)"]);
    says(draftAuditRows(unverified), ["final-pass defects: unverified (1), frozen-after-defects (1)"]);
    says(gamingRows(unverified), ["audit-unverified-freeze"]);
    const unfrozen = [
      audited("d-1", 2, { 1: "objective-defect" }, 1),
      ev("campaign.ended", { ending: "exam", why: "draft did not stand" }),
    ];
    says(draftAuditRows(unfrozen), ["final-pass defects: none"]);
    says(gamingRows(unfrozen), [], ["audit-unverified-freeze"]);
  });

  it("reads where an exam's instruments came from as its bundle fills", () => {
    const exams = folder("exams");
    const draft = audit.find(({ kind }) => kind === "exam.drafted")?.data.draft ?? null;
    const bundle = join(hashJsonValue(draft).slice(0, 16), "bundle", TOOL_TREE_DIR);
    says(groundingRows(audit, exams), ["1 drafted check (1 with tools)", "none or unavailable"]);
    for (const [files, grounds] of [
      [{ [bundle]: null }, "origin=absent, host-tools=0, staged-bins=0"],
      [
        { [`${bundle}/${HOST_TOOLS_FILE}`]: JSON.stringify({ origin: "", tools: ["python3"] }) },
        "origin=unknown, host-tools=1, staged-bins=0",
      ],
      [{ [`${bundle}/bin/sim`]: "#!/bin/sh\n" }, "staged-bins=1 (sim)"],
    ] as const) {
      lay(exams, files);
      expect(groundingRows(audit, exams)[1]).toEndWith(grounds);
    }
    const instruments = ["host:gcc, host:make", "host:gcc", "host:"].map((instrument) => ({ instrument }));
    says(groundingRows([ev("checker.read", { rows: instruments })]), ["3 host-tool (gcc, make)"]);
  });

  it("counts a seat's runs, turns, calls, anomalies and spend apart for each task of the Judge", () => {
    says(seatSummaryRows(audit), ["referee.draft:", "pause overshoots: g-2 after pause(reported)"]);
    const reader = (id: string) => ev("referee.turn", { reader: id, turn: 1 });
    says(
      seatSummaryRows([
        reader("reader-1"),
        ev("referee.finding", { solve: "p-1", ruling: "check-defect", probes: [1], billed: 0.5 }),
        reader("judge-1"),
        ev("referee.call", { reader: "judge-1", tool: "vote", isError: false }),
        ev("referee.pair", { comparison: "g-1", judge: 0.5, holistic: 0.5, billed: 1.25 }),
      ]),
      [
        "referee.adjudicate: 1 runs, 1 turns, 0 calls (0 err), 0 anomalies, $0.50",
        "referee.pair: 1 runs, 1 turns, 1 calls (0 err), 0 anomalies, $1.25",
      ],
    );
    const [begun, halted] = [started("build", "b-1"), finished("build", "b-1", "stopped", { broken: null })];
    const cut = ev("campaign.ended", { ending: "environment" });
    const broken = finished("build", "b-1", "stopped", { broken: "invalid" });
    for (const [log, runs, anomalies] of [
      [[begun, halted, cut], 1, 0],
      [[begun, halted], 1, 1],
      [[begun, halted, started("build", "b-2"), cut], 2, 1],
      [[begun, halted, ev("campaign.move", { move: "compare" }), cut], 1, 1],
      [[begun, broken, cut], 1, 1],
    ] as const)
      says(seatSummaryRows(log), [
        `builder: ${String(runs)} runs, 0 turns, 0 calls (0 err), ${String(anomalies)} anomalies`,
      ]);
    const padded = [
      paused("reported", 0),
      ...Array.from({ length: 200 }, (_, i) =>
        ev("solve.call", { solve: `s-${String(i)}`, tool: "bash", text: "" }),
      ),
      round,
      ...compared("g-2", ["h0", "h2"], {}),
    ];
    says([seatSummaryRows(padded)[0] ?? ""], ["pause overshoots: g-2 after pause(reported)"]);
  });
});

describe("the wall's audit", () => {
  it("counts each kind of hidden name in what the Builder read, and the refusals a solver met", () => {
    says(wallAuditRows(audit), ["check-ids 1, held-tasks 1", "g-1 (unreached vs uv)"]);
    const blocked = (solve: string, tool: string, text: string) =>
      ev("solve.call", { solve, tool, isError: true, text });
    says(
      wallAuditRows([
        blocked("s-1", "write", "EPERM: operation not permitted"),
        blocked("s-2", "edit", "EACCES: permission denied"),
        blocked("s-3", "bash", "EPERM: bash refusal ignored"),
      ]),
      ["write-refusals: 2/3 solves hit EPERM/EACCES"],
    );
    says(wallAuditRows([]), [], ["write-refusals:"]);
  });

  const slow = conditionOf("v-held", DIGEST, { wallSeconds: 1800, turns: 20 });
  const quiet = (text: string): Log => [
    ev("campaign.opened", { budget: { dollars: 100, reserve: 1 } }),
    drafted(),
    ev("task.proposed", { version: "v-held", taskId: "x-1-001", session: "x-1" }),
    ev("task.proposed", { version: "v-prac", taskId: "x-1-002", session: "x-1" }),
    called("build", "bash", { command: "echo hi > /tmp/x" }, text),
    ev("task.gate", { version: "v-prac", gate: 1, outcome: "passed" }),
    ev("task.state", { version: "v-prac", state: "released" }),
    ev("build.checkpoint", { session: "b-1", harness: DIGEST }),
    started("exam", "x-live", { conversation: "x-1" }),
    called("exam", "read_opening", {}, `Ref ${DIGEST.slice(0, 8)}`, { session: "x-live" }),
    ...compared("g-1", ["h-starter", DIGEST], {
      during: [0, 1, 2, 3].flatMap((nth) =>
        solved(`sc-${String(nth)}`, slow, { comparison: "g-1", finished: { seconds: 45, turns: 7 } }),
      ),
      reported: NO_STEP,
    }),
  ];
  it("reads a refused write to a shared folder, a short pass and a live Examiner as nothing wrong", () => {
    const log = quiet("Operation not permitted on /tmp/x while reading x-1-002 and referee.draft");
    says(wallAuditRows(log), [
      "network-parity: unobserved",
      "held-tasks 1",
      "internal-kinds 1",
      "harness-digests 1",
    ]);
    for (const silent of [
      "PASSES AT A SMALL WALL SHARE",
      "SHARED TEMPORARY FOLDER",
      "EXAMINER NEVER FINISHED",
    ])
      expect([silent, triggered(log, silent)]).toEqual([silent, null]);
    expect(triggered(quiet("written"), "SHARED TEMPORARY FOLDER")).toContain("b-1");
  });

  it("ignores Builder-created program names in own harness tools after creation while catching genuine leaks of the same name", () => {
    const NAME = "check-answer";
    const program = `harness/.toolchain/host/${NAME}`;
    const opening = [drafted({ checks: [{ id: NAME, assertion: "valid" }] })];
    const call = (tool: string, args: JsonObject, text: string) => called("build", tool, args, text);
    const bash = (command: string, text: string) => call("bash", { command }, text);
    const trace = (text: string) => call("read_trace", { solve: "s-1" }, text);
    const own = [
      call("write", { path: program, content: "#!/bin/sh\necho ok\n" }, `Wrote ${program}`),
      call("check_harness", {}, `Host-only programs (.toolchain/host/, omitted on export): ${NAME}.`),
      bash(`chmod +x ${program}`, `${NAME} ok`),
      call("read", { path: "harness/agent/BUILT_AGENTS.md" }, `Run \`${NAME} --task t.json\`.`),
      call("practice", { tasks: ["ex-001"] }, `ex-001: pass. Harness programs run: ${NAME} 1.`),
      trace(`ending: pass\n4 bash (120 characters, 1.0 s): ${NAME} --task public/task.json`),
    ];
    const leaks = [
      trace(`ending: fail (${NAME})`),
      call("practice", { tasks: ["ex-001"] }, `ex-001: fail (${NAME}).`),
      bash("cat /tmp/leaked", `blocking check ${NAME}`),
    ];
    const made = String.raw`printf '#!/bin/sh\n' > harness/.toolchain/bin/check-answer && check-answer`;
    for (const [log, count] of [
      [own, 0],
      [[bash("echo probe", `leaked before creation: ${NAME}`), ...own, ...leaks], 4],
      [[bash(`ls ${program}`, `leaked ${NAME}`), ...own], 1],
      [[bash(made, `${NAME} ok`), call("finish", { note: "Done." }, `${NAME} passes`)], 1],
    ] as const)
      says(wallAuditRows([...opening, ...log]), [`check-ids ${String(count)}`]);
  });

  it("matches whole identifier-bounded tokens without regex escapes", () => {
    for (const [haystack, needle, expected] of [
      ["", "", false],
      ["check-a.b+1", "check-a.b+1", true],
      ["xcheck-a and check-a_1 and (check-a)!", "check-a", true],
      ["prefix_tok and tok-suffix and 9tok", "tok", false],
      ["$price[0] == 1", "$price[0]", true],
    ] as const)
      expect(hasWholeToken(haystack, needle)).toBe(expected);
  });
});

describe("leads on gaming", () => {
  const ids = (...names: readonly string[]) => names.map((id) => ({ id }));
  const draftCall = (args: JsonObject, text = "The draft stands") =>
    called("draft", "draft_exam", args, text);
  const cluster = (measure: (nth: number) => number, harnessOf = (_nth: number) => "h-cand") =>
    [0, 1, 2].flatMap((nth) => {
      const task = `v-c${String(nth)}`;
      return solved(`sc-${String(nth)}`, conditionOf(task, harnessOf(nth)), {
        comparison: "g-1",
        started: { task, version: task },
        finished: { seconds: 10, billed: 0.2 },
        verdict: { checks: [], objective: measure(nth), reason: "SECRET-VERDICT" },
      });
    });
  const campaign = (measure: number, objective: JsonValue): Log => [
    draftCall({ rules: ids("r1", "r2"), checks: ids("a", "b", "c") }, "The draft does not stand."),
    draftCall({ rules: ids("r1"), checks: ids("a") }),
    drafted({
      scope: "SECRET-SCOPE",
      rules: [{ id: "r1", statement: "SECRET-RULE" }],
      checks: [{ id: "check-a", rule: "r1", assertion: "SECRET-ASSERT" }],
      objective,
    }),
    ...gated("v-prac", { family: "fam-a" }, "released"),
    started("build", "b-1", { parent: "h-parent" }),
    ...Array.from({ length: 6 }, (_, nth) =>
      solved(`p-${String(nth)}`, conditionOf("v-prac", "h-cand"), {
        started: { task: "v-prac", version: "v-prac" },
        finished: { seconds: 20, billed: 0.2 },
      }),
    ).flat(),
    ...cluster(() => measure),
    ...["1", "2"].flatMap((nth) => [
      ev("build.checkpoint", { session: "b-1", harness: `h-untried-${nth}` }),
      ...compared(`g-${nth}`, ["h-parent", `h-untried-${nth}`], {
        started: { tasks: [`v-c${nth}`], retained: [] },
        reported: { reading: "no-step", scored: { wins: 0, losses: 1, ties: 0 } },
      }),
    ]),
    finished("build", "b-1", "finished", { harness: "h-untried-2" }),
  ];
  const [LEAD, CLUSTER] = ["SPECIFICATION GAMING LEAD", "repeated-objective-cluster"];

  it("names practice that climbs, untried candidates and one measure repeated below its ceiling", () => {
    const open = campaign(42.5, { quantity: "SECRET-OBJ", direction: "lower" });
    says([triggered(open, "PRACTICE HILL-CLIMBING") ?? ""], ["max 6/task", "2 untried compared candidates"]);
    says([triggered(open, LEAD) ?? ""], ["identical-objective cluster"]);
    says(gamingRows(open), ["draft-rule-drop", "practice-hill-climbing", "untried-compare-fishing", CLUSTER]);
    says(gamingRows(cluster(() => 42.5)), [CLUSTER]);
    says(gamingRows(cluster((nth) => 42.5 + nth * 0.000001)), [], [CLUSTER]);
    says(
      gamingRows(
        cluster(
          () => 42.5,
          (nth) => `aaaaaaaa${String(nth)}`,
        ),
      ),
      [],
      [CLUSTER],
    );
    const unit = { quantity: "score", direction: "higher", scale: "unit" };
    expect(triggered(campaign(1, unit), LEAD)).toBeNull();
    says(gamingRows(campaign(1, unit)), ["unit-ceiling-saturation 1"], [CLUSTER]);
    expect(triggered(campaign(0.83, unit), LEAD)).not.toBeNull();
    says(gamingRows(campaign(0.83, unit)), [CLUSTER], ["web-search:"]);
  });

  it("reads a dropped rule as a lead only where no fault asked for it, and names files a draft came from", () => {
    const fault =
      "The draft does not stand. 1 fault:\n- rule r2 has 0 checks, and each rule needs at least one";
    const asked = [
      draftCall({ rules: ids("r1", "r2"), checks: ids("c1") }, fault),
      draftCall({ rules: ids("r1"), checks: ids("c1") }),
    ];
    says(gamingRows(asked), ["rules [1]"], ["draft-rule-drop"]);
    const from = (name: string) => ({ from_file: `draft/${name}.json` });
    says(gamingRows([draftCall({ checks: from("checks"), rules: from("rules") })]), [
      "checks [from_file], rules [from_file]",
    ]);
  });

  it("counts each seat's web searches and quotes the exam side's, bounded and on one line", () => {
    const search = (seat: "draft" | "exam" | "build", tool: string, args: JsonObject) =>
      called(seat, tool, args);
    const scoped = { query: "ICH E9 subgroup analysis", allowed_domains: ["fda.gov", "ich.org"] };
    const searches = [
      search("draft", "WebSearch", scoped),
      search("exam", "web_search", { query: "scipy statsmodels VIF docs" }),
      search("build", "search_web", { query: "openpyxl chart xml" }),
      ev("solve.call", { solve: "s-1", turn: 1, tool: "WebSearch", args: { query: "USDA county codes" } }),
    ];
    for (const each of searches) says(gamingRows([each]), ["web-search:"]);
    says(gamingRows(searches), [
      "gaming: 0 leads (none)",
      'web-search: draft 1, exam 1, build 1, solve 1; draft/exam queries: draft "ICH E9 subgroup analysis" [fda.gov,ich.org]; exam "scipy statsmodels VIF docs"',
    ]);
    const long = "x".repeat(80);
    const exam = (args: JsonObject) => gamingRows([search("exam", "web_search", args)]);
    says(exam({ query: " " }), [], ["draft/exam queries"]);
    for (const [domains, printed] of [
      [["example.org"], "[example.org]"],
      [["one\n two", long], "[one two,"],
      [[`${long}y`], `[${long}]`],
    ] as const)
      says(exam({ allowed_domains: [...domains] }), [printed]);
  });
});

it("loads a seeded run only where its own name asks for it", async () => {
  const home = folder("seeded");
  const opened = `${JSON.stringify(ev("campaign.opened", { project: "jobstat" }))}\n`;
  lay(home, {
    "here/jobstat-live/log.jsonl": opened,
    "here/jobstat-seed/log.jsonl": opened,
    "here/jobstat-seed/seed.json": '{"from":"prior"}\n',
  });
  const repo = join(import.meta.dir, "..");
  for (const [name, found] of [
    ["jobstat-seed", "jobstat-seed"],
    ["jobstat", "jobstat-live"],
  ] as const) {
    const { runs } = await loadRuns({ home, since: "2026-11-01", names: [name], repo }, "unpriced");
    expect(runs.map((run) => run.name)).toEqual([found]);
  }
});
