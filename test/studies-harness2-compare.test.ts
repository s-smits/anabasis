import { afterAll, describe, expect, it } from "bun:test";
import { chmodSync } from "node:fs";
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
import {
  assertSealedProfessionsAllowed,
  isBlindedTreeDir,
  reserveSweepProfessions,
} from "../studies/harness2/confirm-seal.ts";
import { canonicalBenchmarkTasks, MAX_CHARS_PER_FILE } from "../studies/harness2/jobbench.ts";
import { armOf } from "../studies/harness2/levels.ts";
import { assertArmCondition, judgeHashOf } from "../studies/harness2/score-guard.ts";
import { sha256OfFile, treeContent } from "../src/meta/digest.ts";
import { hashJsonValue } from "../src/meta/stable-json.ts";
import {
  BARE_HARNESS_DIGEST,
  incompleteBlindConfirmSides,
  qualifiedPairsInStore,
  registeredBlindConfirmSides,
} from "../tools/runs/bench-store.ts";
import { writeBare } from "../src/harness/starter.ts";
import { harnessExportDigest } from "../studies/shared/bundle.ts";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "../src/meta/json-runtime.ts";
import { isRecord, isString, type JsonValue } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { capturedExecPath, runtimeProcess } from "../src/meta/process.ts";
import { errorMessage } from "../src/meta/runtime-values.ts";
import { decodeOutput, runSync } from "../src/meta/subprocess.ts";

const SECRET = "a rubric sentence no ledger may hold";
const ALL = ["a/task1", "a/task2", "b/task1", "b/task2", "c/task1", "d/task1", "d/task2"];
const root = mkdtempSync(join(tmpdir(), "ana-study-compare-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const json = (value: JsonValue): string => capturedJsonStringify(value) ?? "";

function grade(out: string, side: string, task: string, rubrics: readonly (readonly [number, number])[]) {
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
          criteria_passed: score > 0 ? 1 : 0,
          criteria_count: score > 0 && score < weight ? 2 : 1,
          overall_reasoning: SECRET,
        },
      })),
    }),
  );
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

const registeredSides = (out: string, id: string): { sides: string[]; key: Map<string, string> } => {
  const savedTerms = capturedJsonParse(readFileSync(join(out, "comparisons", id, "terms.json"), "utf8"));
  const savedKey = capturedJsonParse(readFileSync(join(out, "comparisons", id, "key.json"), "utf8"));
  const sides =
    isRecord(savedTerms) && Array.isArray(savedTerms.sides) ? savedTerms.sides.filter(isString) : [];
  const key = new Map(
    Object.entries(isRecord(savedKey) ? savedKey : {}).flatMap(([tag, arm]) =>
      isString(arm) ? [[tag, arm] as const] : [],
    ),
  );
  return { sides, key };
};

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
    const { sides, key } = sidesOf(["starter"], 2, "s4lt");
    expect(sides).toHaveLength(2);
    expect(key.size).toBe(1);
    expect(() => sidesOf(["starter", "starter"], 1, "s4lt")).toThrow("named twice");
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
    const { sides, key } = registeredSides(out, "c1");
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
    const told = fixTerms(terms(out, "c2", { salt: "s4lt-priced-2" })).join("\n");
    expect(told).toContain("8 rollouts");
    expect(told).toContain("about 80 dollars at 10.00 a rollout, the mean of 1 records");
  });

  it("enforces confirmation power floor, baseline, minGain, and sealed professions", () => {
    const out = join(root, "confirm");
    const fourTasks = ["p1/task1", "p1/task2", "p2/task1", "p2/task2"];
    const sixTasks = [...fourTasks, "p3/task1", "p3/task2"];
    const arms = ["pi:tree:/tmp/cand", "pi:base"];
    const base = {
      arms,
      baseline: "pi:base",
      minGain: 5,
      repeats: 2,
      confirm: true,
      burned: [] as const,
      armDigests: { "pi:tree:/tmp/cand": "a".repeat(64) },
    };
    expect(() => fixTerms(terms(out, "short-4", { ...base, tasks: fourTasks, repeats: 4 }))).toThrow(
      /needs at least 6 paired tasks.*got 4/u,
    );
    expect(() => fixTerms(terms(out, "no-aa", { ...base, tasks: sixTasks, repeats: 1 }))).toThrow(
      /--repeats 2/u,
    );
    expect(() => fixTerms(terms(out, "zero-gain", { ...base, tasks: sixTasks, minGain: 0 }))).toThrow(
      /--min-gain above 0/u,
    );
    expect(() =>
      fixTerms(terms(out, "unpinned", { ...base, arms: ["pi:cand", "pi:base"], tasks: sixTasks })),
    ).toThrow(/explicit pinned harness digest/u);
    expect(existsSync(join(out, "sealed-professions.json"))).toBe(false);

    const pilot = fixTerms(terms(out, "pilot-4", { arms, tasks: fourTasks, burned: [] }));
    expect(pilot.join("\n")).toContain("power: 4 held-out tasks can be scored");
    expect(pilot.join("\n")).toContain("cannot reach significance");

    const freshSix = ["p3/task1", "p3/task2", "p4/task1", "p4/task2", "p5/task1", "p5/task2"];
    const pilotSides = new Set(registeredSides(out, "pilot-4").sides);
    expect(() =>
      fixTerms(terms(out, "conf-reuses-pilot", { ...base, salt: "conf-pilot-reuse", tasks: sixTasks })),
    ).toThrow(/already sealed in a prior confirmation or comparison: p1, p2/u);

    const ok = fixTerms(terms(out, "conf-1", { ...base, tasks: freshSix }));
    const confSides = registeredSides(out, "conf-1").sides;
    expect(confSides.some((side) => pilotSides.has(side))).toBe(false);
    expect(ok[0]).toContain("minGain 5 pts/task, confirmation sealed");
    expect(ok.join("\n")).toContain("power: 6 held-out tasks can be scored");
    expect(capturedJsonParse(readFileSync(join(out, "sealed-professions.json"), "utf8"))).toStrictEqual([
      "p3",
      "p4",
      "p5",
    ]);
    expect(() =>
      fixTerms(
        terms(out, "ord-reuses-confirm", {
          arms,
          salt: "ord-confirm-reuse",
          tasks: ["p3/task1", "p3/task2"],
          burned: [],
        }),
      ),
    ).toThrow(/already sealed by a confirmation comparison: p3/u);

    expect(() =>
      fixTerms(terms(out, "conf-reuse", { ...base, salt: "conf-s4lt-2", tasks: freshSix })),
    ).toThrow(/already sealed in a prior confirmation or comparison: p3, p4, p5/u);
  });
});

describe("the order", () => {
  const { sides } = sidesOf(["campaign-built", "starter"], 2, "s4lt");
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
  const { sides, key: readKey } = registeredSides(out, "c1");
  const builtSides = sides.filter((s) => readKey.get(s.replace(/r\d+$/u, "")) === "campaign-built");
  const starterSides = sides.filter((s) => readKey.get(s.replace(/r\d+$/u, "")) === "starter");
  const [builtOne = "", builtTwo = ""] = builtSides;
  const [starterOne = "", starterTwo = ""] = starterSides;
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

  it("checks signed mean delta against minGain when unblinded against baseline", async () => {
    const gainOut = join(root, "signed-gain");
    const candArm = `pi:cand@${"a".repeat(64)}`;
    const tasks = ["p1/task1", "p1/task2", "p2/task1", "p2/task2", "p3/task1", "p3/task2"];
    fixTerms(
      terms(gainOut, "loss", {
        arms: [candArm, "pi:base"],
        baseline: "pi:base",
        minGain: 5,
        repeats: 2,
        confirm: true,
        tasks,
        burned: [],
      }),
    );
    const { sides: gainSides, key: gainKey } = registeredSides(gainOut, "loss");
    for (const side of gainSides) {
      const arm = gainKey.get(side.replace(/r\d+$/u, ""));
      const score = arm === "pi:base" ? 10 : 2;
      for (const task of tasks) grade(gainOut, side, task, [[10, score]]);
    }
    expect(() => readLines(gainOut, "loss", { unblind: true })).toThrow(/cannot --unblind/u);
    const unfinalized = readLines(gainOut, "loss", { unblind: false }).join("\n");
    expect(unfinalized).toContain(`not graded yet: ${gainSides[0] ?? ""} p1/task1`);
    expect(unfinalized).toContain("primary: withheld until all registered confirmation rollouts are graded");
    expect(unfinalized).not.toContain("A/A ");

    mkdirSync(join(gainOut, "judged-meta"), { recursive: true });
    const rubricMap = Object.fromEntries(tasks.map((task) => [task, "c".repeat(64)]));
    const inputMap = Object.fromEntries(tasks.map((task) => [task, "d".repeat(64)]));
    for (const side of gainSides) {
      const arm = gainKey.get(side.replace(/r\d+$/u, ""));
      const score = arm === "pi:base" ? 10 : 2;
      const harnessDigest = arm === "pi:base" ? BARE_HARNESS_DIGEST : "a".repeat(64);
      writeFileSync(
        join(gainOut, "judged-meta", `${side}.condition.json`),
        json({
          arm: side,
          harness: harnessDigest,
          condition: "pi-durable",
          cap: MAX_CHARS_PER_FILE,
          peer: gainSides.filter((other) => other !== side).join(","),
          rubrics: rubricMap,
          inputs: inputMap,
        }),
      );
      mkdirSync(join(gainOut, "judged", side), { recursive: true });
      for (const task of tasks) {
        const [group, name] = task.split("/");
        const outDir = join(
          gainOut,
          "dataset",
          String(group),
          String(name),
          "model_output",
          `${side}__${group}__${name}`,
        );
        mkdirSync(outDir, { recursive: true });
        writeFileSync(join(outDir, "report.md"), `deliverable for ${side} ${task}\n`);
        const evalDir = join(
          gainOut,
          "dataset",
          String(group),
          String(name),
          "eval_result",
          `eval_${side}__${group}__${name}`,
        );
        const detailsDigest = sha256OfFile(join(evalDir, "x_judge.json"));
        writeFileSync(
          join(evalDir, "judge-meta.json"),
          json({
            outputDigest: hashJsonValue(treeContent(outDir)),
            detailsDigest,
            rubricHash: "c".repeat(64),
            effort: "medium",
            cap: MAX_CHARS_PER_FILE,
            peeked: [],
            cut: [],
          }),
        );
        writeFileSync(
          join(gainOut, "judged", side, `${group}__${name}.json`),
          json({
            arm: side,
            task,
            label: `${side}__${group}__${name}`,
            harness: harnessDigest,
            runtime: "pi-durable",
            rubricHash: "c".repeat(64),
            peeked: [],
            cut: [],
            delivered: true,
            points: score,
            total: 10,
          }),
        );
      }
    }
    const blind = readLines(gainOut, "loss", { unblind: false }).join("\n");
    expect(blind).toContain("|mean delta| >= minGain 5; direction needs --unblind");
    const open = readLines(gainOut, "loss", { unblind: true }).join("\n");
    expect(open).toContain(`mean delta (${candArm} - pi:base) -8.00 pts/task (below minGain 5)`);

    const tamperedSide = gainSides[0] ?? "";
    const tamperedOrigScore = gainKey.get(tamperedSide.replace(/r\d+$/u, "")) === "pi:base" ? 10 : 2;
    grade(gainOut, tamperedSide, "p1/task1", [[10, 9]]);
    expect(() => readLines(gainOut, "loss", { unblind: true })).toThrow(/disagrees with raw judge details/u);
    grade(gainOut, tamperedSide, "p1/task1", [[10, tamperedOrigScore]]);

    const keyFile = join(gainOut, "comparisons", "loss", "key.json");
    const origKey = readFileSync(keyFile, "utf8");
    const entries = [...gainKey.entries()];
    writeFileSync(
      keyFile,
      json({
        [entries[0]?.[0] ?? ""]: entries[1]?.[1] ?? "",
        [entries[1]?.[0] ?? ""]: entries[0]?.[1] ?? "",
      }),
    );
    expect(() => readLines(gainOut, "loss", { unblind: true })).toThrow(
      /disagrees with committed terms\.keyHash/u,
    );
    writeFileSync(keyFile, origKey);

    const termsFile = join(gainOut, "comparisons", "loss", "terms.json");
    const termsHashFile = join(gainOut, "comparisons", "loss", "terms.sha256");
    const origTerms = readFileSync(termsFile, "utf8");
    const origTermsHash = readFileSync(termsHashFile, "utf8");
    rmSync(termsHashFile, { force: true });
    expect(() => readLines(gainOut, "loss", { unblind: true })).toThrow(/missing terms commitment digest/u);
    writeFileSync(termsHashFile, origTermsHash);
    writeFileSync(termsFile, origTerms.replace("the built arm reads no step", "tampered prediction"));
    expect(() => readLines(gainOut, "loss", { unblind: true })).toThrow(
      /terms\.json.*terms\.sha256|modified after/u,
    );
    writeFileSync(termsFile, origTerms.replace('"confirm": true', '"confirm": "true"'));
    writeFileSync(termsHashFile, `${sha256OfFile(termsFile)}\n`);
    expect(() => readLines(gainOut, "loss", { unblind: true })).toThrow(/confirm must be a boolean/u);
    writeFileSync(termsFile, origTerms);
    writeFileSync(termsHashFile, origTermsHash);

    const p1Out = join(
      gainOut,
      "dataset",
      "p1",
      "task1",
      "model_output",
      `${tamperedSide}__p1__task1`,
      "report.md",
    );
    const origDeliverable = readFileSync(p1Out, "utf8");
    writeFileSync(p1Out, "mutated deliverable after judging\n");
    expect(() => readLines(gainOut, "loss", { unblind: true })).toThrow(/deliverable, or rubric binding/u);
    writeFileSync(p1Out, origDeliverable);

    const failSealOut = join(root, "fail-seal-out");
    mkdirSync(join(failSealOut, "comparisons"), { recursive: true });
    chmodSync(join(failSealOut, "comparisons"), 0o555);
    try {
      expect(() =>
        fixTerms(
          terms(failSealOut, "blocked", {
            arms: [candArm, "pi:base"],
            baseline: "pi:base",
            minGain: 2,
            repeats: 2,
            confirm: true,
            tasks,
            burned: [],
          }),
        ),
      ).toThrow();
      expect(existsSync(join(failSealOut, "sealed-professions.json"))).toBe(false);
    } finally {
      chmodSync(join(failSealOut, "comparisons"), 0o755);
    }

    const raceOut = join(root, "confirm-race");
    const compareMod = new URL("../studies/harness2/compare.ts", import.meta.url).pathname;
    const spawnPlan = (id: string) =>
      Bun.spawn(
        [
          capturedExecPath,
          "-e",
          `import { fixTerms } from ${JSON.stringify(compareMod)}; fixTerms(${JSON.stringify(
            terms(raceOut, id, {
              arms: [candArm, "pi:base"],
              baseline: "pi:base",
              minGain: 2,
              repeats: 2,
              confirm: true,
              salt: "same-race-salt",
              tasks,
              burned: [],
            }),
          )});`,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
    const [p1, p2] = [spawnPlan("race-a"), spawnPlan("race-b")];
    const [c1, c2] = await Promise.all([p1.exited, p2.exited]);
    expect([c1, c2].filter((code) => code === 0)).toHaveLength(1);
    expect([c1, c2].filter((code) => code !== 0)).toHaveLength(1);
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
      sourceRubricHash: sha256OfFile(join(jb, "dataset", "main", task, "RUBRICS.json")),
      sourceDefHashes: {
        "0": hashJsonValue({ rubric: "zero" }),
        "2": hashJsonValue({ rubric: "two" }),
      },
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

  it("refuses to overwrite an existing rejudged rubric selection with different indexes", () => {
    expect(() => prepareAgain({ out, jb, label: "built", time: 1, task, indexes: [0, 1] })).toThrow(
      /already holds a different rubric selection/u,
    );
    expect(() => prepareAgain({ out, jb, label: "built", time: 1, task, indexes: [0, 2] })).not.toThrow();
    writeFileSync(join(deliverable, "report.md"), "updated report");
    expect(() => prepareAgain({ out, jb, label: "built", time: 1, task, indexes: [0, 2] })).toThrow(
      /rejudge deliverable disagrees with current source/u,
    );
    writeFileSync(join(deliverable, "report.md"), "the report");
    mkdirSync(join(out, "judged", "built-j9"), { recursive: true });
    writeFileSync(join(out, "judged", "built-j9", "g__task1.json"), "{}\n");
    expect(() => prepareAgain({ out, jb, label: "built", time: 9, task, indexes: [0, 1] })).toThrow(
      /rubric index is missing for already-judged arm/u,
    );
  });

  it("maps a judge's own numbering back, and reads what moved and what the gap read each time", () => {
    const mapOut = join(root, "again-map");
    mkdirSync(join(mapOut, "dataset", task, "model_output", "built__g__task1"), { recursive: true });
    writeFileSync(
      join(mapOut, "dataset", task, "model_output", "built__g__task1", "report.md"),
      "the report",
    );
    mkdirSync(join(mapOut, "dataset", task, "model_output", "bare__g__task1"), { recursive: true });
    writeFileSync(
      join(mapOut, "dataset", task, "model_output", "bare__g__task1", "report.md"),
      "bare report",
    );
    grade(mapOut, "built", task, [
      [10, 10],
      [6, 0],
      [4, 4],
    ]);
    grade(mapOut, "bare", task, [
      [10, 0],
      [6, 6],
      [4, 4],
    ]);
    const place = (label: string) => prepareAgain({ out: mapOut, jb, label, time: 1, task, indexes: [0, 1] });
    const builtIdx = place("built");
    const bareIdx = place("bare");
    grade(mapOut, "built-j1", task, [
      [10, 10],
      [6, 6],
    ]);
    grade(mapOut, "bare-j1", task, [
      [10, 0],
      [6, 6],
    ]);
    expect(() => agreeLines(mapOut, ["built", "bare"], 1)).toThrow(/agree requires committed/u);
    const rubricsJson = capturedJsonParse(
      readFileSync(join(jb, "dataset", "main", task, "RUBRICS.json"), "utf8"),
    );
    const rubricRows = Array.isArray(rubricsJson)
      ? rubricsJson
      : isRecord(rubricsJson) && Array.isArray(rubricsJson.rubrics)
        ? rubricsJson.rubrics
        : [];
    const origDefHashes = rubricRows.map((r) => hashJsonValue(r));
    const commit = (
      side: string,
      rubrics: readonly (readonly [number, number])[],
      rubricHash: string,
      withDefHashes = false,
    ) => {
      const [group, name] = task.split("/");
      const outDir = join(
        mapOut,
        "dataset",
        String(group),
        String(name),
        "model_output",
        `${side}__g__task1`,
      );
      const evalDir = join(
        mapOut,
        "dataset",
        String(group),
        String(name),
        "eval_result",
        `eval_${side}__g__task1`,
      );
      const points = rubrics.reduce((sum, [, s]) => sum + s, 0);
      const total = rubrics.reduce((sum, [w]) => sum + w, 0);
      mkdirSync(join(mapOut, "judged-meta"), { recursive: true });
      mkdirSync(join(mapOut, "judged", side), { recursive: true });
      writeFileSync(
        join(mapOut, "judged-meta", `${side}.condition.json`),
        json({
          arm: side,
          harness: side,
          condition: "claude-code",
          cap: MAX_CHARS_PER_FILE,
          rubrics: { [task]: rubricHash },
        }),
      );
      writeFileSync(
        join(evalDir, "judge-meta.json"),
        json({
          outputDigest: hashJsonValue(treeContent(outDir)),
          detailsDigest: sha256OfFile(join(evalDir, "x_judge.json")),
          rubricHash,
          ...(withDefHashes ? { rubricDefHashes: origDefHashes } : {}),
          effort: "medium",
          cap: MAX_CHARS_PER_FILE,
          peeked: [],
          cut: [],
        }),
      );
      writeFileSync(
        join(mapOut, "judged", side, "g__task1.json"),
        json({
          arm: side,
          task,
          label: `${side}__g__task1`,
          harness: side,
          rubricHash,
          peeked: [],
          cut: [],
          delivered: true,
          points,
          total,
        }),
      );
    };
    const origRubric = sha256OfFile(join(jb, "dataset", "main", task, "RUBRICS.json"));
    commit(
      "built",
      [
        [10, 10],
        [6, 0],
        [4, 4],
      ],
      origRubric,
      false,
    );
    commit(
      "bare",
      [
        [10, 0],
        [6, 6],
        [4, 4],
      ],
      origRubric,
      false,
    );
    commit(
      "built-j1",
      [
        [10, 10],
        [6, 6],
      ],
      sha256OfFile(builtIdx),
    );
    commit(
      "bare-j1",
      [
        [10, 0],
        [6, 6],
      ],
      sha256OfFile(bareIdx),
    );
    expect(() => agreeLines(mapOut, ["built", "bare"], 1)).toThrow(
      /without original judge-meta rubricDefHashes or --jb/u,
    );
    expect(agreeLines(mapOut, ["built", "bare"], 1, undefined, jb)[0]).toBe(
      "judged 2 times: 2 rubrics, 1 moved on at least one side, 1 split in every judging",
    );
    commit(
      "built",
      [
        [10, 10],
        [6, 0],
        [4, 4],
      ],
      origRubric,
      true,
    );
    commit(
      "bare",
      [
        [10, 0],
        [6, 6],
        [4, 4],
      ],
      origRubric,
      true,
    );
    const told = agreeLines(mapOut, ["built", "bare"], 1);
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

  it("enforces heldout paired-task floor, confirm delivery, multi-lock inputs, rejudge content hash, and deriveTree symlink guards", () => {
    const r10 = join(root, "r10-compare");
    const tasks = ["q1/task1", "q1/task2", "q2/task1", "q2/task2", "q3/task1", "q3/task2"];
    expect(() =>
      fixTerms(
        terms(r10, "mixed-rt", {
          arms: ["heldout", "pi:base"],
          baseline: "pi:base",
          minGain: 5,
          repeats: 2,
          confirm: true,
          salt: "hs-salt",
          tasks,
          burned: [],
        }),
      ),
    ).toThrow(/cannot mix native pi: arms with non-native arms/u);
    expect(() =>
      fixTerms(
        terms(r10, "heldout-unpinned", {
          arms: ["heldout", "base"],
          baseline: "base",
          minGain: 5,
          repeats: 2,
          confirm: true,
          salt: "hs-salt2",
          tasks,
          burned: [],
        }),
      ),
    ).toThrow(/explicit pinned harness digest/u);

    const candArm = `pi:cand@${"b".repeat(64)}`;
    fixTerms(
      terms(r10, "c-lock", {
        arms: [candArm, "pi:base"],
        baseline: "pi:base",
        minGain: 5,
        repeats: 2,
        confirm: true,
        salt: "cl-salt",
        tasks,
        burned: [],
      }),
    );
    const { sides, key } = registeredSides(r10, "c-lock");
    const rubrics = Object.fromEntries(tasks.map((t) => [t, "c".repeat(64)]));
    const inputsA = Object.fromEntries(tasks.map((t) => [t, "1".repeat(64)]));
    const inputsB = Object.fromEntries(tasks.map((t) => [t, "2".repeat(64)]));
    mkdirSync(join(r10, "judged-meta"), { recursive: true });
    for (const [idx, side] of sides.entries()) {
      const arm = key.get(side.replace(/r\d+$/u, ""));
      const h = arm === "pi:base" ? BARE_HARNESS_DIGEST : "b".repeat(64);
      writeFileSync(
        join(r10, "judged-meta", `${side}.condition.json`),
        json({
          arm: side,
          harness: h,
          condition: "pi-durable",
          cap: MAX_CHARS_PER_FILE,
          peer: sides.filter((other) => other !== side).join(","),
          rubrics,
          ...(idx === 0 ? {} : { inputs: idx === 1 ? inputsA : inputsB }),
        }),
      );
      mkdirSync(join(r10, "judged", side), { recursive: true });
      for (const task of tasks) {
        const [g, n] = task.split("/");
        grade(r10, side, task, [[10, arm === "pi:base" ? 4 : 10]]);
        const outDir = join(r10, "dataset", String(g), String(n), "model_output", `${side}__${g}__${n}`);
        mkdirSync(outDir, { recursive: true });
        writeFileSync(join(outDir, "out.md"), "ok\n");
        const evalDir = join(r10, "dataset", String(g), String(n), "eval_result", `eval_${side}__${g}__${n}`);
        writeFileSync(
          join(evalDir, "judge-meta.json"),
          json({
            outputDigest: hashJsonValue(treeContent(outDir)),
            detailsDigest: sha256OfFile(join(evalDir, "x_judge.json")),
            rubricHash: "c".repeat(64),
            effort: "medium",
            cap: MAX_CHARS_PER_FILE,
            peeked: [],
            cut: [],
          }),
        );
        writeFileSync(
          join(r10, "judged", side, `${g}__${n}.json`),
          json({
            arm: side,
            task,
            label: `${side}__${g}__${n}`,
            harness: h,
            runtime: "pi-durable",
            rubricHash: "c".repeat(64),
            peeked: [],
            cut: [],
            delivered: true,
            points: arm === "pi:base" ? 4 : 10,
            total: 10,
          }),
        );
      }
    }
    expect(() => readLines(r10, "c-lock", { unblind: true })).toThrow(/missing task input hash/u);
    for (const side of sides) {
      const lockPath = join(r10, "judged-meta", `${side}.condition.json`);
      const lock = capturedJsonParse(readFileSync(lockPath, "utf8"));
      if (isRecord(lock)) writeFileSync(lockPath, json({ ...lock, inputs: inputsA }));
    }
    expect(readLines(r10, "c-lock", { unblind: true }).join("\n")).toContain("mean delta");
    const firstSide = sides[0] ?? "";
    const firstJudged = join(r10, "judged", firstSide, "q1__task1.json");
    const savedFirst = readFileSync(firstJudged, "utf8");
    writeFileSync(firstJudged, savedFirst.replace('"delivered":true', '"delivered":false'));
    expect(() => readLines(r10, "c-lock", { unblind: true })).toThrow(/undelivered/u);
    writeFileSync(firstJudged, savedFirst);

    const agOut = join(r10, "agree-tamper");
    const jbDir = join(r10, "jb");
    const t0 = "g/task1";
    mkdirSync(join(jbDir, "dataset", "main", t0), { recursive: true });
    const origRubricFile = join(jbDir, "dataset", "main", t0, "RUBRICS.json");
    writeFileSync(
      origRubricFile,
      json({
        rubrics: [
          { rubric: "orig-a", weight: 5 },
          { rubric: "orig-b", weight: 5 },
        ],
      }),
    );
    for (const s of ["s1", "s2"]) {
      const outDir = join(agOut, "dataset", t0, "model_output", `${s}__g__task1`);
      mkdirSync(outDir, { recursive: true });
      writeFileSync(join(outDir, "r.md"), s);
      grade(agOut, s, t0, [
        [5, 5],
        [5, 0],
      ]);
      const idxFile = prepareAgain({ out: agOut, jb: jbDir, label: s, time: 1, task: t0, indexes: [0] });
      if (s === "s2") {
        writeFileSync(
          idxFile,
          json({
            rubrics: [{ rubric: "swapped-a", weight: 5 }],
            indexes: [0],
            sourceRubricHash: sha256OfFile(origRubricFile),
          }),
        );
      }
      grade(agOut, `${s}-j1`, t0, [[5, 5]]);
      for (const [armName, rubHash, pts, tot] of [
        [s, sha256OfFile(origRubricFile), 5, 10],
        [`${s}-j1`, sha256OfFile(idxFile), 5, 5],
      ] as const) {
        const evalDir = join(agOut, "dataset", t0, "eval_result", `eval_${armName}__g__task1`);
        const dDir = join(agOut, "dataset", t0, "model_output", `${armName}__g__task1`);
        mkdirSync(join(agOut, "judged-meta"), { recursive: true });
        mkdirSync(join(agOut, "judged", armName), { recursive: true });
        writeFileSync(
          join(agOut, "judged-meta", `${armName}.condition.json`),
          json({
            arm: armName,
            harness: armName,
            condition: "claude-code",
            cap: MAX_CHARS_PER_FILE,
            rubrics: { [t0]: rubHash },
          }),
        );
        writeFileSync(
          join(evalDir, "judge-meta.json"),
          json({
            outputDigest: hashJsonValue(treeContent(dDir)),
            detailsDigest: sha256OfFile(join(evalDir, "x_judge.json")),
            rubricHash: rubHash,
            effort: "medium",
            cap: MAX_CHARS_PER_FILE,
            peeked: [],
            cut: [],
          }),
        );
        writeFileSync(
          join(agOut, "judged", armName, "g__task1.json"),
          json({
            arm: armName,
            task: t0,
            label: `${armName}__g__task1`,
            harness: armName,
            rubricHash: rubHash,
            peeked: [],
            cut: [],
            delivered: true,
            points: pts,
            total: tot,
          }),
        );
      }
    }
    expect(() => agreeLines(agOut, ["s1", "s2"], 1, undefined, jbDir)).toThrow(/disagrees/u);

    const symTarget = join(r10, "outside-agent");
    mkdirSync(symTarget, { recursive: true });
    writeFileSync(join(symTarget, "BUILT_AGENTS.md"), "outside\n");
    const evilFrom = join(r10, "evil-tree");
    mkdirSync(join(evilFrom, "harness"), { recursive: true });
    symlinkSync(symTarget, join(evilFrom, "harness", "agent"));
    expect(() => deriveTree(evilFrom, guide, join(r10, "evil-into"))).toThrow(
      /escapes derived tree|symlink/u,
    );
    expect(readFileSync(join(symTarget, "BUILT_AGENTS.md"), "utf8")).toBe("outside\n");
    const symFrom = join(r10, "sym-from");
    symlinkSync(from, symFrom);
    expect(() => deriveTree(symFrom, guide, join(r10, "sym-into"))).toThrow(/symlink/u);
  });
});

describe("a comparison run through the scorer, on stand-ins", () => {
  const COMPARE = new URL("../studies/harness2/compare.ts", import.meta.url).pathname;
  const place = join(root, "whole");
  const [jb, out, bin] = [join(place, "jb"), join(place, "out"), join(place, "bin")];
  const TASKS = ["alpha/task1", "beta/task1"];
  const seen = join(place, "seen.jsonl");
  for (const task of TASKS) {
    mkdirSync(join(jb, "dataset", "main", task, "task_folder"), { recursive: true });
    writeFileSync(join(jb, "dataset", "main", task, "task_folder", "TASK_INSTRUCTIONS.txt"), "Report.");
    writeFileSync(
      join(jb, "dataset", "main", task, "RUBRICS.json"),
      json({
        rubrics: [
          { rubric: SECRET, weight: 3 },
          { rubric: SECRET, weight: 2 },
        ],
      }),
    );
  }
  mkdirSync(join(jb, "eval"), { recursive: true });
  mkdirSync(join(jb, ".venv", "bin"), { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(place, "tmp"), { recursive: true });
  writeFileSync(join(jb, "eval", "judge.py"), "# stand-in: the venv's python is judge.mjs\n");
  writeFileSync(
    join(place, "judge.mjs"),
    `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const flag = (name) => args[args.indexOf(name) + 1];
// The scorer's question before its first rollout, python -m pip --version: this interpreter has one.
if (args[0] === "-m") process.exit(0);
// A judge's launch is python -c <driver> <judge.py> <cap> <judge.py's flags>, a wider cut's cap above
// the default; judgeExtract's has no cap.
const judging = args[0] === "-c" && /^\\d+$/.test(args[3] ?? "");
const capped = judging && Number(args[3]) > ${String(MAX_CHARS_PER_FILE)};
if (args[0] === "-c" && !judging) process.exit(1);
if (capped) appendFileSync(${JSON.stringify(join(place, "capped.jsonl"))}, JSON.stringify(args) + "\\n");
appendFileSync(${JSON.stringify(seen)}, JSON.stringify({ judge: flag("--evaluated-model") }) + "\\n");
const handed = JSON.parse(readFileSync(flag("--rubrics-file"), "utf8")).rubrics;
const rubrics = handed.map((rubric, index) => ({ index, weight: rubric.weight, result: { passed: true, score: rubric.weight, criteria_passed: 1, criteria_count: 1, overall_reasoning: "stand-in" } }));
const sum = rubrics.reduce((all, rubric) => all + rubric.result.score, 0);
writeFileSync(flag("--details-file"), JSON.stringify({ total_score: sum, max_score: sum, passed_count: rubrics.length, total_count: rubrics.length, rubrics }));
`,
  );
  writeFileSync(
    join(jb, ".venv", "bin", "python"),
    `#!/bin/sh\nexec '${capturedExecPath}' '${join(place, "judge.mjs")}' "$@"\n`,
  );
  writeFileSync(
    join(place, "claude.mjs"),
    `import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const ws = args[args.indexOf("--add-dir") + 1];
appendFileSync(${JSON.stringify(seen)}, JSON.stringify({ solve: ws }) + "\\n");
writeFileSync(join(ws, "output", "report.md"), "# Stand-in report\\n");
for (const event of [{ type: "system", subtype: "init", cwd: process.cwd(), model: "stand-in" }, { type: "assistant", message: { content: [{ type: "text", text: "done" }] } }, { type: "result", subtype: "success", num_turns: 1, total_cost_usd: 0.5 }]) console.log(JSON.stringify(event));
`,
  );
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh\nexec '${capturedExecPath}' '${join(place, "claude.mjs")}' "$@"\n`,
  );
  chmodSync(join(bin, "claude"), 0o755);
  chmodSync(join(jb, ".venv", "bin", "python"), 0o755);
  const tree = join(place, "tree");
  mkdirSync(tree, { recursive: true });
  writeFileSync(join(tree, "CLAUDE.md"), "# A guide\n");
  const env = {
    ...runtimeProcess.env,
    PATH: `${bin}:/usr/local/bin:/usr/bin:/bin`,
    HOME: join(place, "home"),
    TMPDIR: join(place, "tmp"),
  };
  const compare = (...args: string[]) =>
    runSync([capturedExecPath, COMPARE, ...args], { env, timeout: 120_000 });
  const common = ["--out", out, "--id", "c1", "--jb", jb, "--api-base", "http://127.0.0.1:9/v1"];
  const planned = compare(
    "plan",
    "--out",
    out,
    "--id",
    "c1",
    "--jb",
    jb,
    "--arm",
    `tree:${tree}`,
    "--repeats",
    "2",
    "--salt",
    "s4lt",
    "--predict",
    "the two sides tie",
    "--tasks",
    TASKS.join(","),
    "--burned",
    "",
  );
  const refused = compare("run", ...common);
  const before = existsSync(seen);
  const ran = compare("run", ...common, "--yes");
  const rows = readFileSync(seen, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => capturedJsonParse(line));
  const told = compare("read", "--out", out, "--id", "c1");

  it("starts nothing without --yes", () => {
    expect(planned.exitCode).toBe(0);
    expect(refused.exitCode).not.toBe(0);
    expect(decodeOutput(refused.stderr)).toContain("--yes");
    expect(before).toBe(false);
  });

  it("solves every side of every task once, every rollout before any judgement", () => {
    expect(ran.exitCode).toBe(0);
    const kinds = rows.map((row) => (isRecord(row) && "solve" in row ? "solve" : "judge"));
    expect(kinds.join(" ")).toBe("solve solve solve solve judge judge judge judge");
  });

  it("reads the two sides of one arm as an A/A with nothing short", () => {
    const text = decodeOutput(told.stdout);
    expect(text).toContain("not graded yet: none");
    expect(text).toContain("A/A ");
    expect(text).toContain("tied on 2");
    expect(text).not.toContain(SECRET);
  });

  it("judges a deliverable again without a further rollout", () => {
    const { sides } = registeredSides(out, "c1");
    const [one = "", other = ""] = sides;
    const shared = [
      "--out",
      out,
      "--jb",
      jb,
      "--api-base",
      "http://127.0.0.1:9/v1",
      "--of",
      one,
      "--of",
      other,
    ];
    const judged = compare(
      "rejudge",
      ...shared,
      "--times",
      "1",
      "--tasks",
      TASKS.join(","),
      "--salt",
      "s4lt",
      "--yes",
    );
    expect(judged.exitCode).toBe(0);
    const after = readFileSync(seen, "utf8");
    expect(after.match(/"solve"/gu)).toHaveLength(4);
    expect(after.match(/"judge"/gu)).toHaveLength(8);
    const agreed = compare("agree", "--out", out, "--of", one, "--of", other, "--times", "1");
    expect(decodeOutput(agreed.stdout)).toContain("judged 2 times: 4 rubrics, 0 moved");
    expect(() =>
      fixTerms({
        out,
        id: "dup-tasks",
        arms: ["a", "b"],
        repeats: 1,
        salt: "s",
        prediction: "p",
        tasks: ["alpha/task1", "alpha/task1"],
        burned: [],
      }),
    ).toThrow(/duplicate tasks/u);
    const c1Sides = new Set(sides);
    fixTerms({
      out,
      id: "subset-c1-distinct-nonce",
      arms: [`tree:${tree}`],
      repeats: 2,
      salt: "s4lt",
      prediction: "distinct private nonce",
      tasks: ["alpha/task1"],
      burned: [],
    });
    const nextSides = registeredSides(out, "subset-c1-distinct-nonce").sides;
    expect(nextSides.some((side) => c1Sides.has(side))).toBe(false);
    const subsetOut = join(root, "subset-only");
    fixTerms({
      out: subsetOut,
      id: "subset-c1",
      arms: [`tree:${tree}`],
      repeats: 2,
      salt: "s4lt-sub",
      prediction: "only task1 registered",
      tasks: ["alpha/task1"],
      burned: [],
    });
    const { sides: subSides } = registeredSides(subsetOut, "subset-c1");
    for (const s of subSides) {
      grade(subsetOut, s, "alpha/task1", [[10, 5]]);
      grade(subsetOut, s, "alpha/task2", [[10, 5]]);
    }
    const subsetRead = readLines(subsetOut, "subset-c1", { unblind: false }).join("\n");
    expect(subsetRead).toContain("not graded yet: none");
    expect(subsetRead).toContain("tied on 1");
    expect(subsetRead).not.toContain("tied on 2");
    const bogusOut = join(root, "bogus-grade");
    fixTerms({
      out: bogusOut,
      id: "b1",
      arms: ["a", "b"],
      repeats: 1,
      salt: "s",
      prediction: "p",
      tasks: ["alpha/task1"],
      burned: [],
    });
    const bogusTerms = capturedJsonParse(
      readFileSync(join(bogusOut, "comparisons", "b1", "terms.json"), "utf8"),
    );
    const bogusSides =
      isRecord(bogusTerms) && Array.isArray(bogusTerms.sides) ? bogusTerms.sides.filter(isString) : [];
    for (const [idx, s] of bogusSides.entries()) {
      const ev = join(bogusOut, "dataset", "alpha", "task1", "eval_result", `eval_${s}__alpha__task1`);
      mkdirSync(ev, { recursive: true });
      writeFileSync(
        join(ev, "x_judge.json"),
        JSON.stringify(
          idx === 0
            ? { error: "judge failed", total_score: 1, max_score: 2, rubrics: [] }
            : { total_score: 100, max_score: 2, rubrics: [] },
        ),
      );
      const excl = join(bogusOut, "dataset", "beta", "task2", "eval_result", `eval_${s}__beta__task2`);
      mkdirSync(excl, { recursive: true });
      writeFileSync(join(excl, "a_judge.json"), "{bad");
      writeFileSync(join(excl, "b_judge.json"), "{bad");
    }
    expect(() => readLines(bogusOut, "b1", { unblind: false })).toThrow(/judge error/u);
    const piReuseA = `pi:candA@${"1".repeat(64)}`;
    const piReuseB = `pi:candB@${"2".repeat(64)}`;
    expect(() =>
      fixTerms({
        out: bogusOut,
        id: "b-confirm-reuse",
        arms: [piReuseA, piReuseB],
        repeats: 2,
        salt: "s",
        prediction: "reuse",
        tasks: ["p1/t1", "p1/t2", "p2/t1", "p2/t2", "p3/t1", "p3/t2"],
        burned: [],
        baseline: piReuseB,
        minGain: 2,
        confirm: true,
      }),
    ).not.toThrow();
    const firstReuseSides = new Set(registeredSides(bogusOut, "b-confirm-reuse").sides);
    fixTerms({
      out: bogusOut,
      id: "b-confirm-reuse-distinct",
      arms: [piReuseA, piReuseB],
      repeats: 2,
      salt: "s",
      prediction: "distinct private nonce",
      tasks: ["q1/t1", "q1/t2", "q2/t1", "q2/t2", "q3/t1", "q3/t2"],
      burned: [],
      baseline: piReuseB,
      minGain: 2,
      confirm: true,
    });
    const secondReuseSides = registeredSides(bogusOut, "b-confirm-reuse-distinct").sides;
    expect(secondReuseSides.some((side) => firstReuseSides.has(side))).toBe(false);
  });

  it("judges under a wider cut only a deliverable judged again, under a name of its own", () => {
    const SCORE = new URL("../studies/harness2/score.ts", import.meta.url).pathname;
    const capped = join(place, "capped.jsonl");
    const seenBefore = readFileSync(seen, "utf8");
    const official = (cap: string, arm: string) =>
      runSync(
        [capturedExecPath, SCORE, "score", "--arm", arm, "--name", "wide", "--tasks", "alpha/task1"].concat([
          "--out",
          out,
          "--jb",
          jb,
          "--api-base",
          "http://127.0.0.1:9/v1",
          "--cap",
          cap,
          "--yes",
        ]),
        { env, timeout: 120_000 },
      );
    const wrongArm = official("400000", `tree:${tree}`);
    expect(wrongArm.exitCode).not.toBe(0);
    expect(decodeOutput(wrongArm.stderr)).toContain("--cap judges only an again: arm");
    expect(official("200000", "again:any").exitCode).not.toBe(0);
    expect(readFileSync(seen, "utf8")).toBe(seenBefore);
    expect(existsSync(capped)).toBe(false);
    const { sides } = registeredSides(out, "c1");
    const [one = "", other = ""] = sides;
    const shared = [
      "--out",
      out,
      "--jb",
      jb,
      "--api-base",
      "http://127.0.0.1:9/v1",
      "--of",
      one,
      "--of",
      other,
    ];
    const equalCap = compare(
      "rejudge",
      ...shared,
      "--times",
      "1",
      "--tasks",
      "alpha/task1",
      "--cap",
      "200000",
      "--salt",
      "s4lt",
      "--yes",
    );
    expect(equalCap.exitCode).not.toBe(0);
    expect(readdirSync(join(out, "dataset", "alpha", "task1", "model_output")).join(" ")).not.toContain(
      "-c200000-",
    );
    const judged = compare(
      "rejudge",
      ...shared,
      "--times",
      "1",
      "--tasks",
      TASKS.join(","),
      "--cap",
      "400000",
      "--salt",
      "s4lt",
      "--yes",
    );
    expect(judged.exitCode).toBe(0);
    const launches = readFileSync(capped, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => capturedJsonParse(line));
    expect(launches).toHaveLength(4);
    for (const argv of launches) {
      if (!Array.isArray(argv)) throw new Error("a launch is an argv");
      expect(isString(argv[1]) ? argv[1] : "").toContain("mod.MAX_CHARS_PER_FILE = cap");
      expect([argv[0], argv[3], argv[4]]).toStrictEqual(["-c", "400000", "--output-dir"]);
      expect(isString(argv[2]) ? argv[2] : "").toMatch(/ana-eval-snap-[^/]+\/eval\/judge\.py$/u);
    }
    const record = capturedJsonParse(
      readFileSync(join(out, "judged", `${one}-c400000-j1`, "alpha__task1.json"), "utf8"),
    );
    expect(isRecord(record) ? record.cap : null).toBe(400_000);
    const agreed = compare(
      "agree",
      "--out",
      out,
      "--of",
      one,
      "--of",
      other,
      "--times",
      "1",
      "--cap",
      "400000",
    );
    expect(decodeOutput(agreed.stdout)).toContain("judged 2 times: 4 rubrics, 0 moved");
  });

  it("plans and dry-runs a sealed native pi confirmation against pi:base", async () => {
    const SCORE = new URL("../studies/harness2/score.ts", import.meta.url).pathname;
    const piPlace = join(root, "pi-confirm");
    const [piJb, piOut] = [join(piPlace, "jb"), join(piPlace, "out")];
    const profs = ["prof1", "prof2", "prof3", "prof4"];
    for (const prof of profs) {
      for (const t of ["task1", "task2"]) {
        mkdirSync(join(piJb, "dataset", "main", prof, t, "task_folder"), { recursive: true });
        writeFileSync(join(piJb, "dataset", "main", prof, t, "task_folder", "TASK_INSTRUCTIONS.txt"), "Do.");
        writeFileSync(
          join(piJb, "dataset", "main", prof, t, "RUBRICS.json"),
          json({ rubrics: [{ rubric: "r", weight: 10 }] }),
        );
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
    const bareConfirm = compare(
      "plan",
      "--out",
      piOut,
      "--id",
      "pi-bare-rejected",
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
      "s4lt-bare",
      "--predict",
      "bare candidate rejected",
      "--burned",
      "",
    );
    expect(bareConfirm.exitCode).not.toBe(0);
    expect(decodeOutput(bareConfirm.stderr)).toContain("bare harness digest");

    const candGuide = join(piPlace, "cand-guide.md");
    writeFileSync(candGuide, "# Candidate operating guide\n");
    const candBuiltTree = join(piOut, "trees", "cand-built");
    deriveTree(candTree, candGuide, candBuiltTree);
    const plannedPi = compare(
      "plan",
      "--out",
      piOut,
      "--id",
      "pi-c1",
      "--jb",
      piJb,
      "--arm",
      `pi:tree:${candBuiltTree}`,
      "--confirm",
      "--count",
      "6",
      "--min-gain",
      "5",
      "--salt",
      "s4lt",
      "--predict",
      "candidate beats base",
      "--burned",
      "",
    );
    expect(decodeOutput(plannedPi.stderr)).toBe("");
    expect(plannedPi.exitCode).toBe(0);
    expect(decodeOutput(plannedPi.stdout)).toContain("confirmation sealed");
    const termsText = readFileSync(join(piOut, "comparisons", "pi-c1", "terms.json"), "utf8");
    expect(termsText).not.toContain(candBuiltTree);
    expect(termsText).not.toContain("pi:base");
    expect(termsText).not.toContain(BARE_HARNESS_DIGEST);
    const sealedFirst = capturedJsonParse(readFileSync(join(piOut, "sealed-professions.json"), "utf8"));
    expect(Array.isArray(sealedFirst) ? sealedFirst.length : 0).toBe(3);

    const dryPi = compare(
      "run",
      "--out",
      piOut,
      "--id",
      "pi-c1",
      "--jb",
      piJb,
      "--api-base",
      "http://127.0.0.1:9/v1",
      "--dry-run",
    );
    expect(decodeOutput(dryPi.stderr)).toBe("");
    expect(dryPi.exitCode).toBe(0);
    const dryPiOut = decodeOutput(dryPi.stdout);
    expect(dryPiOut).toContain("(blinded)");
    expect(dryPiOut).not.toContain(BARE_HARNESS_DIGEST);
    expect(dryPiOut).not.toContain(candBuiltTree);

    const paidNoJudgeLog = compare(
      "run",
      "--out",
      piOut,
      "--id",
      "pi-c1",
      "--jb",
      piJb,
      "--api-base",
      "http://127.0.0.1:9/v1",
      "--yes",
    );
    expect(paidNoJudgeLog.exitCode).not.toBe(0);
    expect(decodeOutput(paidNoJudgeLog.stderr)).toContain("requires --judge-log");

    const secondPlan = compare(
      "plan",
      "--out",
      piOut,
      "--id",
      "pi-c2",
      "--jb",
      piJb,
      "--arm",
      `pi:tree:${candBuiltTree}`,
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
        "--api-base",
        "http://127.0.0.1:9/v1",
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

    const burnJb = join(piPlace, "burn-jb");
    mkdirSync(join(burnJb, "eval"), { recursive: true });
    writeFileSync(join(burnJb, "eval", "judge.py"), "# stub\n");
    for (const burnTask of [
      "supply_chain_managers/task1",
      "supply_chain_managers/task2",
      "sociology_teachers_postsecondary/task1",
      "sociology_teachers_postsecondary/task2",
      "fresh_a/task1",
      "fresh_a/task2",
      "fresh_b/task1",
      "fresh_b/task2",
      "fresh_c/task1",
      "fresh_c/task2",
    ]) {
      mkdirSync(join(burnJb, "dataset", "main", burnTask, "task_folder"), { recursive: true });
      writeFileSync(
        join(burnJb, "dataset", "main", burnTask, "task_folder", "TASK_INSTRUCTIONS.txt"),
        "Do.\n",
      );
      writeFileSync(
        join(burnJb, "dataset", "main", burnTask, "RUBRICS.json"),
        '{"rubrics":[{"rubric":"r","weight":10}]}\n',
      );
    }
    const burnPlan = compare(
      "plan",
      "--out",
      join(piPlace, "burn-out"),
      "--id",
      "burn-check",
      "--jb",
      burnJb,
      "--arm",
      `pi:tree:${candBuiltTree}`,
      "--confirm",
      "--count",
      "6",
      "--min-gain",
      "2",
      "--salt",
      "burn-salt",
      "--predict",
      "excludes all 5 screening professions",
    );
    expect(burnPlan.exitCode, decodeOutput(burnPlan.stderr)).toBe(0);
    expect(decodeOutput(burnPlan.stdout)).not.toContain("supply_chain_managers/");
    expect(decodeOutput(burnPlan.stdout)).not.toContain("sociology_teachers_postsecondary/");

    const dryRejOut = join(piPlace, "dry-rejudge");
    const dryRejDeliverable = join(
      dryRejOut,
      "dataset",
      "fresh_a",
      "task1",
      "model_output",
      "src__fresh_a__task1",
    );
    mkdirSync(dryRejDeliverable, { recursive: true });
    writeFileSync(join(dryRejDeliverable, "out.md"), "ok\n");
    const unbackedRejudge = compare(
      "rejudge",
      "--out",
      dryRejOut,
      "--jb",
      burnJb,
      "--api-base",
      "http://127.0.0.1:9/v1",
      "--of",
      "src",
      "--tasks",
      "fresh_a/task1",
      "--times",
      "2",
      "--salt",
      "rej",
      "--dry-run",
      "--yes",
    );
    expect(unbackedRejudge.exitCode).not.toBe(0);
    expect(decodeOutput(unbackedRejudge.stderr)).toContain("rejudge requires committed summaries");

    const dryRubHash = sha256OfFile(join(burnJb, "dataset", "main", "fresh_a", "task1", "RUBRICS.json"));
    const dryEvalDir = join(
      dryRejOut,
      "dataset",
      "fresh_a",
      "task1",
      "eval_result",
      "eval_src__fresh_a__task1",
    );
    mkdirSync(dryEvalDir, { recursive: true });
    const dryDetPath = join(dryEvalDir, "claude-opus-5-5_judge.json");
    writeFileSync(
      dryDetPath,
      json({
        total_score: 10,
        max_score: 10,
        total_count: 1,
        rubrics: [{ index: 0, weight: 10, result: { score: 10, criteria_passed: 1, criteria_count: 1 } }],
      }),
    );
    const burnJudgeHash = judgeHashOf(burnJb);
    writeFileSync(
      join(dryEvalDir, "judge-meta.json"),
      json({
        outputDigest: hashJsonValue(treeContent(dryRejDeliverable)),
        detailsDigest: sha256OfFile(dryDetPath),
        rubricHash: dryRubHash,
        ...(burnJudgeHash === null ? {} : { judgeHash: burnJudgeHash }),
        effort: "medium",
        cap: MAX_CHARS_PER_FILE,
        peeked: [],
        cut: [],
      }),
    );
    mkdirSync(join(dryRejOut, "judged-meta"), { recursive: true });
    writeFileSync(
      join(dryRejOut, "judged-meta", "src.condition.json"),
      json({
        arm: "src",
        harness: "src",
        condition: "claude-code",
        cap: MAX_CHARS_PER_FILE,
        ...(burnJudgeHash === null ? {} : { judgeHash: burnJudgeHash }),
        rubrics: { "fresh_a/task1": dryRubHash },
      }),
    );
    mkdirSync(join(dryRejOut, "judged", "src"), { recursive: true });
    writeFileSync(
      join(dryRejOut, "judged", "src", "fresh_a__task1.json"),
      json({
        arm: "src",
        task: "fresh_a/task1",
        label: "src__fresh_a__task1",
        harness: "src",
        rubricHash: dryRubHash,
        peeked: [],
        cut: [],
        delivered: true,
        points: 10,
        total: 10,
      }),
    );
    const dryRejudge = compare(
      "rejudge",
      "--out",
      dryRejOut,
      "--jb",
      burnJb,
      "--api-base",
      "http://127.0.0.1:9/v1",
      "--of",
      "src",
      "--tasks",
      "fresh_a/task1",
      "--times",
      "2",
      "--salt",
      "rej",
      "--dry-run",
      "--yes",
    );
    expect(dryRejudge.exitCode, decodeOutput(dryRejudge.stderr)).toBe(0);
    expect(existsSync(join(dryRejOut, "rejudged"))).toBe(false);

    const badId = compare(
      "plan",
      "--out",
      piOut,
      "--id",
      "../escape",
      "--jb",
      piJb,
      "--arm",
      `pi:tree:${candTree}`,
      "--salt",
      "s",
      "--predict",
      "x",
    );
    expect(badId.exitCode).not.toBe(0);
    expect(decodeOutput(badId.stderr)).toContain("plain comparison identifier");

    const crashOut = join(piPlace, "crash-seal");
    const crashPlan = compare(
      "plan",
      "--out",
      crashOut,
      "--id",
      "c-crash",
      "--jb",
      piJb,
      "--arm",
      `pi:tree:${candBuiltTree}`,
      "--confirm",
      "--count",
      "6",
      "--min-gain",
      "5",
      "--salt",
      "s1",
      "--predict",
      "seal",
      "--burned",
      "",
    );
    expect(crashPlan.exitCode, decodeOutput(crashPlan.stderr)).toBe(0);
    rmSync(join(crashOut, "sealed-professions.json"), { force: true });
    const crashReuse = compare(
      "plan",
      "--out",
      crashOut,
      "--id",
      "c-reuse",
      "--jb",
      piJb,
      "--arm",
      `pi:tree:${candBuiltTree}`,
      "--confirm",
      "--count",
      "6",
      "--min-gain",
      "5",
      "--salt",
      "s2",
      "--predict",
      "reuse",
      "--burned",
      "",
    );
    expect(crashReuse.exitCode).not.toBe(0);

    const candGuidePath = join(candBuiltTree, "harness", "agent", "BUILT_AGENTS.md");
    writeFileSync(candGuidePath, "# Mutated guide after plan\n");
    const mutatedArmRun = compare(
      "run",
      "--out",
      piOut,
      "--id",
      "pi-c1",
      "--jb",
      piJb,
      "--api-base",
      "http://127.0.0.1:9/v1",
      "--dry-run",
    );
    expect(mutatedArmRun.exitCode).not.toBe(0);
    expect(decodeOutput(mutatedArmRun.stdout)).toBe("");
    expect(decodeOutput(mutatedArmRun.stderr)).toMatch(/exportDigest|disagreeing with registered/u);
    expect(decodeOutput(mutatedArmRun.stderr)).not.toContain("cand-built");
    writeFileSync(candGuidePath, "# Candidate operating guide\n");

    const piTerms = capturedJsonParse(
      readFileSync(join(piOut, "comparisons", "pi-c1", "terms.json"), "utf8"),
    );
    const firstTask =
      isRecord(piTerms) && Array.isArray(piTerms.tasks) && isString(piTerms.tasks[0]) ? piTerms.tasks[0] : "";
    const firstInstr = join(piJb, "dataset", "main", firstTask, "task_folder", "TASK_INSTRUCTIONS.txt");
    writeFileSync(firstInstr, "Changed instructions after registration.\n");
    const mutatedInputRun = compare(
      "run",
      "--out",
      piOut,
      "--id",
      "pi-c1",
      "--jb",
      piJb,
      "--api-base",
      "http://127.0.0.1:9/v1",
      "--dry-run",
    );
    expect(mutatedInputRun.exitCode).not.toBe(0);
    expect(decodeOutput(mutatedInputRun.stderr)).toContain("changed since comparison registration");
    writeFileSync(firstInstr, "Do.");

    const solveOnlyOut = join(piPlace, "solve-only-seal");
    mkdirSync(join(solveOnlyOut, "dataset", "prof1", "task1", "model_output", "solo__prof1__task1"), {
      recursive: true,
    });
    writeFileSync(
      join(solveOnlyOut, "dataset", "prof1", "task1", "model_output", "solo__prof1__task1", "report.md"),
      "exposed\n",
    );
    const blockedBySolveOnly = compare(
      "plan",
      "--out",
      solveOnlyOut,
      "--id",
      "c-after-solo",
      "--jb",
      piJb,
      "--arm",
      `pi:tree:${candBuiltTree}`,
      "--confirm",
      "--tasks",
      "prof1/task1,prof1/task2,prof2/task1,prof2/task2,prof3/task1,prof3/task2",
      "--min-gain",
      "5",
      "--salt",
      "solo-s",
      "--predict",
      "blocked",
      "--burned",
      "",
    );
    expect(blockedBySolveOnly.exitCode).not.toBe(0);
    expect(decodeOutput(blockedBySolveOnly.stderr)).toContain("already sealed");

    const arrPlace = join(piPlace, "arr-rejudge");
    const [arrJb, arrOut] = [join(arrPlace, "jb"), join(arrPlace, "out")];
    mkdirSync(join(arrJb, "dataset", "main", "p1", "task1"), { recursive: true });
    writeFileSync(
      join(arrJb, "dataset", "main", "p1", "task1", "RUBRICS.json"),
      json([
        { rubric: "first", weight: 5 },
        { rubric: "second", weight: 5 },
      ]),
    );
    mkdirSync(join(arrOut, "dataset", "p1", "task1", "model_output", "a__p1__task1"), { recursive: true });
    writeFileSync(join(arrOut, "dataset", "p1", "task1", "model_output", "a__p1__task1", "r.md"), "ok\n");
    const arrFile = prepareAgain({
      out: arrOut,
      jb: arrJb,
      label: "a",
      time: 1,
      task: "p1/task1",
      indexes: null,
    });
    expect(capturedJsonParse(readFileSync(arrFile, "utf8"))).toMatchObject({
      indexes: [0, 1],
      rubrics: [
        { rubric: "first", weight: 5 },
        { rubric: "second", weight: 5 },
      ],
    });
    expect(() =>
      prepareAgain({ out: arrOut, jb: arrJb, label: "a", time: 2, task: "p1/task1", indexes: [0, 0] }),
    ).toThrow(/invalid rubric index selection/u);

    const sealedProf = Array.isArray(sealedFirst) && isString(sealedFirst[0]) ? sealedFirst[0] : "prof1";
    const blockedSolo = runSync(
      [
        capturedExecPath,
        SCORE,
        "score",
        "--arm",
        `pi:tree:${derivedTree}`,
        "--name",
        "solo-on-sealed",
        "--tasks",
        `${sealedProf}/task1`,
        "--out",
        piOut,
        "--jb",
        piJb,
        "--api-base",
        "http://127.0.0.1:9/v1",
        "--dry-run",
      ],
      { env, timeout: 120_000 },
    );
    expect(blockedSolo.exitCode).not.toBe(0);
    expect(decodeOutput(blockedSolo.stderr)).toContain("sealed for confirmation");

    const blindA = join(piPlace, "blind-inv-a");
    const blindB = join(piPlace, "blind-inv-b");
    const invTasks = ["p1/task1", "p1/task2", "p2/task1", "p2/task2", "p3/task1", "p3/task2"];
    const invCand = `pi:cand@${"a".repeat(64)}`;
    for (const [dir, baseArm] of [
      [blindA, "pi:base"],
      [blindB, invCand],
    ] as const) {
      fixTerms({
        out: dir,
        id: "inv",
        arms: [invCand, "pi:base"],
        baseline: baseArm,
        minGain: 5,
        repeats: 2,
        confirm: true,
        salt: "inv-salt",
        prediction: "p",
        tasks: invTasks,
        burned: [],
      });
    }
    const termsBlindA = readFileSync(join(blindA, "comparisons", "inv", "terms.json"), "utf8");
    expect(termsBlindA).not.toContain("baseline");
    expect(termsBlindA).not.toContain("inv-salt");
    const linesBlindA = readLines(blindA, "inv", { unblind: false });
    const linesBlindB = readLines(blindB, "inv", { unblind: false });
    expect(linesBlindA[0]).toBe(linesBlindB[0]);
    expect(linesBlindA[2]).toBe(linesBlindB[2]);
    expect(linesBlindA[3]).toBe(linesBlindB[3]);
    const tagsA = new Set(registeredSides(blindA, "inv").key.keys());
    const tagsB = new Set(registeredSides(blindB, "inv").key.keys());
    expect([...tagsA].some((t) => tagsB.has(t))).toBe(false);
    expect(linesBlindA.join("\n")).not.toContain("baseline");
    expect(linesBlindA.join("\n")).not.toContain("pi:base");

    const modOrd = join(piPlace, "modern-ord");
    fixTerms({
      out: modOrd,
      id: "ord1",
      arms: [invCand, "pi:base"],
      repeats: 1,
      salt: "ord-s",
      prediction: "p",
      tasks: ["p1/task1"],
      burned: [],
      inputHashes: { "p1/task1": "d".repeat(64) },
    });
    for (const s of registeredSides(modOrd, "ord1").sides) {
      grade(modOrd, s, "p1/task1", [[10, 8]]);
    }
    expect(readLines(modOrd, "ord1", { unblind: false }).join("\n")).toContain("not graded yet:");
    expect(readLines(modOrd, "ord1", { unblind: false }).join("\n")).not.toContain("not graded yet: none");

    const histOut = join(piPlace, "hist-compat");
    const pre1514Dir = join(histOut, "comparisons", "old-pre");
    mkdirSync(pre1514Dir, { recursive: true });
    writeFileSync(
      join(pre1514Dir, "terms.json"),
      json({
        id: "old-pre",
        salt: "old-s",
        tasks: ["oldp/task1"],
        sides: ["x111111r1"],
        burned: [],
        primary: "points",
        level: 0.02,
        prediction: "hist",
      }),
    );
    const r10Dir = join(histOut, "comparisons", "old-r10");
    mkdirSync(r10Dir, { recursive: true });
    const r10Terms = {
      id: "old-r10",
      salt: "r10-s",
      tasks: ["r10p/task1"],
      sides: sidesOf(["pi:base"], 2, "r10-s").sides,
      burned: [],
      primary: "points",
      level: 0.02,
      prediction: "r10",
      armDigests: {
        [sidesOf(["pi:base"], 2, "r10-s").sides[0]?.replace(/r\d+$/u, "") ?? ""]: BARE_HARNESS_DIGEST,
      },
    };
    writeFileSync(join(r10Dir, "terms.json"), json(r10Terms));
    writeFileSync(join(r10Dir, "terms.sha256"), `${hashJsonValue(r10Terms)}\n`);
    writeFileSync(join(r10Dir, "key.json"), json(Object.fromEntries(sidesOf(["pi:base"], 2, "r10-s").key)));
    expect(() =>
      fixTerms({
        out: histOut,
        id: "new-after-hist",
        arms: [invCand, "pi:base"],
        repeats: 1,
        salt: "fresh-s",
        prediction: "ok",
        tasks: ["newp/task1"],
        burned: [],
      }),
    ).not.toThrow();
    expect(readLines(histOut, "old-r10", { unblind: false })[0]).toContain("comparison old-r10");

    const symOut = join(piPlace, "agree-sym");
    const symJb = join(piPlace, "agree-sym-jb");
    for (const t of ["g/task1", "g/task2"]) {
      mkdirSync(join(symJb, "dataset", "main", t), { recursive: true });
      writeFileSync(join(symJb, "dataset", "main", t, "RUBRICS.json"), json([{ rubric: "r", weight: 10 }]));
    }
    const seedCommitted = (
      side: string,
      taskName: string,
      rubHash: string,
      score: number,
      defHashes?: string[],
    ) => {
      const [g, n] = taskName.split("/");
      const oDir = join(symOut, "dataset", String(g), String(n), "model_output", `${side}__${g}__${n}`);
      mkdirSync(oDir, { recursive: true });
      writeFileSync(join(oDir, "out.md"), "ok\n");
      grade(symOut, side, taskName, [[10, score]]);
      const eDir = join(symOut, "dataset", String(g), String(n), "eval_result", `eval_${side}__${g}__${n}`);
      writeFileSync(
        join(eDir, "judge-meta.json"),
        json({
          outputDigest: hashJsonValue(treeContent(oDir)),
          detailsDigest: sha256OfFile(join(eDir, "x_judge.json")),
          rubricHash: rubHash,
          ...(defHashes === undefined ? {} : { rubricDefHashes: defHashes }),
          effort: "medium",
          cap: MAX_CHARS_PER_FILE,
          peeked: [],
          cut: [],
        }),
      );
      mkdirSync(join(symOut, "judged", side), { recursive: true });
      writeFileSync(
        join(symOut, "judged", side, `${g}__${n}.json`),
        json({
          arm: side,
          task: taskName,
          label: `${side}__${g}__${n}`,
          harness: side,
          rubricHash: rubHash,
          peeked: [],
          cut: [],
          delivered: true,
          points: score,
          total: 10,
        }),
      );
    };
    const h1 = sha256OfFile(join(symJb, "dataset", "main", "g", "task1", "RUBRICS.json"));
    const h2 = sha256OfFile(join(symJb, "dataset", "main", "g", "task2", "RUBRICS.json"));
    const dh = [hashJsonValue({ rubric: "r", weight: 10 })];
    seedCommitted("sideA", "g/task1", h1, 10, dh);
    seedCommitted("sideB", "g/task1", h1, 10, dh);
    seedCommitted("sideB", "g/task2", h2, 10, dh);
    mkdirSync(join(symOut, "judged-meta"), { recursive: true });
    writeFileSync(
      join(symOut, "judged-meta", "sideA.condition.json"),
      json({
        arm: "sideA",
        harness: "sideA",
        condition: "claude-code",
        cap: MAX_CHARS_PER_FILE,
        rubrics: { "g/task1": h1 },
      }),
    );
    writeFileSync(
      join(symOut, "judged-meta", "sideB.condition.json"),
      json({
        arm: "sideB",
        harness: "sideB",
        condition: "claude-code",
        cap: MAX_CHARS_PER_FILE,
        rubrics: { "g/task1": h1, "g/task2": h2 },
      }),
    );
    const rejIdxA1 = prepareAgain({
      out: symOut,
      jb: symJb,
      label: "sideA",
      time: 1,
      task: "g/task1",
      indexes: [0],
    });
    const rejIdxB1 = prepareAgain({
      out: symOut,
      jb: symJb,
      label: "sideB",
      time: 1,
      task: "g/task1",
      indexes: [0],
    });
    const rejIdxB2 = prepareAgain({
      out: symOut,
      jb: symJb,
      label: "sideB",
      time: 1,
      task: "g/task2",
      indexes: [0],
    });
    seedCommitted("sideA-j1", "g/task1", sha256OfFile(rejIdxA1), 10);
    seedCommitted("sideB-j1", "g/task1", sha256OfFile(rejIdxB1), 10);
    seedCommitted("sideB-j1", "g/task2", sha256OfFile(rejIdxB2), 10);
    writeFileSync(
      join(symOut, "judged-meta", "sideA-j1.condition.json"),
      json({
        arm: "sideA-j1",
        harness: "sideA-j1",
        condition: "claude-code",
        cap: MAX_CHARS_PER_FILE,
        rubrics: { "g/task1": sha256OfFile(rejIdxA1) },
      }),
    );
    writeFileSync(
      join(symOut, "judged-meta", "sideB-j1.condition.json"),
      json({
        arm: "sideB-j1",
        harness: "sideB-j1",
        condition: "claude-code",
        cap: MAX_CHARS_PER_FILE,
        rubrics: { "g/task1": sha256OfFile(rejIdxB1), "g/task2": sha256OfFile(rejIdxB2) },
      }),
    );
    expect(() => agreeLines(symOut, ["sideA", "sideB"], 1)).toThrow(/incomplete rejudge coverage/u);
    expect(() => agreeLines(symOut, ["sideB", "sideA"], 1)).toThrow(/incomplete rejudge coverage/u);

    const nonNativeCap = compare(
      "plan",
      "--out",
      join(piPlace, "nn-cap"),
      "--id",
      "nn1",
      "--jb",
      piJb,
      "--arm",
      `tree:${tree}`,
      "--repeats",
      "2",
      "--salt",
      "nn-s",
      "--tasks",
      "prof1/task1",
      "--predict",
      "p",
      "--burned",
      "",
    );
    expect(nonNativeCap.exitCode, decodeOutput(nonNativeCap.stderr)).toBe(0);
    const nonNativeRunNoLog = compare(
      "run",
      "--out",
      join(piPlace, "nn-cap"),
      "--id",
      "nn1",
      "--jb",
      piJb,
      "--api-base",
      "http://127.0.0.1:9/v1",
      "--max-usd",
      "50",
      "--yes",
    );
    expect(nonNativeRunNoLog.exitCode).not.toBe(0);
    expect(decodeOutput(nonNativeRunNoLog.stderr)).toContain("requires --judge-log");

    let baseFirstCount = 0;
    for (let i = 0; i < 64; i += 1) {
      const { sides: permSides, key: permKey } = sidesOf([invCand, "pi:base"], 2, `perm-salt-${String(i)}`);
      if (permKey.get((permSides[0] ?? "").replace(/r\d+$/u, "")) === "pi:base") baseFirstCount += 1;
    }
    expect(baseFirstCount).toBeGreaterThan(10);
    expect(baseFirstCount).toBeLessThan(54);

    const piTermsParsed = capturedJsonParse(
      readFileSync(join(piOut, "comparisons", "pi-c1", "terms.json"), "utf8"),
    );
    const regSide =
      isRecord(piTermsParsed) && Array.isArray(piTermsParsed.sides) && isString(piTermsParsed.sides[0])
        ? piTermsParsed.sides[0]
        : "";
    const regKey = capturedJsonParse(readFileSync(join(piOut, "comparisons", "pi-c1", "key.json"), "utf8"));
    const regArmSpec = isRecord(regKey) ? regKey[regSide.replace(/r\d+$/u, "")] : undefined;
    const wrongArmSpec = regArmSpec === "pi:base" ? `pi:tree:${derivedTree}` : "pi:base";
    const impersonateSide = runSync(
      [
        capturedExecPath,
        SCORE,
        "score",
        "--arm",
        wrongArmSpec,
        "--name",
        regSide,
        "--tasks",
        `${sealedProf}/task1`,
        "--out",
        piOut,
        "--jb",
        piJb,
        "--api-base",
        "http://127.0.0.1:9/v1",
        "--dry-run",
      ],
      { env, timeout: 120_000 },
    );
    expect(impersonateSide.exitCode).not.toBe(0);
    expect(decodeOutput(impersonateSide.stderr)).toContain("sealed for confirmation");

    const spoofDir = join(
      piOut,
      "dataset",
      sealedProf,
      "task1",
      "model_output",
      `spoof-rejudge-arm__${sealedProf}__task1`,
    );
    mkdirSync(spoofDir, { recursive: true });
    writeFileSync(join(spoofDir, "fake.md"), "uncommitted\n");
    const spoofRejudge = runSync(
      [
        capturedExecPath,
        SCORE,
        "score",
        "--arm",
        `again:${regSide}`,
        "--name",
        "spoof-rejudge-arm",
        "--tasks",
        `${sealedProf}/task1`,
        "--out",
        piOut,
        "--jb",
        piJb,
        "--api-base",
        "http://127.0.0.1:9/v1",
        "--dry-run",
      ],
      { env, timeout: 120_000 },
    );
    rmSync(spoofDir, { recursive: true, force: true });
    expect(spoofRejudge.exitCode).not.toBe(0);
    expect(decodeOutput(spoofRejudge.stderr)).toContain("sealed for confirmation");

    expect(() =>
      fixTerms({
        out: join(piPlace, "legacy-tree-confirm"),
        id: "ltc",
        arms: [`tree:${tree}`, `tree:${tree}-2`],
        baseline: `tree:${tree}-2`,
        minGain: 5,
        repeats: 2,
        confirm: true,
        salt: "ltc-s",
        prediction: "p",
        tasks: invTasks,
        burned: [],
        armDigests: { [`tree:${tree}`]: "a".repeat(64), [`tree:${tree}-2`]: "b".repeat(64) },
      }),
    ).toThrow(/sandboxed native pi: arm/u);

    const badMetaOut = join(piPlace, "rejudge-bad-defhash");
    const badMetaTask = "g/task1";
    mkdirSync(join(symJb, "dataset", "main", badMetaTask, "task_folder"), { recursive: true });
    writeFileSync(
      join(symJb, "dataset", "main", badMetaTask, "task_folder", "TASK_INSTRUCTIONS.txt"),
      "Do.\n",
    );
    const badMetaRubricFile = join(symJb, "dataset", "main", badMetaTask, "RUBRICS.json");
    const badMetaRubricHash = sha256OfFile(badMetaRubricFile);
    mkdirSync(join(badMetaOut, "judged-meta"), { recursive: true });
    mkdirSync(join(badMetaOut, "judged", "origA"), { recursive: true });
    const badOutDir = join(badMetaOut, "dataset", "g", "task1", "model_output", "origA__g__task1");
    mkdirSync(badOutDir, { recursive: true });
    writeFileSync(join(badOutDir, "report.md"), "ok\n");
    grade(badMetaOut, "origA", badMetaTask, [[10, 8]]);
    const badEvalDir = join(badMetaOut, "dataset", "g", "task1", "eval_result", "eval_origA__g__task1");
    writeFileSync(
      join(badEvalDir, "judge-meta.json"),
      json({
        outputDigest: hashJsonValue(treeContent(badOutDir)),
        detailsDigest: sha256OfFile(join(badEvalDir, "x_judge.json")),
        rubricHash: badMetaRubricHash,
        rubricDefHashes: ["f".repeat(64)],
        effort: "medium",
        cap: MAX_CHARS_PER_FILE,
        peeked: [],
        cut: [],
      }),
    );
    writeFileSync(
      join(badMetaOut, "judged-meta", "origA.condition.json"),
      json({
        arm: "origA",
        harness: "origA",
        condition: "claude-code",
        cap: MAX_CHARS_PER_FILE,
        rubrics: { [badMetaTask]: badMetaRubricHash },
      }),
    );
    writeFileSync(
      join(badMetaOut, "judged", "origA", "g__task1.json"),
      json({
        arm: "origA",
        task: badMetaTask,
        label: "origA__g__task1",
        harness: "origA",
        rubricHash: badMetaRubricHash,
        peeked: [],
        cut: [],
        delivered: true,
        points: 8,
        total: 10,
      }),
    );
    const badDefPre = compare(
      "rejudge",
      "--of",
      "origA",
      "--times",
      "1",
      "--salt",
      "r13",
      "--tasks",
      badMetaTask,
      "--out",
      badMetaOut,
      "--jb",
      symJb,
      "--api-base",
      "http://127.0.0.1:9/v1",
      "--dry-run",
    );
    expect(badDefPre.exitCode).not.toBe(0);
    expect(decodeOutput(badDefPre.stderr)).toContain("rubricDefHashes disagrees");

    const undelOut = join(piPlace, "ord-undelivered");
    fixTerms({
      out: undelOut,
      id: "ord-undel",
      arms: [`tree:${tree}`],
      repeats: 2,
      salt: "u-s",
      prediction: "p",
      tasks: ["p1/task1"],
      burned: [],
      rubricHashes: { "p1/task1": "c".repeat(64) },
      inputHashes: { "p1/task1": "d".repeat(64) },
    });
    const undelTerms = capturedJsonParse(
      readFileSync(join(undelOut, "comparisons", "ord-undel", "terms.json"), "utf8"),
    );
    const undelSides =
      isRecord(undelTerms) && Array.isArray(undelTerms.sides) ? undelTerms.sides.filter(isString) : [];
    const treeHash = hashJsonValue(treeContent(tree));
    mkdirSync(join(undelOut, "judged-meta"), { recursive: true });
    for (const s of undelSides) {
      const eOut = join(undelOut, "dataset", "p1", "task1", "model_output", `${s}__p1__task1`);
      mkdirSync(eOut, { recursive: true });
      grade(undelOut, s, "p1/task1", [[10, 0]]);
      const eDir = join(undelOut, "dataset", "p1", "task1", "eval_result", `eval_${s}__p1__task1`);
      writeFileSync(
        join(eDir, "judge-meta.json"),
        json({
          outputDigest: null,
          terminalOutcome: "error_max_budget_usd",
          detailsDigest: sha256OfFile(join(eDir, "x_judge.json")),
          rubricHash: "c".repeat(64),
          effort: "medium",
          cap: MAX_CHARS_PER_FILE,
          peeked: [],
          cut: [],
        }),
      );
      writeFileSync(
        join(undelOut, "judged-meta", `${s}.condition.json`),
        json({
          arm: s,
          harness: treeHash,
          condition: "claude-code",
          cap: MAX_CHARS_PER_FILE,
          rubrics: { "p1/task1": "c".repeat(64) },
          inputs: { "p1/task1": "d".repeat(64) },
        }),
      );
      mkdirSync(join(undelOut, "judged", s), { recursive: true });
      writeFileSync(
        join(undelOut, "judged", s, "p1__task1.json"),
        json({
          arm: s,
          task: "p1/task1",
          label: `${s}__p1__task1`,
          harness: treeHash,
          rubricHash: "c".repeat(64),
          peeked: [],
          cut: [],
          delivered: false,
          terminalOutcome: "error_max_budget_usd",
          points: 0,
          total: 10,
        }),
      );
    }
    expect(readLines(undelOut, "ord-undel", { unblind: false }).join("\n")).toContain("not graded yet: none");

    const legCompOut = join(piPlace, "legacy-completed");
    mkdirSync(join(legCompOut, "comparisons", "leg1"), { recursive: true });
    const legKey = sidesOf(["base"], 2, "leg-s");
    const legTermsObj = {
      id: "leg1",
      salt: "leg-s",
      tasks: ["p1/task1"],
      sides: legKey.sides,
      burned: [],
      primary: "points",
      level: 0.02,
      prediction: "hist",
    };
    writeFileSync(join(legCompOut, "comparisons", "leg1", "terms.json"), json(legTermsObj));
    writeFileSync(join(legCompOut, "comparisons", "leg1", "key.json"), json(Object.fromEntries(legKey.key)));
    for (const s of legKey.sides) {
      grade(legCompOut, s, "p1/task1", [[10, 7]]);
      mkdirSync(join(legCompOut, "judged", s), { recursive: true });
      writeFileSync(
        join(legCompOut, "judged", s, "p1__task1.json"),
        json({ arm: s, task: "p1/task1", delivered: true, points: 7, total: 10, peeked: [] }),
      );
    }
    expect(readLines(legCompOut, "leg1", { unblind: false }).join("\n")).toContain("not graded yet: none");
    writeFileSync(
      join(legCompOut, "judged", legKey.sides[0] ?? "", "p1__task1.json"),
      json({
        arm: legKey.sides[0] ?? "",
        task: "p1/task1",
        delivered: true,
        rubricHash: "c".repeat(64),
        points: 7,
        total: 10,
      }),
    );
    expect(() => readLines(legCompOut, "leg1", { unblind: false })).toThrow(/without condition lock/u);

    const contraOut = join(piPlace, "legacy-contra");
    mkdirSync(join(contraOut, "comparisons", "lc1"), { recursive: true });
    const lcKey = sidesOf(["base"], 2, "lc-s");
    writeFileSync(
      join(contraOut, "comparisons", "lc1", "terms.json"),
      json({
        id: "lc1",
        salt: "lc-s",
        tasks: ["p1/task1"],
        sides: lcKey.sides,
        burned: [],
        primary: "points",
        level: 0.02,
        prediction: "hist",
      }),
    );
    writeFileSync(join(contraOut, "comparisons", "lc1", "key.json"), json(Object.fromEntries(lcKey.key)));
    for (const s of lcKey.sides) {
      grade(contraOut, s, "p1/task1", [[10, 10]]);
      mkdirSync(join(contraOut, "judged", s), { recursive: true });
      writeFileSync(
        join(contraOut, "judged", s, "p1__task1.json"),
        json({ arm: s, task: "p1/task1", delivered: true, points: 0, total: 10, peeked: [] }),
      );
    }
    expect(() => readLines(contraOut, "lc1", { unblind: false })).toThrow(
      /historical judged summary .* disagrees with raw judge details/u,
    );

    const discOut = join(piPlace, "disclosure-check");
    const discTasks = ["p1/task1", "p1/task2", "p2/task1", "p2/task2", "p3/task1", "p3/task2"];
    fixTerms({
      out: discOut,
      id: "disc1",
      arms: [invCand, "pi:base"],
      baseline: "pi:base",
      minGain: 5,
      repeats: 2,
      confirm: true,
      salt: "disc-s",
      prediction: "p",
      tasks: discTasks,
      burned: [],
    });
    const { sides: discSides } = registeredSides(discOut, "disc1");
    const [d0 = "", d1 = ""] = discSides;
    mkdirSync(join(discOut, "judged", d0), { recursive: true });
    writeFileSync(
      join(discOut, "judged", d0, "p1__task1.json"),
      json({ arm: d0, task: "p1/task1", delivered: true, points: 10, total: 10, peeked: [] }),
    );
    const tableCli = runSync([
      capturedExecPath,
      join(import.meta.dir, "..", "studies", "harness2", "score.ts"),
      "table",
      "--out",
      discOut,
    ]);
    expect(tableCli.exitCode, decodeOutput(tableCli.stderr)).toBe(0);
    expect(decodeOutput(tableCli.stdout)).toContain("withheld (incomplete blinded confirmation)");
    expect(decodeOutput(tableCli.stdout)).not.toContain("10/10");
    const tableNamedCli = runSync([
      capturedExecPath,
      join(import.meta.dir, "..", "studies", "harness2", "score.ts"),
      "table",
      "--out",
      discOut,
      "--name",
      d0,
    ]);
    expect(tableNamedCli.exitCode).not.toBe(0);
    expect(decodeOutput(tableNamedCli.stderr)).toContain("incomplete blinded confirmation");
    const levelsCli = compare("levels", "--dataset", join(discOut, "dataset"), "--of", d0, "--of", d1);
    expect(levelsCli.exitCode).not.toBe(0);
    expect(decodeOutput(levelsCli.stderr)).toContain("incomplete blinded confirmation");
    const rejudgeDiscCli = compare(
      "rejudge",
      "--out",
      discOut,
      "--jb",
      jb,
      "--of",
      d0,
      "--of",
      d1,
      "--split",
      "--times",
      "1",
      "--salt",
      "disc",
      "--dry-run",
    );
    expect(rejudgeDiscCli.exitCode).not.toBe(0);
    expect(decodeOutput(rejudgeDiscCli.stderr)).toContain("incomplete blinded confirmation");
    expect(() => agreeLines(discOut, [d0, d1], 1)).toThrow(/incomplete blinded confirmation/u);
    mkdirSync(join(discOut, "judged", d1), { recursive: true });
    const seedValidDisc = (side: string, task: string) => {
      const [g = "", t = ""] = task.split("/");
      const label = `${side}__${g}__${t}`;
      const outDir = join(discOut, "dataset", g, t, "model_output", label);
      const evalDir = join(discOut, "dataset", g, t, "eval_result", `eval_${label}`);
      mkdirSync(outDir, { recursive: true });
      mkdirSync(evalDir, { recursive: true });
      writeFileSync(join(outDir, "report.md"), `deliverable for ${label}\n`);
      const detPath = join(evalDir, "claude-opus-5-5_judge.json");
      writeFileSync(
        detPath,
        json({
          total_score: 10,
          max_score: 10,
          total_count: 1,
          rubrics: [{ index: 0, weight: 10, result: { score: 10, criteria_passed: 1, criteria_count: 1 } }],
        }),
      );
      const rHash = "a".repeat(64);
      writeFileSync(
        join(evalDir, "judge-meta.json"),
        json({
          outputDigest: hashJsonValue(treeContent(outDir)),
          detailsDigest: sha256OfFile(detPath),
          rubricHash: rHash,
          effort: "medium",
          cap: MAX_CHARS_PER_FILE,
          peeked: [],
          cut: [],
        }),
      );
      mkdirSync(join(discOut, "judged", side), { recursive: true });
      writeFileSync(
        join(discOut, "judged", side, `${g}__${t}.json`),
        json({
          arm: side,
          task,
          label,
          harness: BARE_HARNESS_DIGEST,
          runtime: "pi-durable",
          points: 10,
          total: 10,
          delivered: true,
          cut: [],
          peeked: [],
          rubricHash: rHash,
        }),
      );
    };
    for (const side of discSides) {
      for (const task of discTasks) seedValidDisc(side, task);
    }
    const corruptTarget = join(discOut, "judged", d1, "p1__task1.json");
    const savedValidDisc = readFileSync(corruptTarget, "utf8");
    writeFileSync(
      corruptTarget,
      json({ arm: d1, task: "p1/task1", delivered: true, points: 999, total: 10, peeked: [] }),
    );
    const fakeDoneTable = runSync([
      capturedExecPath,
      new URL("../studies/harness2/score.ts", import.meta.url).pathname,
      "table",
      "--out",
      discOut,
      "--name",
      d0,
    ]);
    expect(fakeDoneTable.exitCode).not.toBe(0);
    expect(decodeOutput(fakeDoneTable.stderr)).toContain("incomplete blinded confirmation");

    const symDataset = join(piPlace, "disc-dataset-alias");
    symlinkSync(join(discOut, "dataset"), symDataset);
    const levelsSymCli = compare("levels", "--dataset", symDataset, "--of", d0.toUpperCase(), "--of", d1);
    expect(levelsSymCli.exitCode).not.toBe(0);
    expect(decodeOutput(levelsSymCli.stderr)).toContain("incomplete blinded confirmation");

    mkdirSync(join(discOut, "trees", d0, "harness", "agent"), { recursive: true });
    writeFileSync(
      join(discOut, "trees", d0, "export.json"),
      json({ harness: BARE_HARNESS_DIGEST, mode: "pi" }),
    );
    const otherTreeOut = join(piPlace, "other-tree-out");
    const treeAliasCli = runSync([
      capturedExecPath,
      new URL("../studies/harness2/score.ts", import.meta.url).pathname,
      "tree",
      "--arm",
      `pi:tree:${join(discOut, "trees", d0)}`,
      "--name",
      "other-arm",
      "--out",
      otherTreeOut,
      "--for",
      "darwin-arm64",
    ]);
    expect(treeAliasCli.exitCode).not.toBe(0);
    expect(decodeOutput(treeAliasCli.stderr)).toContain("blinded confirmation");

    const directBaseCli = runSync([
      capturedExecPath,
      SCORE,
      "score",
      "--arm",
      "pi:base",
      "--name",
      d0,
      "--tasks",
      "p1/task1",
      "--out",
      discOut,
      "--jb",
      piJb,
      "--api-base",
      "http://127.0.0.1:9/v1",
      "--dry-run",
    ]);
    expect(directBaseCli.exitCode).not.toBe(0);
    expect(decodeOutput(directBaseCli.stderr)).toContain("sealed for confirmation");

    writeFileSync(corruptTarget, savedValidDisc);
    const discTermsPath = join(discOut, "comparisons", "disc1", "terms.json");
    const savedDiscTerms = readFileSync(discTermsPath, "utf8");
    writeFileSync(discTermsPath, "{}\n");
    const tamperedTermsTable = runSync([
      capturedExecPath,
      new URL("../studies/harness2/score.ts", import.meta.url).pathname,
      "table",
      "--out",
      discOut,
      "--name",
      d0,
    ]);
    expect(tamperedTermsTable.exitCode).not.toBe(0);
    expect(decodeOutput(tamperedTermsTable.stderr)).toContain("corrupt or incomplete comparison terms");
    expect(() => qualifiedPairsInStore(discOut)).toThrow(/corrupt or incomplete comparison terms/u);
    writeFileSync(discTermsPath, savedDiscTerms);
    rmSync(corruptTarget, { force: true });

    const symBareTree = join(piPlace, "sym-bare-tree");
    const symBareHarness = join(symBareTree, "harness");
    writeBare(symBareHarness);
    writeFileSync(
      join(symBareTree, "export.json"),
      json({
        harness: BARE_HARNESS_DIGEST,
        mode: "pi",
        exportDigest: harnessExportDigest(symBareHarness),
      }),
    );
    expect(() =>
      fixTerms({
        out: join(piPlace, "sym-bare-confirm"),
        id: "sbc1",
        arms: ["pi:base", `pi:tree:${symBareTree}`],
        baseline: `pi:tree:${symBareTree}`,
        minGain: 5,
        repeats: 2,
        confirm: true,
        salt: "sbc-s",
        prediction: "p",
        tasks: discTasks,
        burned: [],
        armDigests: { [`pi:tree:${symBareTree}`]: BARE_HARNESS_DIGEST },
      }),
    ).toThrow(/bare harness digest/u);

    const wrapJb = join(piPlace, "wrap-rubrics-jb");
    mkdirSync(join(wrapJb, "dataset", "main", "p1", "task1", "task_folder"), { recursive: true });
    writeFileSync(
      join(wrapJb, "dataset", "main", "p1", "task1", "task_folder", "TASK_INSTRUCTIONS.txt"),
      "x\n",
    );
    const wrapRubricsFile = join(wrapJb, "dataset", "main", "p1", "task1", "RUBRICS.json");
    writeFileSync(wrapRubricsFile, json({ rubrics: [{ rubric: "real rubric", weight: 10 }] }));
    const wrapOut = join(piPlace, "wrap-rubrics-out");
    const wrapRubHash = sha256OfFile(wrapRubricsFile);
    const wrapOutDir = join(wrapOut, "dataset", "p1", "task1", "model_output", "wsrc__p1__task1");
    const wrapEvalDir = join(wrapOut, "dataset", "p1", "task1", "eval_result", "eval_wsrc__p1__task1");
    mkdirSync(wrapOutDir, { recursive: true });
    mkdirSync(wrapEvalDir, { recursive: true });
    writeFileSync(join(wrapOutDir, "report.md"), "ok\n");
    const wrapDet = join(wrapEvalDir, "claude-opus-5-5_judge.json");
    writeFileSync(
      wrapDet,
      json({
        total_score: 10,
        max_score: 10,
        total_count: 1,
        rubrics: [{ index: 0, weight: 10, result: { score: 10, criteria_passed: 1, criteria_count: 1 } }],
      }),
    );
    writeFileSync(
      join(wrapEvalDir, "judge-meta.json"),
      json({
        outputDigest: hashJsonValue(treeContent(wrapOutDir)),
        detailsDigest: sha256OfFile(wrapDet),
        rubricHash: wrapRubHash,
        rubricDefHashes: ["f".repeat(64)],
        effort: "medium",
        cap: MAX_CHARS_PER_FILE,
        peeked: [],
        cut: [],
      }),
    );
    mkdirSync(join(wrapOut, "judged", "wsrc"), { recursive: true });
    writeFileSync(
      join(wrapOut, "judged", "wsrc", "p1__task1.json"),
      json({
        arm: "wsrc",
        task: "p1/task1",
        label: "wsrc__p1__task1",
        harness: BARE_HARNESS_DIGEST,
        runtime: "pi-durable",
        points: 10,
        total: 10,
        delivered: true,
        cut: [],
        peeked: [],
        rubricHash: wrapRubHash,
      }),
    );
    mkdirSync(join(wrapOut, "judged-meta"), { recursive: true });
    writeFileSync(
      join(wrapOut, "judged-meta", "wsrc.condition.json"),
      json({
        arm: "wsrc",
        harness: BARE_HARNESS_DIGEST,
        condition: "pi-durable",
        cap: MAX_CHARS_PER_FILE,
        rubrics: { "p1/task1": wrapRubHash },
        inputs: { "p1/task1": "d".repeat(64) },
      }),
    );
    mkdirSync(join(wrapOut, "comparisons", "wrap-c1"), { recursive: true });
    writeFileSync(
      join(wrapOut, "comparisons", "wrap-c1", "terms.json"),
      json({
        id: "wrap-c1",
        salt: "w",
        tasks: ["p1/task1"],
        sides: ["wsrc"],
        burned: [],
        primary: "points",
        level: 0.02,
        prediction: "p",
        confirm: true,
      }),
    );
    const wrapSubsetFile = join(wrapOut, "dataset", "p1", "task1", "eval_result", "subset.json");
    writeFileSync(wrapSubsetFile, json([{ rubric: "real rubric", weight: 10 }]));
    expect(() =>
      assertArmCondition({
        out: wrapOut,
        store: join(wrapOut, "dataset"),
        jb: wrapJb,
        armName: "wsrc-j1",
        harness: "again:wsrc",
        tasks: ["p1/task1"],
        expectedCondition: "pi-durable",
        cap: MAX_CHARS_PER_FILE,
        peer: undefined,
        rubricHashes: { "p1/task1": sha256OfFile(wrapSubsetFile) },
        inputHashes: { "p1/task1": "d".repeat(64) },
        hasOwnRollout: false,
        pi: false,
        rejudgeSourceArm: "wsrc",
      }),
    ).toThrow(/sealed for confirmation/u);

    expect(() =>
      assertArmCondition({
        out: piOut,
        store: join(piOut, "dataset"),
        jb: piJb,
        armName: regSide,
        harness: BARE_HARNESS_DIGEST,
        answerKeysHash: "e".repeat(64),
        tasks: [`${sealedProf}/task1`],
        expectedCondition: "pi-durable",
        cap: MAX_CHARS_PER_FILE,
        peer: undefined,
        rubricHashes: { [`${sealedProf}/task1`]: "c".repeat(64) },
        inputHashes: { [`${sealedProf}/task1`]: "d".repeat(64) },
        hasOwnRollout: true,
        pi: true,
      }),
    ).toThrow(/sealed for confirmation/u);
    const treeBlindCli = runSync([
      capturedExecPath,
      new URL("../studies/harness2/score.ts", import.meta.url).pathname,
      "tree",
      "--arm",
      "pi:base",
      "--name",
      d0,
      "--out",
      discOut,
      "--for",
      "darwin-arm64",
    ]);
    expect(treeBlindCli.exitCode).not.toBe(0);
    expect(decodeOutput(treeBlindCli.stderr)).toContain("blinded confirmation");

    const histConfirmOut = join(piPlace, "hist-confirm");
    mkdirSync(join(histConfirmOut, "comparisons", "old-conf"), { recursive: true });
    writeFileSync(
      join(histConfirmOut, "comparisons", "old-conf", "terms.json"),
      json({
        id: "old-conf",
        salt: "old",
        tasks: ["p1/task1"],
        sides: ["x111111r1"],
        burned: [],
        primary: "points",
        level: 0.02,
        prediction: "old",
        confirm: true,
      }),
    );
    expect(() =>
      assertArmCondition({
        out: histConfirmOut,
        store: join(histConfirmOut, "dataset"),
        armName: "other-arm",
        harness: BARE_HARNESS_DIGEST,
        tasks: ["p2/task1"],
        expectedCondition: "pi-durable",
        cap: MAX_CHARS_PER_FILE,
        peer: undefined,
        rubricHashes: { "p2/task1": "c".repeat(64) },
        inputHashes: { "p2/task1": "d".repeat(64) },
        hasOwnRollout: true,
        pi: true,
      }),
    ).not.toThrow();
    expect(() =>
      assertArmCondition({
        out: histConfirmOut,
        store: join(histConfirmOut, "dataset"),
        armName: "other-arm",
        harness: BARE_HARNESS_DIGEST,
        tasks: ["P1/task1"],
        expectedCondition: "pi-durable",
        cap: MAX_CHARS_PER_FILE,
        peer: undefined,
        rubricHashes: { "P1/task1": "c".repeat(64) },
        inputHashes: { "P1/task1": "d".repeat(64) },
        hasOwnRollout: true,
        pi: true,
      }),
    ).toThrow(/sealed for confirmation/u);
    expect(() =>
      assertArmCondition({
        out: discOut,
        store: join(discOut, "dataset"),
        armName: d0,
        harness: BARE_HARNESS_DIGEST,
        tasks: ["p1/task1"],
        expectedCondition: "pi-durable (alternate@low)",
        cap: MAX_CHARS_PER_FILE,
        peer: discSides.filter((s) => s !== d0).join(","),
        rubricHashes: { "p1/task1": "c".repeat(64) },
        inputHashes: { "p1/task1": "d".repeat(64) },
        hasOwnRollout: true,
        pi: true,
      }),
    ).toThrow(/sealed for confirmation/u);
  }, 120_000);

  it("covers Round 17 confirmation aliases, legacy tree sealing, portable distinctness, blind redaction, sweep seal, judgeHash, symlinked summaries, peer locks, and rubricDefHashes", () => {
    const r17 = join(root, "r17-compare");
    const discOut = join(r17, "disc-out");
    const sealedProf = "prof9";
    const arm1 = `pi:camp@${"1".repeat(64)}`;
    const arm2 = `pi:camp@${"2".repeat(64)}`;
    fixTerms({
      out: discOut,
      id: "disc-c1",
      arms: [arm1, "pi:base"],
      repeats: 2,
      salt: "disc-s",
      prediction: "seal check",
      tasks: [`${sealedProf}/task1`, `${sealedProf}/task2`, "p2/task1", "p2/task2", "p3/task1", "p3/task2"],
      burned: [],
      baseline: "pi:base",
      minGain: 2,
      confirm: true,
    });
    const discTerms = capturedJsonParse(
      readFileSync(join(discOut, "comparisons", "disc-c1", "terms.json"), "utf8"),
    );
    const d0 =
      (isRecord(discTerms) && Array.isArray(discTerms.sides) ? discTerms.sides.filter(isString) : [])[0] ??
      "";

    expect(() => armOf(join(discOut, "dataset"), `x/../eval_${d0}`)).toThrow(/plain label/u);
    const aliasLevels = compare(
      "levels",
      "--dataset",
      join(discOut, "dataset"),
      "--of",
      `x/../eval_${d0}`,
      "--of",
      d0,
    );
    expect(aliasLevels.exitCode).not.toBe(0);

    mkdirSync(join(discOut, "trees", d0, "harness"), { recursive: true });
    writeFileSync(join(discOut, "trees", d0, "harness", "CLAUDE.md"), "# guide\n");
    const legacyTreeCli = runSync([
      capturedExecPath,
      new URL("../studies/harness2/score.ts", import.meta.url).pathname,
      "tree",
      "--arm",
      `tree:${join(discOut, "trees", d0, "harness")}`,
      "--name",
      "unrelated-probe",
      "--out",
      join(r17, "other-store"),
      "--for",
      "darwin-arm64",
    ]);
    expect(legacyTreeCli.exitCode).not.toBe(0);
    expect(decodeOutput(legacyTreeCli.stderr)).toContain("blinded confirmation");

    expect(() =>
      fixTerms({
        out: join(r17, "same-portable"),
        id: "same-port",
        arms: [arm1, arm2],
        repeats: 2,
        salt: "sp",
        prediction: "identical portable rejected",
        tasks: ["p1/task1", "p1/task2", "p2/task1", "p2/task2", "p3/task1", "p3/task2"],
        burned: [],
        baseline: arm2,
        minGain: 2,
        confirm: true,
        armDigests: {
          [arm1]: "1".repeat(64),
          [arm2]: "2".repeat(64),
        },
        portableDigests: {
          [arm1]: "3".repeat(64),
          [arm2]: "3".repeat(64),
        },
      }),
    ).toThrow(/identical effective portable harness/u);

    const blindLockOut = join(r17, "blind-lock-redact");
    mkdirSync(join(blindLockOut, "judged-meta"), { recursive: true });
    const secretH = "9".repeat(64);
    const otherH = "8".repeat(64);
    writeFileSync(
      join(blindLockOut, "judged-meta", "x111111r1.condition.json"),
      json({
        arm: "x111111r1",
        harness: secretH,
        condition: "pi-durable",
        cap: MAX_CHARS_PER_FILE,
        rubrics: {},
        inputs: {},
      }),
    );
    let blindErr = "";
    try {
      assertArmCondition({
        out: blindLockOut,
        store: join(blindLockOut, "dataset"),
        armName: "x111111r1",
        harness: otherH,
        tasks: ["p1/task1"],
        expectedCondition: "pi-durable",
        cap: MAX_CHARS_PER_FILE,
        peer: undefined,
        rubricHashes: { "p1/task1": "c".repeat(64) },
        blind: true,
        hasOwnRollout: true,
        pi: true,
      });
    } catch (error) {
      blindErr = errorMessage(error);
    }
    expect(blindErr).toContain("disagrees with registered harness commitment");
    expect(blindErr).not.toContain(secretH.slice(0, 8));
    expect(blindErr).not.toContain(otherH.slice(0, 8));

    const sweepJb = join(r17, "sweep-seal-jb");
    mkdirSync(join(sweepJb, "dataset", "main", sealedProf, "task1", "task_folder"), { recursive: true });
    writeFileSync(
      join(sweepJb, "dataset", "main", sealedProf, "task1", "task_folder", "TASK_INSTRUCTIONS.txt"),
      "task\n",
    );
    const sectionsFile = join(r17, "sections.json");
    writeFileSync(
      sectionsFile,
      json({
        work: "work",
        inv_levers: "inv",
        dom_levers: "dom",
        yardstick: "yard",
        domain_guidance: "guide",
      }),
    );
    const sweepRes = runSync([
      capturedExecPath,
      new URL("../studies/harness2/jobbench.ts", import.meta.url).pathname,
      "sweep",
      "--jb",
      sweepJb,
      "--out",
      discOut,
      "--sections",
      sectionsFile,
      "--tasks",
      `${sealedProf}/task1`,
      "--dry-run",
    ]);
    expect(sweepRes.exitCode).not.toBe(0);
    expect(decodeOutput(sweepRes.stderr)).toContain("sealed for confirmation");

    const judgeJb = join(r17, "judge-hash-jb");
    mkdirSync(join(judgeJb, "eval"), { recursive: true });
    writeFileSync(join(judgeJb, "eval", "judge.py"), "def main(): return 1\n");
    const jh1 = judgeHashOf(judgeJb);
    expect(jh1).toMatch(/^[0-9a-f]{64}$/u);
    writeFileSync(join(judgeJb, "eval", "helper.py"), "X = 2\n");
    const jh2 = judgeHashOf(judgeJb);
    expect(jh2).not.toBe(jh1);

    const symConfirm = join(r17, "sym-confirm");
    const symTasks = ["p1/task1", "p1/task2", "p2/task1", "p2/task2", "p3/task1", "p3/task2"];
    const symRubricH = "e".repeat(64);
    const symInputH = "f".repeat(64);
    fixTerms({
      out: symConfirm,
      id: "sym-c1",
      arms: [arm1, "pi:base"],
      repeats: 2,
      salt: "sym-s",
      prediction: "reject symlinked summary and bad peer/input",
      tasks: symTasks,
      burned: [],
      baseline: "pi:base",
      minGain: 2,
      confirm: true,
      rubricHashes: Object.fromEntries(symTasks.map((t) => [t, symRubricH])),
      inputHashes: Object.fromEntries(symTasks.map((t) => [t, symInputH])),
      ...(jh1 === null ? {} : { judgeHash: jh1 }),
    });
    const symTerms = capturedJsonParse(
      readFileSync(join(symConfirm, "comparisons", "sym-c1", "terms.json"), "utf8"),
    );
    const symSides =
      isRecord(symTerms) && Array.isArray(symTerms.sides) ? symTerms.sides.filter(isString) : [];
    const symDigests = capturedJsonParse(
      readFileSync(join(symConfirm, "comparisons", "sym-c1", "arm-digests.json"), "utf8"),
    );
    mkdirSync(join(symConfirm, "judged-meta"), { recursive: true });
    for (const s of symSides) {
      const rawH = isRecord(symDigests) ? symDigests[s.replace(/r\d+$/u, "")] : undefined;
      const h = isString(rawH) ? rawH : BARE_HARNESS_DIGEST;
      writeFileSync(
        join(symConfirm, "judged-meta", `${s}.condition.json`),
        json({
          arm: s,
          harness: h,
          portableHarness: h,
          condition: "pi-durable",
          cap: MAX_CHARS_PER_FILE,
          peer: symSides.filter((o) => o !== s).join(","),
          rubrics: Object.fromEntries(symTasks.map((t) => [t, symRubricH])),
          inputs: Object.fromEntries(symTasks.map((t) => [t, symInputH])),
          judgeHash: jh1,
        }),
      );
      mkdirSync(join(symConfirm, "judged", s), { recursive: true });
      for (const t of symTasks) {
        grade(symConfirm, s, t, [[10, 8]]);
        const slug = t.replace("/", "__");
        const outDir = join(symConfirm, "dataset", t, "model_output", `${s}__${slug}`);
        mkdirSync(outDir, { recursive: true });
        writeFileSync(join(outDir, "out.txt"), "ok\n");
        const evalDir = join(symConfirm, "dataset", t, "eval_result", `eval_${s}__${slug}`);
        writeFileSync(
          join(evalDir, "judge-meta.json"),
          json({
            detailsDigest: sha256OfFile(join(evalDir, "x_judge.json")),
            rubricHash: symRubricH,
            ...(jh1 === null ? {} : { judgeHash: jh1 }),
            effort: "medium",
            cap: MAX_CHARS_PER_FILE,
            outputDigest: hashJsonValue(treeContent(outDir)),
            peeked: [],
            cut: [],
          }),
        );
        writeFileSync(
          join(symConfirm, "judged", s, `${slug}.json`),
          json({
            arm: s,
            task: t,
            label: `${s}__${slug}`,
            harness: h,
            portableHarness: h,
            runtime: "pi-durable",
            points: 8,
            total: 10,
            criteriaPassed: 1,
            criteriaTotal: 2,
            rubricHash: symRubricH,
            solveUsd: 1,
            judgeUsd: 1,
            delivered: true,
            cut: [],
            peeked: [],
          }),
        );
      }
    }
    expect(incompleteBlindConfirmSides(symConfirm).size).toBe(0);
    const firstSide = symSides[0] ?? "";
    const firstMetaPath = join(
      symConfirm,
      "dataset",
      "p1/task1",
      "eval_result",
      `eval_${firstSide}__p1__task1`,
      "judge-meta.json",
    );
    const savedJudgeHashMeta = readFileSync(firstMetaPath, "utf8");
    const parsedJudgeHashMeta = capturedJsonParse(savedJudgeHashMeta);
    if (isRecord(parsedJudgeHashMeta)) {
      const { judgeHash: _omitted, ...noJudgeHashMeta } = parsedJudgeHashMeta;
      writeFileSync(firstMetaPath, json(noJudgeHashMeta));
      expect(incompleteBlindConfirmSides(symConfirm).size).toBe(symSides.length);
      expect(() => readLines(symConfirm, "sym-c1", { unblind: true })).toThrow(/judge-meta/u);
      writeFileSync(firstMetaPath, json({ ...noJudgeHashMeta, judgeHash: "f".repeat(64) }));
      expect(incompleteBlindConfirmSides(symConfirm).size).toBe(symSides.length);
      expect(() => readLines(symConfirm, "sym-c1", { unblind: true })).toThrow(/judge-meta/u);
      writeFileSync(firstMetaPath, savedJudgeHashMeta);
    }
    expect(incompleteBlindConfirmSides(symConfirm).size).toBe(0);
    const realSum = join(symConfirm, "judged", firstSide, "p1__task1.json");
    const savedSum = readFileSync(realSum, "utf8");
    writeFileSync(join(symConfirm, "external-sum.json"), savedSum);
    rmSync(realSum);
    symlinkSync(join(symConfirm, "external-sum.json"), realSum);
    expect(incompleteBlindConfirmSides(symConfirm).has(firstSide)).toBe(true);
    expect(() => readLines(symConfirm, "sym-c1", { unblind: true })).toThrow(/symlinked/u);
    rmSync(realSum);
    writeFileSync(realSum, savedSum);

    const lockPath0 = join(symConfirm, "judged-meta", `${firstSide}.condition.json`);
    const savedLock0 = readFileSync(lockPath0, "utf8");
    const badInputLock = capturedJsonParse(savedLock0);
    if (isRecord(badInputLock) && isRecord(badInputLock.inputs)) {
      badInputLock.inputs["p1/task1"] = "0".repeat(64);
      writeFileSync(lockPath0, json(badInputLock));
    }
    expect(incompleteBlindConfirmSides(symConfirm).has(firstSide)).toBe(true);
    writeFileSync(lockPath0, savedLock0);

    const badPeerLock = capturedJsonParse(savedLock0);
    if (isRecord(badPeerLock)) {
      badPeerLock.peer = "unrelated-arm";
      writeFileSync(lockPath0, json(badPeerLock));
    }
    expect(incompleteBlindConfirmSides(symConfirm).has(firstSide)).toBe(true);
    expect(() => readLines(symConfirm, "sym-c1", { unblind: true })).toThrow(/peer lock disagrees/u);
    writeFileSync(lockPath0, savedLock0);

    const badMetaPath = join(
      symConfirm,
      "dataset",
      "p1/task1",
      "eval_result",
      `eval_${firstSide}__p1__task1`,
      "judge-meta.json",
    );
    const savedMeta = readFileSync(badMetaPath, "utf8");
    const badMetaObj = capturedJsonParse(savedMeta);
    if (isRecord(badMetaObj)) {
      badMetaObj.rubricDefHashes = "not-an-array";
      writeFileSync(badMetaPath, json(badMetaObj));
    }
    const secondSide = symSides[1] ?? "";
    const rejName = `${firstSide}-j1`;
    const rejIdxDir = join(symConfirm, "rejudged", rejName);
    mkdirSync(rejIdxDir, { recursive: true });
    const rejIdxPath = join(rejIdxDir, "p1__task1.json");
    writeFileSync(
      rejIdxPath,
      json({
        sourceRubricHash: symRubricH,
        rubrics: [{ weight: 10 }],
        indexes: [0],
        sourceDefHashes: { "0": "a".repeat(64) },
      }),
    );
    grade(symConfirm, rejName, "p1/task1", [[10, 8]]);
    const rejEval = join(symConfirm, "dataset", "p1/task1", "eval_result", `eval_${rejName}__p1__task1`);
    const rejOut = join(symConfirm, "dataset", "p1/task1", "model_output", `${rejName}__p1__task1`);
    mkdirSync(rejOut, { recursive: true });
    writeFileSync(join(rejOut, "out.txt"), "ok\n");
    writeFileSync(
      join(rejEval, "judge-meta.json"),
      json({
        detailsDigest: sha256OfFile(join(rejEval, "x_judge.json")),
        rubricHash: sha256OfFile(rejIdxPath),
        ...(jh1 === null ? {} : { judgeHash: jh1 }),
        effort: "medium",
        cap: MAX_CHARS_PER_FILE,
        outputDigest: hashJsonValue(treeContent(rejOut)),
        peeked: [],
        cut: [],
      }),
    );
    writeFileSync(
      join(symConfirm, "judged-meta", `${rejName}.condition.json`),
      json({
        arm: rejName,
        harness: `again:${firstSide}`,
        condition: "claude-code",
        cap: MAX_CHARS_PER_FILE,
        ...(jh1 === null ? {} : { judgeHash: jh1 }),
        rubrics: { "p1/task1": sha256OfFile(rejIdxPath) },
      }),
    );
    mkdirSync(join(symConfirm, "judged", rejName), { recursive: true });
    writeFileSync(
      join(symConfirm, "judged", rejName, "p1__task1.json"),
      json({
        arm: rejName,
        task: "p1/task1",
        label: `${rejName}__p1__task1`,
        harness: `again:${firstSide}`,
        points: 8,
        total: 10,
        criteriaPassed: 1,
        criteriaTotal: 2,
        rubricHash: sha256OfFile(rejIdxPath),
        solveUsd: 0,
        judgeUsd: 1,
        delivered: true,
        cut: [],
        peeked: [],
      }),
    );
    expect(() => agreeLines(symConfirm, [firstSide, secondSide], 1)).toThrow(/rubricDefHashes is malformed/u);
    writeFileSync(badMetaPath, savedMeta);

    const deepPkg = join(
      symConfirm,
      "trees",
      firstSide,
      "harness",
      ".toolchain",
      "lib",
      "python3.12",
      "site-packages",
      "pkg",
      "sub",
    );
    mkdirSync(deepPkg, { recursive: true });
    expect(isBlindedTreeDir(join(r17, "other-out"), deepPkg)).toBe(true);

    const peerLockFile = join(symConfirm, "judged-meta", `${firstSide}.condition.json`);
    const savedPeerLock = readFileSync(peerLockFile, "utf8");
    const parsedPeerLock = capturedJsonParse(savedPeerLock);
    if (isRecord(parsedPeerLock)) {
      const { peer: _drop, ...noPeer } = parsedPeerLock;
      writeFileSync(peerLockFile, json(noPeer));
    }
    expect(incompleteBlindConfirmSides(symConfirm).has(firstSide)).toBe(true);
    expect(() => readLines(symConfirm, "sym-c1", { unblind: true })).toThrow(/missing required peer lock/u);
    writeFileSync(peerLockFile, savedPeerLock);

    const scaleStore = join(r17, "scale-confirm");
    const scaleJb = join(r17, "scale-jb");
    for (const p of ["p1", "p2", "p3"]) {
      for (const n of ["task1", "task2"]) {
        mkdirSync(join(scaleJb, "dataset", "main", p, n, "task_folder"), { recursive: true });
        writeFileSync(join(scaleJb, "dataset", "main", p, n, "task_folder", "TASK_INSTRUCTIONS.txt"), "Go\n");
        writeFileSync(
          join(scaleJb, "dataset", "main", p, n, "RUBRICS.json"),
          JSON.stringify([{ rubric: "ok", weight: 10 }]),
        );
      }
    }
    mkdirSync(join(scaleJb, "eval"), { recursive: true });
    writeFileSync(join(scaleJb, "eval", "judge.py"), "# judge\n");
    const scaleTasks = ["p1/task1", "p1/task2", "p2/task1", "p2/task2", "p3/task1", "p3/task2"];
    const scRubrics: Record<string, string> = Object.fromEntries(scaleTasks.map((t) => [t, "c".repeat(64)]));
    const scInputs: Record<string, string> = Object.fromEntries(scaleTasks.map((t) => [t, "d".repeat(64)]));
    const scJudgeHash = judgeHashOf(scaleJb) ?? "e".repeat(64);
    fixTerms(
      terms(scaleStore, "scale-c1", {
        arms: [`pi:cand@${"a".repeat(64)}`, "pi:base"],
        baseline: "pi:base",
        minGain: 5,
        repeats: 2,
        confirm: true,
        tasks: scaleTasks,
        burned: [],
        rubricHashes: scRubrics,
        inputHashes: scInputs,
        judgeHash: scJudgeHash,
      }),
    );
    const { sides: scSides, key: scKey } = registeredSides(scaleStore, "scale-c1");
    mkdirSync(join(scaleStore, "judged-meta"), { recursive: true });
    for (const side of scSides) {
      const h = scKey.get(side.replace(/r\d+$/u, "")) === "pi:base" ? BARE_HARNESS_DIGEST : "a".repeat(64);
      writeFileSync(
        join(scaleStore, "judged-meta", `${side}.condition.json`),
        json({
          arm: side,
          harness: h,
          condition: "pi-durable",
          cap: MAX_CHARS_PER_FILE,
          peer: scSides.filter((s) => s !== side).join(","),
          judgeHash: scJudgeHash,
          rubrics: scRubrics,
          inputs: scInputs,
        }),
      );
      mkdirSync(join(scaleStore, "judged", side), { recursive: true });
      for (const task of scaleTasks) {
        const [g, n] = task.split("/");
        const weight = side === scSides[0] && task === "p1/task1" ? 20 : 10;
        grade(scaleStore, side, task, [[weight, 8]]);
        const outDir = join(
          scaleStore,
          "dataset",
          String(g),
          String(n),
          "model_output",
          `${side}__${g}__${n}`,
        );
        mkdirSync(outDir, { recursive: true });
        writeFileSync(join(outDir, "out.md"), "ok\n");
        const evDir = join(
          scaleStore,
          "dataset",
          String(g),
          String(n),
          "eval_result",
          `eval_${side}__${g}__${n}`,
        );
        const taskRubric = scRubrics[task] ?? "";
        writeFileSync(
          join(evDir, "judge-meta.json"),
          json({
            detailsDigest: sha256OfFile(join(evDir, "x_judge.json")),
            outputDigest: hashJsonValue(treeContent(outDir)),
            rubricHash: taskRubric,
            judgeHash: scJudgeHash,
            effort: "medium",
            cap: MAX_CHARS_PER_FILE,
          }),
        );
        writeFileSync(
          join(scaleStore, "judged", side, `${g}__${n}.json`),
          json({
            arm: side,
            task,
            label: `${side}__${g}__${n}`,
            harness: h,
            runtime: "pi-durable",
            rubricHash: taskRubric,
            peeked: [],
            delivered: true,
            points: 8,
            total: weight,
          }),
        );
      }
    }
    expect(incompleteBlindConfirmSides(scaleStore).size).toBe(scSides.length);

    const symLinkStore = join(r17, "symlink-comp-store");
    mkdirSync(join(symLinkStore, "comparisons"), { recursive: true });
    symlinkSync(join(scaleStore, "comparisons", "scale-c1"), join(symLinkStore, "comparisons", "scale-c1"));
    expect(() => incompleteBlindConfirmSides(symLinkStore)).toThrow(/symlinked comparison registration/u);
    expect(() => registeredBlindConfirmSides(symLinkStore)).toThrow(/symlinked comparison registration/u);
    expect(() => readLines(symLinkStore, "scale-c1", { unblind: false })).toThrow(
      /comparison registration must be a real directory/u,
    );

    const sweepResStore = join(r17, "sweep-res-store");
    reserveSweepProfessions(sweepResStore, ["p1/task1"]);
    expect(() => reserveSweepProfessions(sweepResStore, ["./p1/task1"])).toThrow(
      /malformed JobBench task id/u,
    );
    expect(() =>
      fixTerms(
        terms(sweepResStore, "c-after-sweep", {
          arms: [`pi:cand@${"a".repeat(64)}`, "pi:base"],
          baseline: "pi:base",
          minGain: 5,
          repeats: 2,
          confirm: true,
          tasks: scaleTasks,
          burned: [],
        }),
      ),
    ).toThrow(/already sealed.*p1/u);

    const blindDeriveTree = join(symConfirm, "trees", firstSide);
    mkdirSync(join(blindDeriveTree, "harness", "agent"), { recursive: true });
    writeFileSync(join(blindDeriveTree, "harness", "agent", "BUILT_AGENTS.md"), "# Blind\n");
    const deriveGuide = join(r17, "derive-guide.md");
    writeFileSync(deriveGuide, "# New guide\n");
    expect(() => deriveTree(blindDeriveTree, deriveGuide, join(r17, "derived-direct"))).toThrow(
      /blinded confirmation/u,
    );
    const blindAlias = join(r17, "blind-derive-alias");
    symlinkSync(blindDeriveTree, blindAlias);
    expect(() => deriveTree(blindAlias, deriveGuide, join(r17, "derived-alias"))).toThrow(
      /blinded confirmation/u,
    );

    const badPlanStore = join(r17, "bad-plan-store");
    const badPlanJb = join(r17, "bad-plan-jb");
    mkdirSync(join(badPlanJb, "eval"), { recursive: true });
    writeFileSync(join(badPlanJb, "eval", "judge.py"), "print('ok')\n");
    for (const task of ["p1/task1", "p1/task2", "p2/task1", "p2/task2"]) {
      mkdirSync(join(badPlanJb, "dataset", "main", task, "task_folder"), { recursive: true });
      writeFileSync(
        join(badPlanJb, "dataset", "main", task, "task_folder", "TASK_INSTRUCTIONS.txt"),
        "Do.\n",
      );
      writeFileSync(
        join(badPlanJb, "dataset", "main", task, "RUBRICS.json"),
        json([{ rubric: "r", weight: 10 }]),
      );
    }
    const badPlan = compare(
      "plan",
      "--out",
      badPlanStore,
      "--id",
      "bad-eff",
      "--jb",
      badPlanJb,
      "--arm",
      "pi:base",
      "--arm",
      "pi:starter",
      "--baseline",
      "pi:base",
      "--min-gain",
      "2",
      "--judge-effort",
      "bogus-effort",
      "--count",
      "2",
      "--salt",
      "s-bad",
      "--predict",
      "fail",
      "--burned",
      "",
      "--confirm",
    );
    expect(badPlan.exitCode).not.toBe(0);
    expect(decodeOutput(badPlan.stderr)).toContain("--judge-effort takes one of");
    expect(existsSync(join(badPlanStore, "comparisons", "bad-eff"))).toBe(false);
    expect(existsSync(join(badPlanStore, "confirm-sealed.json"))).toBe(false);

    symlinkSync(join(badPlanJb, "dataset", "main", "p1"), join(badPlanJb, "dataset", "main", "alias_p1"));
    const sweepSections = join(r17, "sweep-sec.json");
    writeFileSync(
      sweepSections,
      json({
        work: "a",
        inv_levers: "b",
        dom_levers: "c",
        yardstick: "d",
        domain_guidance: "e",
      }),
    );
    const aliasSweep = runSync([
      capturedExecPath,
      join(import.meta.dir, "..", "studies", "harness2", "jobbench.ts"),
      "sweep",
      "--tasks",
      "alias_p1/task1",
      "--out",
      sweepResStore,
      "--sections",
      sweepSections,
      "--jb",
      badPlanJb,
      "--dry-run",
    ]);
    expect(aliasSweep.exitCode).not.toBe(0);
    expect(decodeOutput(aliasSweep.stderr)).toContain("canonical benchmark task directory");

    const blindPlanAttempt = compare(
      "plan",
      "--out",
      join(r17, "blind-plan-probe"),
      "--id",
      "bp1",
      "--jb",
      badPlanJb,
      "--arm",
      "pi:base",
      "--arm",
      `pi:tree:${blindDeriveTree}`,
      "--baseline",
      "pi:base",
      "--min-gain",
      "2",
      "--count",
      "2",
      "--salt",
      "bp-s",
      "--predict",
      "fail",
      "--burned",
      "",
      "--confirm",
    );
    expect(blindPlanAttempt.exitCode).not.toBe(0);
    expect(decodeOutput(blindPlanAttempt.stderr)).toContain("belongs to a blinded confirmation");

    const blindReadText = readLines(symConfirm, "sym-c1", { unblind: false }).join("\n");
    expect(blindReadText).not.toContain("shell commands and the harness's programs");

    const nestedSymTask = join(badPlanJb, "dataset", "main", "p2", "task1", "task_folder", "notes.txt");
    symlinkSync(join(badPlanJb, "dataset", "main", "p1", "task1", "RUBRICS.json"), nestedSymTask);
    expect(canonicalBenchmarkTasks(badPlanJb)).not.toContain("p2/task1");
    rmSync(nestedSymTask);

    const badLevels = compare(
      "levels",
      "--of",
      firstSide,
      "--of",
      secondSide,
      "--dataset",
      join(symConfirm, "dataset"),
    );
    expect(badLevels.exitCode).toBe(0);
    const uncommDir = join(
      symConfirm,
      "dataset",
      "p1/task1",
      "eval_result",
      `eval_${firstSide}__p1__task1`,
      "x_judge.json",
    );
    const origJudgeTxt = readFileSync(uncommDir, "utf8");
    writeFileSync(
      uncommDir,
      origJudgeTxt.replace('"score":8', '"score":9').replace('"total_score":8', '"total_score":9'),
    );
    const tamperedLevels = compare(
      "levels",
      "--of",
      firstSide,
      "--of",
      secondSide,
      "--dataset",
      join(symConfirm, "dataset"),
    );
    expect(tamperedLevels.exitCode).not.toBe(0);
    writeFileSync(uncommDir, origJudgeTxt);

    const rejLockPath = join(symConfirm, "judged-meta", `${rejName}.condition.json`);
    const rejMetaPath = join(rejEval, "judge-meta.json");
    const savedRejLock = readFileSync(rejLockPath, "utf8");
    const savedRejMeta = readFileSync(rejMetaPath, "utf8");
    const diffRejLock = capturedJsonParse(savedRejLock);
    const diffRejMeta = capturedJsonParse(savedRejMeta);
    if (isRecord(diffRejLock) && isRecord(diffRejMeta)) {
      diffRejLock.judgeHash = "e".repeat(64);
      diffRejMeta.judgeHash = "e".repeat(64);
      writeFileSync(rejLockPath, json(diffRejLock));
      writeFileSync(rejMetaPath, json(diffRejMeta));
      expect(() => agreeLines(symConfirm, [firstSide, secondSide], 1)).toThrow(/judge evaluator hash/u);
      writeFileSync(rejLockPath, savedRejLock);
      writeFileSync(rejMetaPath, savedRejMeta);
    }

    const symRejOut = join(r17, "sym-rejudge-out");
    const extRej = join(r17, "ext-rejudge");
    mkdirSync(extRej, { recursive: true });
    mkdirSync(join(symRejOut, "dataset", "p1", "task1", "model_output", "a__p1__task1"), { recursive: true });
    writeFileSync(join(symRejOut, "dataset", "p1", "task1", "model_output", "a__p1__task1", "r.md"), "ok\n");
    symlinkSync(extRej, join(symRejOut, "rejudged"));
    expect(() =>
      prepareAgain({ out: symRejOut, jb: badPlanJb, label: "a", time: 1, task: "p1/task1", indexes: null }),
    ).toThrow(/symlink|escapes store root/u);

    const ordLevelsStore = join(r17, "ord-levels-scorer");
    cpSync(symConfirm, ordLevelsStore, { recursive: true });
    rmSync(join(ordLevelsStore, "comparisons"), { recursive: true, force: true });
    const ordFirstLock = join(ordLevelsStore, "judged-meta", `${firstSide}.condition.json`);
    const diffScorerLock = capturedJsonParse(readFileSync(ordFirstLock, "utf8"));
    if (isRecord(diffScorerLock)) {
      diffScorerLock.scorerCommit = "deadbeef";
      writeFileSync(ordFirstLock, json(diffScorerLock));
      const diffScorerLevels = compare(
        "levels",
        "--of",
        firstSide,
        "--of",
        secondSide,
        "--dataset",
        join(ordLevelsStore, "dataset"),
      );
      expect(diffScorerLevels.exitCode).not.toBe(0);
      expect(decodeOutput(diffScorerLevels.stderr)).toContain("scorer revision");
    }
    const evalDriftJb = join(r17, "eval-drift-jb");
    cpSync(badPlanJb, evalDriftJb, { recursive: true });
    const driftRubrics = join(evalDriftJb, "dataset", "main", "p1", "task1", "RUBRICS.json");
    mkdirSync(join(evalDriftJb, "dataset", "main", "p1", "task1"), { recursive: true });
    writeFileSync(driftRubrics, json([{ weight: 10, criterion: "c1" }]));
    const driftRubricH = sha256OfFile(driftRubrics);
    mkdirSync(join(evalDriftJb, "eval"), { recursive: true });
    writeFileSync(join(evalDriftJb, "eval", "judge.py"), "print('changed-evaluator')\n");
    const ordRejStore = join(r17, "ord-rejudge-eval-drift");
    cpSync(symConfirm, ordRejStore, { recursive: true });
    rmSync(join(ordRejStore, "comparisons"), { recursive: true, force: true });
    const ordRejLockPath = join(ordRejStore, "judged-meta", `${firstSide}.condition.json`);
    const ordRejLock = capturedJsonParse(readFileSync(ordRejLockPath, "utf8"));
    const ordRejMetaPath = join(
      ordRejStore,
      "dataset",
      "p1",
      "task1",
      "eval_result",
      `eval_${firstSide}__p1__task1`,
      "judge-meta.json",
    );
    const ordRejMeta = capturedJsonParse(readFileSync(ordRejMetaPath, "utf8"));
    const ordRejSumPath = join(ordRejStore, "judged", firstSide, "p1__task1.json");
    const ordRejSum = capturedJsonParse(readFileSync(ordRejSumPath, "utf8"));
    if (isRecord(ordRejLock) && isRecord(ordRejMeta) && isRecord(ordRejSum)) {
      ordRejLock.rubrics = {
        ...(isRecord(ordRejLock.rubrics) ? ordRejLock.rubrics : {}),
        "p1/task1": driftRubricH,
      };
      ordRejMeta.rubricHash = driftRubricH;
      ordRejSum.rubricHash = driftRubricH;
      writeFileSync(ordRejLockPath, json(ordRejLock));
      writeFileSync(ordRejMetaPath, json(ordRejMeta));
      writeFileSync(ordRejSumPath, json(ordRejSum));
    }
    const rejMismatchPre = compare(
      "rejudge",
      "--of",
      firstSide,
      "--times",
      "1",
      "--salt",
      "r21-eval",
      "--tasks",
      "p1/task1",
      "--out",
      ordRejStore,
      "--jb",
      evalDriftJb,
      "--api-base",
      "http://127.0.0.1:9/v1",
      "--dry-run",
    );
    expect(rejMismatchPre.exitCode).not.toBe(0);
    expect(decodeOutput(rejMismatchPre.stderr)).toContain("disagrees with original lock");

    const noJudgeHashLock = capturedJsonParse(readFileSync(ordRejLockPath, "utf8"));
    const noJudgeHashMeta = capturedJsonParse(readFileSync(ordRejMetaPath, "utf8"));
    if (isRecord(noJudgeHashLock) && isRecord(noJudgeHashMeta)) {
      const { judgeHash: _droppedL, ...withoutLockHash } = noJudgeHashLock;
      const { judgeHash: _droppedM, ...withoutMetaHash } = noJudgeHashMeta;
      writeFileSync(ordRejLockPath, json(withoutLockHash));
      writeFileSync(ordRejMetaPath, json(withoutMetaHash));
    }
    const rejNoHashPre = compare(
      "rejudge",
      "--of",
      firstSide,
      "--times",
      "1",
      "--salt",
      "r22-nohash",
      "--tasks",
      "p1/task1",
      "--out",
      ordRejStore,
      "--jb",
      evalDriftJb,
      "--api-base",
      "http://127.0.0.1:9/v1",
      "--dry-run",
    );
    expect(rejNoHashPre.exitCode).not.toBe(0);
    expect(decodeOutput(rejNoHashPre.stderr)).toContain("original lock");

    const dangSealOut = join(r17, "dang-seal-out");
    mkdirSync(dangSealOut, { recursive: true });
    symlinkSync(join(r17, "missing-sealed.json"), join(dangSealOut, "sealed-professions.json"));
    expect(() => assertSealedProfessionsAllowed(dangSealOut, "any-arm", ["p1/task1"], undefined)).toThrow(
      /symlinked or non-regular sealed-professions/u,
    );

    const extraKeyOut = join(r17, "extra-key-terms");
    cpSync(symConfirm, extraKeyOut, { recursive: true });
    const extraTermsPath = join(extraKeyOut, "comparisons", "sym-c1", "terms.json");
    const extraTermsObj = capturedJsonParse(readFileSync(extraTermsPath, "utf8"));
    if (isRecord(extraTermsObj)) {
      writeFileSync(extraTermsPath, json({ ...extraTermsObj, extraField: "uncommitted" }));
      expect(() => readLines(extraKeyOut, "sym-c1", { unblind: false })).toThrow(/terms digest disagrees/u);
    }

    const blindAgreeOut = join(r17, "blind-agree-redact");
    cpSync(symConfirm, blindAgreeOut, { recursive: true });
    const badAgreeSumPath = join(blindAgreeOut, "judged", rejName, "p1__task1.json");
    const badAgreeSum = capturedJsonParse(readFileSync(badAgreeSumPath, "utf8"));
    if (isRecord(badAgreeSum)) {
      writeFileSync(badAgreeSumPath, json({ ...badAgreeSum, harness: "7".repeat(64) }));
    }
    let agreeErr = "";
    try {
      agreeLines(blindAgreeOut, [firstSide, secondSide], 1);
    } catch (error) {
      agreeErr = errorMessage(error);
    }
    expect(agreeErr).toContain("committed judged harness disagrees with lock");
    expect(agreeErr).not.toContain("7".repeat(8));
    expect(agreeErr).not.toContain(BARE_HARNESS_DIGEST.slice(0, 8));

    const corruptJudgedOut = join(r17, "corrupt-judged-plan");
    mkdirSync(join(corruptJudgedOut, "judged", "broken-arm"), { recursive: true });
    writeFileSync(join(corruptJudgedOut, "judged", "broken-arm", "p1__task1.json"), "{corrupt\n");
    expect(() =>
      fixTerms({
        out: corruptJudgedOut,
        id: "ok-plan",
        arms: ["a1", "a2"],
        repeats: 1,
        salt: "r23",
        prediction: "resilient perRollout",
        tasks: ["p1/task1"],
        burned: [],
      }),
    ).not.toThrow();
  }, 120_000);
});
