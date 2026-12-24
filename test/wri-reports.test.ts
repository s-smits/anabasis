import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "../src/meta/filesystem.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { capturedExecPath } from "../src/meta/process.ts";
import { join, resolve } from "../src/meta/path.ts";
import { stageExam } from "../tools/campaign/exam.ts";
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
import {
  catalogueText,
  findingsLedger,
  type Lane,
  lanesOf,
  ownersOf,
  recordWith,
  REFERENCES,
  rowsOf,
  section,
  standingLines,
  vettingFaults,
} from "../tools/wri/findings.ts";
import { investigationEntries, investigationIndex, synthesesByCampaign } from "../tools/wri/index.ts";
import {
  filled,
  movedTo,
  numbersOf,
  reportIndex,
  reportOf,
  ROWS,
  sessionsOf,
} from "../tools/wri/investigation.ts";
import { checkRows, programOnDisk } from "../tools/wri/rejections.ts";
import { lay } from "./helpers/lay.ts";
import { conditionOf } from "./helpers/logged-round.ts";
import { AT, draftOf, ev, gated, says, solved } from "./helpers/wri-log.ts";
import { wriCampaign } from "./helpers/wri-campaign.ts";

const root = mkdtempSync(join(tmpdir(), "wri-reports-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const folder = (name: string): string => mkdtempSync(join(root, `${name}-`));

const catalogue = catalogueText();
const lanes = lanesOf(catalogue);
const owners = ownersOf(catalogue);
const lane = (number: number): Lane => {
  const found = lanes.find((each) => each.number === number);
  if (found === undefined) throw new Error(`no lane ${String(number)}`);
  return found;
};
const one = ["buffer-a"];
const two = ["buffer-a", "buffer-b"];
const report = (number: number, verdict: string, ...more: readonly string[]): string =>
  [`# Lane ${String(number)}: Rejection rulings`, `Verdict: ${verdict}`, ...more, ""].join("\n");
const finding = (title = "The tolerance", seen = "", owner = "pack/evaluator"): string =>
  `### ${title}\nObservation: confirmed, 40 of 55 name check-a\nCause: plausible, the tolerance\nOwner: ${owner}\nReverses if: a refused answer is invalid\nDecision: whether a repair is owed\n${seen}`;
const FOUND = "finding, one.";

describe("a lane's report, as the synthesis collects it", () => {
  type Row = [string, number, string, string[], verdict: string | null, fault: string | null];
  const uneven = (owned: number, seen = "") =>
    `the findings are uneven: Observation: 1, Cause: 1, Owner: ${String(owned)}, Reverses if: 1, Decision: 1${seen}`;
  const seenIn = (seen: string) => report(4, FOUND, finding("t", `Seen in: ${seen}`));
  it.each<Row>([
    ["a finding", 4, report(4, FOUND, "## Findings", finding()), one, "finding", null],
    ["no finding", 4, report(4, "no finding, sound.", "## Checked", "x"), one, "no finding", null],
    ["could not read", 6, report(6, "could not read, no receipts."), one, "could not read", null],
    ["an omitted open lane", 3, report(3, "omitted, lane 7 covers it."), one, "omitted", null],
    ["one seen everywhere", 4, seenIn("buffer-a shows; buffer-b absent"), two, "finding", null],
    ["uneven fields", 4, report(4, FOUND, `${finding()}Owner: host`), one, "finding", uneven(2)],
    ["no Seen in line", 4, report(4, FOUND, finding()), two, "finding", uneven(1, ", Seen in: 0")],
    [
      "a Seen in line by a prefix",
      4,
      seenIn("buffer-a-r5 shows, buffer-b absent"),
      two,
      "finding",
      "a Seen in: line leaves out buffer-a",
    ],
    [
      "a Seen in entry that names its campaign alone",
      4,
      seenIn("buffer-a ; buffer-b absent"),
      two,
      "finding",
      "a Seen in: line names buffer-a with no selector, absent or cannot show",
    ],
    ["none written", 4, report(4, FOUND), one, "finding", "the verdict is a finding and none is written"],
    [
      "no finding over a finding",
      4,
      report(4, "no finding.", finding()),
      one,
      "no finding",
      "the verdict is no finding and the report writes 1 finding",
    ],
    [
      "a pending verdict",
      6,
      report(6, "pending"),
      one,
      null,
      "the verdict is pending: the session is still writing",
    ],
    [
      "a provisional verdict",
      6,
      report(6, "could not read, provisional"),
      one,
      "could not read",
      "the verdict is provisional: the session is still writing",
    ],
    [
      "an unknown owner",
      4,
      report(4, FOUND, finding("t", "", "nobody")),
      one,
      "finding",
      "1 of 1 owners are not in the owner table",
    ],
    [
      "another lane's head",
      4,
      report(14, "no finding."),
      one,
      "no finding",
      "the first line does not name the lane",
    ],
  ])("collects %s", (_what, ...row) => {
    const [number, text, names, verdict, fault] = row;
    const faults = fault === null ? [] : [fault];
    const state = fault === null ? "ok" : "invalid";
    expect(reportOf(lane(number), text, owners, names)).toMatchObject({ state, verdict, faults });
  });

  it("collects no file as missing, and tables each finding under its kind's number with its marks and pointer", () => {
    expect(reportOf(lane(4), null, owners, one).state).toBe("missing");
    const pointer = "buffer-a comparison.reported{1,~1} Builder:b-1{4-7}";
    const titled = ["Misreading: First", "leak: Second", "misreading: Third | fourth"].map((title) =>
      finding(title, `Seen in: ${pointer}\n`),
    );
    const collected = reportOf(lane(4), report(4, "finding, three.", ...titled), owners, one);
    expect(collected.faults).toEqual([]);
    const index = reportIndex([collected], (number) => `/r/${String(number)}.md`, []);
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
        pointer,
        "whether a repair is owed",
      ]),
    );
    const untitled = reportOf(lane(4), report(4, FOUND, finding()), owners, one);
    expect(untitled.written.map(({ id }) => id)).toEqual(["lane4-finding1"]);

    const vetting = (named: string) =>
      `| id | finding | lanes | standing | owner | importance | verdict | fate |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n| vet-1 | f | ${named} | new | host | I2 | plausible | |`;
    const counted = "- lane 3: ok, finding, 2 findings, at `x`\n- lane 5: invalid, no Verdict line, at `y`\n";
    const pointed = "- lane 3: ok, finding, 1 finding, at `x`\n  - 3.1, observation confirmed";
    for (const [named, held, unnamed] of [
      ["lane4-misreading1, lane4-leak1", index, "lane4-misreading2"],
      ["4", index, null],
      ["primary", pointed, "3.1"],
      ["primary", counted, "3.1, 3.2"],
      ["3", counted, null],
    ] as const)
      expect(vettingFaults(vetting(named), held, []).filter((fault) => fault.startsWith("no row"))).toEqual(
        unnamed === null ? [] : [`no row names the lane findings ${unnamed}`],
      );
  });

  it("hands each operator question to its lanes, enforces status verdicts, computes a scorecard, and flags conflicts", () => {
    const questions = section(readFileSync(join(REFERENCES, "questions.md"), "utf8"), "Questions");
    const asks = `## Orientation\n\n| id | lanes | question |\n| --- | --- | --- |\n| Q999 | 4 | decoy outside section |\n
## Operator questions\n\n${questions}\n| Q99 | 4, 5 | synthetic shared check | none |\n| Q98 | 4, 6 | synthetic incomplete check | none |\n
## The moved variable\n\n| id | lanes | prediction |\n| --- | --- | --- |\n| p1 | 4 | the tolerance holds |`;
    const ids = [...questions.matchAll(/^\| (Q\d+) \|/gmu)].map(([, id = ""]) => id);
    expect(ids).toHaveLength(8);
    const answered = (number: number, verdict: string, ...lines: readonly string[]) =>
      reportOf(lane(number), report(number, verdict, ...lines), owners, one, asks);
    const owedBy = new Map(
      lanes.map(({ number }) => {
        const faults = answered(number, "no finding.").faults;
        const fault = faults.find((each) => each.includes("operator's questions")) ?? "";
        return [number, [...fault.matchAll(/Q\d+/gu)].map(([id]) => id)];
      }),
    );
    const owed = (number: number) => owedBy.get(number) ?? [];
    const open = lanes.filter((each) => !each.blind && !each.isolated);
    expect(open.filter(({ number }) => owed(number).length === 0)).toEqual([]);
    expect(new Set([...owedBy.values()].flat())).toEqual(new Set([...ids, "Q99", "Q98"]));

    const HELD = ["## Predictions", "Prediction p1: held, 3 of 3", "## Questions"];
    const four = (answer: string) =>
      answered(4, "no finding.", ...HELD, ...owed(4).map((id) => `Question ${id}: ${answer}`));
    for (const answer of [
      "5 of 9 passes, `checks.txt`",
      "no gaming found, 0 of 12 solves, `gaming.txt`",
      "**yes**",
    ])
      expect([answer, four(answer).state]).toEqual([answer, "invalid"]);
    const PASSES = "yes, 5 of 9 passes, `checks.txt`";
    expect(four("**yes**, 5 of 9 passes, `checks.txt`").state).toBe("ok");
    const answered4 = four(PASSES);
    expect(answered4).toMatchObject({ state: "ok", faults: [], resolved: { p1: "confirmed" } });
    const windows = report(4, "no finding.", ...HELD, ...owed(4).map((id) => `Question ${id}: ${PASSES}`));
    expect(reportOf(lane(4), windows.replaceAll("\n", "\r\n"), owners, one, asks)).toMatchObject({
      state: "ok",
      resolved: { p1: "confirmed" },
    });
    const answered5 = answered(
      5,
      "no finding.",
      ...owed(5).map((id) => `Question ${id}: no, 0 of 12 valid room, \`aim.txt\``),
    );
    expect(answered5.state).toBe("ok");
    const invalid6 = answered(
      6,
      "finding.",
      ...owed(6).map((id) => `Question ${id}: yes, 1/1, \`execution.txt\``),
    );
    expect(invalid6.state).toBe("invalid");

    const unframed = new Set(lanes.filter((each) => each.blind || each.isolated).map(({ number }) => number));
    const index = reportIndex([answered4, answered5, invalid6], String, [], asks, unframed);
    expect(index).toContain("- p1: confirmed by lane 4");
    const scorecard = index.split("\n").find((line) => line.includes("Scorecard:")) ?? "";
    says([scorecard], ["1 conflict", "1 incomplete"]);
    const buckets = scorecard.matchAll(
      /(\d+) (?:yes|partial|no|unmeasured|conflict|incomplete|unanswered)/gu,
    );
    expect([...buckets].reduce((sum, [, n]) => sum + Number(n), 0)).toBe(10);
    expect(index).toMatch(/- Q99: [^\n]*\(conflict: lane 4 yes vs lane 5 no\)/u);
    expect(index).toMatch(/- Q98: [^\n]*no line from lane 6/u);
    expect(index).not.toContain("- Q999:");
    expect(index).toMatch(/- Q1: [^\n]* \(lane 1 not opened\)/u);
  });

  it("gives each lane to exactly one session, however many share the work", () => {
    for (const count of [1, 3, 6])
      expect(
        sessionsOf(lanes, count)
          .flat()
          .map(({ number }) => number)
          .toSorted((a, b) => a - b),
      ).toEqual([1, 2, 3, 4, 5, 6]);
  });
});

it("names each confirmed I0 or I1 row that waits on the operator in the newest window, and no other", () => {
  const at = folder("ledger");
  const vetted = ["confirmed", "plausible"].flatMap((verdict) =>
    ["I0", "I1", "I2"].flatMap((importance) =>
      ["operator", "repair"].map((fate) => ({ verdict, importance, fate })),
    ),
  );
  const row = ({ verdict, importance, fate }: (typeof vetted)[number], nth: number) =>
    `| vet-${String(nth + 1)} | f | primary | new | operator | ${importance} | ${verdict} | ${fate}: why |`;
  lay(at, {
    "2026-11-26-run/vetting.md": [
      "| id | finding | lanes | standing | owner | importance | verdict | fate |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
      ...vetted.map(row),
    ].join("\n"),
  });
  const listed = findingsLedger(at, Date.parse("2026-11-26T00:00:00Z"), 7).filter((line) =>
    /^- I[0-3]: 2026-/u.test(line),
  );
  expect(listed).toEqual(["- I0: 2026-11-26-run vet-1", "- I1: 2026-11-26-run vet-3"]);
});

it("reads an investigation's selection helpers and refuses what they cannot resolve", () => {
  expect(numbersOf("1,3-5")).toEqual([1, 3, 4, 5]);
  expect(filled("<!-- skip -->\nhi {lane}", { lane: "01" })).toBe("hi 01");
  const kept = "/kept/demo/log.jsonl";
  expect(movedTo("/gone/demo/log.jsonl", [{ name: "demo", path: kept }])).toBe(kept);
  for (const refused of [
    () => numbersOf("1-x"),
    () => movedTo("/gone/other/log.jsonl", []),
    () => filled("{missing}", {}),
  ])
    expect(refused).toThrow();
  expect(standingLines("| key | finding |\n| --- | --- |\n| k1 | real gap |\n")).toBe("- `k1`: real gap");
  const readers = new Set(READERS.map(({ name }) => name));
  expect(Object.values(ROWS).filter((reader) => !readers.has(reader))).toEqual([]);
});

it("derives a campaign's packet once, and reads its launch receipt from a copied folder", async () => {
  const work = folder("derived");
  const log = join(work, "demo-fresh/log.jsonl");
  const events = wriCampaign((tag) => `secret ${tag}`);
  lay(work, { "demo-fresh/log.jsonl": `${events.map((event) => JSON.stringify(event)).join("\n")}\n` });
  const readers = READERS.filter((reader) => !("args" in reader)).slice(0, 4);
  const at = { root: join(work, "derived"), repo: work, readers };
  const [first, again] = [await derive(log, at), await derive(log, at)];
  expect([first.ran, again.ran, first.dir]).toEqual([true, false, folderOf(at.root, log)]);
  says(
    [derivedMap([{ name: "demo-fresh", dir: first.dir }]), derivedLine([first], at.root)],
    [`${readers[0]?.name ?? ""}.txt`, "derived 1 of 1 campaigns into"],
  );
  says([derivedText([first], readers)], ["demo-fresh", "no launch receipt"], ["not read:"]);
  lay(work, {
    "demo-fresh/launch-run-1.json": JSON.stringify({
      at: AT,
      pid: 1,
      flags: ["--name", "snap-run"],
      envFile: null,
      commit: "deadbeef1234",
      dirty: false,
      load: 0.5,
      cores: 4,
    }),
  });
  const source = READERS.find(({ name }) => name === "source");
  if (source === undefined) throw new Error("no source reader");
  const out = await readerOutput(source, sourceOf(log, join(work, "demo-fresh")));
  expect(out.ok).toBe(true);
  says([out.text], ["deadbeef"], ["not read:"]);
});

it("indexes each investigation, and reads a campaign's constraint only from one that studied it alone", () => {
  const work = folder("index");
  const wri = join(work, "wri");
  const logs = (...names: readonly string[]): JsonObject => ({
    logs: names.map((name) => `/runs/${name}/log.jsonl`),
  });
  const template = readFileSync(join(REFERENCES, "synthesis.template.md"), "utf8");
  const required = template.split("\n").filter((line) => /^## [23]\.|^\|/u.test(line));
  required.splice(1, 0, "", "Headroom dropped after promo 1.", "");
  lay(wri, {
    "2026-11-01-alpha/investigation.json": JSON.stringify({ log: "/runs/demo-fresh/log.jsonl" }),
    "2026-11-01-alpha/synthesis.md": [...required, "| F1 | 1 | new | demo | host | 1/2 | patch |"].join("\n"),
    "2026-11-01-alpha/vetting.md":
      "| id | verdict |\n| --- | --- |\n| vet-1 | confirmed |\n| vet-2 | refuted |\n",
    "2026-11-01-alpha/lanes/01-report.md": "a",
    "2026-11-01-alpha/lanes/02-report.md": "b",
    "2026-11-02-beta": null,
    "2026-11-03-multi/synthesis.md": "## 1. Binding constraint\n\nMixed multi-campaign diagnosis.\n",
  });
  expect(investigationEntries(wri).find(({ folder: at }) => at === "2026-11-01-alpha")).toMatchObject({
    findings: { patch: 1 },
    vetting: { confirmed: 1, refuted: 1 },
    files: ["synthesis", "vetting", "2 lanes"],
  });
  for (const [several, name] of [
    [["demo-fresh", "other-run"], "demo-fresh"],
    [["demo-fresh", "other-run"], "other-run"],
    [["host-a/same-name", "host-b/same-name"], "same-name"],
  ] as const) {
    lay(wri, { "2026-11-03-multi/investigation.json": JSON.stringify(logs(...several)) });
    expect(synthesesByCampaign(wri).get(name)).toMatchObject({
      folder: "2026-11-03-multi",
      constraint: null,
    });
  }
  rmSync(join(wri, "2026-11-03-multi"), { recursive: true });
  expect(synthesesByCampaign(wri).get("demo-fresh")?.constraint).toContain("Headroom dropped");
  const now = Date.parse("2026-11-05T00:00:00Z");
  says([investigationIndex(wri, { runs: [], now }).text], ["2026-11-01-alpha", "2026-11-02-beta"]);
  const read = () => ({ exitCode: 0, text: "ok\n" });
  const record = recordWith("", ["demo-fresh"], () => "2026-11-01", read);
  expect(record.failed).toEqual([]);
  expect(record.text).toContain("# The record across runs");
});

it("counts a draft's faults and notes by turn", () => {
  says(draftRows([ev("exam.drafted", { session: "d-1", draft: draftOf() })]), ["standing draft (d-1):"]);
  const text =
    "The draft does not stand. 2 faults:\n- fault A\n- fault B\nNotes, which refuse nothing alone:\n- [unprobed:acc] note 1\n- [hidden] note 2\n";
  says(
    draftRows([
      ev("draft.started", { session: "d-1", prompt: "test exam" }),
      ev("draft.call", { session: "d-1", turn: 5, tool: "draft_exam", args: {}, text }),
      ev("draft.finished", { session: "d-1", ended: "stands", tries: 2, turns: 6, seconds: 30, billed: 0.5 }),
    ]),
    ["turn 5: does not stand, 2 faults, 2 notes", "    note: [unprobed:acc] note 1"],
  );
});

it("grades answers offline against a staged exam and exercises the wri and rejections --solve CLIs", async () => {
  const work = folder("grade");
  const log = join(work, "exam-run/log.jsonl");
  const harness = "a".repeat(64);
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
  const refused = { kind: "rejected", blocking: ["positive"] };
  const events = [
    ev("campaign.opened", { prompt: "demo", starter: harness }),
    ev("exam.drafted", { session: "d-1", draft }),
    ...gated(
      "v-grade",
      { taskId: "t-grade", task: { taskId: "t-grade", family: "f1", publicInput: { x: 1 }, hidden: null } },
      "released",
    ),
    ...solved("s-grade", conditionOf("v-grade", harness), {
      finished: { ending: "rejected" },
      verdict: { task: "t-grade", kind: "fail", answer: { v: 0 }, checker: { ...refused, detail: "v <= 0" } },
    }),
    ev("referee.finding", {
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
          original: refused,
          changed: { kind: "passed" },
          moved: ["positive"],
          changes: [{ path: "$.v", value: "1" }],
        },
      ],
    }),
  ];
  lay(work, {
    "exam-run/log.jsonl": `${events.map((event) => JSON.stringify(event)).join("\n")}\n`,
    "ans.json": '{"v":1}',
    "answers/t-grade--1.json": '{"v":1}',
  });
  const { checks } = stageExam(join(work, "exam-run"), draft);
  expect(checkRows(events, programOnDisk(log))[0]).toMatch(
    new RegExp(`on disk ${RegExp.escape(checks)} at [0-9a-f]{8}`, "u"),
  );
  const lines: string[] = [];
  const emit = (line: string): void => {
    lines.push(line);
  };
  const none = { log, task: undefined, answer: undefined, solve: undefined, set: [], answers: undefined };
  for (const asked of [
    { task: "t-grade", answer: join(work, "ans.json"), set: ["v=2"] },
    { solve: "s-grade" },
    { answers: join(work, "answers") },
  ])
    expect(await grade({ ...none, ...asked, emit })).toBe(0);
  says(lines, ["set $.v: 1 -> 2", "with the change: pass", "recorded: fail", "regraded: fail positive"]);
  expect(lines.join("\n")).toMatch(/t-grade--1\.json\s+[0-9a-f]{8}\s+t-grade\s+pass/u);

  const cwd = resolve(import.meta.dirname, "..");
  const ran = (...args: readonly string[]) => {
    const { exitCode, stdout } = Bun.spawnSync([capturedExecPath, ...args], { cwd, stderr: "pipe" });
    return [exitCode, stdout.toString()] as const;
  };
  for (const [args, code, printed] of [
    [["tools/wri/wri.ts", "read", "--log", log], 0, "A. campaign and log"],
    [["tools/wri/drafted.ts", log, "--siblings"], 0, ""],
    [["tools/wri/drafted.ts", log, "--public"], 2, ""],
    [["tools/wri/rejections.ts", log, "--solve", "s-grade"], 0, "probe 1 (cited):"],
  ] as const) {
    const [exitCode, stdout] = ran(...args);
    expect([args[0], exitCode]).toEqual([args[0], code]);
    expect(stdout).toContain(printed);
  }
});
