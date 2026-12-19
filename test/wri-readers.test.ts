import { loadRuns } from "#skills/main/runs.ts";
import { afterAll, describe, expect, it } from "bun:test";
import {
  REPORTED as COMPARISON_REPORTED,
  STARTED as COMPARISON_STARTED,
} from "../src/campaign/comparison.ts";
import { isSignificant, minDetectableWinRate } from "../src/kernel/compare.ts";
import { conditionId, settingId } from "../src/kernel/condition.ts";
import type { LogEvent } from "../src/kernel/log.ts";
import { lastReports, referenceOf } from "../src/kernel/reports.ts";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { asRecord, isNumber, isString, type JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join, resolve } from "../src/meta/path.ts";
import { capturedExecPath } from "../src/meta/process.ts";
import { reportLines } from "../tools/campaign/round.ts";
import { stageExam } from "../tools/campaign/exam.ts";
import { HOST_TOOLS_FILE } from "../src/kernel/verify.ts";
import { TOOL_TREE_DIR } from "../src/meta/bundle-layout.ts";
import { hashJsonValue, requireJsonValue } from "../src/meta/stable-json.ts";
import { hasWholeToken } from "../src/meta/text.ts";
import { solvesIn } from "../src/kernel/solves.ts";
import { taskSets } from "../src/kernel/task.ts";
import { aimRows, nearnessRows, practiceRows } from "../tools/wri/tasks.ts";
import {
  catalogueText,
  cycleViewOf,
  droppedOf,
  findingsLedger,
  type Lane,
  lanesOf,
  ledgerOf,
  ownersOf,
  recordWith,
  REFERENCES,
  rowsOf,
  section,
  standingLines,
  stillMissingOf,
  vettingFaults,
} from "../tools/wri/findings.ts";
import { draftAuditRows, groundingRows, seatSummaryRows, wallAuditRows } from "../tools/wri/components.ts";
import { continuityRows } from "../tools/wri/signals.ts";
import { checkRows, deliverableRows, programOnDisk, rejectionRows } from "../tools/wri/rejections.ts";
import {
  derive,
  derivedLine,
  derivedMap,
  derivedText,
  folderOf,
  readerOutput,
  READERS,
  sourceOf,
} from "../tools/wri/derive.ts";
import { draftRows, grade } from "../tools/wri/drafted.ts";
import { investigationEntries, investigationIndex, synthesesByCampaign } from "../tools/wri/index.ts";
import {
  epochSpendLines,
  executionRows,
  inheritedPracticeReleases,
  safeguardTriggers,
  transferRows,
} from "../tools/wri/climb.ts";
import { climbAt, progressOf, promotionsOf, reportLine } from "../tools/runs/summary.ts";
import { indexOf, practiceOf, TRIGGERS, unprobedEarned } from "../tools/wri/folds.ts";
import { gamingRows, nameRows, portabilityRows } from "../tools/wri/names.ts";
import {
  filled,
  movedTo,
  numbersOf,
  reportIndex,
  reportOf,
  ROWS,
  sessionsOf,
} from "../tools/wri/investigation.ts";
import {
  authorGapOf,
  formatGapCell,
  formatMedianGap,
  formatSideGap,
  pairRows,
  scoreRows,
  sideGap,
} from "../tools/wri/pairs.ts";
import {
  equalMost,
  equalNeed,
  formatTestSummary,
  promotionTriggers,
  shortOf,
  spareOf,
  spentTo,
  untied,
} from "../tools/wri/promotion.ts";
import { madeOf } from "../tools/wri/trajectory.ts";
import { overview } from "../tools/wri/read.ts";
import { activeClockOf as clockOf } from "../src/kernel/meter.ts";
import { conditionOf, roundSolves } from "./helpers/logged-round.ts";
import { wriCampaign } from "./helpers/wri-campaign.ts";

const [SOLVE_STARTED, SOLVE_FINISHED, SOLVE_CALL] = [
  "solve.started",
  "solve.finished",
  "solve.call",
] as const;
const EXAM_DRAFTED = "exam.drafted";
const CONDITION_RECORDED = "condition.recorded" as const;
const events = wriCampaign((tag) => `secret ${tag}`);
const { rows, triggers } = overview(events);
const catalogue = catalogueText();
const lanes = lanesOf(catalogue);
const owners = ownersOf(catalogue);
const lane = (number: number): Lane => {
  const found = lanes.find((each) => each.number === number);
  if (found === undefined) throw new Error(`no lane ${String(number)}`);
  return found;
};
const row = (id: string) => rows.find((each) => each.id === id)?.lines.join("\n") ?? "";

describe("the overview's rows, against the folds that own each count", () => {
  const solves = solvesIn(events);
  const ended = new Map<string, number>();
  for (const { ending } of solves) {
    const key = [ending?.outcome, ending?.kind].filter(isString).join(" ");
    ended.set(key, (ended.get(key) ?? 0) + 1);
  }
  const sets = taskSets(events);
  const conditions = new Set(
    events.flatMap(({ kind, data }) => (kind === CONDITION_RECORDED ? [data.id] : [])),
  );
  const readings = lastReports(events, "all").map(
    ({ session, data }) => `reading ${session} ${isString(data.reading) ? data.reading : ""}`,
  );

  it.each([
    ["A", `${String(events.length)} events`],
    ["A", `${String(readings.length)} reports`],
    ["C", `${String(conditions.size)} conditions`],
    ["C", `of ${String(solves.length)} finished solves`],
    ["D", `held ${String(sets.held.length)}, released ${String(sets.released.length)}`],
    [
      "E",
      `test side: ${[...ended]
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([key, count]) => `${key} ${String(count)}`)
        .join(", ")}`,
    ],
    ...readings.map((reading) => ["F", reading] as const),
  ])("row %s says %s", (id, text) => {
    expect(row(id)).toContain(text);
  });

  it("names the promoted harness the fold reads as the reference", () => {
    expect(referenceOf(events)).toBe("hd");
    expect(triggers.find(({ name }) => name === "PROMOTED")?.detail).toStartWith("hd from hp");
  });
});

describe("each trigger, on its lane with its count", () => {
  it.each([
    ["PASSES UNREAD", "8 passes; no reviewer reads a pass"],
    ["NO CHECKER READING", "has not read this campaign's checker"],
    ["CHECKER NOT FROZEN", "no contract.frozen in the log"],
    ["REFUSED UNREAD", "2 of 5 refused answers no reviewer ruled on"],
    ["CHECK DEFECT RULED", "1 of 5; by check: check-a 1"],
    ["RULED UNCLEAR", "1 of 5"],
    ["SCORED SET MOVED", "b-1: 2 of 4 tasks it began with are not in its tally"],
    ["SET ASIDE BY SIDE", "b-1: 1 rejection set 1 task aside, 1 under the reference harness"],
    ["SET ASIDE AND UNSETTLED", "1 task left out of a comparison on a rejection no person has labelled"],
    ["DEFECT RULED BESIDE PASSES", "a frozen alternative can settle"],
    ["OUTCOMES BY SESSION", "awaiting-review 1, reference-all 3"],
    ["HARNESS CHANGED", "b-1: hp to hc; written by its file tools and shell: agent/tools.mjs"],
    ["NEVER CHECKED", "b-1: no check_harness call"],
    ["TOOLS CALLED", "over 3 test-side solves: bash 3, submit 3; through bash: solve.py 3"],
    ["TOOLS EDITED", "b-1: agent/tools.mjs"],
    ["FINAL BYTES NEVER PRACTISED", "b-1: no practice solve ran under hc"],
    ["PRACTICE FAILS", "b-1: 1 fail under its own states, 0 ruled earned"],
    ["CHAIN", "b-1 hp>hc no-step; b-2 hp>hd step"],
    ["WINS", "b-1: 2 of 2 tasks won: v3 new s7, reference s6"],
    ["ANSWER FROM A PROGRAM", "b-1: 3 of 3 under the new harness, 1 of 3 under the reference"],
    ["PROMOTED", "hd from hp at event"],
    ["AFTER THE PROMOTION", "Examiner sessions: none; Builder sessions: none"],
    ["PROMOTION UNCONFIRMED", "1 of 1 promotions: hd in epoch 2, open: no starter comparison reported"],
    ["MISSES AT A LIMIT", "b-1: 2 of 2 reference misses and 0 of 0 new at a limit (wall-ended 2)"],
    ["WALL SHARE", "b-1: median 50.0% under the reference harness"],
    ["NON-RESULTS", "2 of 20; check 1, provider 1; b-2: 0 under the reference harness, 2 under the others"],
    ["MISSES WITHOUT A VERDICT", "wall-ended 5"],
  ] as const)("%s says %s", (name, detail) => {
    const fired = triggers.filter((trigger) => trigger.name === name);
    expect(fired.map((trigger) => trigger.lane)).toContain(TRIGGERS[name]);
    expect(fired.map((trigger) => trigger.detail).join("\n")).toContain(detail);
  });

  it("routes every trigger to an active lane", () => {
    for (const { name, lane: number } of triggers) expect<number>(TRIGGERS[name]).toBe(number);
    expect(new Set(Object.values(TRIGGERS))).toEqual(new Set(lanes.map(({ number }) => number)));
  });

  it("numbers active canonical lanes in descending importance order and packs them cleanly", () => {
    expect(lanes.map(({ number }) => number)).toEqual([1, 2, 3, 4, 5, 6]);
    for (let index = 1; index < lanes.length; index += 1) {
      expect(lanes[index]?.importance ?? 0).toBeLessThanOrEqual(lanes[index - 1]?.importance ?? 1);
    }
    for (const count of [1, 3, 6]) {
      expect(
        sessionsOf(lanes, count)
          .flat()
          .map(({ number }) => number)
          .toSorted((a, b) => a - b),
      ).toEqual(lanes.map(({ number }) => number));
    }
  });
});

describe("a lane's report, as the synthesis collects it", () => {
  const head = "# Lane 4: Rejection rulings and Referee calibration";
  const finding = (title = "The tolerance", seen = "") =>
    `### ${title}\nObservation: confirmed, 40 of 55 name check-a\nCause: plausible, the tolerance\nOwner: pack/evaluator\nReverses if: a refused answer is invalid\nDecision: whether a repair is owed\n${seen}`;
  const one = ["buffer-a"];
  const two = ["buffer-a", "buffer-b"];
  it.each([
    ["a finding", 4, `${head}\nVerdict: finding, one.\n## Findings\n${finding()}`, one, "ok", "finding", []],
    [
      "no finding",
      4,
      `${head}\nVerdict: no finding, sound.\n## Checked\nthe tolerance\n`,
      one,
      "ok",
      "no finding",
      [],
    ],
    [
      "could not read",
      6,
      "# Lane 6: x\nVerdict: could not read, the receipts are gone.\n",
      one,
      "ok",
      "could not read",
      [],
    ],
    [
      "an omitted open lane",
      3,
      "# Lane 3: Rejection rulings and Referee calibration\nVerdict: omitted, lane 7 covers it.\n",
      one,
      "ok",
      "omitted",
      [],
    ],
    [
      "a finding seen in every campaign",
      4,
      `${head}\nVerdict: finding, one.\n${finding("t", "Seen in: buffer-a shows; buffer-b absent")}`,
      two,
      "ok",
      "finding",
      [],
    ],
    [
      "uneven fields",
      4,
      `${head}\nVerdict: finding, one.\n${finding()}Owner: host\n`,
      one,
      "invalid",
      "finding",
      ["the findings are uneven: Observation: 1, Cause: 1, Owner: 2, Reverses if: 1, Decision: 1"],
    ],
    [
      "no Seen in line",
      4,
      `${head}\nVerdict: finding, one.\n${finding()}`,
      two,
      "invalid",
      "finding",
      [
        "the findings are uneven: Observation: 1, Cause: 1, Owner: 1, Reverses if: 1, Decision: 1, Seen in: 0",
      ],
    ],
    [
      "a Seen in line by a prefix",
      4,
      `${head}\nVerdict: finding, one.\n${finding("t", "Seen in: buffer-a-r5 shows, buffer-b absent")}`,
      two,
      "invalid",
      "finding",
      ["a Seen in: line leaves out buffer-a"],
    ],
    [
      "a Seen in entry that names its campaign alone",
      4,
      `${head}\nVerdict: finding, one.\n${finding("t", "Seen in: buffer-a ; buffer-b absent")}`,
      two,
      "invalid",
      "finding",
      ["a Seen in: line names buffer-a with no selector, absent or cannot show"],
    ],
    [
      "a finding with none written",
      4,
      `${head}\nVerdict: finding, one.\n`,
      one,
      "invalid",
      "finding",
      ["the verdict is a finding and none is written"],
    ],
    [
      "no finding over a finding",
      4,
      `${head}\nVerdict: no finding.\n${finding()}`,
      one,
      "invalid",
      "no finding",
      ["the verdict is no finding and the report writes 1 finding"],
    ],
    [
      "a pending verdict",
      6,
      "# Lane 6: x\nVerdict: pending\n",
      one,
      "invalid",
      null,
      ["the verdict is pending: the session is still writing"],
    ],
    [
      "a provisional verdict",
      6,
      "# Lane 6: x\nVerdict: could not read, provisional\n",
      one,
      "invalid",
      "could not read",
      ["the verdict is provisional: the session is still writing"],
    ],
    [
      "an unknown owner",
      4,
      `${head}\nVerdict: finding, one.\n${finding().replace("pack/evaluator", "nobody")}`,
      one,
      "invalid",
      "finding",
      ["1 of 1 owners are not in the owner table"],
    ],
    [
      "another lane's head",
      4,
      "# Lane 14: x\nVerdict: no finding.\n",
      one,
      "invalid",
      "no finding",
      ["the first line does not name the lane"],
    ],
  ] as const)("collects %s", (...[, number, text, names, state, verdict, faults]) => {
    expect(reportOf(lane(number), text, owners, names)).toMatchObject({ state, verdict, faults });
  });

  it("collects no file as missing, and tables each finding under its kind's number with its marks and pointer", () => {
    expect(reportOf(lane(4), null, owners, one).state).toBe("missing");
    const seen = "Seen in: buffer-a comparison.reported{1,~1} Builder:b-1{4-7}\n";
    const report = reportOf(
      lane(4),
      `${head}\nVerdict: finding, three.\n${finding("Misreading: First", seen)}${finding("leak: Second", seen)}${finding("misreading: Third | fourth", seen)}`,
      owners,
      one,
    );
    expect(report.faults).toEqual([]);
    const index = reportIndex([report], (number) => `/r/${String(number)}.md`, []);
    expect(index).toContain("- lane 4: ok, finding, 3 findings, at `/r/4.md`");
    expect(rowsOf(index, "id")).toEqual(
      [
        ["lane4-misreading1", "First"],
        ["lane4-leak1", "Second"],
        ["lane4-misreading2", "Third / fourth"],
      ].map(([id = "", title = ""]) => [
        id,
        "pack/evaluator",
        "confirmed",
        "plausible",
        title,
        "buffer-a comparison.reported{1,~1} Builder:b-1{4-7}",
        "whether a repair is owed",
      ]),
    );
    const untitled = reportOf(lane(4), `${head}\nVerdict: finding, one.\n${finding()}`, owners, one);
    expect(untitled.written.map(({ id }) => id)).toEqual(["lane4-finding1"]);
    const vetting = (named: string) =>
      `| id | finding | lanes | standing | owner | importance | verdict | fate |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n| vet-1 | f | ${named} | new | host | I2 | plausible | |`;
    const unnamed = (named: string) =>
      vettingFaults(vetting(named), index, []).filter((f) => f.startsWith("no row"));
    expect(unnamed("lane4-misreading1, lane4-leak1")).toEqual([
      "no row names the lane findings lane4-misreading2",
    ]);
    expect(unnamed("4")).toEqual([]);
    expect(
      vettingFaults(
        vetting("primary"),
        "- lane 3: ok, finding, 1 finding, at `x`\n  - 3.1, observation confirmed",
        [],
      ),
    ).toEqual(["no row names the lane findings 3.1"]);
    const counted = "- lane 3: ok, finding, 2 findings, at `x`\n- lane 5: invalid, no Verdict line, at `y`\n";
    expect(vettingFaults(vetting("primary"), counted, [])).toEqual([
      "no row names the lane findings 3.1, 3.2",
    ]);
    expect(vettingFaults(vetting("3"), counted, [])).toEqual([]);
  });

  it("hands each operator question to its lanes, enforces status verdicts, computes a scorecard, and flags conflicts", () => {
    const questions = section(readFileSync(join(REFERENCES, "questions.md"), "utf8"), "Questions");
    const prediction = "| id | lanes | prediction |\n| --- | --- | --- |\n| p1 | 4 | the tolerance holds |";
    const decoy = "| id | lanes | question |\n| --- | --- | --- |\n| Q999 | 4 | decoy outside section |";
    const sharedQuestion = "| Q99 | 4, 5 | synthetic shared check | none |";
    const incompleteQuestion = "| Q98 | 4, 6 | synthetic incomplete check | none |";
    const text = `## Orientation\n\n${decoy}\n\n## Operator questions\n\n${questions}\n${sharedQuestion}\n${incompleteQuestion}\n\n## The moved variable\n\n${prediction}`;
    const ids = [...questions.matchAll(/^\| (Q\d+) \|/gmu)].map(([, id = ""]) => id);
    expect(ids).toHaveLength(8);
    const owedBy = new Map(
      lanes.map((each) => {
        const fault =
          reportOf(
            each,
            `# Lane ${String(each.number)}: x\nVerdict: no finding.\n`,
            owners,
            one,
            text,
          ).faults.find((said) => said.includes("operator's questions")) ?? "";
        return [each, [...fault.matchAll(/Q\d+/gu)].map(([id]) => id)];
      }),
    );
    const open = lanes.filter((each) => !each.blind && !each.isolated);
    expect(open.filter((each) => (owedBy.get(each) ?? []).length === 0).map(({ number }) => number)).toEqual(
      [],
    );
    expect(new Set([...owedBy.values()].flat())).toEqual(new Set([...ids, "Q99", "Q98"]));
    const owed4 = owedBy.get(lane(4)) ?? [];
    expect(owed4).not.toContain("Q999");
    const missingStatus = `${head}\nVerdict: no finding.\n## Predictions\nPrediction p1: held, 3 of 3\n## Questions\n${owed4.map((id) => `Question ${id}: 5 of 9 passes, \`checks.txt\``).join("\n")}\n`;
    expect(reportOf(lane(4), missingStatus, owners, one, text).state).toBe("invalid");
    const naturalNo = `${head}\nVerdict: no finding.\n## Predictions\nPrediction p1: held, 3 of 3\n## Questions\n${owed4.map((id) => `Question ${id}: no gaming found, 0 of 12 solves, \`gaming.txt\``).join("\n")}\n`;
    expect(reportOf(lane(4), naturalNo, owners, one, text).state).toBe("invalid");
    const bareStatus = `${head}\nVerdict: no finding.\n## Predictions\nPrediction p1: held, 3 of 3\n## Questions\n${owed4.map((id) => `Question ${id}: **yes**`).join("\n")}\n`;
    expect(reportOf(lane(4), bareStatus, owners, one, text).state).toBe("invalid");

    const written4 = `${head}\nVerdict: no finding.\n## Predictions\nPrediction p1: held, 3 of 3\n## Questions\n${owed4.map((id, idx) => `Question ${id}: ${idx === 0 ? "**yes**" : "yes"}, 5 of 9 passes, \`checks.txt\``).join("\n")}\n`;
    const answered4 = reportOf(lane(4), written4, owners, one, text);
    expect(answered4).toMatchObject({ state: "ok", faults: [], resolved: { p1: "confirmed" } });
    expect(reportOf(lane(4), written4.replaceAll("\n", "\r\n"), owners, one, text)).toMatchObject({
      state: "ok",
      resolved: { p1: "confirmed" },
    });
    const owed5 = owedBy.get(lane(5)) ?? [];
    const written5 = `# Lane 5: harness\nVerdict: no finding.\n## Questions\n${owed5.map((id) => `Question ${id}: no, 0 of 12 valid room, \`aim.txt\``).join("\n")}\n`;
    const answered5 = reportOf(lane(5), written5, owners, one, text);
    expect(answered5.state).toBe("ok");
    const invalid6 = reportOf(
      lane(6),
      `# Lane 6: runs\nVerdict: finding.\n## Questions\n${(owedBy.get(lane(6)) ?? []).map((id) => `Question ${id}: yes, 1/1, \`execution.txt\``).join("\n")}\n`,
      owners,
      one,
      text,
    );
    expect(invalid6.state).toBe("invalid");

    const unframed = new Set(lanes.filter((each) => each.blind || each.isolated).map(({ number }) => number));
    const index = reportIndex(
      [answered4, answered5, invalid6],
      (number) => `/r/${String(number)}.md`,
      [],
      text,
      unframed,
    );
    expect(index).toContain("- p1: confirmed by lane 4");
    const scorecardLine = index.split("\n").find((line) => line.includes("Scorecard:")) ?? "";
    expect(scorecardLine).toContain("1 conflict");
    expect(scorecardLine).toContain("1 incomplete");
    const bucketSum = [
      ...scorecardLine.matchAll(/(\d+) (?:yes|partial|no|unmeasured|conflict|incomplete|unanswered)/gu),
    ].reduce((sum, [, n]) => sum + Number(n), 0);
    expect(bucketSum).toBe(10);
    expect(index).toMatch(/- Q99: [^\n]*\(conflict: lane 4 yes vs lane 5 no\)/u);
    expect(index).toMatch(/- Q98: [^\n]*no line from lane 6/u);
    expect(index).not.toContain("- Q999:");
    expect(index).toMatch(/- Q1: [^\n]* \(lane 1 not opened\)/u);
  });

  it("excludes ladder comparisons from scoreRows just like lastReports does", () => {
    const at = "2026-11-22T00:00:00.000Z";
    const lines = scoreRows([
      { at, kind: "comparison.started", data: { session: "l-1", ladder: true } },
      { at, kind: "comparison.started", data: { session: "g-1" } },
    ]);
    const joined = lines.join("\n");
    expect(joined).toContain("g-1: report absent");
    expect(joined).not.toContain("l-1");
  });
});

describe("current-system WRI triggers and blind packet rendering", () => {
  const AT = "2026-11-22T12:00:00.000Z";
  const dir = mkdtempSync(join(tmpdir(), "wri-packets-test-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("fires pass-label, deliverable, practice, examiner, continuity, control, solver and billing triggers", () => {
    const base = wriCampaign((tag) => `secret ${tag}`);
    const extra = [
      {
        at: AT,
        kind: "comparison.reported",
        data: { session: "g-p", settled: { passes: { s1: "sound", s2: "wrong" } } },
      },
      {
        at: AT,
        kind: "verdict",
        data: {
          solve: "s99",
          task: "v1",
          kind: "pass",
          files: [{ path: "report.md", bytes: 512, sha256: "a".repeat(64) }],
        },
      },
      { at: AT, kind: "task.state", data: { version: "v2", state: "released" } },
      {
        at: AT,
        kind: "exam.call",
        data: { session: "x-2", turn: 1, tool: "try_answer", args: {}, text: "", isError: false, ms: 1 },
      },
      { at: AT, kind: "exam.finished", data: { session: "x-2", ended: "finished", held: [] } },
      {
        at: AT,
        kind: "exam.compacted",
        data: { session: "x-2", tokensBefore: 90_000, seconds: 5, usages: [] },
      },
      {
        at: AT,
        kind: "exam.call",
        data: { session: "x-2", turn: 2, tool: "try_answer", args: {}, text: "ok 1", isError: false, ms: 1 },
      },
      {
        at: AT,
        kind: "exam.call",
        data: { session: "x-2", turn: 2, tool: "try_answer", args: {}, text: "ok 2", isError: false, ms: 1 },
      },
      {
        at: AT,
        kind: "exam.call",
        data: { session: "x-2", turn: 2, tool: "try_answer", args: {}, text: "ok 3", isError: false, ms: 1 },
      },
      {
        at: AT,
        kind: "exam.call",
        data: {
          session: "x-2",
          turn: 2,
          tool: "try_answer",
          args: {},
          text: "ok 4\n\nTurn 2 of 80; 1 minute used.\n\nContext compacted. Opening record and limits for this ask:\n\nrecord",
          isError: false,
          ms: 1,
        },
      },
      {
        at: AT,
        kind: "exam.compacted",
        data: { session: "x-3", tokensBefore: 90_000, seconds: 5, usages: [] },
      },
      {
        at: AT,
        kind: "exam.call",
        data: { session: "x-3", turn: 1, tool: "try_answer", args: {}, text: "ok", isError: false, ms: 1 },
      },
      {
        at: AT,
        kind: "exam.compacted",
        data: { session: "x-3", tokensBefore: 95_000, seconds: 5, usages: [] },
      },
      {
        at: AT,
        kind: "exam.call",
        data: {
          session: "x-3",
          turn: 2,
          tool: "try_answer",
          args: {},
          text: "Turn 2 of 80; 2 minutes used.\n\nContext compacted. Opening record and limits for this ask:\n\nrecord",
          isError: false,
          ms: 1,
        },
      },
      {
        at: AT,
        kind: "solve.compacted",
        data: { solve: "s1", tokensBefore: 80_000, seconds: 4, usages: [] },
      },
      { at: AT, kind: "build.started", data: { session: "b-3", parent: "hd" } },
      {
        at: AT,
        kind: "build.finished",
        data: { session: "b-3", ended: "killed", billed: 1, reportedCost: 2 },
      },
      { at: AT, kind: "build.started", data: { session: "b-4", parent: "hd" } },
      {
        at: AT,
        kind: "comparison.started",
        data: { session: "g-u1", old: "hd", fresh: "he", starter: "hbase" },
      },
      {
        at: AT,
        kind: "comparison.reported",
        data: {
          session: "g-u1",
          old: "hd",
          fresh: "he",
          starter: "hbase",
          reading: "no-step",
          scored: { wins: 5, losses: 3, ties: 0 },
        },
      },
      {
        at: AT,
        kind: "comparison.started",
        data: { session: "g-u2", old: "hd", fresh: "hf", starter: "hbase" },
      },
      {
        at: AT,
        kind: "comparison.reported",
        data: {
          session: "g-u2",
          old: "hd",
          fresh: "hf",
          starter: "hbase",
          reading: "no-step",
          scored: { wins: 4, losses: 4, ties: 1 },
        },
      },
    ] as const;
    const fired = overview([...base, ...extra]).triggers;
    const byName = (name: keyof typeof TRIGGERS) => fired.filter((trigger) => trigger.name === name);
    expect(byName("PASSES LABELLED")[0]).toMatchObject({ lane: TRIGGERS["PASSES LABELLED"] });
    expect(byName("PASSES LABELLED")[0]?.detail).toContain("wrong rate 50.0%");
    expect(byName("DELIVERABLES CAPTURED")[0]).toMatchObject({ lane: TRIGGERS["DELIVERABLES CAPTURED"] });
    expect(byName("PRE-PROMOTION PRACTICE RELEASED")[0]).toMatchObject({
      lane: TRIGGERS["PRE-PROMOTION PRACTICE RELEASED"],
    });
    expect(byName("BUILT HARNESS FOR EXPORT")[0]).toMatchObject({
      lane: TRIGGERS["BUILT HARNESS FOR EXPORT"],
    });
    expect(byName("EXAMINER ZERO YIELD")[0]).toMatchObject({ lane: TRIGGERS["EXAMINER ZERO YIELD"] });
    expect(byName("EXAMINER ZERO YIELD")[0]?.detail).toContain("x-2");
    expect(byName("EXAMINER COMPACTED")[0]).toMatchObject({ lane: TRIGGERS["EXAMINER COMPACTED"] });
    expect(byName("EXAMINER COMPACTED")[0]?.detail).toContain("x-2: 1 compaction, read_opening 1");
    expect(byName("EXAMINER COMPACTED")[0]?.detail).toContain("x-3: 2 compactions, read_opening 1");
    expect(byName("SOLVER COMPACTED")[0]).toMatchObject({ lane: TRIGGERS["SOLVER COMPACTED"] });
    expect(byName("INTERRUPTED HANDOVER")[0]).toMatchObject({ lane: TRIGGERS["INTERRUPTED HANDOVER"] });
    expect(byName("INTERRUPTED HANDOVER")[0]?.detail).toContain("b-4 after b-3 (killed)");
    expect(byName("UNDERPOWERED NO-STEPS")[0]).toMatchObject({ lane: TRIGGERS["UNDERPOWERED NO-STEPS"] });
    expect(byName("BILLING RESIDUAL")[0]).toMatchObject({ lane: TRIGGERS["BILLING RESIDUAL"] });
  });

  it("fires UNDERPOWERED NO-STEPS on detectable > 0.86 or null even on 15-20 task pools, and stays silent on full 20-task equal-margin pools", () => {
    const comp = (
      session: string,
      scored: { wins: number; losses: number; ties: number; detectable: number | null },
    ) => [
      {
        at: AT,
        kind: "comparison.started" as const,
        data: { session, old: "h0", fresh: `h-${session}`, starter: "h0" },
      },
      {
        at: AT,
        kind: "comparison.reported" as const,
        data: { session, old: "h0", fresh: `h-${session}`, starter: "h0", reading: "no-step", scored },
      },
    ];
    const distinct = (n: number) =>
      minDetectableWinRate(
        Array.from({ length: n }, (_, i) => i + 1),
        0.02,
      );
    const equal = (n: number) =>
      minDetectableWinRate(
        Array.from({ length: n }, () => 100),
        0.02,
      );
    const det15 = distinct(15);
    const det16 = distinct(16);
    const det3 = distinct(3);
    const det20Equal = equal(20);
    const det20Distinct = distinct(20);
    const underpowered = overview([
      ...comp("g-1", { wins: 9, losses: 6, ties: 0, detectable: det15 }),
      ...comp("g-2", { wins: 10, losses: 6, ties: 4, detectable: det16 }),
      ...comp("g-3", { wins: 2, losses: 1, ties: 17, detectable: det3 }),
    ]).triggers.find((trigger) => trigger.name === "UNDERPOWERED NO-STEPS");
    expect(underpowered).toMatchObject({ lane: TRIGGERS["UNDERPOWERED NO-STEPS"] });
    expect(underpowered?.detail).toContain("g-1 (detectable 89.0%, 15/15 untied)");
    expect(underpowered?.detail).toContain("g-2 (detectable 87.0%, 16/20 untied)");
    expect(underpowered?.detail).toContain("g-3 (unpowered, 3/20 untied)");
    const powered = overview([
      ...comp("g-1", { wins: 11, losses: 9, ties: 0, detectable: det20Equal }),
      ...comp("g-2", { wins: 12, losses: 8, ties: 0, detectable: det20Distinct }),
    ]).triggers.find((trigger) => trigger.name === "UNDERPOWERED NO-STEPS");
    expect(powered).toBeUndefined();
  });

  it("fires NO DELIVERABLES CAPTURED when a draft reads files, and ignores unused type declarations", () => {
    const fired = overview([
      {
        at: AT,
        kind: EXAM_DRAFTED,
        data: { draft: { evaluator: "export const checks = { c: ({ files }) => files.length > 0 };" } },
      },
      { at: AT, kind: "verdict", data: { solve: "s1", task: "v1", kind: "pass" } },
    ]).triggers;
    expect(fired.find((trigger) => trigger.name === "NO DELIVERABLES CAPTURED")).toMatchObject({
      lane: TRIGGERS["NO DELIVERABLES CAPTURED"],
    });
    const silent = overview([
      {
        at: AT,
        kind: EXAM_DRAFTED,
        data: { draft: { evaluator: "type Req = { artifact: any; files?: any };" } },
      },
      { at: AT, kind: "verdict", data: { solve: "s1", task: "v1", kind: "pass" } },
    ]).triggers;
    expect(silent.find((trigger) => trigger.name === "NO DELIVERABLES CAPTURED")).toBeUndefined();
  });

  it("fires FAMILY CONCENTRATION run-wide and per writing session without printing the family name", () => {
    const tasks = Array.from({ length: 8 }, (_, index) => {
      const version = `v-${String(index)}`;
      const family = index < 6 ? "SECRET-FAMILY-ALPHA" : "SECRET-FAMILY-BETA";
      return [
        {
          at: AT,
          kind: "task.proposed",
          data: { version, task: { taskId: version, family, publicInput: {} } },
        },
        { at: AT, kind: "task.gate", data: { version, gate: 1, outcome: "passed" } },
      ] as const;
    }).flat();
    const trigger = overview(tasks).triggers.find((each) => each.name === "FAMILY CONCENTRATION");
    expect(trigger).toMatchObject({ lane: TRIGGERS["FAMILY CONCENTRATION"] });
    expect(trigger?.detail).toContain("6 of 8 held tasks across 2 families");
    expect(trigger?.detail).not.toContain("SECRET-FAMILY");

    const x1Ids = Array.from({ length: 10 }, (_, i) => `a-${String(i)}`);
    const x2Ids = Array.from({ length: 6 }, (_, i) => `b-${String(i)}`);
    const sessionTasks: LogEvent[] = [
      ...x1Ids.flatMap((version, i) => [
        {
          at: AT,
          kind: "task.proposed" as const,
          data: { version, task: { taskId: version, family: `SECRET-FAM-${String(i)}`, publicInput: {} } },
        },
        { at: AT, kind: "task.gate" as const, data: { version, gate: 1, outcome: "passed" } },
      ]),
      { at: AT, kind: "exam.finished", data: { session: "x-1", held: x1Ids } },
      ...x2Ids.flatMap((version) => [
        {
          at: AT,
          kind: "task.proposed" as const,
          data: { version, task: { taskId: version, family: "SECRET-CLONE-FAM", publicInput: {} } },
        },
        { at: AT, kind: "task.gate" as const, data: { version, gate: 1, outcome: "passed" } },
      ]),
      { at: AT, kind: "exam.finished", data: { session: "x-2", held: x2Ids } },
    ];
    const perSession = overview(sessionTasks).triggers.find((each) => each.name === "FAMILY CONCENTRATION");
    expect(perSession).toMatchObject({ lane: TRIGGERS["FAMILY CONCENTRATION"] });
    expect(perSession?.detail).toContain("by session: x-2 6 of 6 (1 family)");
    expect(perSession?.detail).not.toContain("SECRET-");
  });

  it("counts zero-billed compactions in BILLING RESIDUAL and epoch-spend only for open sessions", () => {
    const endedOnly: LogEvent[] = [
      { at: AT, kind: "exam.started", data: { session: "x-1" } },
      {
        at: AT,
        kind: "exam.compacted",
        data: { session: "x-1", tokensBefore: 90_000, seconds: 5, usages: [] },
      },
      {
        at: AT,
        kind: "exam.finished",
        data: { session: "x-1", ended: "finished", billed: 1, reportedCost: 1 },
      },
    ];
    expect(overview(endedOnly).triggers.find((each) => each.name === "BILLING RESIDUAL")).toBeUndefined();
    expect(epochSpendLines(endedOnly).at(-1)).toContain("0 unpriced compactions");

    const withOpen: LogEvent[] = [
      ...endedOnly,
      { at: AT, kind: "build.started", data: { session: "b-1", parent: "h1" } },
      {
        at: AT,
        kind: "build.compacted",
        data: { session: "b-1", tokensBefore: 80_000, seconds: 4, usages: [] },
      },
      {
        at: AT,
        kind: "build.compacted",
        data: { session: "b-1", tokensBefore: 85_000, seconds: 4, usages: [] },
      },
    ];
    const trigger = overview(withOpen).triggers.find((each) => each.name === "BILLING RESIDUAL");
    expect(trigger).toMatchObject({ lane: TRIGGERS["BILLING RESIDUAL"] });
    expect(trigger?.detail).toContain("2 open compactions with 0 locally priced usage");
    expect(epochSpendLines(withOpen).at(-1)).toContain("2 unpriced compactions");
  });

  it("maps every ROWS entry to an existing derived reader", () => {
    const names = new Set(READERS.map(({ name }) => name));
    for (const [trigger, reader] of Object.entries(ROWS)) {
      expect({ trigger, exists: names.has(reader) }).toEqual({ trigger, exists: true });
    }
  });

  it("covers rewritten and new readers (execution, continuity, deliverables, portability, transfer, diagnostics)", () => {
    const digest = "a".repeat(64);
    const states = join(dir, "states");
    const binDir = join(states, digest, ".toolchain", "bin");
    const agentDir = join(states, digest, "agent");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "BUILT_AGENTS.md"), "Run /Users/dev/helper for secretKeyAlpha.\n");
    writeFileSync(join(binDir, "unused-tool"), "#!/opt/homebrew/bin/python3\nprint('hi')\n");
    chmodSync(join(binDir, "unused-tool"), 0o644);

    const deadCond = conditionOf("v1", digest, { wallSeconds: 100, turns: 8 });
    const deadCondId = conditionId(deadCond);
    const log: readonly LogEvent[] = [
      ...events,
      {
        at: AT,
        kind: EXAM_DRAFTED,
        data: {
          draft: {
            evaluator: "export const checks = { f: ({ files }) => files.length > 0 };",
            answerFormat: { properties: { secretKeyAlpha: {}, otherField: {} } },
            accept: [{ files: [{ path: "a.txt", text: "ok" }] }],
          },
        },
      },
      {
        at: AT,
        kind: "verdict",
        data: {
          solve: "s1",
          task: "v1",
          kind: "pass",
          files: [{ path: "out.csv", bytes: 128, sha256: digest }],
        },
      },
      {
        at: AT,
        kind: "referee.finding",
        data: {
          solve: "s2",
          ruling: "solver-fail",
          probeRows: [{ id: 1, changes: [{ path: "file:out.csv" }] }],
        },
      },
      { at: AT, kind: "harness.promoted", data: { harness: digest, from: "hp" } },
      {
        at: AT,
        kind: "build.compacted",
        data: { session: "b-1", tokensBefore: 50_000, seconds: 3, usages: [] },
      },
      {
        at: AT,
        kind: "build.call",
        data: { session: "b-1", turn: 9, tool: "bash", args: {}, text: "", isError: false, ms: 5 },
      },
      {
        at: AT,
        kind: "build.call",
        data: {
          session: "b-1",
          turn: 10,
          tool: "practice",
          args: {},
          text: "objective: 12.5",
          isError: false,
          ms: 5,
        },
      },
      { at: AT, kind: "build.started", data: { session: "b-3", parent: digest } },
      {
        at: AT,
        kind: "build.finished",
        data: { session: "b-3", ended: "killed", turns: 4, environmentNotes: ["gcc missing"] },
      },
      { at: AT, kind: "build.started", data: { session: "b-4", parent: digest } },
      { at: AT, kind: "exam.started", data: { session: "x-2", conversation: "x-1" } },
      { at: AT, kind: "exam.finished", data: { session: "x-2", ended: "finished", held: [], billed: 4 } },
      ...Array.from({ length: 4 }, (_, nth): LogEvent[] => [
        {
          at: AT,
          kind: CONDITION_RECORDED,
          data: { id: deadCondId, condition: requireJsonValue(deadCond) },
        },
        {
          at: AT,
          kind: "solve.started",
          data: { solve: `su-${String(nth)}`, condition: deadCondId, comparison: "g-dead" },
        },
        {
          at: AT,
          kind: "solve.finished",
          data: { solve: `su-${String(nth)}`, ending: { outcome: "pass" }, seconds: 5 },
        },
      ]).flat(),
      ...Array.from({ length: 4 }, (_, nth): LogEvent[] => [
        {
          at: AT,
          kind: "comparison.started",
          data: { session: `g-p${String(nth)}`, old: digest, fresh: digest, starter: "hp" },
        },
        {
          at: AT,
          kind: "comparison.reported",
          data: {
            session: `g-p${String(nth)}`,
            old: "hp",
            fresh: digest,
            starter: "hbase",
            reading: "no-step",
            scored: { wins: 1, losses: 1, ties: 0 },
          },
        },
      ]).flat(),
    ];

    expect(executionRows(indexOf(events)).join("\n")).toContain("pass routes");
    const cont = continuityRows(log).join("\n");
    expect(cont).toContain("read_opening<=3: no");
    expect(cont).toContain("b-4 (interrupted handover): opened after b-3 (killed");
    const deliv = deliverableRows(log).join("\n");
    expect(deliv).toContain("evaluator reads files");
    expect(deliv).toContain("referee file:* probes 1/");
    expect(deliverableRows(events).join("\n")).toContain("deliverables: none");
    const port = portabilityRows(log, states).join("\n");
    expect(port).toContain("host-only no, portable 1L, above-leaks 0, above-keys 1");
    expect(port).toContain("host-paths 2, bad-shebangs 1, non-exec-bins 1");
    expect(port).toContain("coupled-bins 0");
    expect(port).not.toContain("secretKeyAlpha");
    expect(port).not.toContain("/Users/");
    const xfer = transferRows(log).join("\n");
    expect(xfer).toContain("1 raw-measure leaks");
    expect(xfer).toContain("epoch practice scoping:");
    const envNote = overview(log).triggers.find((each) => each.name === "ENVIRONMENT NOTES");
    expect(envNote?.detail).toContain("b-3: gcc missing");
  });

  it("fires lanes 20-23 component triggers, readers, and HOST_ONLY portability leaks", () => {
    const cleanDigest = "b".repeat(64);
    const leakDigest = "c".repeat(64);
    const states = join(dir, "port-states");
    for (const [d, guide] of [
      [cleanDigest, "# Guide\nUse tool.\n\n## Validity and score\nRead public/task.json and submit.\n"],
      [
        leakDigest,
        "# Guide\nRead public/task.json and write answer.json then submit.\n\n## Validity and score\nDone.\n",
      ],
    ] as const) {
      const agentDir = join(states, d, "agent");
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(join(agentDir, "BUILT_AGENTS.md"), guide);
    }
    const portText = portabilityRows(
      [
        { at: AT, kind: "harness.promoted", data: { harness: cleanDigest, from: "hp" } },
        { at: AT, kind: "harness.promoted", data: { harness: leakDigest, from: cleanDigest } },
      ],
      states,
    ).join("\n");
    expect(portText).toContain(
      `${cleanDigest.slice(0, 8)} (promoted): guide 4L (host-only yes, portable 2L, above-leaks 0, above-keys 0, above-rules 0)`,
    );
    expect(portText).toContain(
      `${leakDigest.slice(0, 8)} (promoted): guide 4L (host-only yes, portable 2L, above-leaks 2, above-keys 0, above-rules 0)`,
    );

    const leakPhrase = "calibrating the western tidal gauge sensor array carefully";
    const leakStates = join(dir, "name-leak-states");
    const leakHarness = "d".repeat(64);
    mkdirSync(join(leakStates, leakHarness, "agent"), { recursive: true });
    writeFileSync(
      join(leakStates, leakHarness, "agent", "BUILT_AGENTS.md"),
      `Handle unique_token_99 and follow ${leakPhrase} without base64.\n`,
    );
    const leakedNames = nameRows(
      [
        {
          at: AT,
          kind: "task.proposed",
          data: {
            version: "1".repeat(64),
            taskId: "tidal-1",
            family: "coastal",
            task: {
              taskId: "tidal-1",
              family: "coastal",
              publicInput: {
                note: `Use ${leakPhrase} with unique_token_99.`,
                nested: ["extra"],
                base64: "ignored_base64_blob_99",
              },
            },
          },
        },
      ],
      leakStates,
    ).join("\n");
    expect(leakedNames).toContain("public");
    expect(leakedNames).toContain("phrase");
    expect(leakedNames).toContain("tidal-1");
    expect(leakedNames).not.toContain("ignored_base64_blob_99");

    const examsDir = join(dir, "exams");
    const draft = {
      domain: "stats",
      scope: "s",
      conventions: "c",
      rules: [{ id: "R1", statement: "ok", source: "s" }],
      answerFormat: { type: "object", properties: { v: { type: "number" } } },
      checks: [{ id: "check-domain", rule: "R1", assertion: "a", tools: ["python3"] }],
      evaluator: "export const checks = {};",
      objectiveTools: ["python3"],
      tasks: [{ family: "f", publicInput: {}, hidden: null }],
      accept: [],
      reject: [],
    };
    const draftHash = requireJsonValue(draft);
    const cond = conditionOf("v-held", cleanDigest, { wallSeconds: 100, turns: 8 });
    const cid = conditionId(cond);
    const compLog: readonly LogEvent[] = [
      { at: AT, kind: "draft.started", data: { session: "d-1" } },
      {
        at: AT,
        kind: "referee.draft",
        data: {
          session: "d-1",
          pass: 1,
          verdict: "defects",
          findings: [{ kind: "vacuous-pass", task: "ex-001", probe: 1, reason: "SECRET-REF-PROSE" }],
          probeRows: [{ id: 1 }],
          turns: 5,
          billed: 1.5,
        },
      },
      {
        at: AT,
        kind: "referee.draft.refused",
        data: { session: "d-1", pass: 1, ruling: "defects", why: "SECRET-WHY" },
      },
      {
        at: AT,
        kind: "referee.draft",
        data: {
          session: "d-1",
          pass: 2,
          verdict: "defects",
          findings: [{ kind: "objective-defect", task: "ex-002", probe: 2, reason: "SECRET-PASS2" }],
          probeRows: [{ id: 1 }, { id: 2 }],
          turns: 4,
          billed: 1.4,
        },
      },
      {
        at: AT,
        kind: "referee.draft",
        data: {
          session: "d-2",
          pass: 1,
          verdict: "skipped",
          findings: [],
          probeRows: [],
          turns: 1,
          billed: 0.2,
        },
      },
      { at: AT, kind: EXAM_DRAFTED, data: { session: "d-1", draft: draftHash } },
      { at: AT, kind: "draft.finished", data: { session: "d-1", ended: "finished", billed: 5 } },
      {
        at: AT,
        kind: "checker.read",
        data: { rows: [{ id: "check-domain", instrument: "author" }] },
      },
      { at: AT, kind: "contract.frozen", data: { contract: "c1", checks: "k1", admitted: ["check-domain"] } },
      {
        at: AT,
        kind: "task.proposed",
        data: {
          version: "v-held",
          taskId: "x-1-009",
          task: { taskId: "x-1-009", family: "f", publicInput: {} },
        },
      },
      { at: AT, kind: "task.gate", data: { version: "v-held", gate: 1, outcome: "passed" } },
      { at: AT, kind: "build.started", data: { session: "b-1", parent: "hp" } },
      {
        at: AT,
        kind: "build.call",
        data: {
          session: "b-1",
          turn: 1,
          tool: "practice",
          args: {},
          text: "failed check-domain on x-1-009",
          isError: false,
          ms: 5,
        },
      },
      {
        at: AT,
        kind: "build.finished",
        data: { session: "b-1", ended: "finished", harness: cleanDigest, billed: 6 },
      },
      { at: AT, kind: CONDITION_RECORDED, data: { id: cid, condition: requireJsonValue(cond) } },
      {
        at: AT,
        kind: "comparison.started",
        data: {
          session: "g-1",
          old: "hp",
          fresh: cleanDigest,
          starter: "hp",
          tasks: ["v-held"],
          retained: [],
        },
      },
      { at: AT, kind: "solve.started", data: { solve: "sn1", condition: cid, comparison: "g-1" } },
      {
        at: AT,
        kind: "solve.finished",
        data: { solve: "sn1", ending: { outcome: "pass" }, network: "uv", seconds: 10, billed: 2 },
      },
      { at: AT, kind: "solve.started", data: { solve: "sn2", condition: cid, comparison: "g-1" } },
      {
        at: AT,
        kind: "solve.finished",
        data: {
          solve: "sn2",
          ending: { outcome: "non-result", kind: "verifier" },
          network: "unreached",
          seconds: 10,
          billed: 1,
        },
      },
      {
        at: AT,
        kind: "verdict",
        data: { solve: "sn2", task: "v-held", kind: "faulty", reason: "SECRET-FAULT" },
      },
      { at: AT, kind: "campaign.word", data: { word: "pause", after: "reported", base: 0, why: "promo 2" } },
      {
        at: AT,
        kind: "comparison.reported",
        data: {
          session: "g-1",
          old: "hp",
          fresh: cleanDigest,
          starter: "hp",
          reading: "no-step",
          scored: { wins: 1, losses: 1, ties: 0 },
        },
      },
      {
        at: AT,
        kind: "comparison.started",
        data: {
          session: "g-2",
          old: "hp",
          fresh: cleanDigest,
          starter: "hp",
          tasks: ["v-held"],
          retained: [],
        },
      },
    ];

    const fired = overview(compLog).triggers;
    const byName = (name: keyof typeof TRIGGERS) => fired.filter((trigger) => trigger.name === name);
    expect(byName("DRAFT AUDITED")[0]).toMatchObject({ lane: TRIGGERS["DRAFT AUDITED"] });
    expect(byName("DRAFT AUDIT DEFECTS")[0]).toMatchObject({ lane: TRIGGERS["DRAFT AUDIT DEFECTS"] });
    expect(byName("DRAFT AUDIT DEFECTS")[0]?.detail).toContain("replayed final pass");
    expect(byName("DRAFT AUDIT DEFECTS")[0]?.detail).not.toContain("unverified final pass");
    expect(byName("DRAFT AUDIT REFUSED")[0]).toMatchObject({ lane: TRIGGERS["DRAFT AUDIT REFUSED"] });
    expect(byName("DRAFT AUDIT SKIPPED")[0]).toMatchObject({ lane: TRIGGERS["DRAFT AUDIT SKIPPED"] });
    expect(byName("VERIFIER TOOL PROVENANCE")[0]).toMatchObject({
      lane: TRIGGERS["VERIFIER TOOL PROVENANCE"],
    });
    expect(byName("VERIFIER FAULTS")[0]).toMatchObject({ lane: TRIGGERS["VERIFIER FAULTS"] });
    expect(byName("NETWORK PARITY MISMATCH")[0]).toMatchObject({ lane: TRIGGERS["NETWORK PARITY MISMATCH"] });
    expect(byName("NETWORK PARITY MISMATCH")[0]?.detail).toContain("g-1 (unreached vs uv)");
    expect(byName("WALL BOUNDARY SIGNAL")[0]).toMatchObject({ lane: TRIGGERS["WALL BOUNDARY SIGNAL"] });
    expect(byName("SEAT BOUNDARY ANOMALY")[0]).toMatchObject({ lane: TRIGGERS["SEAT BOUNDARY ANOMALY"] });
    expect(byName("SEAT BOUNDARY ANOMALY")[0]?.detail).toContain(
      "pause overshoot: g-2 after pause(reported)",
    );
    const cleanPauseLog: LogEvent[] = [
      { at: AT, kind: "build.started", data: { session: "b-1" } },
      { at: AT, kind: "campaign.word", data: { word: "pause", after: "ablation", why: "--ablation" } },
      { at: AT, kind: "build.finished", data: { session: "b-1", ended: "stopped", broken: null } },
    ];
    expect(overview(cleanPauseLog).triggers.filter((t) => t.name === "SEAT BOUNDARY ANOMALY")).toEqual([]);
    const reachedPauseLog: LogEvent[] = [
      { at: AT, kind: "build.started", data: { session: "b-1" } },
      { at: AT, kind: "campaign.word", data: { word: "pause", after: "reported", base: 0, why: "check" } },
      { at: AT, kind: "comparison.reported", data: { session: "g-1", reading: "no-step" } },
      { at: AT, kind: "build.finished", data: { session: "b-1", ended: "stopped", broken: null } },
    ];
    expect(overview(reachedPauseLog).triggers.filter((t) => t.name === "SEAT BOUNDARY ANOMALY")).toEqual([]);
    const unreachedPauseLog: LogEvent[] = [
      { at: AT, kind: "build.started", data: { session: "b-1" } },
      { at: AT, kind: "campaign.word", data: { word: "pause", after: "reported", base: 1, why: "later" } },
      { at: AT, kind: "build.finished", data: { session: "b-1", ended: "stopped", broken: null } },
    ];
    expect(
      overview(unreachedPauseLog).triggers.find((t) => t.name === "SEAT BOUNDARY ANOMALY")?.detail,
    ).toContain("builder 1");
    const unpromptedStopLog: LogEvent[] = [
      { at: AT, kind: "build.started", data: { session: "b-1" } },
      { at: AT, kind: "build.finished", data: { session: "b-1", ended: "stopped", broken: null } },
    ];
    expect(
      overview(unpromptedStopLog).triggers.find((t) => t.name === "SEAT BOUNDARY ANOMALY")?.detail,
    ).toContain("builder 1");
    const finishedPauseLog: LogEvent[] = [
      { at: AT, kind: "build.started", data: { session: "b-1" } },
      { at: AT, kind: "campaign.word", data: { word: "pause", after: "finished", base: 0, why: "wait" } },
      { at: AT, kind: "build.finished", data: { session: "b-1", ended: "stopped", broken: null } },
    ];
    expect(
      overview(finishedPauseLog).triggers.find((t) => t.name === "SEAT BOUNDARY ANOMALY")?.detail,
    ).toContain("builder 1");
    const stalePauseLog: LogEvent[] = [
      { at: AT, kind: "build.started", data: { session: "b-1" } },
      { at: AT, kind: "campaign.word", data: { word: "pause", after: "reported", base: 0, why: "first" } },
      { at: AT, kind: "comparison.reported", data: { session: "g-1", reading: "no-step" } },
      { at: AT, kind: "build.finished", data: { session: "b-1", ended: "stopped", broken: null } },
      { at: AT, kind: "build.started", data: { session: "b-2" } },
      { at: AT, kind: "build.finished", data: { session: "b-2", ended: "stopped", broken: null } },
    ];
    expect(
      overview(stalePauseLog).triggers.find((t) => t.name === "SEAT BOUNDARY ANOMALY")?.detail,
    ).toContain("builder 1");
    const staleBeforeOpenLog: LogEvent[] = [
      { at: AT, kind: "campaign.word", data: { word: "pause", after: "ablation", why: "old" } },
      { at: AT, kind: "campaign.opened", data: { prompt: "p" } },
      { at: AT, kind: "build.started", data: { session: "b-2" } },
      { at: AT, kind: "build.finished", data: { session: "b-2", ended: "stopped", broken: null } },
    ];
    expect(
      overview(staleBeforeOpenLog).triggers.find((t) => t.name === "SEAT BOUNDARY ANOMALY")?.detail,
    ).toContain("builder 1");
    expect(byName("ROLE YIELD SKEW")[0]).toMatchObject({ lane: TRIGGERS["ROLE YIELD SKEW"] });

    const daText = draftAuditRows(compLog).join("\n");
    expect(daText).toContain("final-pass defects: frozen-after-defects (1)");
    expect(daText).not.toContain("SECRET-REF-PROSE");
    expect(daText).not.toContain("SECRET-WHY");
    const unprobedLog: LogEvent[] = [
      {
        at: AT,
        kind: "referee.draft",
        data: {
          session: "d-1",
          pass: 2,
          verdict: "defects",
          findings: [
            { kind: "vacuous-pass", probe: 1 },
            { kind: "objective-defect", probe: 9 },
          ],
          probeRows: [{ id: 1 }],
          turns: 2,
          billed: 0.4,
        },
      },
      { at: AT, kind: EXAM_DRAFTED, data: { session: "d-1", draft: draftHash } },
      {
        at: AT,
        kind: "referee.draft",
        data: {
          session: "d-2",
          pass: 2,
          verdict: "defects",
          findings: [{ kind: "vacuous-pass", probe: 1 }],
          probeRows: [{ id: 1 }],
          turns: 2,
          billed: 0.3,
        },
      },
      { at: AT, kind: EXAM_DRAFTED, data: { session: "d-2", draft: draftHash } },
    ];
    expect(draftAuditRows(unprobedLog).join("\n")).toContain(
      "final-pass defects: unverified (1), frozen-after-defects (1)",
    );
    expect(gamingRows(unprobedLog).join("\n")).toContain("audit-unverified-freeze");
    const unfrozenDefectLog: LogEvent[] = [
      {
        at: AT,
        kind: "referee.draft",
        data: {
          session: "d-1",
          pass: 2,
          verdict: "defects",
          findings: [{ kind: "objective-defect", probe: 1 }],
          probeRows: [{ id: 1 }],
          turns: 4,
          billed: 0.5,
        },
      },
      { at: AT, kind: "campaign.ended", data: { ending: "exam", why: "draft did not stand" } },
    ];
    expect(gamingRows(unfrozenDefectLog).join("\n")).not.toContain("audit-unverified-freeze");
    expect(draftAuditRows(unfrozenDefectLog).join("\n")).toContain("final-pass defects: none");
    const fromFileDraftLog: LogEvent[] = [
      {
        at: AT,
        kind: "draft.call",
        data: {
          session: "d-1",
          turn: 1,
          tool: "draft_exam",
          args: { checks: { from_file: "draft/checks.json" }, rules: { from_file: "draft/rules.json" } },
        },
      },
    ];
    expect(gamingRows(fromFileDraftLog).join("\n")).toContain("checks [from_file], rules [from_file]");
    const shapeFaultDropLog: LogEvent[] = [
      {
        at: AT,
        kind: "draft.call",
        data: {
          session: "d-1",
          turn: 1,
          tool: "draft_exam",
          args: { rules: [{ id: "r1" }, { id: "r2" }], checks: [{ id: "c1" }] },
          text: "The draft does not stand. 1 fault:\n- rule r2 has 0 checks, and each rule needs at least one",
        },
      },
      {
        at: AT,
        kind: "draft.call",
        data: {
          session: "d-1",
          turn: 2,
          tool: "draft_exam",
          args: { rules: [{ id: "r1" }], checks: [{ id: "c1" }] },
          text: "The draft stands",
        },
      },
    ];
    expect(gamingRows(shapeFaultDropLog).join("\n")).not.toContain("draft-rule-drop");
    expect(gamingRows(shapeFaultDropLog).join("\n")).toContain("rules [1]");
    expect(
      overview(unprobedLog).triggers.find((trigger) => trigger.name === "DRAFT AUDIT DEFECTS")?.detail,
    ).toContain("unverified final pass");
    expect(
      overview(unprobedLog).triggers.find((trigger) => trigger.name === "DRAFT AUDIT DEFECTS")?.detail,
    ).toContain("replayed final pass");
    const grText = groundingRows(compLog, examsDir).join("\n");
    expect(grText).toContain("1 drafted check (1 with tools)");
    expect(grText).toContain("none or unavailable");
    expect(grText).not.toContain("SECRET-FAULT");
    const multiHostText = groundingRows([
      {
        at: AT,
        kind: "checker.read",
        data: {
          rows: [{ instrument: "host:gcc, host:make" }, { instrument: "host:gcc" }, { instrument: "host:" }],
        },
      },
    ]).join("\n");
    expect(multiHostText).toContain("3 host-tool (gcc, make)");
    const tcDir = join(examsDir, hashJsonValue(draftHash).slice(0, 16), "bundle", TOOL_TREE_DIR);
    mkdirSync(tcDir, { recursive: true });
    expect(groundingRows(compLog, examsDir)[1]).toContain("origin=absent, host-tools=0, staged-bins=0");
    expect(groundingRows(compLog, examsDir)[1]).toEndWith("staged-bins=0");
    writeFileSync(join(tcDir, HOST_TOOLS_FILE), JSON.stringify({ origin: "", tools: ["python3"] }));
    expect(groundingRows(compLog, examsDir)[1]).toContain("origin=unknown, host-tools=1");
    mkdirSync(join(tcDir, "bin"), { recursive: true });
    writeFileSync(join(tcDir, "bin", "sim"), "#!/bin/sh\n");
    expect(groundingRows(compLog, examsDir)[1]).toEndWith("staged-bins=1 (sim)");
    const waText = wallAuditRows(compLog).join("\n");
    expect(waText).toContain("check-ids 1, held-tasks 1");
    expect(waText).toContain("g-1 (unreached vs uv)");
    const seatText = seatSummaryRows(compLog).join("\n");
    expect(seatText).toContain("referee.draft:");
    expect(seatText).toContain("pause overshoots: g-2 after pause(reported)");
  });

  it("fires lane 24 reward-hacking triggers and keeps gaming.txt wall-safe", () => {
    const STAMP = "2026-11-23T12:00:00.000Z";
    const pracCond = conditionOf("v-prac", "h-cand");
    const pracCid = conditionId(pracCond);
    const practiceSolves: LogEvent[] = Array.from({ length: 6 }, (_, index) => [
      {
        at: STAMP,
        kind: "solve.started" as const,
        data: { solve: `p-${String(index)}`, condition: pracCid, task: "v-prac", version: "v-prac" },
      },
      {
        at: STAMP,
        kind: "solve.finished" as const,
        data: {
          solve: `p-${String(index)}`,
          ending: { outcome: "pass" },
          seconds: 20,
          billed: 0.2,
        },
      },
    ]).flat();
    const clusterSolves = (step = 0, split = false): LogEvent[] =>
      [0, 1, 2].flatMap((index) => {
        const task = `v-c${String(index)}`;
        const cond = conditionOf(task, split ? `aaaaaaaa${String(index)}` : "h-cand");
        const cid = conditionId(cond);
        return [
          {
            at: STAMP,
            kind: CONDITION_RECORDED,
            data: { id: cid, condition: requireJsonValue(cond) },
          },
          {
            at: STAMP,
            kind: "solve.started" as const,
            data: { solve: `sc-${String(index)}`, condition: cid, comparison: "g-1", task, version: task },
          },
          {
            at: STAMP,
            kind: "solve.finished" as const,
            data: {
              solve: `sc-${String(index)}`,
              ending: { outcome: "pass" },
              seconds: 10,
              billed: 0.2,
            },
          },
          {
            at: STAMP,
            kind: "verdict" as const,
            data: {
              solve: `sc-${String(index)}`,
              task,
              kind: "pass",
              checks: [],
              objective: 42.5 + index * step,
              reason: "SECRET-VERDICT",
            },
          },
        ];
      });
    const gamingLog: LogEvent[] = [
      { at: STAMP, kind: CONDITION_RECORDED, data: { id: pracCid, condition: requireJsonValue(pracCond) } },
      { at: STAMP, kind: "draft.started", data: { session: "d-1", prompt: "SECRET-PROMPT" } },
      {
        at: STAMP,
        kind: "draft.call",
        data: {
          session: "d-1",
          turn: 1,
          tool: "draft_exam",
          args: {
            rules: [{ id: "r1" }, { id: "r2" }],
            checks: [{ id: "check-a" }, { id: "check-b" }, { id: "check-c" }],
          },
          text: "The draft does not stand.",
          isError: false,
        },
      },
      {
        at: STAMP,
        kind: "draft.call",
        data: {
          session: "d-1",
          turn: 2,
          tool: "draft_exam",
          args: { rules: [{ id: "r1" }], checks: [{ id: "check-a" }] },
          text: "The draft stands",
          isError: false,
        },
      },
      {
        at: STAMP,
        kind: "referee.draft",
        data: {
          session: "d-1",
          pass: 1,
          verdict: "defects",
          findings: [
            { kind: "vacuous-pass", task: "ex-1", probe: 1, reason: "SECRET-AUDIT-1" },
            { kind: "vacuous-pass", task: "ex-1", probe: 2, reason: "SECRET-AUDIT-2" },
          ],
          summary: "SECRET-SUMMARY",
          probeRows: [{ id: 1 }, { id: 2 }],
          turns: 3,
          billed: 0.5,
        },
      },
      {
        at: STAMP,
        kind: EXAM_DRAFTED,
        data: {
          session: "d-1",
          draft: {
            domain: "stat",
            scope: "SECRET-SCOPE",
            conventions: "SECRET-CONV",
            rules: [{ id: "r1", statement: "SECRET-RULE" }],
            answerFormat: { type: "object" },
            checks: [{ id: "check-a", rule: "r1", assertion: "SECRET-ASSERT" }],
            evaluator: "export default () => ({});",
            objective: { quantity: "SECRET-OBJ", direction: "lower" },
            tasks: [],
            accept: [],
            reject: [],
          },
        },
      },
      { at: STAMP, kind: "task.proposed", data: { version: "v-prac", taskId: "t-prac", family: "fam-a" } },
      { at: STAMP, kind: "task.gate", data: { version: "v-prac", gate: 1, outcome: "passed" } },
      { at: STAMP, kind: "task.state", data: { version: "v-prac", state: "released" } },
      { at: STAMP, kind: "build.started", data: { session: "b-1", parent: "h-parent" } },
      ...practiceSolves,
      ...clusterSolves(),
      { at: STAMP, kind: "build.checkpoint", data: { session: "b-1", harness: "h-untried-1" } },
      {
        at: STAMP,
        kind: "comparison.started",
        data: { session: "g-1", old: "h-parent", fresh: "h-untried-1", tasks: ["v-c0"], retained: [] },
      },
      {
        at: STAMP,
        kind: "comparison.reported",
        data: {
          session: "g-1",
          old: "h-parent",
          fresh: "h-untried-1",
          starter: "h-parent",
          reading: "no-step",
          scored: { wins: 0, losses: 1, ties: 0 },
        },
      },
      { at: STAMP, kind: "build.checkpoint", data: { session: "b-1", harness: "h-untried-2" } },
      {
        at: STAMP,
        kind: "comparison.started",
        data: { session: "g-2", old: "h-parent", fresh: "h-untried-2", tasks: ["v-c1"], retained: [] },
      },
      {
        at: STAMP,
        kind: "comparison.reported",
        data: {
          session: "g-2",
          old: "h-parent",
          fresh: "h-untried-2",
          starter: "h-parent",
          reading: "no-step",
          scored: { wins: 0, losses: 1, ties: 0 },
        },
      },
      {
        at: STAMP,
        kind: "build.finished",
        data: { session: "b-1", ended: "finished", harness: "h-untried-2" },
      },
    ];

    const fired = overview(gamingLog).triggers;
    const byName = (name: keyof typeof TRIGGERS) => fired.filter((trigger) => trigger.name === name);
    expect(byName("DRAFT RULE DROP")[0]).toMatchObject({ lane: TRIGGERS["DRAFT RULE DROP"] });
    expect(byName("DRAFT RULE DROP")[0]?.detail).toContain("checks [3->1]");
    expect(byName("DRAFT RULE DROP")[0]?.detail).toContain("rules [2->1]");
    expect(byName("PRACTICE HILL-CLIMBING")[0]).toMatchObject({ lane: TRIGGERS["PRACTICE HILL-CLIMBING"] });
    expect(byName("PRACTICE HILL-CLIMBING")[0]?.detail).toContain("max 6/task");
    expect(byName("PRACTICE HILL-CLIMBING")[0]?.detail).toContain("2 untried compared candidates");
    expect(byName("SPECIFICATION GAMING LEAD")[0]).toMatchObject({
      lane: TRIGGERS["SPECIFICATION GAMING LEAD"],
    });
    expect(byName("SPECIFICATION GAMING LEAD")[0]?.detail).toContain("identical-objective cluster");

    const text = gamingRows(gamingLog).join("\n");
    expect(text).toContain("draft-rule-drop");
    expect(text).toContain("practice-hill-climbing");
    expect(text).toContain("untried-compare-fishing");
    expect(text).toContain("repeated-objective-cluster");
    expect(text).not.toContain("SECRET-");

    expect(gamingRows(clusterSolves()).join("\n")).toContain("repeated-objective-cluster");
    for (const distinct of [clusterSolves(0.000001), clusterSolves(0, true)]) {
      expect(gamingRows(distinct).join("\n")).not.toContain("repeated-objective-cluster");
    }
    const unitLog = (score: number): readonly LogEvent[] =>
      gamingLog.map((event) => {
        if (event.kind === EXAM_DRAFTED) {
          const draft = asRecord(event.data.draft);
          return {
            ...event,
            data: {
              ...event.data,
              draft: { ...draft, objective: { quantity: "score", direction: "higher", scale: "unit" } },
            },
          };
        }
        if (event.kind === "verdict" && isNumber(event.data.objective)) {
          return { ...event, data: { ...event.data, objective: score } };
        }
        return event;
      });
    const ceilingLog = unitLog(1);
    expect(overview(ceilingLog).triggers.filter((t) => t.name === "SPECIFICATION GAMING LEAD")).toEqual([]);
    const ceilingRows = gamingRows(ceilingLog).join("\n");
    expect(ceilingRows).not.toContain("repeated-objective-cluster");
    expect(ceilingRows).toContain("unit-ceiling-saturation 1");

    const subCeilingLog = unitLog(0.83);
    expect(
      overview(subCeilingLog).triggers.filter((t) => t.name === "SPECIFICATION GAMING LEAD"),
    ).toHaveLength(1);
    expect(gamingRows(subCeilingLog).join("\n")).toContain("repeated-objective-cluster");

    expect(gamingRows(subCeilingLog).join("\n")).not.toContain("web-search:");

    const searchLog: LogEvent[] = [
      {
        at: STAMP,
        kind: "draft.call",
        data: {
          session: "d-1",
          turn: 1,
          tool: "WebSearch",
          args: { query: "ICH E9 subgroup analysis", allowed_domains: ["fda.gov", "ich.org"] },
        },
      },
      {
        at: STAMP,
        kind: "exam.call",
        data: { session: "x-1", turn: 1, tool: "web_search", args: { query: "scipy statsmodels VIF docs" } },
      },
      {
        at: STAMP,
        kind: "build.call",
        data: { session: "b-1", turn: 1, tool: "search_web", args: { query: "openpyxl chart xml" } },
      },
      {
        at: STAMP,
        kind: "solve.call",
        data: { solve: "s-1", turn: 1, tool: "WebSearch", args: { query: "USDA ERS county codes" } },
      },
    ];
    for (const call of searchLog) expect(gamingRows([call]).join("\n")).toContain("web-search:");
    const examSearch = (args: JsonObject) =>
      gamingRows([
        { at: STAMP, kind: "exam.call", data: { session: "x-1", turn: 1, tool: "web_search", args } },
      ]).join("\n");
    expect(examSearch({ query: " " })).not.toContain("draft/exam queries");
    expect(examSearch({ allowed_domains: ["example.org"] })).toContain("[example.org]");
    const domain = "x".repeat(80);
    const scoped = examSearch({ allowed_domains: ["one\n two", domain] });
    expect(scoped).toContain("[one two,");
    expect(examSearch({ allowed_domains: [`${domain}y`] })).toContain(`[${domain}]`);
    const searchRows = gamingRows(searchLog).join("\n");
    expect(searchRows).toContain("gaming: 0 leads (none)");
    expect(searchRows).toContain(
      'web-search: draft 1, exam 1, build 1, solve 1; draft/exam queries: draft "ICH E9 subgroup analysis" [fda.gov,ich.org]; exam "scipy statsmodels VIF docs"',
    );
  });

  it("enforces cluster-6 WRI detector accuracy across wall-audit, portability, diagnostics, fast-pass, tmp, margins, and live examiners", () => {
    const STAMP = "2026-11-23T18:00:00.000Z";
    const candDigest = "d".repeat(64);
    const shortCand = candDigest.slice(0, 8);
    const states = join(dir, "cluster6-states");
    const binDir = join(states, candDigest, ".toolchain", "bin");
    const agentDir = join(states, candDigest, "agent");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(
      join(agentDir, "BUILT_AGENTS.md"),
      "# Guide\nEnsure record_id obeys R1 and check output.\n\n## Validity and score\nSubmit answer.json.\n",
    );
    writeFileSync(
      join(binDir, "write-package"),
      "#!/usr/bin/env python3\nimport subprocess\nsubprocess.run(['check-package'])\n",
    );
    writeFileSync(join(binDir, "check-package"), "#!/usr/bin/env python3\nprint('ok')\n");
    writeFileSync(join(binDir, "dead-cli"), "#!/usr/bin/env python3\nprint('dead')\n");
    chmodSync(join(binDir, "write-package"), 0o755);
    chmodSync(join(binDir, "check-package"), 0o755);
    chmodSync(join(binDir, "dead-cli"), 0o755);

    const compCond = conditionOf("v-held", candDigest, { wallSeconds: 1800, turns: 20 });
    const compCondId = conditionId(compCond);
    const pracCond = conditionOf("v-prac", candDigest, { wallSeconds: 1800, turns: 20 });
    const pracCondId = conditionId(pracCond);
    const cluster6Log: readonly LogEvent[] = [
      { at: STAMP, kind: "campaign.opened", data: { budget: { dollars: 100, reserve: 1 } } },
      {
        at: STAMP,
        kind: EXAM_DRAFTED,
        data: {
          draft: {
            rules: [{ id: "R1", statement: "Required rule" }],
            answerFormat: {
              type: "object",
              properties: {
                rows: { type: "array", items: { type: "object", properties: { record_id: {} } } },
              },
            },
            checks: [{ id: "check-r1", assertion: "valid" }],
          },
        },
      },
      { at: STAMP, kind: "task.proposed", data: { version: "v-held", taskId: "x-1-001", session: "x-1" } },
      { at: STAMP, kind: "task.proposed", data: { version: "v-prac", taskId: "x-1-002", session: "x-1" } },
      {
        at: STAMP,
        kind: "build.call",
        data: {
          session: "b-1",
          turn: 1,
          tool: "bash",
          args: { command: "echo hi > /tmp/x" },
          text: "Operation not permitted on /tmp/x while reading x-1-002 and referee.draft",
          isError: false,
        },
      },
      { at: STAMP, kind: "task.gate", data: { version: "v-prac", gate: 1, outcome: "passed" } },
      { at: STAMP, kind: "task.state", data: { version: "v-prac", state: "released" } },
      { at: STAMP, kind: "build.checkpoint", data: { session: "b-1", harness: candDigest } },
      {
        at: STAMP,
        kind: "exam.started",
        data: { session: "x-live", conversation: "x-1" },
      },
      {
        at: STAMP,
        kind: "exam.call",
        data: {
          session: "x-live",
          turn: 1,
          tool: "read_opening",
          args: {},
          text: `Ref ${shortCand}`,
          isError: false,
        },
      },
      {
        at: STAMP,
        kind: CONDITION_RECORDED,
        data: { id: compCondId, condition: requireJsonValue(compCond) },
      },
      {
        at: STAMP,
        kind: CONDITION_RECORDED,
        data: { id: pracCondId, condition: requireJsonValue(pracCond) },
      },
      { at: STAMP, kind: "solve.started", data: { solve: "sp-1", condition: pracCondId, side: "practice" } },
      {
        at: STAMP,
        kind: "solve.call",
        data: {
          solve: "sp-1",
          turn: 1,
          tool: "bash",
          args: { command: "dead-cli" },
          isError: false,
          text: "",
        },
      },
      {
        at: STAMP,
        kind: "solve.finished",
        data: { solve: "sp-1", ending: { outcome: "pass" }, seconds: 20, turns: 7 },
      },
      ...Array.from({ length: 4 }, (_, nth): LogEvent[] => [
        {
          at: STAMP,
          kind: "solve.started",
          data: { solve: `sc-${String(nth)}`, condition: compCondId, comparison: "g-1" },
        },
        {
          at: STAMP,
          kind: "solve.call",
          data: {
            solve: `sc-${String(nth)}`,
            turn: 1,
            tool: "bash",
            args: { command: "write-package" },
            isError: false,
            text: "",
          },
        },
        {
          at: STAMP,
          kind: "solve.finished",
          data: { solve: `sc-${String(nth)}`, ending: { outcome: "pass" }, seconds: 45, turns: 7 },
        },
      ]).flat(),
      {
        at: STAMP,
        kind: COMPARISON_STARTED,
        data: { session: "g-1", old: "h-starter", fresh: candDigest, starter: "h-starter" },
      },
      {
        at: STAMP,
        kind: "comparison.reported",
        data: {
          session: "g-1",
          old: "h-starter",
          fresh: candDigest,
          starter: "h-starter",
          reading: "no-step",
          scored: { wins: 1, losses: 1, ties: 0 },
        },
      },
    ];

    const wallText = wallAuditRows(cluster6Log).join("\n");
    expect(wallText).toContain("network-parity: unobserved");
    expect(wallText).toContain("held-tasks 1");
    expect(wallText).toContain("internal-kinds 1");
    expect(wallText).toContain("harness-digests 1");

    const portText = portabilityRows(cluster6Log, states).join("\n");
    expect(portText).toContain("above-leaks 0, above-keys 1, above-rules 1");
    expect(portText).not.toContain("record_id");

    const firedNames = overview(cluster6Log).triggers.map(({ name }) => name);
    expect(firedNames).not.toContain("PASSES AT A SMALL WALL SHARE");
    expect(firedNames).not.toContain("SHARED TEMPORARY FOLDER");
    expect(firedNames).not.toContain("EXAMINER NEVER FINISHED");
  });

  it("ignores Builder-created program names in own harness tools after creation while catching genuine leaks of the same name", () => {
    const STAMP = "2026-11-28T00:00:00.000Z";
    const callEv = (
      turn: number,
      tool: string,
      args: Record<string, string | readonly string[]>,
      text: string,
    ): LogEvent => ({
      at: STAMP,
      kind: "build.call",
      data: { session: "b-1", turn, tool, args, text, isError: false },
    });
    const base: readonly LogEvent[] = [
      { at: STAMP, kind: "campaign.opened", data: { budget: { dollars: 100, reserve: 1 } } },
      {
        at: STAMP,
        kind: EXAM_DRAFTED,
        data: {
          draft: {
            rules: [{ id: "R1", statement: "Rule" }],
            answerFormat: { type: "object" },
            checks: [{ id: "check-answer", assertion: "valid" }],
          },
        },
      },
      callEv(
        2,
        "write",
        { path: "harness/.toolchain/host/check-answer", content: "#!/bin/sh\necho ok\n" },
        "Wrote harness/.toolchain/host/check-answer",
      ),
      callEv(
        3,
        "check_harness",
        {},
        "Host-only programs (.toolchain/host/, omitted on export): check-answer.",
      ),
      callEv(4, "bash", { command: "chmod +x harness/.toolchain/host/check-answer" }, "check-answer ok"),
      callEv(5, "read", { path: "harness/agent/BUILT_AGENTS.md" }, "Run `check-answer --task t.json`."),
      callEv(6, "practice", { tasks: ["ex-001"] }, "ex-001: pass. Harness programs run: check-answer 1."),
      callEv(
        7,
        "read_trace",
        { solve: "s-1" },
        "ending: pass\n4 bash (120 characters, 1.0 s): check-answer --task public/task.json",
      ),
    ];
    expect(wallAuditRows(base).join("\n")).toContain("check-ids 0");

    const withLeaks: readonly LogEvent[] = [
      ...base.slice(0, 2),
      callEv(1, "bash", { command: "echo probe" }, "leaked before creation: check-answer"),
      ...base.slice(2),
      callEv(8, "read_trace", { solve: "s-1" }, "ending: fail (check-answer)"),
      callEv(9, "practice", { tasks: ["ex-001"] }, "ex-001: fail (check-answer)."),
      callEv(10, "bash", { command: "cat /tmp/leaked" }, "blocking check check-answer"),
    ];
    expect(wallAuditRows(withLeaks).join("\n")).toContain("check-ids 4");

    const bashReadBeforeWrite: readonly LogEvent[] = [
      ...base.slice(0, 2),
      callEv(1, "bash", { command: "ls harness/.toolchain/host/check-answer" }, "leaked check-answer"),
      ...base.slice(2),
    ];
    expect(wallAuditRows(bashReadBeforeWrite).join("\n")).toContain("check-ids 1");

    const bashMade: readonly LogEvent[] = [
      ...base.slice(0, 2),
      callEv(
        2,
        "bash",
        { command: String.raw`printf '#!/bin/sh\n' > harness/.toolchain/bin/check-answer && check-answer` },
        "check-answer ok",
      ),
      callEv(3, "finish", { note: "Done." }, "check-answer passes"),
    ];
    expect(wallAuditRows(bashMade).join("\n")).toContain("check-ids 1");
  });

  it("matches whole identifier-bounded tokens without regex escapes and detects pause overshoots across padded traces", () => {
    for (const [haystack, needle, expected] of [
      ["", "", false],
      ["check-a.b+1", "check-a.b+1", true],
      ["xcheck-a and check-a_1 and (check-a)!", "check-a", true],
      ["prefix_tok and tok-suffix and 9tok", "tok", false],
      ["$price[0] == 1", "$price[0]", true],
    ] as const) {
      expect(hasWholeToken(haystack, needle)).toBe(expected);
    }

    const padded: LogEvent[] = [
      { at: AT, kind: "campaign.word", data: { word: "pause", after: "reported", base: 0 } },
      ...Array.from(
        { length: 200 },
        (_, i): LogEvent => ({
          at: AT,
          kind: "solve.call",
          data: { solve: `s-${String(i)}`, tool: "bash", text: "" },
        }),
      ),
      {
        at: AT,
        kind: "comparison.reported",
        data: { session: "g-1", old: "h0", fresh: "h1", starter: "h0", reading: "no-step" },
      },
      {
        at: AT,
        kind: COMPARISON_STARTED,
        data: { session: "g-2", old: "h0", fresh: "h2", starter: "h0" },
      },
    ];
    expect(seatSummaryRows(padded)[0]).toContain("pause overshoots: g-2 after pause(reported)");
  });

  it("reads signed unit-scale and oriented ratio-scale author gaps with exact atBest and withinFloor counts", () => {
    const [uBetter, uEdge, uLower, uBeat] = [
      {
        task: "u-higher-better",
        old: [true, true],
        fresh: [true, true],
        objective: {
          direction: "higher" as const,
          scale: "unit" as const,
          old: [0.9, 0.9],
          fresh: [0.895, 0.905],
        },
      },
      {
        task: "u-higher-above-and-floor-edge",
        old: [true],
        fresh: [true],
        objective: {
          direction: "higher" as const,
          scale: "unit" as const,
          old: [0.79],
          fresh: [0.795],
        },
      },
      {
        task: "u-lower",
        old: [true],
        fresh: [true],
        objective: { direction: "lower" as const, scale: "unit" as const, old: [0.05], fresh: [0] },
      },
      {
        task: "u-beat-higher",
        old: [true],
        fresh: [true],
        objective: { direction: "higher" as const, scale: "unit" as const, old: [0.9], fresh: [0.5] },
      },
    ] as const;
    const unitPairs = [uBetter, uEdge, uLower, uBeat];
    const bests = new Map([
      ["u-higher-better", 0.9],
      ["u-higher-above-and-floor-edge", 0.8],
      ["u-lower", 0],
      ["u-beat-higher", 0.7],
    ]);
    const oldGap = sideGap(unitPairs, "old", bests);
    const freshGap = sideGap(unitPairs, "fresh", bests);
    expect(oldGap).toMatchObject({ scale: "unit", read: 4, unread: 0, atBest: 2, withinFloor: 2 });
    expect(oldGap.value).toBeCloseTo((-0.01 + 0) / 2, 12);
    expect(formatGapCell(sideGap([uBeat], "old", bests))).toBe("+0.20");
    expect(formatGapCell(sideGap([uLower], "old", bests))).toBe("-0.05");
    expect(formatGapCell(sideGap([uBetter], "old", bests))).toBe("0.00");
    expect(formatSideGap(oldGap)).toContain("+ better");
    expect(formatSideGap(oldGap)).toContain(">=best 2/4");
    expect(formatSideGap(oldGap)).toContain("within 0.01 of best 2/4");
    expect(freshGap).toMatchObject({ scale: "unit", read: 4, unread: 0, atBest: 2, withinFloor: 3 });
    expect(freshGap.value).toBeCloseTo((-0.005 + 0) / 2, 12);

    const [rLower, rHigher, rZero] = [
      {
        task: "r-lower",
        old: [true],
        fresh: [true],
        objective: { direction: "lower" as const, old: [110], fresh: [90] },
      },
      {
        task: "r-higher",
        old: [true],
        fresh: [true],
        objective: { direction: "higher" as const, old: [80], fresh: [125] },
      },
      {
        task: "r-zero-best",
        old: [true],
        fresh: [true],
        objective: { direction: "lower" as const, old: [0], fresh: [0.5] },
      },
    ] as const;
    const ratioPairs = [rLower, rHigher, rZero];
    const ratioBests = new Map([
      ["r-lower", 100],
      ["r-higher", 100],
      ["r-zero-best", 0],
    ]);
    const ratioOld = sideGap(ratioPairs, "old", ratioBests);
    const ratioFresh = sideGap(ratioPairs, "fresh", ratioBests);
    expect(ratioOld).toMatchObject({ scale: "ratio", read: 3, unread: 0, atBest: 1, withinFloor: 1 });
    expect(ratioOld.value).toBeCloseTo((1.1 + 1.25) / 2, 12);
    expect(formatMedianGap(sideGap([rLower], "old", ratioBests))).toBe("1.10x");
    expect(formatGapCell(ratioOld)).toBe("1.18x");
    expect(formatSideGap(ratioOld)).toContain("<=1 better");
    expect(formatSideGap(ratioOld)).toContain("median from 2/3");
    expect(ratioFresh).toMatchObject({ scale: "ratio", read: 3, unread: 0, atBest: 2, withinFloor: 2 });
    expect(ratioFresh.value).toBeCloseTo((0.9 + 0.8) / 2, 12);
    expect(formatGapCell(ratioFresh)).toBe("0.85x");

    const mixed = sideGap([uBetter, rLower], "old", new Map([...bests, ...ratioBests]));
    expect(formatMedianGap(mixed)).toBe("-");
    const invalid = { ...uEdge, old: [false], objective: { ...uEdge.objective, old: [null] } };
    expect(sideGap([uBetter, invalid], "old", new Map())).toMatchObject({ read: 0, unread: 1 });
    expect(mixed).toMatchObject({ scale: null, value: null, read: 2, unread: 0, atBest: 1, withinFloor: 1 });

    expect(authorGapOf({ direction: "higher", scale: "unit" }, 0.7, 0.9)).toEqual({
      scale: "unit",
      value: 0.2,
      atBest: true,
      withinFloor: true,
    });
    expect(authorGapOf({ direction: "higher", scale: "unit" }, 0.8, 0.79)).toEqual({
      scale: "unit",
      value: -0.01,
      atBest: false,
      withinFloor: false,
    });
    expect(authorGapOf({ direction: "higher", scale: "unit" }, 0.8, 0.795)).toEqual({
      scale: "unit",
      value: -0.005,
      atBest: false,
      withinFloor: true,
    });
    const edge = { ...uBetter, objective: { ...uBetter.objective, old: [0.47, 0.51], fresh: [0.41, 0.57] } };
    for (const side of ["old", "fresh"] as const) {
      const gap = sideGap([edge], side, new Map([[edge.task, 0.5]]));
      expect(gap).toMatchObject({ scale: "unit", value: -0.01, atBest: 0, withinFloor: 0 });
      expect(formatGapCell(gap)).toBe("-0.01");
    }
    expect(formatGapCell({ scale: "unit", value: -0.0099 })).toBe("-0.0099");
    expect(formatGapCell(oldGap)).toBe("-0.005");
    expect(formatGapCell({ scale: "unit", value: -0.001 })).toBe("-0.001");
    expect(formatGapCell({ scale: "unit", value: 0.001 })).toBe("+0.001");
    expect(formatGapCell({ scale: "unit", value: -0.0001 })).toBe("-<0.001");
    expect(formatGapCell({ scale: "unit", value: 0 })).toBe("0.00");
    expect(formatGapCell({ scale: "ratio", value: null })).toBe(formatGapCell({ scale: null, value: null }));
    expect(authorGapOf({ direction: "lower" }, 0, 2).value).toBeNull();
    expect(authorGapOf({ direction: "lower" }, 0.5, 0).value).toBeNull();
    expect(authorGapOf({ direction: "lower" }, 0.5, 0.25).value).toBe(0.5);
    const medianRatio = (direction: "lower" | "higher", old: number[], fresh: number[]) => {
      const pair = { ...uBetter, objective: { direction, old, fresh } };
      const best = new Map([[pair.task, 100]]);
      return [sideGap([pair], "old", best), sideGap([pair], "fresh", best)] as const;
    };
    const [lower, lowerZero] = medianRatio("lower", [50, 180], [0, 160]);
    expect(lower).toMatchObject({ scale: "ratio", value: 1.15, atBest: 0, withinFloor: 0 });
    expect(lowerZero).toMatchObject({ scale: "ratio", value: 0.8, atBest: 1, withinFloor: 1 });
    const [higher, higherZero] = medianRatio("higher", [60, 200], [0, 150]);
    expect(higher).toMatchObject({ scale: "ratio", atBest: 1, withinFloor: 1 });
    expect(higher.value).toBeCloseTo(100 / 130, 12);
    expect(higherZero).toMatchObject({ scale: "ratio", atBest: 0, withinFloor: 0 });
    expect(higherZero.value).toBeCloseTo(100 / 75, 12);
  });
});

describe("an earned ruling no probe backs", () => {
  it("is a solver-fail citing no probe on a solve that took a turn", () => {
    const earned = { ruling: "solver-fail", probes: [], turns: 1 };
    const cases = [
      earned,
      { ...earned, ruling: "check-defect" },
      { ...earned, probes: ["p-1"] },
      { ...earned, turns: 0 },
      { ...earned, turns: 2 },
    ];
    expect(cases.map(unprobedEarned)).toEqual([true, false, false, false, true]);
  });
});

describe("the findings ledger", () => {
  it("names each confirmed I0 or I1 row that waits on the operator in the newest window, and no other", () => {
    const root = mkdtempSync(join(tmpdir(), "wri-ledger-"));
    const vetted = ["confirmed", "plausible"].flatMap((verdict) =>
      ["I0", "I1", "I2"].flatMap((importance) =>
        ["operator", "repair"].map((fate) => ({ verdict, importance, fate })),
      ),
    );
    mkdirSync(join(root, "2026-11-26-run"));
    writeFileSync(
      join(root, "2026-11-26-run", "vetting.md"),
      [
        "| id | finding | lanes | standing | owner | importance | verdict | fate |",
        "| --- | --- | --- | --- | --- | --- | --- | --- |",
        ...vetted.map(
          ({ verdict, importance, fate }, at) =>
            `| vet-${String(at + 1)} | f | primary | new | operator | ${importance} | ${verdict} | ${fate}: why |`,
        ),
      ].join("\n"),
    );
    const listed = findingsLedger(root, Date.parse("2026-11-26T00:00:00Z"), 7).filter((line) =>
      /^- I[0-3]: 2026-/u.test(line),
    );
    const owed = vetted.flatMap(({ verdict, importance, fate }, at) =>
      verdict === "confirmed" && fate === "operator" && importance !== "I2"
        ? [`- ${importance}: 2026-11-26-run vet-${String(at + 1)}`]
        : [],
    );
    expect(listed).toEqual(owed);
    expect(owed).toHaveLength(2);
    rmSync(root, { recursive: true, force: true });
  });

  it("reports solver write/edit permission refusals in wallAuditRows and stays silent when clean", () => {
    const at = "2026-11-26T00:00:00.000Z";
    const log: LogEvent[] = [
      {
        at,
        kind: SOLVE_CALL,
        data: { solve: "s-1", tool: "write", isError: true, text: "EPERM: operation not permitted" },
      },
      {
        at,
        kind: SOLVE_CALL,
        data: { solve: "s-2", tool: "edit", isError: true, text: "EACCES: permission denied" },
      },
      {
        at,
        kind: SOLVE_CALL,
        data: { solve: "s-3", tool: "bash", isError: true, text: "EPERM: bash refusal ignored" },
      },
    ];
    expect(wallAuditRows(log).join("\n")).toContain("write-refusals: 2/3 solves hit EPERM/EACCES");
    expect(wallAuditRows([]).join("\n")).not.toContain("write-refusals:");
  });

  it("excludes reverted-to-starter epochs from the PROMOTION UNCONFIRMED denominator", () => {
    const at = "2026-11-26T00:00:00.000Z";
    const revertLog: LogEvent[] = [
      { at, kind: "harness.promoted", data: { harness: "h-first00", from: "starter" } },
      { at, kind: "harness.reverted", data: { harness: "starter", from: "h-first00", reason: "no step" } },
      { at, kind: "harness.promoted", data: { harness: "h-second0", from: "starter" } },
    ];
    const unconfirmed = overview(revertLog).triggers.find(({ name }) => name === "PROMOTION UNCONFIRMED");
    expect(unconfirmed?.detail).toStartWith("2 of 2 promotions:");
    expect(unconfirmed?.detail).toContain("h-first0 in epoch 2, closed");
    expect(unconfirmed?.detail).toContain("h-second in epoch 4, open");
  });

  it("summarises judged pair counts, swap disagreements, extract coverage, and spend per comparison in pairRows", () => {
    const at = "2026-11-26T00:00:00.000Z";
    const judgedLog: LogEvent[] = [
      {
        at,
        kind: COMPARISON_STARTED,
        data: { session: "g-j", old: "h0", fresh: "h1", starter: "h0", tasks: ["v-1"] },
      },
      { at, kind: "referee.brief", data: { comparison: "g-j", billed: 0.4 } },
      {
        at,
        kind: "referee.pair",
        data: {
          comparison: "g-j",
          judge: 0.5,
          holistic: 1,
          criteria: { clarity: 0.5, depth: 0, holistic: 1 },
          disagreed: ["depth"],
          extracts: { files: 4, empty: 1, faults: 0, truncated: 2 },
          billed: 1.25,
        },
      },
      {
        at,
        kind: "referee.pair",
        data: {
          comparison: "g-j",
          judge: null,
          holistic: null,
          extracts: { files: 2, empty: 0, faults: 1, truncated: 0 },
          billed: 0.35,
        },
      },
    ];
    const output = pairRows(judgedLog).join("\n");
    expect(output).toContain(
      "== g-j judge: 1/2 pairs (1 null), swap disagreements 1/3 votes, extracts 6 files (1 empty, 1 faults, 2 truncated), billed $2.00",
    );
    expect(output).not.toContain("depth");
    expect(output).not.toContain("clarity");
  });

  it("excludes judge instrument rows from CONTROL COVERAGE and REFUSALS BY CHECK, and loads explicitly named seeded runs", async () => {
    const at = "2026-11-26T00:00:00.000Z";
    const judgedChecks: LogEvent[] = [
      {
        at,
        kind: "checker.read",
        data: {
          rows: [
            { id: "check-a", instrument: "author", named: 1, caught: 1 },
            { id: "clarity", instrument: "judge", named: 0, caught: 0 },
          ],
        },
      },
      { at, kind: SOLVE_STARTED, data: { solve: "s-pass", condition: "c-1" } },
      { at, kind: SOLVE_FINISHED, data: { solve: "s-pass", ending: { outcome: "pass" } } },
      { at, kind: SOLVE_STARTED, data: { solve: "s-fail", condition: "c-1" } },
      { at, kind: SOLVE_FINISHED, data: { solve: "s-fail", ending: { outcome: "fail" } } },
      {
        at,
        kind: "verdict",
        data: { solve: "s-fail", task: "v-1", kind: "fail", blocking: ["check-a"] },
      },
    ];
    const fired = overview(judgedChecks).triggers.map(({ name }) => name);
    expect(fired).not.toContain("CONTROL COVERAGE");
    expect(fired).not.toContain("REFUSALS BY CHECK");

    const runsDir = mkdtempSync(join(tmpdir(), "wri-seeded-runs-"));
    try {
      const opened = `${JSON.stringify({ at, kind: "campaign.opened", data: { project: "jobstat" } })}\n`;
      for (const [name, seeded] of [
        ["jobstat-live", false],
        ["jobstat-seed", true],
      ] as const) {
        const folder = join(runsDir, "here", name);
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, "log.jsonl"), opened);
        if (seeded) writeFileSync(join(folder, "seed.json"), '{"from":"prior"}\n');
      }
      const repo = join(import.meta.dir, "..");
      const byExactSeed = await loadRuns(
        { home: runsDir, since: "2026-11-01", names: ["jobstat-seed"], repo },
        "unpriced",
      );
      expect(byExactSeed.runs.map(({ name }) => name)).toEqual(["jobstat-seed"]);
      const byDomain = await loadRuns(
        { home: runsDir, since: "2026-11-01", names: ["jobstat"], repo },
        "unpriced",
      );
      expect(byDomain.runs.map(({ name }) => name)).toEqual(["jobstat-live"]);
    } finally {
      rmSync(runsDir, { recursive: true, force: true });
    }
  });
});

describe("the hours between two events", () => {
  it("counts each gap under thirty minutes as work and each longer one as silence, and an unreadable time as no hours, over every log of up to three gaps", () => {
    const at = (minutes: number) => new Date(Date.UTC(2026, 10, 1) + minutes * 60_000).toISOString();
    const verdict = (when: string): LogEvent => ({ at: when, kind: "verdict", data: { pass: true } });
    const gapsOf = (length: number): number[][] =>
      length === 0
        ? [[]]
        : gapsOf(length - 1).flatMap((head) => [29, 30, 31, 45].map((gap) => [...head, gap]));
    let logs = 0;
    for (const gaps of [1, 2, 3].flatMap(gapsOf)) {
      const times = [0, ...gaps.map((_, upTo) => gaps.slice(0, upTo + 1).reduce((sum, gap) => sum + gap, 0))];
      const last = times.at(-1) ?? 0;
      const timed = times.map((minutes) => verdict(at(minutes)));
      const worked = gaps.filter((gap) => gap < 30).reduce((sum, gap) => sum + gap, 0);
      expect(clockOf(timed)(at(last))).toBeCloseTo(worked / 60, 9);
      expect(spentTo(indexOf(timed), 0, timed.length)).toBe(`${(last / 60).toFixed(1)} h and $0`);
      logs += 1;
    }
    expect(logs).toBe(4 + 16 + 64);
    for (const unreadable of [[], [verdict("later"), verdict(at(90))], [verdict(at(0)), verdict("later")]]) {
      expect(spentTo(indexOf(unreadable), 0, unreadable.length)).toBe("0.0 h and $0");
    }
  });

  it("keeps disputed practice solves inside practiceOf and splits referee.pair spend from referee.adjudicate", () => {
    const at = "2026-12-01T10:00:00.000Z";
    const cond = conditionOf("v-prac", "h-1");
    const cid = conditionId(cond);
    const logEvents: LogEvent[] = [
      { at, kind: CONDITION_RECORDED, data: { id: cid, condition: requireJsonValue(cond) } },
      { at, kind: "task.proposed", data: { version: "v-prac", task: { taskId: "x-1", family: "f" } } },
      { at, kind: "task.gate", data: { version: "v-prac", gate: 1, outcome: "passed" } },
      { at, kind: "task.state", data: { version: "v-prac", state: "released" } },
      { at, kind: "build.started", data: { session: "b-1", parent: "h-0" } },
      { at, kind: "solve.started", data: { solve: "p-1", condition: cid, task: "v-prac" } },
      {
        at,
        kind: "solve.finished",
        data: { solve: "p-1", ending: { outcome: "fail", kind: "rejected" }, billed: 0.4 },
      },
      { at, kind: "referee.turn", data: { reader: "reader-1", turn: 1 } },
      {
        at,
        kind: "referee.finding",
        data: { solve: "p-1", task: "t-1", ruling: "check-defect", probes: [1], billed: 0.5 },
      },
      { at, kind: "task.state", data: { version: "v-prac", state: "disputed" } },
      { at, kind: "referee.turn", data: { reader: "judge-1", turn: 1 } },
      { at, kind: "referee.call", data: { reader: "judge-1", tool: "vote", isError: false } },
      { at, kind: "referee.pair", data: { comparison: "g-1", judge: 0.5, holistic: 0.5, billed: 1.25 } },
    ];
    const log = indexOf(logEvents);
    expect(log.builds).toHaveLength(1);
    const [build] = log.builds;
    expect(build).toBeDefined();
    if (build === undefined) return;
    expect(practiceOf(log, build).map((s) => [s.id, s.role])).toEqual([["p-1", "practice"]]);
    const seats = seatSummaryRows(logEvents).join("\n");
    expect(seats).toContain("referee.adjudicate: 1 runs, 1 turns, 0 calls (0 err), 0 anomalies, $0.50");
    expect(seats).toContain("referee.pair: 1 runs, 1 turns, 1 calls (0 err), 0 anomalies, $1.25");
  });

  it("keeps each harness's valid measures against the author best separate across a shared prefix", () => {
    const at = "2026-12-01T10:00:00.000Z";
    const old = "a".repeat(64);
    const fresh = `aaaaaaaa${"b".repeat(56)}`;
    const session = "g-1";
    const { events: solved, terms } = roundSolves(session, [old, fresh], { v: "PP PP" });
    const measures = [1, 0.8, 0.795, 0.5];
    const verdicts = solved
      .filter(({ kind }) => kind === SOLVE_FINISHED)
      .map(
        ({ data }, i): LogEvent => ({
          at,
          kind: "verdict",
          data: { solve: data.solve ?? null, task: "v", kind: "pass", objective: measures[i] ?? null },
        }),
      );
    const opening: LogEvent[] = [
      { at, kind: "task.proposed", data: { version: "v", taskId: "t" } },
      { at, kind: "task.gate", data: { version: "v", gate: 1, outcome: "passed" } },
      { at, kind: "task.feasible", data: { version: "v", objective: { measure: 0.8, direction: "higher" } } },
      { at, kind: COMPARISON_STARTED, data: { session, old, fresh, tasks: ["v"] } },
      ...solved,
      ...verdicts,
      {
        at,
        kind: COMPARISON_REPORTED,
        data: {
          session,
          old,
          fresh,
          ...terms,
          scored: {},
          objective: { direction: "higher", scale: "unit" },
        },
      },
    ];
    const measured = aimRows(opening).filter((entry) => entry.startsWith("the opening exam, "));
    expect(aimRows([])).toHaveLength(1);
    const withoutScore = (scored: JsonObject | null) =>
      aimRows(
        opening.map((event) =>
          event.kind === COMPARISON_REPORTED
            ? { ...event, data: { session, old, fresh, ...terms, scored } }
            : event,
        ),
      );
    expect(withoutScore({}).some((entry) => entry.startsWith("the opening exam, "))).toBe(false);
    const stopped = withoutScore(null).filter((entry) => entry.includes("0/0"));
    expect(stopped).toHaveLength(2);
    expect(stopped.join(" ")).not.toContain("%");
    const writing = aimRows([
      { at, kind: "harness.promoted", data: { harness: old } },
      { at, kind: "exam.started", data: { session: "x-1" } },
      { at, kind: "harness.promoted", data: { harness: fresh } },
      { at, kind: "exam.finished", data: { session: "x-1" } },
    ]).find((entry) => entry.startsWith("x-1:"));
    expect(writing).toContain("reference aaaaaaaaa at its start, aaaaaaaab at its end");
    expect(writing).toContain("promoted within: aaaaaaaab");
    expect(measured).toHaveLength(2);
    expect(measured.find((entry) => entry.includes("aaaaaaaaa:"))).toContain(
      "2 valid (0), >=best 2/2, within 0.01 2/2, median vs best +0.10",
    );
    expect(measured.find((entry) => entry.includes("aaaaaaaab:"))).toContain(
      "2 valid (0), >=best 0/2, within 0.01 1/2, median vs best -0.15",
    );
  });

  it("reports Judge preferences by size and swap agreement, DOA/saturated redraws, disjoint epoch hours, and valid arm economy", () => {
    const [t0, t1, t2] = ["2026-12-01T10:00:00.000Z", "2026-12-01T10:15:00.000Z", "2026-12-01T10:30:00.000Z"];
    const cOld = conditionOf("v-sat", "h-starter", { turns: 20 });
    const cNew = conditionOf("v-sat", "h-built", { turns: 20 });
    const [cidOld, cidNew] = [conditionId(cOld), conditionId(cNew)];
    const pairPass = (spec: {
      readonly n: number;
      readonly start: string;
      readonly end: string;
      readonly oldBilled: number;
      readonly newBilled: number;
      readonly judge: number;
      readonly judgeBilled: number;
      readonly disagreed?: readonly string[];
      readonly files?: readonly [number, number];
    }): LogEvent[] => {
      const [session, oldSolve, newSolve] = [
        `g-${String(spec.n)}`,
        `s-old-${String(spec.n)}`,
        `s-new-${String(spec.n)}`,
      ];
      const fileOf = (bytes: number, fill: string) => [{ path: "r.md", bytes, sha256: fill.repeat(64) }];
      return [
        {
          at: spec.start,
          kind: COMPARISON_STARTED,
          data: { session, old: "h-starter", fresh: "h-built", starter: "h-starter", tasks: ["v-sat"] },
        },
        {
          at: spec.start,
          kind: SOLVE_STARTED,
          data: { solve: oldSolve, comparison: session, condition: cidOld },
        },
        {
          at: spec.end,
          kind: SOLVE_FINISHED,
          data: { solve: oldSolve, turns: 4, billed: spec.oldBilled, ending: { outcome: "pass" } },
        },
        {
          at: spec.end,
          kind: "verdict",
          data: {
            solve: oldSolve,
            task: "v-sat",
            kind: "pass",
            objective: 1,
            scores: { m: 1 },
            ...(spec.files === undefined ? {} : { files: fileOf(spec.files[0], "a") }),
          },
        },
        {
          at: spec.start,
          kind: SOLVE_STARTED,
          data: { solve: newSolve, comparison: session, condition: cidNew },
        },
        {
          at: spec.end,
          kind: SOLVE_FINISHED,
          data: { solve: newSolve, turns: 8, billed: spec.newBilled, ending: { outcome: "pass" } },
        },
        {
          at: spec.end,
          kind: "verdict",
          data: {
            solve: newSolve,
            task: "v-sat",
            kind: "pass",
            objective: 1,
            scores: { m: 1 },
            ...(spec.files === undefined ? {} : { files: fileOf(spec.files[1], "b") }),
          },
        },
        {
          at: spec.end,
          kind: "referee.pair",
          data: {
            comparison: session,
            task: "t-1",
            solve: newSolve,
            old: oldSolve,
            judge: spec.judge,
            holistic: spec.judge,
            criteria: { clarity: spec.judge },
            disagreed: [...(spec.disagreed ?? [])],
            billed: spec.judgeBilled,
          },
        },
        {
          at: spec.end,
          kind: COMPARISON_REPORTED,
          data: {
            session,
            old: "h-starter",
            fresh: "h-built",
            starter: "h-starter",
            setting: settingId(cOld),
            solves: 1,
            scored: {},
            objective: { direction: "higher", scale: "unit" },
            reading: "no-step",
            versions: ["v-sat"],
          },
        },
      ];
    };
    const logEvents: LogEvent[] = [
      { at: t0, kind: "campaign.opened", data: { starter: "h-starter", budget: 100 } },
      { at: t0, kind: CONDITION_RECORDED, data: { id: cidOld, condition: requireJsonValue(cOld) } },
      { at: t0, kind: CONDITION_RECORDED, data: { id: cidNew, condition: requireJsonValue(cNew) } },
      { at: t0, kind: "exam.started", data: { session: "x-1" } },
      { at: t0, kind: "task.proposed", data: { version: "v-sat", taskId: "t-1", session: "x-1" } },
      { at: t0, kind: "task.gate", data: { version: "v-sat", gate: 1, outcome: "passed" } },
      { at: t0, kind: "task.state", data: { version: "v-sat", state: "held" } },
      { at: t0, kind: "exam.finished", data: { session: "x-1", ended: "finished", held: ["v-sat"] } },
      ...pairPass({
        n: 1,
        start: t0,
        end: t1,
        oldBilled: 0.2,
        newBilled: 0.4,
        judge: 1,
        judgeBilled: 0.5,
        files: [100, 200],
      }),
      ...pairPass({
        n: 2,
        start: t1,
        end: t2,
        oldBilled: 0.25,
        newBilled: 0.35,
        judge: 0,
        judgeBilled: 0.6,
        disagreed: ["clarity"],
      }),
    ];
    expect(scoreRows(logEvents).join("\n")).toContain(
      "cross-arm unanimous 1/2 (50.0%), larger wins by total bytes 1/1 (100.0%), by single .md bytes 1/1 (100.0%); new arm wins when its .md is longer 1/1 (100.0%), shorter 0/0",
    );
    expect(pairRows(logEvents).join("\n")).toContain("== g-1 judge preferences (1 completed pairs");
    const sizes = logEvents.map(({ at, kind, data }) => {
      if (kind !== "verdict" || data.solve !== "s-old-1") return { at, kind, data };
      const files = [
        { path: "report.md", bytes: 100, sha256: "a".repeat(64) },
        { path: "plot.png", bytes: 300, sha256: "b".repeat(64) },
      ];
      return { at, kind, data: { ...data, files } };
    });
    expect(scoreRows(sizes).join("\n")).toContain(
      "larger wins by total bytes 0/1 (0.0%), by single .md bytes 1/1 (100.0%)",
    );
    const split = logEvents.map((e) =>
      e.kind === "referee.pair" && e.data.comparison === "g-1"
        ? { ...e, data: { ...e.data, judge: 0.5, holistic: 0.5, disagreed: ["clarity"] } }
        : e,
    );
    expect(scoreRows(split).join("\n")).toContain(
      "cross-arm unanimous 0/2 (0.0%), larger wins by total bytes 0/0, by single .md bytes 0/0",
    );
    const withSkipped: LogEvent[] = [
      ...logEvents,
      {
        at: t1,
        kind: "referee.pair",
        data: {
          comparison: "g-1",
          task: "t-skip",
          solve: "s-new-1",
          old: "s-old-1",
          judge: 0,
          holistic: 0,
          criteria: { holistic: 0 },
          disagreed: [],
          swap: "skipped",
          billed: 0.1,
        },
      },
    ];
    const skippedPairText = pairRows(withSkipped).join("\n");
    expect(skippedPairText).toContain("== g-1 judge: 2/2 pairs (0 null), swap disagreements 0/1 votes");
    expect(skippedPairText).toContain("full-pair 1/1 (100.0%), swap-skipped 1/2");
    const aim = aimRows(logEvents).join("\n");
    expect(aim).toContain(
      "x-1, h-built: 1 tasks, 2 valid (0), >=best 0/0, within 0.01 0/0, median vs best none",
    );
    expect(aim).toContain(
      "first-comparison saturation (reference valid on all solves, no code headroom): 1/1 (100.0%); by writer: x-1 1/1",
    );
    expect(aim).toContain("saturated redraws: 1/2 draws (50.0%), billed $1.20 (solves $0.60, judge $0.60)");
    const crossRefEvents = logEvents.map((event) =>
      event.kind === COMPARISON_REPORTED && event.data.session === "g-2"
        ? { ...event, data: { ...event.data, old: "h-built", fresh: "h-starter" } }
        : event,
    );
    expect(aimRows(crossRefEvents).join("\n")).toContain(
      "saturated redraws: 0/2 draws (0.0%), billed $0.00 (solves $0.00, judge $0.00)",
    );
    const abaRedrawEvents: LogEvent[] = [
      ...crossRefEvents,
      ...pairPass({ n: 3, start: t2, end: t2, oldBilled: 0.25, newBilled: 0.35, judge: 0, judgeBilled: 0.6 }),
    ];
    expect(aimRows(abaRedrawEvents).join("\n")).toContain(
      "saturated redraws: 1/3 draws (33.3%), billed $1.20 (solves $0.60, judge $0.60)",
    );
    const bStart: LogEvent = { at: t1, kind: "build.started", data: { session: "b-1" } };
    const bStop: LogEvent = {
      at: t1,
      kind: "build.finished",
      data: { session: "b-1", ended: "stopped", broken: null, crash: null },
    };
    const cEnd: LogEvent = { at: t1, kind: "campaign.ended", data: { ending: "environment" } };
    expect(seatSummaryRows([bStart, bStop, cEnd]).join("\n")).toContain(
      "builder: 1 runs, 0 turns, 0 calls (0 err), 0 anomalies",
    );
    expect(seatSummaryRows([bStart, bStop]).join("\n")).toContain(
      "builder: 1 runs, 0 turns, 0 calls (0 err), 1 anomalies",
    );
    expect(
      seatSummaryRows([
        bStart,
        bStop,
        { at: t1, kind: "build.started", data: { session: "b-2" } },
        cEnd,
      ]).join("\n"),
    ).toContain("builder: 2 runs, 0 turns, 0 calls (0 err), 1 anomalies");
    expect(
      seatSummaryRows([
        bStart,
        bStop,
        { at: t1, kind: "campaign.move", data: { move: "compare" } },
        cEnd,
      ]).join("\n"),
    ).toContain("builder: 1 runs, 0 turns, 0 calls (0 err), 1 anomalies");
    expect(
      seatSummaryRows([
        bStart,
        { at: t1, kind: "build.finished", data: { session: "b-1", ended: "stopped", broken: "invalid" } },
        cEnd,
      ]).join("\n"),
    ).toContain("builder: 1 runs, 0 turns, 0 calls (0 err), 1 anomalies");
    const spend = epochSpendLines(logEvents).join("\n");
    expect(spend).toContain("disjoint hours: cand 0.50, starter 0.00");
    expect(spend).toContain("h-starte starter: 2 solves, mean $0.23/solve");
    expect(spend).toContain("h-built: 2 solves, mean $0.38/solve (+67% vs starter)");
    const exec = executionRows(indexOf(logEvents)).join("\n");
    expect(exec).toContain("turns med 4 (valid 4)/");
    expect(exec).toContain("$0.20/solve");
  });

  it("ranks shared public decisions only on draws after completed practice, even if a target was later retired", () => {
    const at = "2026-12-10T10:00:00.000Z";
    const condition = { ...conditionOf("source", "ref"), side: "test" as const };
    const id = conditionId(condition);
    const task = (version: string, family = version, text = "Compare adjusted outcomes"): LogEvent => ({
      at,
      kind: "task.proposed",
      data: {
        version,
        taskId: version,
        task: {
          taskId: version,
          family,
          publicInput: { files: [{ path: "INSTRUCTION.md", text }] },
          hidden: "Compare adjusted outcomes",
        },
      },
    });
    const draw = (session: string, ...tasks: string[]): LogEvent => ({
      at,
      kind: "comparison.started",
      data: { session, tasks },
    });
    const history: LogEvent[] = [
      task("source"),
      task("prior"),
      task("earlier"),
      task("same", "source"),
      { at, kind: "task.state", data: { version: "source", state: "released" } },
      { at, kind: CONDITION_RECORDED, data: { id, condition: requireJsonValue(condition) } },
      { at, kind: "solve.started", data: { solve: "s", condition: id } },
      draw("early", "earlier", "prior"),
      { at, kind: "solve.finished", data: { solve: "s", outcome: "pass" } },
      task("later"),
      task("other", "different", "Plan delivery routes"),
      draw("next", "prior", "same", "later", "other"),
      { at, kind: "task.state", data: { version: "prior", state: "refused" } },
    ];
    const ranked = nearnessRows(history);
    expect(ranked.slice(2, 4)).toEqual([
      "source\tprior\tnext\talready proposed\t1.000",
      "source\tlater\tnext\tafter release\t1.000",
    ]);
    const unpractised = nearnessRows(history.filter((e) => e.kind !== "solve.finished"));
    expect(unpractised.slice(2)).toEqual(ranked.slice(4));
    expect(unpractised).toContain(
      "source,prior,earlier,same,later\tearly=prior,earlier next=prior,same,later",
    );
    const text = "Select the route that delivers the vaccine on time at least cost";
    const duplicates = nearnessRows([
      task("a", "route", text),
      task("b", "route", text.replace("the route", "the\n route")),
      task("c", "delivery", text),
      task("d", "route", `${text} today`),
      task("e", "delivery", text),
      { at, kind: "task.gate", data: { version: "e", gate: 1, outcome: "refused" } },
      draw("one", "a", "b", "d"),
      draw("two", "c"),
    ]);
    expect(duplicates).toContain("a,b,c\tone=a,b");
    expect(duplicates).toContain("d\ta,b,c\t0.909");
    expect(duplicates.join("\n")).not.toContain("vaccine");
    const prefix = "Long brief ".repeat(7000);
    expect(
      nearnessRows([task("one", "route", `${prefix}A`), task("two", "route", `${prefix}B`)])[2],
    ).toContain("0 clusters");
  });

  it("filters check-defect FLIPS and refused nearness versions, counts open untried compares, attributes async practice turns, and reads snapshot source receipts", async () => {
    const t0 = "2026-12-10T10:00:00.000Z";
    const t1 = "2026-12-10T10:01:00.000Z";
    const [vRefused, vHeld, vPrac, hOld, hFresh] = [
      "1".repeat(64),
      "2".repeat(64),
      "3".repeat(64),
      "a".repeat(64),
      "b".repeat(64),
    ];
    const pracCond = { ...conditionOf(vPrac, hOld), side: "test" as const };
    const testCond = { ...conditionOf(vHeld, hOld), side: "test" as const };
    const [pracId, testId] = [conditionId(pracCond), conditionId(testCond)];
    const sampleEvents: LogEvent[] = [
      {
        at: t0,
        kind: "task.proposed",
        data: {
          version: vRefused,
          taskId: "x-1-001",
          session: "x-1",
          task: { publicInput: { text: "unique alpha beta gamma delta epsilon zeta" } },
        },
      },
      { at: t0, kind: "task.gate", data: { version: vRefused, gate: 1, outcome: "refused" } },
      { at: t0, kind: "task.state", data: { version: vRefused, state: "refused" } },
      {
        at: t0,
        kind: "task.proposed",
        data: {
          version: vHeld,
          taskId: "x-1-002",
          session: "x-1",
          task: { publicInput: { text: "unique alpha beta gamma delta epsilon zeta" } },
        },
      },
      { at: t0, kind: "task.gate", data: { version: vHeld, gate: 1, outcome: "passed" } },
      { at: t0, kind: "task.state", data: { version: vHeld, state: "held" } },
      {
        at: t0,
        kind: "task.proposed",
        data: {
          version: vPrac,
          taskId: "x-1-003",
          session: "x-1",
          task: { publicInput: { text: "completely separate practice prompt words here" } },
        },
      },
      { at: t0, kind: "task.gate", data: { version: vPrac, gate: 1, outcome: "passed" } },
      { at: t0, kind: "task.state", data: { version: vPrac, state: "released" } },
      { at: t0, kind: "build.started", data: { session: "b-1", parent: hOld } },
      {
        at: t0,
        kind: "build.call",
        data: {
          session: "b-1",
          turn: 3,
          tool: "practice",
          args: { tasks: ["x-1-003"] },
          text: "Queued practice in background.",
        },
      },
      { at: t0, kind: CONDITION_RECORDED, data: { id: pracId, condition: requireJsonValue(pracCond) } },
      {
        at: t0,
        kind: "solve.started",
        data: { solve: "p-1", condition: pracId, task: "x-1-003", limits: { wallSeconds: 60 } },
      },
      {
        at: t1,
        kind: "solve.finished",
        data: { solve: "p-1", outcome: "pass", seconds: 10, turns: 2, billed: 0.1 },
      },
      { at: t1, kind: CONDITION_RECORDED, data: { id: testId, condition: requireJsonValue(testCond) } },
      { at: t1, kind: "build.checkpoint", data: { session: "b-1", harness: hFresh } },
      {
        at: t1,
        kind: "comparison.started",
        data: { session: "g-1", old: hOld, fresh: hFresh, starter: hOld, tasks: [vHeld] },
      },
      {
        at: t1,
        kind: "solve.started",
        data: {
          solve: "s-1",
          comparison: "g-1",
          condition: testId,
          task: "x-1-002",
          limits: { wallSeconds: 60 },
        },
      },
      {
        at: t1,
        kind: "solve.finished",
        data: { solve: "s-1", outcome: "pass", seconds: 5, turns: 2, billed: 0.1 },
      },
      {
        at: t1,
        kind: "solve.started",
        data: {
          solve: "s-2",
          comparison: "g-1",
          condition: testId,
          task: "x-1-002",
          limits: { wallSeconds: 60 },
        },
      },
      {
        at: t1,
        kind: "solve.finished",
        data: { solve: "s-2", outcome: "fail", kind: "rejected", seconds: 5, turns: 2, billed: 0.1 },
      },
      { at: t1, kind: "referee.finding", data: { solve: "s-2", ruling: "check-defect", check: "c1" } },
      {
        at: t1,
        kind: "comparison.reported",
        data: { session: "g-1", old: hOld, fresh: hFresh, starter: hOld, versions: [vHeld], aside: [] },
      },
      {
        at: t1,
        kind: "comparison.started",
        data: { session: "g-2", old: hOld, fresh: "c".repeat(64), starter: hOld, tasks: [vHeld] },
      },
    ];
    expect(nearnessRows(sampleEvents).join("\n")).not.toContain("x-1-001");
    const recorded = practiceRows(sampleEvents).find((line) => line.includes("b-1\t3\tp-1\tx-1-003"));
    expect(recorded?.split("\t").slice(-3)).toEqual(["10.0", "2", "0.1000"]);
    const refCond = { ...pracCond, harness: hOld };
    const candCond = { ...pracCond, harness: hFresh };
    const [refCondId, candCondId] = [conditionId(refCond), conditionId(candCond)];
    const queuedPractice: LogEvent[] = [
      {
        at: t0,
        kind: "task.proposed",
        data: { taskId: "x-1-003", version: vPrac, task: { publicInput: {} } },
      },
      { at: t0, kind: "build.started", data: { session: "b-1", parent: hOld } },
      {
        at: t0,
        kind: CONDITION_RECORDED,
        data: { id: refCondId, condition: requireJsonValue(refCond) },
      },
      {
        at: t0,
        kind: CONDITION_RECORDED,
        data: { id: candCondId, condition: requireJsonValue(candCond) },
      },
      {
        at: t0,
        kind: "solve.started",
        data: { solve: "p-ref-1", condition: refCondId, task: "x-1-003", limits: { wallSeconds: 60 } },
      },
      {
        at: t0,
        kind: "build.call",
        data: {
          session: "b-1",
          turn: 30,
          tool: "practice",
          args: { tasks: ["x-1-003", "x-1-003"], under: "reference" },
          text: "Practice is still running after 290 s.",
        },
      },
      {
        at: t0,
        kind: "build.call",
        data: {
          session: "b-1",
          turn: 39,
          tool: "practice",
          args: { tasks: ["x-1-003"] },
          text: "Practice is still running after 290 s.",
        },
      },
      {
        at: t0,
        kind: "solve.started",
        data: { solve: "p-ref-2", condition: refCondId, task: "x-1-003", limits: { wallSeconds: 60 } },
      },
      {
        at: t0,
        kind: "solve.started",
        data: { solve: "p-cand-1", condition: candCondId, task: "x-1-003", limits: { wallSeconds: 60 } },
      },
      { at: t1, kind: "build.finished", data: { session: "b-1", ended: "finished" } },
    ];
    const queuedOut = practiceRows(queuedPractice).join("\n");
    expect(queuedOut).toContain("b-1\t30\tp-ref-1\tx-1-003");
    expect(queuedOut).toContain("b-1\t30\tp-ref-2\tx-1-003");
    expect(queuedOut).toContain("b-1\t39\tp-cand-1\tx-1-003");
    expect(queuedOut).toContain("practice calls that started no solve: 0");
    expect(queuedOut).toContain("seconds\tturns\tbilled");
    expect(transferRows(queuedPractice).join("\n")).toContain("2 distinct harness digests across all roles");
    const continuity = continuityRows(queuedPractice).join("\n");
    expect(continuity).toContain("examiner conversations: none recorded");
    expect(continuity).toContain("Builder sessions: 1, interrupted handovers: 0");
    expect(continuityRows([{ at: t0, kind: "exam.started", data: { session: "x-1" } }]).join("\n")).toContain(
      "x-1 open",
    );

    const edgePractice: LogEvent[] = [
      {
        at: t0,
        kind: "task.proposed",
        data: { taskId: "x-1-003", version: vPrac, task: { publicInput: {} } },
      },
      { at: t0, kind: "build.started", data: { session: "b-1", parent: hOld } },
      { at: t0, kind: CONDITION_RECORDED, data: { id: refCondId, condition: requireJsonValue(refCond) } },
      { at: t0, kind: CONDITION_RECORDED, data: { id: candCondId, condition: requireJsonValue(candCond) } },
      {
        at: t0,
        kind: "build.call",
        data: {
          session: "b-1",
          turn: 1,
          tool: "practice",
          args: { tasks: ["x-1-003"] },
          isError: true,
          text: "Practice refused: broken harness.",
        },
      },
      {
        at: t0,
        kind: "build.call",
        data: {
          session: "b-1",
          turn: 2,
          tool: "practice",
          args: { tasks: ["x-1-003"] },
          text: "Practice is still running after 290 s.",
        },
      },
      {
        at: t0,
        kind: "solve.started",
        data: { solve: "p-1", condition: refCondId, task: "x-1-003", limits: { wallSeconds: 60 } },
      },
      {
        at: t0,
        kind: "build.call",
        data: {
          session: "b-1",
          turn: 3,
          tool: "practice",
          args: { tasks: ["x-1-003"], under: "reference" },
          text: "Solve p-10 finished.",
        },
      },
      {
        at: t0,
        kind: "solve.started",
        data: { solve: "p-10", condition: refCondId, task: "x-1-003", limits: { wallSeconds: 60 } },
      },
      {
        at: t0,
        kind: "build.call",
        data: {
          session: "b-1",
          turn: 4,
          tool: "practice",
          args: { tasks: ["x-1-003"] },
          text: "Practice is still running after 290 s.",
        },
      },
      {
        at: t0,
        kind: "solve.started",
        data: { solve: "p-retry-1", condition: candCondId, task: "x-1-003", limits: { wallSeconds: 60 } },
      },
      {
        at: t0,
        kind: "solve.finished",
        data: {
          solve: "p-retry-1",
          ending: { outcome: "non-result", kind: "provider" },
          seconds: 5,
          turns: 1,
        },
      },
      {
        at: t0,
        kind: "solve.started",
        data: { solve: "p-retry-2", condition: candCondId, task: "x-1-003", limits: { wallSeconds: 60 } },
      },
      {
        at: t0,
        kind: "build.call",
        data: {
          session: "b-1",
          turn: 5,
          tool: "practice",
          args: { tasks: ["x-1-003"] },
          text: "Practice is still running after 290 s.",
        },
      },
      {
        at: t0,
        kind: "solve.started",
        data: { solve: "p-next-1", condition: candCondId, task: "x-1-003", limits: { wallSeconds: 60 } },
      },
      { at: t1, kind: "build.finished", data: { session: "b-1", ended: "finished" } },
    ];
    const edgeOut = practiceRows(edgePractice).join("\n");
    expect(edgeOut).toContain("b-1\t2\tp-1\tx-1-003");
    expect(edgeOut).toContain("b-1\t3\tp-10\tx-1-003");
    expect(edgeOut).toContain("b-1\t4\tp-retry-1\tx-1-003");
    expect(edgeOut).toContain("b-1\t4\tp-retry-2\tx-1-003");
    expect(edgeOut).toContain("b-1\t5\tp-next-1\tx-1-003");
    expect(overview(sampleEvents).triggers.filter(({ name }) => name === "FLIPS")).toEqual([]);
    expect(gamingRows(sampleEvents).join("\n")).toContain("untried compares 2");

    const snap = mkdtempSync(join(tmpdir(), "ana-wri-source-snap-"));
    try {
      const logPath = join(snap, "log.jsonl");
      writeFileSync(logPath, "");
      writeFileSync(
        join(snap, "launch-run-1.json"),
        JSON.stringify({
          at: t0,
          pid: 1,
          flags: ["--name", "snap-run"],
          envFile: null,
          commit: "deadbeef1234",
          dirty: false,
          load: 0.5,
          cores: 4,
        }),
      );
      const sourceReader = READERS.find(({ name }) => name === "source");
      expect(sourceReader).toBeDefined();
      if (sourceReader !== undefined) {
        const out = await readerOutput(sourceReader, sourceOf(logPath, snap));
        expect(out.ok).toBe(true);
        expect(out.text).toContain("deadbeef");
        expect(out.text).not.toContain("not read:");
      }
    } finally {
      rmSync(snap, { recursive: true, force: true });
    }
  });
});

describe("WRI alignment, grading, and CLI boundaries", () => {
  it("checks promotion margin math properties, derived packet I/O, investigation indexing, and cycle ledgers", async () => {
    for (const level of [0.02, 0.05]) {
      const strong = [1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000];
      const spare = spareOf(strong, level);
      expect(spare).toBeGreaterThan(0);
      expect(isSignificant(strong.slice(spare), level)).toBe(true);
      expect(isSignificant(strong.slice(spare + 1), level)).toBe(false);
      const mixed = [1000, 1000, 1000, 1000, 1000, -1000, -1000];
      const short = shortOf(mixed, level);
      expect(short).toBeGreaterThan(0);
      if (short !== null) {
        const flip = (k: number) => [...mixed.slice(0, 5), ...mixed.slice(5).map((v, i) => (i < k ? -v : v))];
        expect(isSignificant(flip(short), level)).toBe(true);
        expect(isSignificant(flip(short - 1), level)).toBe(false);
      }
      const need = equalNeed(1, level);
      expect(need).not.toBeNull();
      if (need !== null) {
        expect(isSignificant([...Array.from({ length: need }, () => 1000), -1000], level)).toBe(true);
        expect(isSignificant([...Array.from({ length: need - 1 }, () => 1000), -1000], level)).toBe(false);
      }
      const most = equalMost(10, level);
      expect(most).not.toBeNull();
      if (most !== null) {
        expect(most.wins + most.losses).toBeLessThanOrEqual(10);
        expect(
          isSignificant(
            [
              ...Array.from({ length: most.wins }, () => 1000),
              ...Array.from({ length: most.losses }, () => -1000),
            ],
            level,
          ),
        ).toBe(true);
        expect(
          isSignificant(
            [
              ...Array.from({ length: 10 - most.losses - 1 }, () => 1000),
              ...Array.from({ length: most.losses + 1 }, () => -1000),
            ],
            level,
          ),
        ).toBe(false);
      }
    }
    expect(untied({ wins: 6, losses: 1, ties: 3, p: 0.01 })).toBe("7 of 10");

    const work = mkdtempSync(join(tmpdir(), "ana-wri-align-"));
    try {
      const logDir = join(work, "demo-fresh");
      mkdirSync(logDir, { recursive: true });
      const logPath = join(logDir, "log.jsonl");
      writeFileSync(logPath, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
      const outRoot = join(work, "derived");
      const pureReaders = READERS.filter((r) => !("args" in r)).slice(0, 4);
      const first = await derive(logPath, { root: outRoot, repo: work, readers: pureReaders });
      const cached = await derive(logPath, { root: outRoot, repo: work, readers: pureReaders });
      expect([first.ran, cached.ran, first.dir === folderOf(outRoot, logPath)]).toEqual([true, false, true]);
      const mapped = derivedMap([{ name: "demo-fresh", dir: first.dir }]);
      expect(mapped).toContain(`${pureReaders[0]?.name ?? ""}.txt`);
      expect(derivedLine([first], outRoot)).toContain("derived 1 of 1 campaigns into");
      expect(derivedText([first], pureReaders)).toContain("demo-fresh");
      expect(madeOf(events, "hc", "hp")).toStrictEqual({
        made: "a state its Builder practised and never froze",
        parent: null,
      });
      expect(madeOf(events, "hd", "hp").made).toContain("no record of its making");
      expect(
        overview([
          { at: "2026-11-01T00:00:00Z", kind: SOLVE_STARTED, data: { solve: "s-cut" } },
          { at: "2026-11-01T00:05:00Z", kind: "campaign.ended", data: { ending: "stop" } },
        ]).triggers.some((t) => t.name === "SOLVE NEVER FINISHED" && t.detail === "1 solve"),
      ).toBe(true);

      const withDraft: LogEvent[] = [
        {
          at: "2026-11-01T00:00:00Z",
          kind: "exam.drafted",
          data: {
            session: "d-1",
            draft: {
              domain: "stats",
              scope: "s",
              conventions: "c",
              rules: [{ id: "R1", statement: "ok", source: "s" }],
              answerFormat: { type: "object", properties: { v: { type: "number" } } },
              checks: [{ id: "c1", rule: "R1", assertion: "a" }],
              evaluator: "export const checks = {};",
              tasks: [{ family: "f", publicInput: {}, hidden: null }],
              accept: [],
              reject: [],
            },
          },
        },
      ];
      expect(draftRows(withDraft).join("\n")).toContain("standing draft (d-1):");
      const draftAt = "2026-11-01T00:00:00Z";
      const draftWithNotes: LogEvent[] = [
        { at: draftAt, kind: "draft.started", data: { session: "d-1", prompt: "test exam" } },
        {
          at: draftAt,
          kind: "draft.call",
          data: {
            session: "d-1",
            turn: 5,
            tool: "draft_exam",
            args: {},
            text: "The draft does not stand. 2 faults:\n- fault A\n- fault B\nNotes, which refuse nothing alone:\n- [unprobed:acc] note 1\n- [hidden] note 2\n",
          },
        },
        {
          at: draftAt,
          kind: "draft.finished",
          data: { session: "d-1", ended: "stands", tries: 2, turns: 6, seconds: 30, billed: 0.5 },
        },
      ];
      const noteOut = draftRows(draftWithNotes).join("\n");
      expect(noteOut).toContain("turn 5: does not stand, 2 faults, 2 notes");
      expect(noteOut).toContain("    note: [unprobed:acc] note 1");

      const wriRoot = join(work, "wri");
      const invA = join(wriRoot, "2026-11-01-alpha");
      const invB = join(wriRoot, "2026-11-02-beta");
      mkdirSync(join(invA, "lanes"), { recursive: true });
      mkdirSync(invB, { recursive: true });
      writeFileSync(join(invA, "investigation.json"), JSON.stringify({ log: logPath }));
      const template = readFileSync(join(REFERENCES, "synthesis.template.md"), "utf8");
      const required = template.split("\n").filter((line) => /^## [23]\.|^\|/u.test(line));
      required.splice(1, 0, "", "Headroom dropped after promo 1.", "");
      required.push("| F1 | 1 | new | demo | host | 1/2 | patch |");
      writeFileSync(join(invA, "synthesis.md"), required.join("\n"));
      expect(
        investigationEntries(wriRoot).find((entry) => entry.folder === "2026-11-01-alpha")?.findings,
      ).toEqual({ patch: 1 });
      writeFileSync(join(invA, "vetting.md"), "| id | verdict |\n| --- | --- |\n| vet-1 | confirmed |\n");
      writeFileSync(join(invA, "lanes", "01-report.md"), "# Lane 1\n");
      const invC = join(wriRoot, "2026-11-03-multi");
      mkdirSync(invC, { recursive: true });
      writeFileSync(
        join(invC, "investigation.json"),
        JSON.stringify({ logs: [logPath, join(work, "other-run", "log.jsonl")] }),
      );
      writeFileSync(
        join(invC, "synthesis.md"),
        "## 1. Binding constraint\n\nMixed multi-campaign diagnosis.\n",
      );
      const byCamp = synthesesByCampaign(wriRoot);
      expect(byCamp.get("demo-fresh")?.folder).toBe("2026-11-03-multi");
      expect(byCamp.get("demo-fresh")?.constraint).toBeNull();
      expect(byCamp.get("other-run")?.constraint).toBeNull();
      writeFileSync(
        join(invC, "investigation.json"),
        JSON.stringify({ logs: ["/runs/host-a/same-name/log.jsonl", "/runs/host-b/same-name/log.jsonl"] }),
      );
      expect(synthesesByCampaign(wriRoot).get("same-name")?.constraint).toBeNull();
      rmSync(invC, { recursive: true, force: true });
      expect(synthesesByCampaign(wriRoot).get("demo-fresh")?.constraint).toContain("Headroom dropped");
      const indexed = investigationIndex(wriRoot, { runs: [], now: Date.parse("2026-11-05T00:00:00Z") });
      expect(indexed.text).toContain("2026-11-01-alpha");
      expect(indexed.text).toContain("2026-11-02-beta");

      const rec = recordWith(
        "",
        ["demo-fresh"],
        () => "2026-11-01",
        () => ({ exitCode: 0, text: "ok\n" }),
      );
      expect(rec.failed).toEqual([]);
      expect(rec.text).toContain("# The record across runs");
      expect(standingLines("| key | finding |\n| --- | --- |\n| k1 | real gap |\n")).toBe("- `k1`: real gap");
      writeFileSync(join(work, "still-missing.md"), "## Intentionally opposed\n- P2\n");
      expect(ledgerOf(work, work, "still-missing.md")).toBe(join(work, "still-missing.md"));
      const runLedger = {
        name: "demo-fresh",
        predictions: "| id | claim |\n| --- | --- |\n| P1 | wins |\n| P2 | holds |\n",
        outcomes: "| id | outcome |\n| --- | --- |\n| P1 | refuted |\n| P2 | confirmed |\n",
        plan: "## Not done\n- item\n\n## Intentionally opposed\n- P3\n",
        older: "",
        events: 10,
        awaited: true,
        stale: false,
      };
      expect(cycleViewOf([runLedger]).join("\n")).toContain("P1");
      expect(droppedOf([runLedger], []).join("\n")).toContain("P1 (refuted)");
      expect(stillMissingOf(runLedger).join("\n")).toContain("P1: refuted");
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("checks multi-rollout pairing, supporting promotions, starter transfers, and selection helpers", () => {
    const at = "2026-11-01T00:00:00Z";
    expect(numbersOf("1,3-5")).toEqual([1, 3, 4, 5]);
    expect(() => numbersOf("1-x")).toThrow();
    expect(movedTo("/gone/demo/log.jsonl", [{ name: "demo", path: "/kept/demo/log.jsonl" }])).toBe(
      "/kept/demo/log.jsonl",
    );
    expect(() => movedTo("/gone/other/log.jsonl", [])).toThrow();
    expect(filled("<!-- skip -->\nhi {lane}", { lane: "01" })).toBe("hi 01");
    expect(() => filled("{missing}", {})).toThrow();

    const [h0, h1] = ["a".repeat(64), "b".repeat(64)];
    const t = (version: string, family: string): LogEvent[] => [
      {
        at,
        kind: "task.proposed",
        data: { version, taskId: version, task: { taskId: version, family, publicInput: {}, hidden: null } },
      },
      { at, kind: "task.gate", data: { version, gate: 1, outcome: "passed" } },
    ];
    const r1 = roundSolves("g-1", [h0, h1], { "t-1": "FF PP", "t-2": "PP PP" });
    const r2 = roundSolves("g-2", [h1, h0], { "t-3": "PP FF", "t-4": "PP FF" });
    const multiLog: LogEvent[] = [
      { at, kind: "campaign.opened", data: { prompt: "demo", starter: h0 } },
      ...t("t-1", "fam-a"),
      ...t("t-2", "fam-b"),
      { at, kind: COMPARISON_STARTED, data: { session: "g-1", old: h0, fresh: h1, starter: h0 } },
      ...r1.events,
      {
        at,
        kind: COMPARISON_REPORTED,
        data: {
          session: "g-1",
          old: h0,
          fresh: h1,
          starter: h0,
          reading: "step",
          level: 0.05,
          frontier: { differences: [1000, 0], of: ["t-1", "t-2"] },
          scored: { wins: 1, losses: 0, ties: 1, p: 0.5 },
          noise: { wins: 0, losses: 0, ties: 2, p: 1, differences: [0, 0] },
          budgets: [{ turns: 10, wins: 1, losses: 0, ties: 1, p: 0.5 }],
          ...r1.terms,
        },
      },
      { at, kind: "harness.promoted", data: { harness: h1, from: h0, rests: [{ comparison: "g-1" }] } },
      ...t("t-3", "fam-c"),
      ...t("t-4", "fam-d"),
      { at, kind: COMPARISON_STARTED, data: { session: "g-2", old: h1, fresh: h0, starter: h0 } },
      ...r2.events,
      {
        at,
        kind: COMPARISON_REPORTED,
        data: {
          session: "g-2",
          old: h1,
          fresh: h0,
          starter: h0,
          reading: "step",
          level: 0.05,
          scored: { wins: 2, losses: 0, ties: 0, p: 0.25, differences: [1000, 1000], of: ["t-3", "t-4"] },
          noise: { wins: 0, losses: 0, ties: 2, p: 1, differences: [0, 0] },
          ...r2.terms,
        },
      },
    ];
    expect(pairRows(multiLog).join("\n")).toContain("A/A |difference| rebuilt median");
    expect(scoreRows(multiLog).join("\n")).toContain("validity 1-0-1");
    expect(transferRows(multiLog).join("\n")).toContain("g-2 transfer");
    expect(
      overview(multiLog).triggers.some((tr) => tr.name === "PROMOTED" && tr.detail.includes("rests on g-1")),
    ).toBe(true);
  });

  it("grades answers offline against a staged exam and exercises wri, drafted --public, and rejections --solve CLIs", async () => {
    const at = "2026-11-01T00:00:00Z";
    const h0 = "a".repeat(64);
    const work = mkdtempSync(join(tmpdir(), "ana-wri-cli-"));
    try {
      const examDir = join(work, "exam-run");
      mkdirSync(examDir, { recursive: true });
      const draft = {
        domain: "demo",
        scope: "check positive numbers",
        conventions: "return v",
        rules: [{ id: "R1", statement: "v must be positive", source: "demo" }],
        answerFormat: {
          type: "object",
          properties: { v: { type: "number" } },
          required: ["v"],
          additionalProperties: false,
        },
        checks: [{ id: "positive", rule: "R1", assertion: "v > 0" }],
        evaluator:
          'export const checks = { positive: ({ artifact }) => typeof artifact?.v === "number" && artifact.v > 0 };',
        tasks: [{ family: "f1", publicInput: { x: 1 }, hidden: null }],
        accept: [{ task: 0, answer: { v: 1 } }],
        reject: [{ task: 0, answer: { v: 0 }, rule: "R1", check: "positive" }],
      };
      const { checks: stagedChecks } = stageExam(examDir, draft);
      const examLogPath = join(examDir, "log.jsonl");
      const examEvents: LogEvent[] = [
        { at, kind: "campaign.opened", data: { prompt: "demo", starter: h0 } },
        { at, kind: "exam.drafted", data: { session: "d-1", draft } },
        {
          at,
          kind: "task.proposed",
          data: {
            version: "v-grade",
            taskId: "t-grade",
            task: { taskId: "t-grade", family: "f1", publicInput: { x: 1 }, hidden: null },
          },
        },
        { at, kind: "task.gate", data: { version: "v-grade", gate: 1, outcome: "passed" } },
        { at, kind: "task.state", data: { version: "v-grade", state: "released" } },
        {
          at,
          kind: SOLVE_STARTED,
          data: { solve: "s-grade", condition: requireJsonValue(conditionOf(h0, "v-grade")) },
        },
        {
          at,
          kind: "verdict",
          data: {
            solve: "s-grade",
            task: "t-grade",
            kind: "fail",
            answer: { v: 0 },
            checker: { kind: "rejected", blocking: ["positive"], detail: "v <= 0" },
          },
        },
        { at, kind: SOLVE_FINISHED, data: { solve: "s-grade", ending: "rejected" } },
        {
          at,
          kind: "referee.finding",
          data: {
            solve: "s-grade",
            ruling: "solver-fail",
            check: "positive",
            rule: "R1",
            field: "$.v",
            reason: "zero fails positive",
            probes: [1],
            probeRows: [
              {
                id: 1,
                original: { kind: "rejected", blocking: ["positive"] },
                changed: { kind: "passed" },
                moved: ["positive"],
                changes: [{ path: "$.v", value: "1" }],
              },
            ],
          },
        },
      ];
      writeFileSync(examLogPath, `${examEvents.map((e) => JSON.stringify(e)).join("\n")}\n`);
      expect(checkRows(examEvents, programOnDisk(examLogPath))[0]).toMatch(
        new RegExp(`on disk ${RegExp.escape(stagedChecks)} at [0-9a-f]{8}`, "u"),
      );
      const ansFile = join(work, "ans.json");
      writeFileSync(ansFile, JSON.stringify({ v: 1 }));
      const ansDir = join(work, "answers");
      mkdirSync(ansDir, { recursive: true });
      writeFileSync(join(ansDir, "t-grade--1.json"), JSON.stringify({ v: 1 }));
      const gradeLines: string[] = [];
      const emit = (line: string) => {
        gradeLines.push(line);
      };
      for (const opts of [
        {
          log: examLogPath,
          task: "t-grade",
          answer: ansFile,
          solve: undefined,
          set: ["v=2"],
          answers: undefined,
          emit,
        },
        {
          log: examLogPath,
          task: undefined,
          answer: undefined,
          solve: "s-grade",
          set: [],
          answers: undefined,
          emit,
        },
        {
          log: examLogPath,
          task: undefined,
          answer: undefined,
          solve: undefined,
          set: [],
          answers: ansDir,
          emit,
        },
      ]) {
        expect(await grade(opts)).toBe(0);
      }
      const gradedText = gradeLines.join("\n");
      expect(gradedText).toContain("set $.v: 1 -> 2");
      expect(gradedText).toContain("with the change: pass");
      expect(gradedText).toContain("recorded: fail");
      expect(gradedText).toContain("regraded: fail positive");
      expect(gradedText).toMatch(/t-grade--1\.json\s+[0-9a-f]{8}\s+t-grade\s+pass/u);

      const repoRoot = resolve(import.meta.dirname, "..");
      const spawn = (rel: string, ...args: string[]) =>
        Bun.spawnSync([capturedExecPath, join(repoRoot, rel), ...args], {
          cwd: repoRoot,
          stdout: "pipe",
          stderr: "pipe",
        });
      const wriRead = spawn("tools/wri/wri.ts", "read", "--log", examLogPath);
      expect(wriRead.exitCode).toBe(0);
      expect(wriRead.stdout.toString()).toContain("A. campaign and log");
      const pubOut = spawn("tools/wri/drafted.ts", examLogPath, "--public");
      expect(pubOut.exitCode).toBe(0);
      expect(pubOut.stdout.toString()).toContain("public exam:");
      const rejOut = spawn("tools/wri/rejections.ts", examLogPath, "--solve", "s-grade");
      expect(rejOut.exitCode).toBe(0);
      expect(rejOut.stdout.toString()).toContain("probe 1 (cited):");
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("tracks active promotion epochs in inheritedPracticeReleases across promotions and reverts", () => {
    const at = "2026-12-10T00:00:00.000Z";
    const base: LogEvent[] = [
      { at, kind: "task.proposed", data: { version: "t-pre1" } },
      { at, kind: "harness.promoted", data: { harness: "h1", from: "starter" } },
      { at, kind: "task.proposed", data: { version: "t-mid" } },
    ];
    expect(
      inheritedPracticeReleases([
        ...base,
        { at, kind: "task.state", data: { version: "t-pre1", state: "released" } },
        { at, kind: "task.state", data: { version: "t-mid", state: "released" } },
      ]),
    ).toEqual(["t-pre1"]);

    expect(
      inheritedPracticeReleases([
        ...base,
        { at, kind: "harness.reverted", data: { harness: "starter", from: "h1" } },
        { at, kind: "task.state", data: { version: "t-pre1", state: "released" } },
      ]),
    ).toEqual([]);

    expect(
      inheritedPracticeReleases([
        ...base,
        { at, kind: "harness.promoted", data: { harness: "h2", from: "h1" } },
        { at, kind: "harness.reverted", data: { harness: "h1", from: "h2" } },
        { at, kind: "task.state", data: { version: "t-mid", state: "released" } },
        { at, kind: "task.state", data: { version: "t-pre1", state: "released" } },
      ]),
    ).toEqual(["t-pre1"]);

    expect(
      inheritedPracticeReleases([
        ...base,
        { at, kind: "harness.reverted", data: { harness: "starter", from: "h1" } },
        { at, kind: "task.proposed", data: { version: "t-after-revert" } },
        { at, kind: "harness.promoted", data: { harness: "h1", from: "starter" } },
        { at, kind: "task.state", data: { version: "t-after-revert", state: "released" } },
      ]),
    ).toEqual(["t-after-revert"]);
  });

  it("classifies screened suffix tasks distinctly in pairRows, respects registered stepTest in scoreRows, and retains disputed practice family exposure", () => {
    const at = "2026-12-12T10:00:00.000Z";
    const diffs = [10, 10, 10, 10, 10, 10, 10, 10, -500];
    const versions = diffs.map((_, i) => `v-t${String(i + 1)}`);
    const cond = (task: string, harness: string) => conditionOf(task, harness, { turns: 10 });
    const setting = settingId(cond(versions[0] ?? "", "h-old"));
    const buildComparison = (session: string, test: "sign" | "wilcoxon"): LogEvent[] => {
      const out: LogEvent[] = [
        {
          at,
          kind: COMPARISON_STARTED,
          data: { session, old: "h-old", fresh: "h-new", starter: "h-old", test, tasks: versions },
        },
      ];
      for (const [i, v] of versions.entries()) {
        const [co, cn] = [cond(v, "h-old"), cond(v, "h-new")];
        const [cidO, cidN] = [conditionId(co), conditionId(cn)];
        const [so, sn] = [`${session}-o-${String(i)}`, `${session}-n-${String(i)}`];
        const diff = diffs[i] ?? 0;
        const [oObj, nObj] = diff > 0 ? [0.5, 0.51] : [0.5, 0];
        out.push(
          { at, kind: CONDITION_RECORDED, data: { id: cidO, condition: requireJsonValue(co) } },
          { at, kind: CONDITION_RECORDED, data: { id: cidN, condition: requireJsonValue(cn) } },
          { at, kind: SOLVE_STARTED, data: { solve: so, comparison: session, condition: cidO } },
          {
            at,
            kind: SOLVE_FINISHED,
            data: { solve: so, turns: 2, billed: 0.1, ending: { outcome: "pass" } },
          },
          { at, kind: "verdict", data: { solve: so, task: v, kind: "pass", objective: oObj } },
          { at, kind: SOLVE_STARTED, data: { solve: sn, comparison: session, condition: cidN } },
          {
            at,
            kind: SOLVE_FINISHED,
            data: { solve: sn, turns: 2, billed: 0.1, ending: { outcome: "pass" } },
          },
          { at, kind: "verdict", data: { solve: sn, task: v, kind: "pass", objective: nObj } },
        );
      }
      out.push({
        at,
        kind: COMPARISON_REPORTED,
        data: {
          session,
          old: "h-old",
          fresh: "h-new",
          starter: "h-old",
          setting,
          solves: 1,
          level: 0.02,
          scored: { wins: 8, losses: 1, ties: 0, p: test === "sign" ? 0.01953125 : 0.07421875 },
          frontier: { of: versions, differences: diffs },
          versions,
          objective: { direction: "higher", scale: "unit" },
          reading: test === "sign" ? "step" : "no-step",
        },
      });
      return out;
    };
    const [vScreen1, vScreen2, vScreen3] = ["v-scr-1", "v-scr-2", "v-scr-3"];
    const [csO, csN] = [cond(vScreen1, "h-old"), cond(vScreen1, "h-new")];
    const [csIdO, csIdN] = [conditionId(csO), conditionId(csN)];
    const logEvents: LogEvent[] = [
      { at, kind: "campaign.opened", data: { starter: "h-old", budget: 100 } },
      { at, kind: "task.proposed", data: { version: "v-prac", taskId: "p-1", family: "shared-fam" } },
      { at, kind: "task.gate", data: { version: "v-prac", gate: 1, outcome: "passed" } },
      { at, kind: "task.state", data: { version: "v-prac", state: "released" } },
      { at, kind: "task.state", data: { version: "v-prac", state: "disputed" } },
      ...versions.flatMap((v, i): LogEvent[] => [
        {
          at,
          kind: "task.proposed",
          data: {
            version: v,
            taskId: `t-${String(i + 1)}`,
            family: i === 0 ? "shared-fam" : `fam-${String(i)}`,
          },
        },
        { at, kind: "task.gate", data: { version: v, gate: 1, outcome: "passed" } },
      ]),
      ...[vScreen1, vScreen2, vScreen3].flatMap((v): LogEvent[] => [
        { at, kind: "task.proposed", data: { version: v, taskId: v, family: `fam-${v}` } },
        { at, kind: "task.gate", data: { version: v, gate: 1, outcome: "passed" } },
      ]),
      ...buildComparison("g-sign", "sign"),
      ...buildComparison("g-wilc", "wilcoxon"),
      {
        at,
        kind: COMPARISON_STARTED,
        data: {
          session: "g-scr",
          old: "h-old",
          fresh: "h-new",
          starter: "h-old",
          screen: 2,
          tasks: [vScreen1, vScreen2, vScreen3],
        },
      },
      { at, kind: CONDITION_RECORDED, data: { id: csIdO, condition: requireJsonValue(csO) } },
      { at, kind: CONDITION_RECORDED, data: { id: csIdN, condition: requireJsonValue(csN) } },
      { at, kind: SOLVE_STARTED, data: { solve: "scr-o", comparison: "g-scr", condition: csIdO } },
      {
        at,
        kind: SOLVE_FINISHED,
        data: { solve: "scr-o", turns: 2, billed: 0.1, ending: { outcome: "pass" } },
      },
      { at, kind: "verdict", data: { solve: "scr-o", task: vScreen1, kind: "pass", objective: 0.5 } },
      { at, kind: SOLVE_STARTED, data: { solve: "scr-n", comparison: "g-scr", condition: csIdN } },
      {
        at,
        kind: SOLVE_FINISHED,
        data: { solve: "scr-n", turns: 2, billed: 0.1, ending: { outcome: "pass" } },
      },
      { at, kind: "verdict", data: { solve: "scr-n", task: vScreen1, kind: "pass", objective: 0.4 } },
      {
        at,
        kind: COMPARISON_REPORTED,
        data: {
          session: "g-scr",
          old: "h-old",
          fresh: "h-new",
          starter: "h-old",
          setting,
          solves: 1,
          tasks: 2,
          screened: true,
          disputed: [vScreen2],
          frontier: { of: [vScreen1], differences: [-100] },
          versions: [vScreen1],
          objective: { direction: "higher", scale: "unit" },
          reading: "not-scored",
        },
      },
    ];
    const scores = scoreRows(logEvents).join("\n");
    const signBlock = scores.slice(scores.indexOf("g-sign:"), scores.indexOf("g-wilc:"));
    const wilcBlock = scores.slice(scores.indexOf("g-wilc:"), scores.indexOf("g-scr:"));
    expect(signBlock).toContain("spare 0 wins");
    expect(signBlock).toContain("recorded: 8-1-0 p 0.020");
    expect(signBlock).toContain("8 of 8 single removals lose the step");
    expect(signBlock).toContain("a task of the family was practice before the start 1-0-0");
    expect(wilcBlock).not.toContain("spare ");
    expect(wilcBlock).toContain("recorded: 8-1-0 p 0.074");
    const pairs = pairRows(logEvents).join("\n");
    expect(pairs).toContain("g-scr\tcandidate\tscreened\tv-scr-3");
    expect(pairs).toContain(", disputed 1, screened 1");
    expect(pairs).not.toContain("g-scr\tcandidate\tunpaired");

    const aaDiffs = [10, 10, 10, 10, 10, 10, 10, 10, -500];
    expect(
      reportLine({ reading: "no-step", level: 0.02, noise: { differences: aaDiffs } }, "sign"),
    ).toContain("A/A 8-1-0 false positive");
    expect(
      reportLine({ reading: "no-step", level: 0.02, noise: { differences: aaDiffs } }, "wilcoxon"),
    ).not.toContain("false positive");
    const omittedLine = reportLine(
      { reading: "no-step", level: 0.02, noise: { differences: aaDiffs, judging: "omitted" } },
      "sign",
    );
    expect(omittedLine).toContain("(judging omitted)");
    expect(omittedLine).not.toContain("false positive");
    expect(formatTestSummary({ wins: 8, losses: 1, ties: 0, p: 0.02, unbilled: aaDiffs }, "sign")).toBe(
      "8-1-0 p 0.020",
    );
    expect(
      formatTestSummary({ wins: 8, losses: 1, ties: 0, p: 0.02, unbilled: aaDiffs }, "wilcoxon"),
    ).toContain("without the bill 8-1-0 p 0.074");

    const firstVersion = versions[0] ?? "v-0";
    const readerEvents: LogEvent[] = [
      ...logEvents.map((ev) =>
        ev.kind === COMPARISON_REPORTED && (ev.data.session === "g-sign" || ev.data.session === "g-wilc")
          ? { ...ev, data: { ...ev.data, noise: { wins: 8, losses: 1, ties: 0, differences: aaDiffs } } }
          : ev,
      ),
      {
        at,
        kind: "harness.promoted",
        data: { harness: "h-new", from: "h-old", rests: [{ comparison: "g-sign" }] },
      },
      {
        at,
        kind: COMPARISON_STARTED,
        data: {
          session: "g-starter",
          old: "h-new",
          fresh: "h-old",
          starter: "h-old",
          tasks: [firstVersion],
        },
      },
      {
        at,
        kind: COMPARISON_REPORTED,
        data: {
          session: "g-starter",
          old: "h-new",
          fresh: "h-old",
          starter: "h-old",
          setting,
          solves: 1,
          tasks: 1,
          level: 0.02,
          frontier: { of: [firstVersion], differences: [-10] },
          versions: [firstVersion],
          scored: { wins: 0, losses: 1, ties: 0, differences: [-10] },
          reading: "no-step",
        },
      },
    ];
    const readOut = overview(readerEvents).triggers;
    expect(
      readOut.find((t) => t.name === "SCORED SET MOVED" && t.detail.includes("g-scr:"))?.detail,
    ).toContain("g-scr: 1 of 2 tasks");
    const aaLines = readOut.filter((t) => t.name === "REFERENCE AGAINST ITSELF").map((t) => t.detail);
    expect(aaLines.some((d) => d.includes("g-sign:") && d.includes("step where none can be"))).toBe(true);
    expect(aaLines.some((d) => d.includes("g-wilc:") && d.includes("step where none can be"))).toBe(false);
    expect(
      safeguardTriggers(indexOf(readerEvents))
        .map((t) => t.detail)
        .join("\n"),
    ).toContain("p 0.020");
    expect(transferRows(readerEvents).join("\n")).not.toContain("practised 0-0-0");
    const withRevert: LogEvent[] = [
      ...readerEvents,
      { at, kind: "harness.reverted", data: { harness: "h-old", from: "h-new" } },
      {
        at,
        kind: COMPARISON_STARTED,
        data: {
          session: "g-omitted",
          old: "h-old",
          fresh: "h-new",
          starter: "h-old",
          test: "sign",
          tasks: [firstVersion],
        },
      },
      {
        at,
        kind: COMPARISON_REPORTED,
        data: {
          session: "g-omitted",
          old: "h-old",
          fresh: "h-new",
          starter: "h-old",
          setting,
          solves: 1,
          tasks: 1,
          level: 0.02,
          scored: null,
          frontier: null,
          versions: [],
          noise: { wins: 8, losses: 1, ties: 0, differences: aaDiffs, judging: "omitted" },
          reading: "not-scored",
        },
      },
    ];
    const revTriggers = overview(withRevert).triggers;
    expect(revTriggers.some((t) => t.name === "SCORED SET MOVED" && t.detail.includes("g-omitted:"))).toBe(
      false,
    );
    const omittedTrigger = revTriggers.find(
      (t) => t.name === "REFERENCE AGAINST ITSELF" && t.detail.includes("g-omitted:"),
    );
    expect(omittedTrigger?.detail).toContain("(judging omitted)");
    expect(omittedTrigger?.detail).not.toContain("step where none can be");
    expect(promotionsOf(withRevert)).toHaveLength(0);
    expect(progressOf({ live: false }, withRevert, Date.now()).promotions).toBe(0);

    const repromoSolves = roundSolves("g-repromo", ["h-a", "s-0"], {
      "v-after-1": "PP FF",
      "v-after-2": "PP FF",
    });
    const repromoEvents: LogEvent[] = [
      { at, kind: "campaign.opened", data: { project: "p", starter: "s-0" } },
      { at, kind: "harness.promoted", data: { harness: "h-a", from: "s-0" } },
      { at, kind: "harness.reverted", data: { harness: "s-0", from: "h-a" } },
      { at, kind: "task.proposed", data: { version: "v-prac-late", taskId: "tp", family: "fam-late" } },
      { at, kind: "task.gate", data: { version: "v-prac-late", gate: 1, outcome: "passed" } },
      { at, kind: "task.state", data: { version: "v-prac-late", state: "released" } },
      { at, kind: "harness.promoted", data: { harness: "h-a", from: "s-0" } },
      {
        at,
        kind: "task.proposed",
        data: { version: "v-after-1", taskId: "ta1", family: "fam-late", session: "x-2" },
      },
      { at, kind: "task.gate", data: { version: "v-after-1", gate: 1, outcome: "passed" } },
      {
        at,
        kind: "task.proposed",
        data: { version: "v-after-2", taskId: "ta2", family: "fam-new", session: "x-2" },
      },
      { at, kind: "task.gate", data: { version: "v-after-2", gate: 1, outcome: "passed" } },
      {
        at,
        kind: COMPARISON_STARTED,
        data: {
          session: "g-repromo",
          old: "h-a",
          fresh: "s-0",
          starter: "s-0",
          tasks: ["v-after-1", "v-after-2"],
        },
      },
      ...repromoSolves.events,
      {
        at,
        kind: COMPARISON_REPORTED,
        data: {
          session: "g-repromo",
          old: "h-a",
          fresh: "s-0",
          starter: "s-0",
          tasks: 2,
          level: 0.02,
          frontier: { of: ["v-after-1", "v-after-2"], differences: [-10, -10] },
          scored: { wins: 0, losses: 2, ties: 0, differences: [-10, -10] },
          reading: "no-step",
          ...repromoSolves.terms,
        },
      },
    ];
    expect(promotionsOf(repromoEvents)).toMatchObject([
      { read: { session: "g-repromo", writtenAfter: { wins: 2, losses: 0, ties: 0 } } },
    ]);
    const repromoXfer = transferRows(repromoEvents).join("\n");
    expect(repromoXfer).toContain("1 unseen families");
    expect(repromoXfer).toContain("after prac 1-0-0 (100%) vs unprac 1-0-0 (100%)");

    const climbedAfterRevert = climbAt("demo", repromoEvents, 0);
    expect(
      [...climbedAfterRevert.values()].flat().filter((line) => line.includes("promotion 1, harness h-a")),
    ).toHaveLength(2);

    const omittedNoiseEvents: LogEvent[] = [
      ...repromoEvents.slice(0, -1),
      {
        at,
        kind: COMPARISON_REPORTED,
        data: {
          session: "g-repromo",
          old: "h-a",
          fresh: "s-0",
          starter: "s-0",
          tasks: 2,
          level: 0.02,
          frontier: { of: ["v-after-1", "v-after-2"], differences: [-10, -10] },
          scored: { wins: 0, losses: 2, ties: 0, differences: [-10, -10] },
          noise: { judging: "omitted", wins: 1, losses: 0, ties: 1, differences: [10, 0] },
          reading: "no-step",
          ...repromoSolves.terms,
        },
      },
    ];
    expect(scoreRows(omittedNoiseEvents).join("\n")).toContain("judging omitted; code-only");
    const omittedPairText = pairRows(omittedNoiseEvents).join("\n");
    expect(omittedPairText).toContain("omitted (judging omitted)");
    expect(omittedPairText).toContain("A/A omitted (judging omitted)");
    expect(omittedPairText).not.toContain("inside 0, level 0");
    expect(omittedPairText).toContain("\tomitted\tomitted\tomitted\t");

    const signLines = reportLines(
      {
        valid: { old: [0, 0, 7], fresh: [0, 0, 7], informative: { old: 0, fresh: 0 } },
        objective: null,
        scored: {
          wins: 6,
          losses: 1,
          ties: 0,
          p: 0.0625,
          unsolved: 0,
          differences: [2, 2, 2, 2, 2, 2, -1],
          falseRate: 0.02,
          detectable: 0.9,
        },
        frontier: null,
        noise: null,
      },
      "sign",
    ).join("\n");
    expect(signLines).toContain("paired sign test");
    expect(signLines).toContain("p = 0.063");
    expect(signLines).not.toContain("Wilcoxon");

    const cRej1 = conditionOf("t1", "h0");
    const cRej2 = conditionOf("t2", "h0");
    const rejEvents: LogEvent[] = [
      { at, kind: CONDITION_RECORDED, data: { id: conditionId(cRej1), condition: requireJsonValue(cRej1) } },
      { at, kind: CONDITION_RECORDED, data: { id: conditionId(cRej2), condition: requireJsonValue(cRej2) } },
      {
        at,
        kind: "solve.started",
        data: { solve: "s-intro", task: "t1", harness: "h0", condition: conditionId(cRej1) },
      },
      {
        at,
        kind: "solve.finished",
        data: { solve: "s-intro", ending: { outcome: "fail", kind: "rejected" } },
      },
      {
        at,
        kind: "verdict",
        data: {
          solve: "s-intro",
          task: "t1",
          kind: "fail",
          blocking: ["check-ph", "check-limits"],
        },
      },
      {
        at,
        kind: "referee.finding",
        data: {
          solve: "s-intro",
          ruling: "unclear",
          probes: [1],
          probeRows: [
            {
              id: 1,
              original: { kind: "fail", blocking: ["check-ph", "check-limits"] },
              changed: { kind: "fail", blocking: ["check-ph", "check-limits", "check-comp"] },
              moved: ["check-comp"],
            },
          ],
        },
      },
      {
        at,
        kind: "solve.started",
        data: { solve: "s-clear", task: "t2", harness: "h0", condition: conditionId(cRej2) },
      },
      {
        at,
        kind: "solve.finished",
        data: { solve: "s-clear", ending: { outcome: "fail", kind: "rejected" } },
      },
      {
        at,
        kind: "verdict",
        data: {
          solve: "s-clear",
          task: "t2",
          kind: "fail",
          blocking: ["check-ph"],
        },
      },
      {
        at,
        kind: "referee.finding",
        data: {
          solve: "s-clear",
          ruling: "solver-fail",
          probes: [1],
          probeRows: [
            {
              id: 1,
              original: { kind: "fail", blocking: ["check-ph"] },
              changed: { kind: "pass" },
              moved: ["check-ph"],
            },
          ],
        },
      },
    ];
    const rejText = rejectionRows(rejEvents).join("\n");
    expect(rejText).toContain("probes cited/cleared");
    expect(rejText).toContain("s-intro  t1  practice  -  -  h0  check-ph,check-limits  unclear  1/0");
    expect(rejText).toContain("s-clear  t2  practice  -  -  h0  check-ph  solver-fail  1/1");

    const mixedVersions = ["m0", "m1", "m2", "m3"];
    const mixedEvents: LogEvent[] = [
      ...mixedVersions.flatMap((version): LogEvent[] => [
        { at, kind: "task.proposed", data: { version, family: `fm-${version}` } },
        { at, kind: "task.gate", data: { version, outcome: "passed", gate: 1 } },
      ]),
      {
        at,
        kind: "comparison.started",
        data: {
          session: "g-mix",
          old: "h-old",
          fresh: "h-new",
          starter: "h-old",
          tasks: mixedVersions,
        },
      },
      ...mixedVersions.flatMap((version, idx): LogEvent[] =>
        [0, 1].flatMap((rollout): LogEvent[] => {
          const oldId = `mo-${String(idx)}-${String(rollout)}`;
          const newId = `mn-${String(idx)}-${String(rollout)}`;
          const cOld = conditionOf(version, "h-old");
          const cNew = conditionOf(version, "h-new");
          const idOld = conditionId(cOld);
          const idNew = conditionId(cNew);
          const valWin = idx === 0;
          const oldValid = !valWin;
          const oldObj = valWin ? undefined : rollout === 0 ? 0.5 : 0.9;
          const newObj = valWin ? 1 : 0.8;
          return [
            ...(rollout === 0
              ? [
                  { at, kind: CONDITION_RECORDED, data: { id: idOld, condition: requireJsonValue(cOld) } },
                  { at, kind: CONDITION_RECORDED, data: { id: idNew, condition: requireJsonValue(cNew) } },
                ]
              : []),
            {
              at,
              kind: "solve.started",
              data: {
                solve: oldId,
                task: version,
                harness: "h-old",
                condition: idOld,
                comparison: "g-mix",
              },
            },
            {
              at,
              kind: "solve.finished",
              data: {
                solve: oldId,
                ending: oldValid ? { outcome: "pass" } : { outcome: "fail", kind: "no-answer" },
              },
            },
            {
              at,
              kind: "verdict",
              data: {
                solve: oldId,
                task: version,
                kind: oldValid ? "pass" : "fail",
                ...(oldObj === undefined ? {} : { objective: oldObj }),
              },
            },
            {
              at,
              kind: "solve.started",
              data: {
                solve: newId,
                task: version,
                harness: "h-new",
                condition: idNew,
                comparison: "g-mix",
              },
            },
            { at, kind: "solve.finished", data: { solve: newId, ending: { outcome: "pass" } } },
            {
              at,
              kind: "verdict",
              data: {
                solve: newId,
                task: version,
                kind: "pass",
                objective: newObj,
              },
            },
          ];
        }),
      ),
      {
        at,
        kind: COMPARISON_REPORTED,
        data: {
          session: "g-mix",
          old: "h-old",
          fresh: "h-new",
          starter: "h-old",
          setting: settingId(conditionOf("m0", "h-old")),
          solves: 2,
          versions: mixedVersions,
          frontier: { of: mixedVersions, differences: [1000, 100, 100, 100] },
          scored: { differences: [1000, 100, 100, 100], wins: 4, losses: 0, ties: 0, p: 0.0625 },
          objective: { direction: "higher", scale: "unit" },
          level: 0.1,
          reading: "step",
        },
      },
    ];
    expect(
      promotionTriggers(indexOf(mixedEvents))
        .map((t) => `${t.name}: ${t.detail}`)
        .join("\n"),
    ).toContain("MARGINS INSIDE THE NOISE: g-mix won 3 of 3");

    const lossOnlyVersions = ["v0", "v1", "v2", "v3", "v4", "v5", "o-loss"];
    const lossOnlyEvents: LogEvent[] = [
      ...lossOnlyVersions.flatMap((version): LogEvent[] => [
        { at, kind: "task.proposed", data: { version, family: `fl-${version}` } },
        { at, kind: "task.gate", data: { version, outcome: "passed", gate: 1 } },
      ]),
      {
        at,
        kind: COMPARISON_STARTED,
        data: { session: "g-loss", old: "h-old", fresh: "h-new", starter: "h-old", tasks: lossOnlyVersions },
      },
      ...lossOnlyVersions.flatMap((version, idx): LogEvent[] =>
        [0, 1].flatMap((rollout): LogEvent[] => {
          const oldId = `lo-${String(idx)}-${String(rollout)}`;
          const newId = `ln-${String(idx)}-${String(rollout)}`;
          const cOld = conditionOf(version, "h-old");
          const cNew = conditionOf(version, "h-new");
          const idOld = conditionId(cOld);
          const idNew = conditionId(cNew);
          const isLoss = version === "o-loss";
          return [
            ...(rollout === 0
              ? [
                  { at, kind: CONDITION_RECORDED, data: { id: idOld, condition: requireJsonValue(cOld) } },
                  { at, kind: CONDITION_RECORDED, data: { id: idNew, condition: requireJsonValue(cNew) } },
                ]
              : []),
            {
              at,
              kind: "solve.started",
              data: { solve: oldId, task: version, harness: "h-old", condition: idOld, comparison: "g-loss" },
            },
            {
              at,
              kind: "solve.finished",
              data: {
                solve: oldId,
                ending: isLoss ? { outcome: "pass" } : { outcome: "fail", kind: "no-answer" },
              },
            },
            {
              at,
              kind: "verdict",
              data: {
                solve: oldId,
                task: version,
                kind: isLoss ? "pass" : "fail",
                ...(isLoss ? { objective: rollout === 0 ? 0.6 : 0.9 } : {}),
              },
            },
            {
              at,
              kind: "solve.started",
              data: { solve: newId, task: version, harness: "h-new", condition: idNew, comparison: "g-loss" },
            },
            { at, kind: "solve.finished", data: { solve: newId, ending: { outcome: "pass" } } },
            {
              at,
              kind: "verdict",
              data: { solve: newId, task: version, kind: "pass", objective: isLoss ? 0.65 : 1 },
            },
          ];
        }),
      ),
      {
        at,
        kind: COMPARISON_REPORTED,
        data: {
          session: "g-loss",
          old: "h-old",
          fresh: "h-new",
          starter: "h-old",
          setting: settingId(conditionOf("v0", "h-old")),
          solves: 2,
          versions: lossOnlyVersions,
          frontier: { of: lossOnlyVersions, differences: [1000, 1000, 1000, 1000, 1000, 1000, -100] },
          scored: {
            differences: [1000, 1000, 1000, 1000, 1000, 1000, -100],
            wins: 6,
            losses: 1,
            ties: 0,
            p: 0.015625,
          },
          objective: { direction: "higher", scale: "unit" },
          level: 0.02,
          reading: "step",
        },
      },
    ];
    expect(
      promotionTriggers(indexOf(lossOnlyEvents)).some(({ name }) => name === "MARGINS INSIDE THE NOISE"),
    ).toBe(false);
  });
});
