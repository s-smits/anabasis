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
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "../src/meta/json-runtime.ts";
import { isRecord, isString, type JsonValue } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { capturedExecPath, capturedSpawn, runtimeProcess } from "../src/meta/process.ts";
import { join } from "../src/meta/path.ts";
import { decodeOutput, runSync } from "../src/meta/subprocess.ts";
import { tasksOf } from "../studies/harness2/score-table.ts";

const SECRET = "a rubric sentence no ledger may hold";
const ALL = ["a/task1", "a/task2", "b/task1", "b/task2", "c/task1", "d/task1", "d/task2"];
const root = mkdtempSync(join(tmpdir(), "ana-study-compare-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const json = (value: JsonValue): string => capturedJsonStringify(value) ?? "";

function gradeDetailsOnly(
  out: string,
  side: string,
  task: string,
  rubrics: readonly (readonly [number, number])[],
) {
  const [group, name] = task.split("/");
  const folder = join(
    out,
    "dataset",
    String(group),
    String(name),
    "eval_result",
    `eval_${side}__${group}__${name}`,
  );
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "x_judge.json"),
    json({
      total_score: rubrics.reduce((sum, [, score]) => sum + score, 0),
      max_score: rubrics.reduce((sum, [weight]) => sum + weight, 0),
      rubrics: rubrics.map(([weight, score], index) => ({
        index,
        weight,
        rubric: SECRET,
        result: {
          score,
          criteria_passed: score === weight ? 1 : 0,
          criteria_count: 1,
          overall_reasoning: SECRET,
        },
      })),
    }),
  );
}

function grade(out: string, side: string, task: string, rubrics: readonly (readonly [number, number])[]) {
  gradeDetailsOnly(out, side, task, rubrics);
  const [group, name] = task.split("/");
  const judgedDir = join(out, "judged", side);
  mkdirSync(judgedDir, { recursive: true });
  writeFileSync(
    join(judgedDir, `${group}__${name}.json`),
    json({
      arm: side,
      task,
      label: `${side}__${group}__${name}`,
      delivered: true,
      points: rubrics.reduce((sum, [, score]) => sum + score, 0),
      total: rubrics.reduce((sum, [weight]) => sum + weight, 0),
      cut: [],
      peeked: [],
      solveUsd: 1,
      judgeUsd: 0.5,
    }),
  );
}

function readPlanned(out: string, id: string): { sides: string[]; key: Map<string, string> } {
  const dir = join(out, "comparisons", id);
  const parsedTerms = capturedJsonParse(readFileSync(join(dir, "terms.json"), "utf8"));
  const parsedKey = capturedJsonParse(readFileSync(join(dir, "key.json"), "utf8"));
  const sides =
    isRecord(parsedTerms) && Array.isArray(parsedTerms.sides) ? parsedTerms.sides.filter(isString) : [];
  const key = new Map(
    isRecord(parsedKey)
      ? Object.entries(parsedKey).flatMap(([tag, arm]) => (isString(arm) ? [[tag, arm] as const] : []))
      : [],
  );
  return { sides, key };
}

const terms = (out: string, id: string, overrides: Partial<Parameters<typeof fixTerms>[0]> = {}) => ({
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

describe("the draw", () => {
  it("defaults to 30% of the benchmark, rounded up to a multiple of five", () => {
    expect(defaultCount(65)).toBe(20);
    expect(defaultCount(100)).toBe(30);
    expect(defaultCount(60)).toBe(20);
    expect(defaultCount(20)).toBe(10);
  });

  it("closes a whole profession for one burned task, since its tasks share a domain", () => {
    expect(drawTasks(ALL, ["a/task1"], 4, "s4lt")).toStrictEqual([
      "b/task1",
      "b/task2",
      "d/task1",
      "d/task2",
    ]);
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
    for (const salt of Array.from({ length: 300 }, (_, index) => `salt${String(index)}`)) {
      expect(drawTasks(tasks, [], 20, salt)).toHaveLength(20);
    }
  });

  it("follows from the salt and not from the order the tasks came in", () => {
    expect(drawTasks(ALL.toReversed(), [], 2, "s4lt")).toStrictEqual(drawTasks(ALL, [], 2, "s4lt"));
    const draws = ["a", "b", "c", "d", "e", "f"].map((salt) => drawTasks(ALL, [], 2, salt).join(","));
    expect(new Set(draws).size).toBeGreaterThan(1);
  });

  it("refuses what whole professions cannot reach instead of drawing short", () => {
    expect(() => drawTasks(ALL, ["a/task1", "b/task1", "d/task1"], 2, "s4lt")).toThrow("reach 0");
    expect(() => drawTasks(ALL, [], 3, "s4lt")).toThrow("reach 0");
  });
});

describe("the terms", () => {
  it("writes the arm's name only into the key, so terms and labels name no arm", () => {
    const out = join(root, "named");
    fixTerms(terms(out, "c1"));
    const written = readFileSync(join(out, "comparisons", "c1", "terms.json"), "utf8");
    expect(written).not.toContain("campaign-built");
    expect(written).not.toContain("starter");
    expect(readFileSync(join(out, "comparisons", "c1", "key.json"), "utf8")).toContain("campaign-built");
  });

  it("is written once, whatever a second plan says", () => {
    const out = join(root, "once");
    fixTerms(terms(out, "c1"));
    expect(() => fixTerms(terms(out, "c1", { prediction: "another" }))).toThrow("fixed once");
  });

  it("refuses a task in a burned profession, and takes it where nothing is burned", () => {
    const out = join(root, "burned");
    expect(() => fixTerms(terms(out, "c1", { tasks: ["a/task2"] }))).toThrow("burned profession");
    expect(() => fixTerms(terms(out, "c2", { tasks: ["a/task2"], burned: [] }))).not.toThrow();
  });

  it("refuses one arm on one side, which compares nothing", () => {
    expect(() => fixTerms(terms(join(root, "alone"), "c1", { arms: ["starter"], repeats: 1 }))).toThrow(
      "make a comparison",
    );
  });

  it("gives one arm two sides for an A/A, and refuses an arm named twice", () => {
    const { sides, key } = sidesOf(["starter"], 2);
    expect(sides).toHaveLength(2);
    expect(key.size).toBe(1);
    expect(() => sidesOf(["starter", "starter"], 1)).toThrow("named twice");
  });

  it("refuses a stored rollout as an arm, since it is never solved afresh", () => {
    expect(() => fixTerms(terms(join(root, "stored"), "c1", { arms: ["sweep:agg1", "starter"] }))).toThrow(
      "stored rollout",
    );
  });

  it("owes the held-out arm no stream's first task, and counts and reads it so", () => {
    const out = join(root, "heldout");
    const told = fixTerms(
      terms(out, "c1", { arms: ["heldout", "starter"], repeats: 1, tasks: ["b/task1", "b/task2"] }),
    );
    expect(told[0]).toContain("3 rollouts");
    const { sides, key } = readPlanned(out, "c1");
    const heldOut = sides.find((side) => key.get(side.replace(/r\d+$/u, "")) === "heldout") ?? "";
    mkdirSync(join(out, "dataset"));
    const reading = readLines(out, "c1", { unblind: false })[1];
    expect(reading).toContain(`${heldOut} b/task2`);
    expect(reading).not.toContain(`${heldOut} b/task1`);
  });

  it("prices a plan from this store's records alone, and says so where it holds none", () => {
    const out = join(root, "priced");
    expect(fixTerms(terms(out, "c1")).join("\n")).toContain("no record to price");
    mkdirSync(join(out, "judged", "old"), { recursive: true });
    writeFileSync(join(out, "judged", "old", "x.json"), json({ solveUsd: 2, judgeUsd: 8 }));
    writeFileSync(join(out, "judged", "old", "y.json"), json({ solveUsd: 0, judgeUsd: 8 }));
    const told = fixTerms(terms(out, "c2")).join("\n");
    expect(told).toContain("8 rollouts");
    expect(told).toContain("about 80 dollars at 10.00 a rollout, the mean of 1 records");
  });

  it("enforces confirmation power floor, baseline, minGain, and sealed professions", () => {
    const out = join(root, "confirm");
    const fourTasks = ["p1/task1", "p1/task2", "p2/task1", "p2/task2"];
    const sixTasks = [...fourTasks, "p3/task1", "p3/task2"];
    const arms = ["pi:tree:/tmp/cand", "pi:base"];
    const base = { arms, baseline: "pi:base", minGain: 5, repeats: 2, confirm: true, burned: [] as const };
    expect(() => fixTerms(terms(out, "short-4", { ...base, tasks: fourTasks, repeats: 4 }))).toThrow(
      /needs at least 6 tasks.*got 4/u,
    );
    expect(() => fixTerms(terms(out, "no-aa", { ...base, tasks: sixTasks, repeats: 1 }))).toThrow(
      /--repeats 2/u,
    );
    expect(() => fixTerms(terms(out, "zero-gain", { ...base, tasks: sixTasks, minGain: 0 }))).toThrow(
      /--min-gain above 0/u,
    );
    expect(existsSync(join(out, "sealed-professions.json"))).toBe(false);

    const pilot = fixTerms(terms(out, "pilot-4", { arms, tasks: fourTasks, burned: [] }));
    expect(pilot.join("\n")).toContain("power: 4 held-out tasks can be scored");
    expect(pilot.join("\n")).toContain("cannot reach significance");

    const ok = fixTerms(terms(out, "conf-1", { ...base, tasks: sixTasks }));
    expect(ok[0]).toContain("minGain 5 pts/task, confirmation sealed");
    expect(ok.join("\n")).toContain("power: 6 held-out tasks can be scored");
    expect(capturedJsonParse(readFileSync(join(out, "sealed-professions.json"), "utf8"))).toStrictEqual([
      "p1",
      "p2",
      "p3",
    ]);

    expect(() => fixTerms(terms(out, "conf-reuse", { ...base, tasks: sixTasks }))).toThrow(
      /already sealed in a prior confirmation: p1, p2, p3/u,
    );

    const sealedOut = join(root, "sealed-exec");
    expect(() =>
      fixTerms(terms(sealedOut, "bad-effort", { ...base, tasks: sixTasks, effort: "typo" })),
    ).toThrow(/--effort takes one of/u);
    expect(existsSync(join(sealedOut, "sealed-professions.json"))).toBe(false);
    fixTerms(
      terms(sealedOut, "exec-1", {
        arms,
        tasks: fourTasks,
        burned: [],
        solver: "claude/claude-opus-5-5",
        effort: "medium",
        judgeModel: "claude/claude-opus-5-5",
        judgeEffort: "medium",
        webSearch: false,
      }),
    );
    const savedTerms = capturedJsonParse(
      readFileSync(join(sealedOut, "comparisons", "exec-1", "terms.json"), "utf8"),
    );
    expect(savedTerms).toMatchObject({
      solver: "claude/claude-opus-5-5",
      effort: "medium",
      judgeModel: "claude/claude-opus-5-5",
      judgeEffort: "medium",
      webSearch: false,
    });
    const compareCli = join(import.meta.dir, "..", "studies", "harness2", "compare.ts");
    const badSolver = runSync([
      capturedExecPath,
      compareCli,
      "run",
      "--out",
      sealedOut,
      "--jb",
      sealedOut,
      "--id",
      "exec-1",
      "--solver",
      "claude/claude-haiku-5-5",
      "--dry-run",
    ]);
    expect(badSolver.exitCode).not.toBe(0);
    expect(decodeOutput(badSolver.stderr)).toContain(
      "--solver claude/claude-haiku-5-5 disagrees with pre-registered claude/claude-opus-5-5",
    );
    const badWeb = runSync([
      capturedExecPath,
      compareCli,
      "run",
      "--out",
      sealedOut,
      "--jb",
      sealedOut,
      "--id",
      "exec-1",
      "--external-web-search",
      "--dry-run",
    ]);
    expect(badWeb.exitCode).not.toBe(0);
    expect(decodeOutput(badWeb.stderr)).toContain(
      "--external-web-search disagrees with pre-registered webSearch=false",
    );
  });
});

describe("the order", () => {
  const { sides } = sidesOf(["campaign-built", "starter"], 2);
  const blocks = blocksOf({ tasks: ["b/task1", "c/task1", "d/task1"], sides, salt: "s4lt" });

  it("runs every side of a task before the next task's, so no arm has a day of its own", () => {
    expect(blocks).toHaveLength(12);
    const order = blocks.map(({ task }) => task);
    expect(new Set(order.slice(0, 4)).size).toBe(1);
    expect(new Set(order.slice(4, 8)).size).toBe(1);
  });

  it("orders each block's sides apart, so no side always goes first", () => {
    const firsts = [0, 4, 8].map((at) => blocks[at]?.side);
    const manyTasks = blocksOf({ tasks: ALL, sides, salt: "s4lt" });
    const leads = new Set(manyTasks.filter((_, at) => at % 4 === 0).map(({ side }) => side));
    expect(firsts).toHaveLength(3);
    expect(leads.size).toBeGreaterThan(1);
  });
});

describe("the reading", () => {
  const out = join(root, "read");
  fixTerms(terms(out, "c1", { tasks: ["g/task1", "g/task2", "h/task1"], burned: [] }));
  const { sides, key } = readPlanned(out, "c1");
  const sidesFor = (arm: string) =>
    sides.filter((side) => key.get(side.replace(/r\d+$/u, "")) === arm).toSorted();
  const [builtOne = "", builtTwo = ""] = sidesFor("campaign-built");
  const [starterOne = "", starterTwo = ""] = sidesFor("starter");
  for (const [side, scores] of [
    [builtOne, [10, 6, 0]],
    [builtTwo, [0, 6, 0]],
    [starterOne, [10, 0, 4]],
    [starterTwo, [10, 0, 4]],
  ] as const) {
    grade(out, side, "g/task1", [[10, scores[0]]]);
    grade(out, side, "g/task2", [[6, scores[1]]]);
    if (side !== builtTwo) grade(out, side, "h/task1", [[4, scores[2]]]);
  }

  it("states the fixed primary measure first and reads it both ways", () => {
    const told = readLines(out, "c1", { unblind: false });
    expect(told[0]).toContain("primary points at 0.02");
    const primary = told.find((line) => line.startsWith("primary, each task's mean"));
    expect(primary).toContain("p ");
    expect(primary).toContain("tied on 0");
  });

  it("leaves a task short on any side out of the pool, and names it", () => {
    const told = readLines(out, "c1", { unblind: false }).join("\n");
    expect(told).toContain(`not graded yet: ${builtTwo} h/task1`);
    const primary = readLines(out, "c1", { unblind: false }).find((line) => line.startsWith("primary, each"));
    expect(primary).toContain("above on 1");
    expect(primary).toContain("above on 1, tied on 0");
  });

  it("prints each arm's A/A, where a gap can only be noise", () => {
    const aa = readLines(out, "c1", { unblind: false }).filter((line) => line.startsWith("A/A "));
    expect(aa).toHaveLength(2);
    expect(aa.some((line) => line.includes("above on 1"))).toBe(true);
  });

  it("names no arm until it is asked to, and prints no rubric's text either way", () => {
    const blind = readLines(out, "c1", { unblind: false }).join("\n");
    expect(blind).not.toContain("campaign-built");
    expect(blind).not.toContain(SECRET);
    const open = readLines(out, "c1", { unblind: true }).join("\n");
    expect(open).toContain("campaign-built");
    expect(open).not.toContain(SECRET);
  });

  it("checks signed mean delta against minGain when unblinded against baseline", () => {
    const gainOut = join(root, "signed-gain");
    const tasks = ["p1/task1", "p1/task2", "p2/task1", "p2/task2", "p3/task1", "p3/task2"];
    fixTerms(
      terms(gainOut, "loss", {
        arms: ["pi:cand", "pi:base"],
        baseline: "pi:base",
        minGain: 5,
        repeats: 2,
        confirm: true,
        tasks,
        burned: [],
      }),
    );
    const { sides: gainSides, key: gainKey } = readPlanned(gainOut, "loss");
    for (const side of gainSides) {
      const arm = gainKey.get(side.replace(/r\d+$/u, ""));
      const score = arm === "pi:base" ? 10 : 2;
      for (const task of tasks) grade(gainOut, side, task, [[10, score]]);
    }
    const blind = readLines(gainOut, "loss", { unblind: false }).join("\n");
    expect(blind).toContain("|mean delta| >= minGain 5; direction needs --unblind");
    const open = readLines(gainOut, "loss", { unblind: true }).join("\n");
    expect(open).toContain("mean delta (pi:cand - pi:base) -8.00 pts/task (below minGain 5)");
  });
});

describe("judging again", () => {
  const out = join(root, "again");
  const jb = join(root, "jb");
  const task = "g/task1";
  mkdirSync(join(jb, "dataset", "main", task), { recursive: true });
  writeFileSync(
    join(jb, "dataset", "main", task, "RUBRICS.json"),
    json({ rubrics: [{ rubric: "zero" }, { rubric: "one" }, { rubric: "two" }] }),
  );
  const deliverable = join(out, "dataset", task, "model_output", "built__g__task1");
  mkdirSync(deliverable, { recursive: true });
  writeFileSync(join(deliverable, "report.md"), "the report");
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

  it("places the deliverable under its own name and hands the judge only the chosen rubrics", () => {
    const file = prepareAgain({ out, jb, label: "built", time: 1, task, indexes: [0, 2] });
    expect(existsSync(join(out, "dataset", task, "model_output", "built-j1__g__task1", "report.md"))).toBe(
      true,
    );
    expect(capturedJsonParse(readFileSync(file, "utf8"))).toStrictEqual({
      rubrics: [{ rubric: "zero" }, { rubric: "two" }],
      indexes: [0, 2],
    });
  });

  it("takes every rubric where none is chosen", () => {
    const file = prepareAgain({ out, jb, label: "built", time: 2, task, indexes: null });
    expect(capturedJsonParse(readFileSync(file, "utf8"))).toMatchObject({ indexes: [0, 1, 2] });
  });

  it("refuses a side with no deliverable instead of judging an empty folder", () => {
    expect(() => prepareAgain({ out, jb, label: "gone", time: 1, task, indexes: null })).toThrow(
      "no deliverable",
    );
  });

  it("maps a judge's own numbering back, and reads what moved and what the gap read each time", () => {
    const place = (label: string) => prepareAgain({ out, jb, label, time: 1, task, indexes: [0, 1] });
    mkdirSync(join(out, "dataset", task, "model_output", "bare__g__task1"), { recursive: true });
    place("built");
    place("bare");
    grade(out, "built-j1", task, [
      [10, 10],
      [6, 6],
    ]);
    grade(out, "bare-j1", task, [
      [10, 0],
      [6, 6],
    ]);
    const told = agreeLines(out, ["built", "bare"], 1);
    expect(told[0]).toBe("judged 2 times: 2 rubrics, 1 moved on at least one side, 1 split in every judging");
    expect(told[1]).toContain("first judging then each again: 4, 10");
    expect(told.join("\n")).not.toContain(SECRET);
  });
});

describe("a derived tree", () => {
  const from = join(root, "tree");
  mkdirSync(join(from, "scripts"), { recursive: true });
  writeFileSync(join(from, "CLAUDE.md"), "the built guide");
  writeFileSync(join(from, "scripts", "tool"), "a program");
  const guide = join(root, "starter-guide.md");
  writeFileSync(guide, "the starter's guide");

  it("keeps the programs under another guide, records the guide's digest and leaves its source alone", () => {
    const into = join(root, "derived");
    deriveTree(from, guide, into);
    expect(readFileSync(join(into, "CLAUDE.md"), "utf8")).toBe("the starter's guide");
    expect(readFileSync(join(into, "scripts", "tool"), "utf8")).toBe("a program");
    expect(readFileSync(join(from, "CLAUDE.md"), "utf8")).toBe("the built guide");
    expect(capturedJsonParse(readFileSync(join(into, "derived.json"), "utf8"))).toMatchObject({ from });
  });

  it("is made once, and refuses a source that is no tree", () => {
    const into = join(root, "derived-once");
    deriveTree(from, guide, into);
    expect(() => deriveTree(from, guide, into)).toThrow("made once");
    expect(() => deriveTree(join(root, "again"), guide, join(root, "no"))).toThrow("no tree");
  });

  it("derives native pi exported trees by replacing harness/agent/BUILT_AGENTS.md", () => {
    const piFrom = join(root, "pi-tree");
    mkdirSync(join(piFrom, "harness", "agent"), { recursive: true });
    writeFileSync(join(piFrom, "harness", "agent", "BUILT_AGENTS.md"), "# Built pi guide\n");
    const piInto = join(root, "pi-derived");
    deriveTree(piFrom, guide, piInto);
    expect(readFileSync(join(piInto, "harness", "agent", "BUILT_AGENTS.md"), "utf8")).toBe(
      "the starter's guide",
    );
    expect(readFileSync(join(piFrom, "harness", "agent", "BUILT_AGENTS.md"), "utf8")).toBe(
      "# Built pi guide\n",
    );
  });
});

describe("a comparison run through the scorer, on stand-ins", () => {
  const COMPARE = new URL("../studies/harness2/compare.ts", import.meta.url).pathname;
  const place = join(root, "whole");
  const bin = join(place, "bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(place, "tmp"), { recursive: true });
  const env = {
    ...runtimeProcess.env,
    PATH: `${bin}:/usr/local/bin:/usr/bin:/bin`,
    HOME: join(place, "home"),
    TMPDIR: join(place, "tmp"),
  };
  const compare = (...args: string[]) =>
    runSync([capturedExecPath, COMPARE, ...args], { env, timeout: 120_000 });

  it("plans and dry-runs a sealed native pi confirmation against pi:base", () => {
    const SCORE = new URL("../studies/harness2/score.ts", import.meta.url).pathname;
    const piPlace = join(root, "pi-confirm");
    const [piJb, piOut] = [join(piPlace, "jb"), join(piPlace, "out")];
    const profs = ["prof1", "prof2", "prof3", "prof4"];
    for (const prof of profs) {
      for (const t of ["task1", "task2"]) {
        mkdirSync(join(piJb, "dataset", "main", prof, t, "task_folder"), { recursive: true });
        writeFileSync(join(piJb, "dataset", "main", prof, t, "task_folder", "TASK_INSTRUCTIONS.txt"), "Do.");
        writeFileSync(join(piJb, "dataset", "main", prof, t, "RUBRICS.json"), json({ rubrics: [] }));
      }
    }
    mkdirSync(join(piJb, "eval"), { recursive: true });
    mkdirSync(join(piJb, ".venv", "bin"), { recursive: true });
    writeFileSync(join(piJb, "eval", "judge.py"), "# stand-in\n");
    writeFileSync(join(piJb, ".venv", "bin", "python"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const exported = runSync(
      [
        capturedExecPath,
        SCORE,
        "tree",
        "--arm",
        "pi:starter",
        "--name",
        "cand",
        "--out",
        piOut,
        "--for",
        `${runtimeProcess.platform}-${runtimeProcess.arch}`,
      ],
      { env, timeout: 120_000 },
    );
    expect(exported.exitCode).toBe(0);
    const candTree = join(piOut, "trees", "cand");
    const plannedPi = compare(
      "plan",
      "--out",
      piOut,
      "--id",
      "pi-c1",
      "--jb",
      piJb,
      "--arm",
      `pi:tree:${candTree}`,
      "--confirm",
      "--count",
      "6",
      "--min-gain",
      "5",
      "--salt",
      "s4lt",
      "--predict",
      "starter matches base",
      "--burned",
      "",
    );
    expect(decodeOutput(plannedPi.stderr)).toBe("");
    expect(plannedPi.exitCode).toBe(0);
    expect(decodeOutput(plannedPi.stdout)).toContain("confirmation sealed");
    const sealedFirst = capturedJsonParse(readFileSync(join(piOut, "sealed-professions.json"), "utf8"));
    expect(Array.isArray(sealedFirst) ? sealedFirst.length : 0).toBe(3);

    const dryPi = compare("run", "--out", piOut, "--id", "pi-c1", "--jb", piJb, "--dry-run");
    expect(decodeOutput(dryPi.stderr)).toBe("");
    expect(dryPi.exitCode).toBe(0);
    const dryPiOut = decodeOutput(dryPi.stdout);
    expect(dryPiOut).toContain("on pi-durable, inside the harness itself");
    expect(dryPiOut).toContain("preflight ok [blinded]");
    expect(dryPiOut).not.toContain(BARE_HARNESS_DIGEST);
    expect(dryPiOut).not.toContain("installed programs");
    expect(dryPiOut).not.toContain(candTree);

    const secondPlan = compare(
      "plan",
      "--out",
      piOut,
      "--id",
      "pi-c2",
      "--jb",
      piJb,
      "--arm",
      `pi:tree:${candTree}`,
      "--confirm",
      "--count",
      "6",
      "--min-gain",
      "5",
      "--salt",
      "s4lt2",
      "--predict",
      "insufficient unsealed professions",
      "--burned",
      "",
    );
    expect(secondPlan.exitCode).not.toBe(0);
    expect(decodeOutput(secondPlan.stderr)).toContain("reach 2");

    const altGuide = join(piPlace, "alt-guide.md");
    writeFileSync(altGuide, "# Alternative derived guide\n");
    const derivedTree = join(piOut, "trees", "cand-derived");
    deriveTree(candTree, altGuide, derivedTree);
    const derivedDry = runSync(
      [
        capturedExecPath,
        SCORE,
        "score",
        "--arm",
        `pi:tree:${derivedTree}`,
        "--name",
        "pi-derived-check",
        "--tasks",
        "prof1/task1",
        "--out",
        piOut,
        "--jb",
        piJb,
        "--dry-run",
      ],
      { env, timeout: 120_000 },
    );
    expect(decodeOutput(derivedDry.stderr)).toBe("");
    expect(derivedDry.exitCode).toBe(0);
    const origExport = capturedJsonParse(readFileSync(join(candTree, "export.json"), "utf8"));
    const origDigest = isRecord(origExport) && isString(origExport.harness) ? origExport.harness : "";
    expect(origDigest).not.toBe("");
    expect(decodeOutput(derivedDry.stdout)).not.toContain(origDigest);

    writeFileSync(join(candTree, "harness", "agent", "BUILT_AGENTS.md"), "# tampered\n");
    const tamperedRun = compare("run", "--out", piOut, "--id", "pi-c1", "--jb", piJb, "--dry-run");
    expect(tamperedRun.exitCode).not.toBe(0);
    const tamperedErr = decodeOutput(tamperedRun.stderr);
    expect(tamperedErr).toContain("exportDigest mismatch");
    expect(tamperedErr).not.toContain(candTree);
    expect(tamperedErr).not.toContain("/cand");
  }, 120_000);

  it("enforces terms.sha256 tamper checks, hides shell lines while blinded, gates --unblind on completion, and withholds blind sides from agreeLines", () => {
    const blindOut = join(root, "blind-wall");
    const tasks = ["p1/task1", "p1/task2", "p2/task1", "p2/task2", "p3/task1", "p3/task2"];
    fixTerms({
      out: blindOut,
      id: "conf1",
      arms: ["pi:base", "pi:cand"],
      repeats: 2,
      salt: "blind-salt",
      prediction: "cand beats base",
      tasks,
      burned: [],
      baseline: "pi:base",
      minGain: 2,
      confirm: true,
    });
    const termsPath = join(blindOut, "comparisons", "conf1", "terms.json");
    const parsed = capturedJsonParse(readFileSync(termsPath, "utf8"));
    const sides = isRecord(parsed) && Array.isArray(parsed.sides) ? parsed.sides.filter(isString) : [];
    expect(sides).toHaveLength(4);
    expect(() => readLines(blindOut, "conf1", { unblind: true })).toThrow(/cannot --unblind confirmation/u);
    const firstSide = sides[0] ?? "";
    const secondSide = sides[2] ?? "";
    expect(() => agreeLines(blindOut, [firstSide, secondSide], 1)).toThrow(
      /withheld while confirmation conf1/u,
    );
    expect(() => agreeLines(blindOut, [`${firstSide}-c300000-j1`, secondSide], 1)).toThrow(
      /withheld while confirmation conf1/u,
    );
    for (const side of sides) {
      for (const task of tasks) {
        if (side === secondSide && task === tasks[0]) {
          mkdirSync(join(blindOut, "judged", side), { recursive: true });
          writeFileSync(
            join(blindOut, "judged", side, `${task.replace("/", "__")}.json`),
            json({
              arm: side,
              task,
              label: `${side}__${task.replace("/", "__")}`,
              delivered: false,
              terminalOutcome: "no-answer",
              peeked: [],
              points: 0,
              total: 10,
            }),
          );
          continue;
        }
        grade(blindOut, side, task, [[10, side === firstSide ? 10 : 5]]);
      }
    }
    const blindLines = readLines(blindOut, "conf1", { unblind: false }).join("\n");
    expect(blindLines).toContain("not graded yet: none");
    expect(blindLines).not.toContain("shell commands and the harness's programs");
    const unblinded = readLines(blindOut, "conf1", { unblind: true }).join("\n");
    expect(unblinded).toContain("pi:cand");
    expect(existsSync(join(blindOut, "comparisons", "conf1", "unblinded.json"))).toBe(true);
    const originalTerms = readFileSync(termsPath, "utf8");
    writeFileSync(termsPath, `${originalTerms} `);
    expect(() => readLines(blindOut, "conf1", { unblind: false })).toThrow(/terms\.sha256 mismatch/u);
  });

  it("rejects duplicate task IDs, isolates cross-comparison opaque sides, and randomizes side order (H1, H3)", () => {
    const hOut = join(root, "hostile-h1-h3");
    expect(() => tasksOf("p1/task1,p1/task2,p1/task1", [])).toThrow(/duplicate task id/u);
    expect(() =>
      fixTerms({
        out: hOut,
        id: "dup-conf",
        arms: ["pi:cand", "pi:base"],
        repeats: 2,
        salt: "same-salt",
        prediction: "cannot pad with duplicates",
        tasks: Array.from({ length: 6 }, () => "p1/task1"),
        burned: [],
        baseline: "pi:base",
        minGain: 2,
        confirm: true,
      }),
    ).toThrow(/duplicate task id/u);
    expect(existsSync(join(hOut, "sealed-professions.json"))).toBe(false);

    fixTerms(terms(hOut, "iso-1", { arms: ["pi:cand", "pi:base"], salt: "shared-salt", burned: [] }));
    fixTerms(terms(hOut, "iso-2", { arms: ["pi:cand", "pi:base"], salt: "shared-salt", burned: [] }));
    const firstIso = readPlanned(hOut, "iso-1");
    const secondIso = readPlanned(hOut, "iso-2");
    for (const side of firstIso.sides) expect(secondIso.sides).not.toContain(side);
    for (const arm of ["pi:cand", "pi:base"]) {
      const legacyTag = `x${sha256(`shared-salt\n${arm}`).slice(0, 6)}`;
      expect(firstIso.sides.some((side) => side.startsWith(legacyTag))).toBe(false);
    }
    const firstArms = new Set<string>();
    for (let i = 0; i < 24; i += 1) {
      const { sides, key } = sidesOf(["pi:cand", "pi:base"], 1);
      firstArms.add(key.get((sides[0] ?? "").replace(/r\d+$/u, "")) ?? "");
    }
    expect(firstArms.size).toBe(2);
  });

  it("requires valid final judged records before unblinding and ignores unexpected tasks outside terms.tasks (H1, H2)", () => {
    const h2Out = join(root, "hostile-h2");
    const sixTasks = ["p1/task1", "p1/task2", "p2/task1", "p2/task2", "p3/task1", "p3/task2"];
    fixTerms({
      out: h2Out,
      id: "conf-h2",
      arms: ["pi:cand", "pi:base"],
      repeats: 2,
      salt: "h2-salt",
      prediction: "final record required",
      tasks: sixTasks,
      burned: [],
      baseline: "pi:base",
      minGain: 2,
      confirm: true,
    });
    const { sides: h2Sides, key: h2Key } = readPlanned(h2Out, "conf-h2");
    for (const side of h2Sides) {
      for (const task of sixTasks) gradeDetailsOnly(h2Out, side, task, [[10, 8]]);
      grade(h2Out, side, "extra/task1", [
        [100, h2Key.get(side.replace(/r\d+$/u, "")) === "pi:cand" ? 100 : 0],
      ]);
    }
    expect(() => readLines(h2Out, "conf-h2", { unblind: true })).toThrow(/cannot --unblind confirmation/u);
    expect(existsSync(join(h2Out, "comparisons", "conf-h2", "unblinded.json"))).toBe(false);
    expect(readLines(h2Out, "conf-h2", { unblind: false }).join("\n")).not.toContain("extra/task1");

    for (const side of h2Sides) {
      for (const task of sixTasks) {
        grade(h2Out, side, task, [[10, h2Key.get(side.replace(/r\d+$/u, "")) === "pi:cand" ? 9 : 4]]);
      }
    }
    const targetSide = h2Sides[0] ?? "";
    const targetTask = sixTasks[0] ?? "p1/task1";
    const record = join(h2Out, "judged", targetSide, `${targetTask.replace("/", "__")}.json`);
    const undelivered = {
      arm: targetSide,
      task: targetTask,
      label: `${targetSide}__${targetTask.replace("/", "__")}`,
      delivered: false,
      points: 0,
      total: 10,
      cut: [],
      peeked: [],
    };
    for (const result of [undelivered, { ...undelivered, terminalOutcome: "retrying" }]) {
      writeFileSync(record, json(result));
      expect(() => readLines(h2Out, "conf-h2", { unblind: true })).toThrow(/cannot --unblind confirmation/u);
      expect(existsSync(join(h2Out, "comparisons", "conf-h2", "unblinded.json"))).toBe(false);
    }
    writeFileSync(record, json({ ...undelivered, terminalOutcome: "no-answer" }));
    const unblinded = readLines(h2Out, "conf-h2", { unblind: true }).join("\n");
    expect(unblinded).toContain("not graded yet: none");
    expect(unblinded).not.toContain("extra/task1");
    expect(existsSync(join(h2Out, "comparisons", "conf-h2", "unblinded.json"))).toBe(true);
  });

  it("refuses concurrent double-sealing of the same professions atomically (H4)", async () => {
    const h4Out = join(root, "hostile-h4");
    const h4Jb = join(root, "hostile-h4-jb");
    const sixTasks = ["p1/task1", "p1/task2", "p2/task1", "p2/task2", "p3/task1", "p3/task2"];
    for (const prof of ["p1", "p2", "p3"]) {
      for (const t of ["task1", "task2"]) {
        mkdirSync(join(h4Jb, "dataset", "main", prof, t), { recursive: true });
        writeFileSync(join(h4Jb, "dataset", "main", prof, t, "RUBRICS.json"), json({ rubrics: [] }));
      }
    }
    const planArgs = (id: string) => [
      capturedExecPath,
      COMPARE,
      "plan",
      "--out",
      h4Out,
      "--id",
      id,
      "--jb",
      h4Jb,
      "--arm",
      "pi:cand",
      "--confirm",
      "--tasks",
      sixTasks.join(","),
      "--min-gain",
      "2",
      "--salt",
      `salt-${id}`,
      "--predict",
      "race",
      "--burned",
      "",
    ];
    const [p1, p2] = [
      capturedSpawn(planArgs("race-a"), { env, stdout: "pipe", stderr: "pipe" }),
      capturedSpawn(planArgs("race-b"), { env, stdout: "pipe", stderr: "pipe" }),
    ];
    const [r1, r2] = await Promise.all([
      p1.exited.then(async (code) => ({ code, stderr: await new Response(p1.stderr).text() })),
      p2.exited.then(async (code) => ({ code, stderr: await new Response(p2.stderr).text() })),
    ]);
    const results = [r1, r2];
    expect(results.filter((r) => r.code === 0)).toHaveLength(1);
    const loser = results.find((r) => r.code !== 0);
    expect(loser?.stderr).toContain("already sealed in a prior confirmation");

    const qOut = join(root, "qual-hardening");
    const qTerms = fixTerms({
      out: qOut,
      id: "q1",
      arms: ["pi:base", "pi:cand"],
      repeats: 2,
      salt: "q-salt",
      prediction: "cand beats base",
      tasks: sixTasks,
      burned: [],
      baseline: "pi:base",
      minGain: 2,
      confirm: true,
    });
    expect(qTerms[0]).toContain("confirmation sealed");
    const rawQTerms = capturedJsonParse(readFileSync(join(qOut, "comparisons", "q1", "terms.json"), "utf8"));
    const qSides =
      isRecord(rawQTerms) && Array.isArray(rawQTerms.sides) ? rawQTerms.sides.filter(isString) : [];
    const writeRec = (side: string, task: string, extra: Record<string, JsonValue> = {}) => {
      mkdirSync(join(qOut, "judged", side), { recursive: true });
      writeFileSync(
        join(qOut, "judged", side, `${task.replace("/", "__")}.json`),
        json({
          arm: side,
          task,
          label: `${side}__${task.replace("/", "__")}`,
          delivered: true,
          peeked: [],
          points: 8,
          total: 10,
          judgeHash: "j".repeat(64),
          ...extra,
        }),
      );
    };
    for (const s of qSides) for (const t of sixTasks) writeRec(s, t);
    const [s0 = "", s1 = ""] = qSides;
    const t0 = sixTasks[0] ?? "p1/task1";
    writeRec(s0, t0, { delivered: false, terminalOutcome: "no-answer", points: 5 });
    expect(() => readLines(qOut, "q1", { unblind: true })).toThrow(/cannot --unblind confirmation/u);
    writeRec(s0, t0, { judgeHash: "k".repeat(64) });
    expect(() => readLines(qOut, "q1", { unblind: true })).toThrow(/mismatched judge instruments/u);
    writeRec(s0, t0, { total: 20 });
    expect(() => readLines(qOut, "q1", { unblind: true })).toThrow();
    expect(existsSync(join(qOut, "comparisons", "q1", "unblinded.json"))).toBe(false);
    writeRec(s1, t0, { total: 10 });
    writeRec(s0, t0, { total: 10 });
    expect(readLines(qOut, "q1", { unblind: true }).join("\n")).toContain("pi:cand");
    expect(existsSync(join(qOut, "comparisons", "q1", "unblinded.json"))).toBe(true);
  });
});
