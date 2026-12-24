import { afterAll, describe, expect, it } from "bun:test";
import {
  agreeLines,
  blocksOf,
  defaultCount,
  deriveTree,
  drawTasks,
  fixTerms,
  prepareAgain,
  readLines,
  sidesOf,
  splitRubrics,
} from "../studies/harness2/compare.ts";
import { BARE_HARNESS_DIGEST } from "../tools/runs/bench-store.ts";
import { sha256 } from "../src/meta/digest.ts";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "../src/meta/filesystem.ts";
import { capturedJsonParse, parseJsonAs } from "../src/meta/json-runtime.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { capturedExecPath, capturedSpawn, runtimeProcess } from "../src/meta/process.ts";
import { join } from "../src/meta/path.ts";
import { decodeOutput, runSync } from "../src/meta/subprocess.ts";
import { tasksOf } from "../studies/harness2/score-table.ts";
import { jobBench } from "./helpers/job-bench.ts";
import { judgedStore, taskKey } from "./helpers/judged-store.ts";
import { lay } from "./helpers/lay.ts";

const SECRET = "a rubric sentence no ledger may hold";
const ALL = ["a/task1", "a/task2", "b/task1", "b/task2", "c/task1", "d/task1", "d/task2"];
const FOUR = ["p1/task1", "p1/task2", "p2/task1", "p2/task2"];
const SIX = [...FOUR, "p3/task1", "p3/task2"];
const root = mkdtempSync(join(tmpdir(), "ana-study-compare-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const read = (...path: string[]) => readFileSync(join(...path), "utf8");
const json = (...path: string[]) => capturedJsonParse(read(...path));

type Rubrics = readonly (readonly [weight: number, score: number])[];
const sums = (rubrics: Rubrics) => ({
  points: rubrics.reduce((sum, [, score]) => sum + score, 0),
  total: rubrics.reduce((sum, [weight]) => sum + weight, 0),
});
function gradeDetailsOnly(out: string, side: string, task: string, rubrics: Rubrics) {
  const details = rubrics.map(([weight, score], index) => ({
    index,
    weight,
    rubric: SECRET,
    result: {
      score,
      criteria_passed: score === weight ? 1 : 0,
      criteria_count: 1,
      overall_reasoning: SECRET,
    },
  }));
  const { points: total_score, total: max_score } = sums(rubrics);
  lay(out, {
    [`dataset/${task}/eval_result/eval_${side}__${taskKey(task)}/x_judge.json`]: JSON.stringify({
      total_score,
      max_score,
      rubrics: details,
    }),
  });
}
function grade(out: string, side: string, task: string, rubrics: Rubrics, more: JsonObject = {}) {
  gradeDetailsOnly(out, side, task, rubrics);
  judgedStore(out).put(side, task, { ...sums(rubrics), ...more });
}

function planned(out: string, id: string) {
  const { sides } = parseJsonAs<{ sides: string[] }>(read(out, "comparisons", id, "terms.json"));
  const key = parseJsonAs<Record<string, string>>(read(out, "comparisons", id, "key.json"));
  return { sides, armOf: (side: string) => key[side.replace(/r\d+$/u, "")] ?? "" };
}

type Terms = Partial<Parameters<typeof fixTerms>[0]>;
const fix = (out: string, id: string, overrides: Terms = {}) =>
  fixTerms({
    out,
    id,
    arms: ["campaign-built", "starter"],
    repeats: 2,
    salt: "s4lt",
    prediction: "the built arm reads no step",
    tasks: ["b/task1", "c/task1"],
    burned: ["a/task1"],
    ...overrides,
  });
const CONFIRM: Terms = {
  arms: ["pi:cand", "pi:base"],
  baseline: "pi:base",
  minGain: 5,
  confirm: true,
  tasks: SIX,
  burned: [],
};
const lines = (out: string, id: string, unblind = false) => readLines(out, id, { unblind }).join("\n");
const sealed = (out: string) => join(out, "sealed-professions.json");

const cliHome = join(root, "cli");
lay(cliHome, { bin: null, tmp: null });
const env = {
  ...runtimeProcess.env,
  PATH: `${join(cliHome, "bin")}:/usr/local/bin:/usr/bin:/bin`,
  HOME: join(cliHome, "home"),
  TMPDIR: join(cliHome, "tmp"),
};
const argvOf = (script: "compare" | "score", args: string) => [
  capturedExecPath,
  join(import.meta.dir, `../studies/harness2/${script}.ts`),
  ...args.split(" "),
];
const cli = (script: "compare" | "score", args: string) => {
  const ran = runSync(argvOf(script, args), { env, timeout: 120_000 });
  return { code: ran.exitCode, out: decodeOutput(ran.stdout), err: decodeOutput(ran.stderr) };
};
const NOTHING_BURNED = "--burned ";

describe("the draw", () => {
  it("defaults to 30% of the benchmark, rounded up to a multiple of five", () => {
    expect([65, 100, 60, 20].map(defaultCount)).toEqual([20, 30, 20, 10]);
  });

  it("closes a whole profession for one burned task, since its tasks share a domain", () => {
    expect(drawTasks(ALL, ["a/task1"], 4, "s4lt")).toEqual(["b/task1", "b/task2", "d/task1", "d/task2"]);
  });

  it("takes a stream whole and never a profession of one task, which has no task before any other", () => {
    expect(drawTasks(ALL, [], 6, "s4lt")).toStrictEqual(ALL.filter((task) => !task.startsWith("c/")));
    expect(new Set(drawTasks(ALL, [], 2, "s4lt").map((task) => task.split("/")[0])).size).toBe(1);
  });

  it("reaches 20 exactly on the benchmark's shape, whatever the salt", () => {
    const sizes = [...Array.from({ length: 11 }, () => 2), ...Array.from({ length: 7 }, () => 3), 1, 1];
    const tasks = sizes.flatMap((size, at) =>
      Array.from({ length: size }, (_, index) => `p${String(at)}/task${String(index + 1)}`),
    );
    for (let salt = 0; salt < 300; salt += 1)
      expect(drawTasks(tasks, [], 20, `salt${String(salt)}`)).toHaveLength(20);
  });

  it("follows from the salt and not from the order the tasks came in", () => {
    expect(drawTasks(ALL.toReversed(), [], 2, "s4lt")).toStrictEqual(drawTasks(ALL, [], 2, "s4lt"));
    const draws = ["a", "b", "c", "d", "e", "f"].map((salt) => drawTasks(ALL, [], 2, salt).join(","));
    expect(new Set(draws).size).toBeGreaterThan(1);
  });

  it("refuses what whole professions cannot reach instead of drawing short, and a task named twice", () => {
    expect(() => drawTasks(ALL, ["a/task1", "b/task1", "d/task1"], 2, "s4lt")).toThrow("reach 0");
    expect(() => drawTasks(ALL, [], 3, "s4lt")).toThrow("reach 0");
    expect(() => tasksOf("p1/task1,p1/task2,p1/task1", [])).toThrow(/duplicate task id/u);
  });
});

describe("the terms", () => {
  it("name no arm, which only the key does, and are written once whatever a second plan says", () => {
    const out = join(root, "named");
    fix(out, "c1");
    const written = read(out, "comparisons/c1/terms.json");
    for (const arm of ["campaign-built", "starter"]) expect(written).not.toContain(arm);
    expect(read(out, "comparisons/c1/key.json")).toContain("campaign-built");
    expect(() => fix(out, "c1", { prediction: "another" })).toThrow("fixed once");
  });

  it.each<[string, Terms, string]>([
    ["a task in a burned profession", { tasks: ["a/task2"] }, "burned profession"],
    ["one arm on one side, which compares nothing", { arms: ["starter"], repeats: 1 }, "make a comparison"],
    ["a stored rollout, never solved afresh", { arms: ["sweep:agg1", "starter"] }, "stored rollout"],
    ["an arm named twice", { arms: ["starter", "starter"], repeats: 1 }, "named twice"],
  ])("refuse %s", (_what, overrides, why) => {
    expect(() => fix(join(root, "refused"), "c1", overrides)).toThrow(why);
  });

  it("take a burned task where nothing is burned, and give one arm two sides for an A/A", () => {
    fix(join(root, "unburned"), "c1", { tasks: ["a/task2"], burned: [] });
    const { sides, key } = sidesOf(["starter"], 2);
    expect([sides.length, key.size]).toEqual([2, 1]);
  });

  it("owe the held-out arm no stream's first task, and count and read it so", () => {
    const out = join(root, "heldout");
    const told = fix(out, "c1", { arms: ["heldout", "starter"], repeats: 1, tasks: ["b/task1", "b/task2"] });
    expect(told[0]).toContain("3 rollouts");
    const { sides, armOf } = planned(out, "c1");
    const heldOut = sides.find((side) => armOf(side) === "heldout") ?? "";
    lay(out, { dataset: null });
    const reading = readLines(out, "c1", { unblind: false })[1];
    expect(reading).toContain(`${heldOut} b/task2`);
    expect(reading).not.toContain(`${heldOut} b/task1`);
  });

  it("price a plan from this store's records alone, and say so where it holds none", () => {
    const out = join(root, "priced");
    expect(fix(out, "c1").join("\n")).toContain("no record to price");
    lay(out, {
      "judged/old/x.json": '{"solveUsd":2,"judgeUsd":8}',
      "judged/old/y.json": '{"solveUsd":0,"judgeUsd":8}',
    });
    const told = fix(out, "c2").join("\n");
    expect(told).toContain("8 rollouts");
    expect(told).toContain("about 80 dollars at 10.00 a rollout, the mean of 1 records");
  });

  it("give two comparisons of the same arms sides of their own, and either arm the first place", () => {
    const out = join(root, "sides");
    const arms = ["pi:cand", "pi:base"];
    const [first = [], second = []] = ["c1", "c2"].map((id) => {
      fix(out, id, { arms, salt: "shared", burned: [] });
      return planned(out, id).sides;
    });
    expect(first.filter((side) => second.includes(side))).toEqual([]);
    for (const arm of arms) {
      const guessable = `x${sha256(`shared\n${arm}`).slice(0, 6)}`;
      expect(first.some((side) => side.startsWith(guessable))).toBe(false);
    }
    const leads = Array.from({ length: 24 }, () => {
      const { sides, key } = sidesOf(arms, 1);
      return key.get((sides[0] ?? "").replace(/r\d+$/u, ""));
    });
    expect(new Set(leads).size).toBe(2);
  });

  it("hold a run to the solver, effort, judge and search they registered", () => {
    const out = join(root, "registered");
    const registered = {
      solver: "claude/claude-opus-5-5",
      effort: "medium",
      judgeModel: "claude/claude-opus-5-5",
      judgeEffort: "medium",
      webSearch: false,
    };
    fix(out, "c1", { ...registered, arms: ["pi:cand", "pi:base"] });
    expect(json(out, "comparisons/c1/terms.json")).toMatchObject(registered);
    for (const [flag, why] of [
      ["--solver claude/claude-haiku-5-5", "disagrees with pre-registered claude/claude-opus-5-5"],
      ["--external-web-search", "disagrees with pre-registered webSearch=false"],
    ] as const) {
      const ran = cli("compare", `run --out ${out} --jb ${out} --id c1 ${flag} --dry-run`);
      expect(ran.code).not.toBe(0);
      expect(ran.err).toContain(`${flag} ${why}`);
    }
  });
});

describe("the terms of a confirmation", () => {
  it.each<[string, Terms, RegExp]>([
    ["too few tasks to show a gain", { tasks: FOUR, repeats: 4 }, /needs at least 6 tasks.*got 4/u],
    ["no A/A", { repeats: 1 }, /--repeats 2/u],
    ["no gain to reach", { minGain: 0 }, /--min-gain above 0/u],
    ["an unknown effort", { effort: "typo" }, /--effort takes one of/u],
    ["one task six times", { tasks: SIX.map(() => "p1/task1") }, /duplicate task id/u],
  ])("are refused with %s, and seal nothing", (_what, overrides, why) => {
    const out = join(root, "unsealed");
    expect(() => fix(out, "c1", { ...CONFIRM, ...overrides })).toThrow(why);
    expect(existsSync(sealed(out))).toBe(false);
  });

  it("seal their professions against every later one, and a pilot only says what it cannot show", () => {
    const out = join(root, "confirm");
    const pilot = fix(out, "pilot", { tasks: FOUR, burned: [] }).join("\n");
    expect(pilot).toContain("power: 4 held-out tasks can be scored");
    expect(pilot).toContain("cannot reach significance");
    const told = fix(out, "c1", CONFIRM);
    expect(told[0]).toContain("minGain 5 pts/task, confirmation sealed");
    expect(told.join("\n")).toContain("power: 6 held-out tasks can be scored");
    expect(json(sealed(out))).toEqual(["p1", "p2", "p3"]);
    expect(() => fix(out, "c2", CONFIRM)).toThrow(/already sealed in a prior confirmation: p1, p2, p3/u);
  });

  it("seal once when two plans race for the same professions", async () => {
    const out = join(root, "race");
    const jb = jobBench(join(root, "race-jb"), Object.fromEntries(SIX.map((task) => [task, []])));
    const ended = await Promise.all(
      ["a", "b"].map(async (id) => {
        const args = `plan --out ${out} --id ${id} --jb ${jb} --arm pi:cand --confirm --tasks ${SIX.join(",")} --min-gain 2 --salt ${id} --predict race ${NOTHING_BURNED}`;
        const child = capturedSpawn(argvOf("compare", args), { env, stdout: "pipe", stderr: "pipe" });
        const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
        return { code, err };
      }),
    );
    const lost = ended.filter(({ code }) => code !== 0);
    expect(lost).toHaveLength(1);
    expect(lost[0]?.err).toContain("already sealed in a prior confirmation");
  });
});

describe("the order", () => {
  const { sides } = sidesOf(["campaign-built", "starter"], 2);
  const taken = blocksOf({ tasks: ALL, sides, salt: "s4lt" });
  const blocks = ALL.map((_, at) => taken.slice(at * 4, at * 4 + 4));

  it("runs every side of a task before the next task's, so no arm has a day of its own", () => {
    expect(taken).toHaveLength(ALL.length * 4);
    for (const block of blocks) {
      expect(new Set(block.map(({ task }) => task)).size).toBe(1);
      expect(block.map(({ side }) => side).toSorted()).toEqual(sides.toSorted());
    }
  });

  it("orders each block's sides apart, so no side always goes first", () => {
    expect(new Set(blocks.map(([lead]) => lead?.side)).size).toBeGreaterThan(1);
  });
});

describe("the reading", () => {
  const out = join(root, "read");
  fix(out, "c1", { tasks: ["g/task1", "g/task2", "h/task1"], burned: [] });
  const { sides, armOf } = planned(out, "c1");
  const [builtOne = "", builtTwo = ""] = sides.filter((side) => armOf(side) === "campaign-built").toSorted();
  for (const side of sides) {
    const starter = armOf(side) === "starter";
    grade(out, side, "g/task1", [[10, starter || side === builtOne ? 10 : 0]]);
    grade(out, side, "g/task2", [[6, starter ? 0 : 6]]);
    if (side !== builtTwo) grade(out, side, "h/task1", [[4, starter ? 4 : 0]]);
  }

  it("states the fixed primary measure first, and leaves out and names a task short on any side", () => {
    const told = readLines(out, "c1", { unblind: false });
    expect(told[0]).toContain("primary points at 0.02");
    expect(told.join("\n")).toContain(`not graded yet: ${builtTwo} h/task1`);
    const primary = told.find((line) => line.startsWith("primary, each task's mean"));
    expect(primary).toContain("p ");
    expect(primary).toContain("above on 1, tied on 0");
  });

  it("prints each arm's A/A, where a gap can only be noise", () => {
    const aa = readLines(out, "c1", { unblind: false }).filter((line) => line.startsWith("A/A "));
    expect(aa).toHaveLength(2);
    expect(aa.some((line) => line.includes("above on 1"))).toBe(true);
  });

  it("names no arm until it is asked to, and prints no rubric's text either way", () => {
    const [blind, open] = [lines(out, "c1"), lines(out, "c1", true)];
    expect(blind).not.toContain("campaign-built");
    expect(open).toContain("campaign-built");
    for (const told of [blind, open]) expect(told).not.toContain(SECRET);
  });

  it("checks the signed mean delta against minGain only once unblinded against the baseline", () => {
    const lossOut = join(root, "signed-gain");
    fix(lossOut, "loss", CONFIRM);
    const loss = planned(lossOut, "loss");
    for (const side of loss.sides)
      for (const task of SIX) grade(lossOut, side, task, [[10, loss.armOf(side) === "pi:base" ? 10 : 2]]);
    expect(lines(lossOut, "loss")).toContain("|mean delta| >= minGain 5; direction needs --unblind");
    expect(lines(lossOut, "loss", true)).toContain(
      "mean delta (pi:cand - pi:base) -8.00 pts/task (below minGain 5)",
    );
  });
});

describe("a confirmation while it is blind", () => {
  const J = { judgeHash: "j".repeat(64) };
  const confirmed = (name: string) => {
    const out = join(root, name);
    fix(out, "c1", { ...CONFIRM, minGain: 2 });
    return { out, unblinded: join(out, "comparisons/c1/unblinded.json"), ...planned(out, "c1") };
  };

  it("withholds each side's judging, hides the programs its solves ran, and refuses changed terms", () => {
    const { out, sides } = confirmed("blind-wall");
    expect(sides).toHaveLength(4);
    const [first = "", , third = ""] = sides;
    for (const side of [first, `${first}-c300000-j1`])
      expect(() => agreeLines(out, [side, third], 1)).toThrow(/withheld while confirmation c1/u);
    const ended = { delivered: false, terminalOutcome: "no-answer", points: 0 };
    for (const side of sides)
      for (const task of SIX)
        if (side === third && task === SIX[0]) judgedStore(out).put(side, task, { ...J, ...ended });
        else grade(out, side, task, [[10, side === first ? 10 : 5]], J);
    const blind = lines(out, "c1");
    expect(blind).toContain("not graded yet: none");
    expect(blind).not.toContain("shell commands and the harness's programs");
    const terms = join(out, "comparisons/c1/terms.json");
    lay(out, { "comparisons/c1/terms.json": `${read(terms)} ` });
    expect(() => lines(out, "c1")).toThrow(/terms\.sha256 mismatch/u);
  });

  it("opens only on a valid final record of every task for every side, by one judge, and reads no other task", () => {
    const { out, unblinded, sides, armOf } = confirmed("final-records");
    const closed = (why?: RegExp) => {
      expect(() => lines(out, "c1", true)).toThrow(why);
      expect(existsSync(unblinded)).toBe(false);
    };
    closed(/cannot --unblind confirmation/u);
    for (const side of sides) {
      for (const task of SIX) gradeDetailsOnly(out, side, task, [[10, 8]]);
      grade(out, side, "extra/task1", [[100, armOf(side) === "pi:cand" ? 100 : 0]], J);
    }
    closed(/cannot --unblind confirmation/u);
    expect(lines(out, "c1")).not.toContain("extra/task1");

    for (const side of sides)
      for (const task of SIX) grade(out, side, task, [[10, armOf(side) === "pi:cand" ? 9 : 4]], J);
    const { put } = judgedStore(out);
    const first = (more: JsonObject) => put(sides[0] ?? "", SIX[0] ?? "", { ...J, points: 0, ...more });
    for (const [record, why] of [
      [{ delivered: false }, /cannot --unblind confirmation/u],
      [{ delivered: false, terminalOutcome: "retrying" }, /cannot --unblind confirmation/u],
      [{ delivered: false, terminalOutcome: "no-answer", points: 5 }, /cannot --unblind confirmation/u],
      [{ judgeHash: "k".repeat(64) }, /mismatched judge instruments/u],
      [{ total: 20 }, undefined],
    ] as const) {
      first(record);
      closed(why);
    }
    first({ delivered: false, terminalOutcome: "no-answer" });
    const open = lines(out, "c1", true);
    expect(open).toContain("pi:cand");
    expect(open).toContain("not graded yet: none");
    expect(open).not.toContain("extra/task1");
    expect(existsSync(unblinded)).toBe(true);
  });
});

describe("judging again", () => {
  const out = join(root, "again");
  const task = "g/task1";
  const rubrics = ["zero", "one", "two"].map((rubric) => ({ rubric }));
  const jb = jobBench(join(root, "jb"), { [task]: rubrics });
  const again = (label: string, time: number, indexes: number[] | null) =>
    prepareAgain({ out, jb, label, time, task, indexes });
  lay(out, {
    [`dataset/${task}/model_output/built__g__task1/report.md`]: "the report",
    [`dataset/${task}/model_output/bare__g__task1`]: null,
  });
  grade(out, "built", task, [
    [10, 10],
    [6, 0],
    [4, 4],
  ]);
  grade(out, "bare", task, [
    [10, 0],
    [6, 6],
    [4, 4],
  ]);

  it("finds the rubrics two sides split, whichever side won", () => {
    expect(splitRubrics(join(out, "dataset"), "built", "bare").get(task)).toStrictEqual([0, 1]);
  });

  it("places the deliverable under its own name with only the chosen rubrics, or every one where none is", () => {
    expect(json(again("built", 1, [0, 2]))).toStrictEqual({
      rubrics: [{ rubric: "zero" }, { rubric: "two" }],
      indexes: [0, 2],
    });
    expect(read(out, `dataset/${task}/model_output/built-j1__g__task1/report.md`)).toBe("the report");
    expect(json(again("built", 2, null))).toMatchObject({ indexes: [0, 1, 2] });
    expect(() => again("gone", 1, null)).toThrow("no deliverable");
  });

  it("maps a judge's own numbering back, and reads what moved and what the gap read each time", () => {
    for (const [side, first] of [
      ["built", 10],
      ["bare", 0],
    ] as const) {
      again(side, 1, [0, 1]);
      grade(out, `${side}-j1`, task, [
        [10, first],
        [6, 6],
      ]);
    }
    const told = agreeLines(out, ["built", "bare"], 1);
    expect(told[0]).toBe("judged 2 times: 2 rubrics, 1 moved on at least one side, 1 split in every judging");
    expect(told[1]).toContain("first judging then each again: 4, 10");
    expect(told.join("\n")).not.toContain(SECRET);
  });
});

describe("a derived tree", () => {
  const guide = join(root, "starter-guide.md");
  lay(root, { "starter-guide.md": "the starter's guide" });

  it.each([
    ["an older tree", "CLAUDE.md"],
    ["a native tree", "harness/agent/BUILT_AGENTS.md"],
  ])("replaces the guide of %s, keeps its programs, and leaves its source alone", (kind, place) => {
    const [from, into] = [join(root, `${kind}-from`), join(root, `${kind}-into`)];
    lay(from, { [place]: "the built guide", "scripts/tool": "a program" });
    deriveTree(from, guide, into);
    expect([read(into, place), read(from, place)]).toEqual(["the starter's guide", "the built guide"]);
    expect(read(into, "scripts/tool")).toBe("a program");
    expect(json(into, "derived.json")).toMatchObject({ from });
    expect(() => deriveTree(from, guide, into)).toThrow("made once");
  });

  it("refuses a source that is no tree", () => {
    expect(() => deriveTree(join(root, "again"), guide, join(root, "no"))).toThrow("no tree");
  });
});

describe("a comparison run through the scorer, on stand-ins", () => {
  it("plans and dry-runs a sealed native confirmation against pi:base without naming its candidate", () => {
    const place = join(root, "pi-confirm");
    const tasks = ["prof1", "prof2", "prof3", "prof4"].flatMap((prof) => [`${prof}/task1`, `${prof}/task2`]);
    const out = join(place, "out");
    const jb = jobBench(join(place, "jb"), Object.fromEntries(tasks.map((task) => [task, []])));
    const machine = `${runtimeProcess.platform}-${runtimeProcess.arch}`;
    expect(cli("score", `tree --arm pi:starter --name cand --out ${out} --for ${machine}`).code).toBe(0);
    const tree = join(out, "trees/cand");
    const plan = (id: string, salt: string) =>
      cli(
        "compare",
        `plan --out ${out} --id ${id} --jb ${jb} --arm pi:tree:${tree} --confirm --count 6 --min-gain 5 --salt ${salt} --predict matches ${NOTHING_BURNED}`,
      );
    const dry = () => cli("compare", `run --out ${out} --id c1 --jb ${jb} --dry-run`);

    const first = plan("c1", "s4lt");
    expect(first).toMatchObject({ code: 0, err: "" });
    expect(first.out).toContain("confirmation sealed");
    expect(json(sealed(out))).toHaveLength(3);
    const second = plan("c2", "s4lt2");
    expect(second.code).not.toBe(0);
    expect(second.err).toContain("reach 2");

    const ran = dry();
    expect(ran).toMatchObject({ code: 0, err: "" });
    expect(ran.out).toContain("on pi-durable, inside the harness itself");
    expect(ran.out).toContain("preflight ok [blinded]");
    for (const named of [BARE_HARNESS_DIGEST, "installed programs", tree])
      expect(ran.out).not.toContain(named);

    lay(place, { "alt-guide.md": "# Alternative derived guide\n" });
    deriveTree(tree, join(place, "alt-guide.md"), `${tree}-derived`);
    const derived = cli(
      "score",
      `score --arm pi:tree:${tree}-derived --name derived --tasks prof1/task1 --out ${out} --jb ${jb} --dry-run`,
    );
    expect(derived).toMatchObject({ code: 0, err: "" });
    const { harness } = parseJsonAs<{ harness: string }>(read(tree, "export.json"));
    expect(harness).toMatch(/^[0-9a-f]{64}$/u);
    expect(derived.out).not.toContain(harness);

    lay(tree, { "harness/agent/BUILT_AGENTS.md": "# tampered\n" });
    const tampered = dry();
    expect(tampered.code).not.toBe(0);
    expect(tampered.err).toContain("exportDigest mismatch");
    expect(tampered.err).not.toContain("/cand");
  }, 120_000);
});
