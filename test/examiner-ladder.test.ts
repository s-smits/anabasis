import { describe, expect, it } from "bun:test";
import { readFileSync } from "../src/meta/filesystem.ts";
import { drafting } from "../src/examiner/draft.ts";
import { DIFFICULTY_SCALE, GRADES } from "../src/examiner/difficulty.ts";
import { systemPrompt } from "../src/examiner/prompt.ts";
import { TIE_TOLERANCE } from "../src/kernel/compare.ts";

const DRAFTING = drafting(
  {
    limits: { wallSeconds: 60, turns: 1, puts: 1 },
    id: "d-1",
    log: "/nowhere/log.jsonl",
    prompt: "a domain",
    budget: { modelTurns: null, minutes: 30, solves: 2 },
    reading: async () => ({ faults: [], notes: [] }),
  },
  async (action) => await action(),
).system;

const EXAMINED =
  /buffer|ledger|invoice|reconcil|statist|regress|cohort|survey|codebook|truss|beam|column|esp32|gpio|pin map|microcontroller|kernel|memory.safety|overflow|double.free|C11|chemi|reaction|circuit|impedance|seating|guest|timetabl|roster/iu;

describe("the Examiner's ladder", () => {
  it("grades on lane 8's reach scale, word for word", () => {
    const lanes = readFileSync(".claude/skills/whole-run-investigation/references/lanes.md", "utf8");
    for (const grade of GRADES) expect(lanes).toContain(`- ${grade}`);
  });

  it("names no field a campaign examines, in the ladder or in the drafting prompt", () => {
    for (const text of [DIFFICULTY_SCALE, DRAFTING]) expect(EXAMINED.exec(text)).toBeNull();
  });

  it("shares the unified difficulty scale between writing and drafting sessions", () => {
    expect(systemPrompt()).toContain(DIFFICULTY_SCALE);
    expect(DRAFTING).toContain(DIFFICULTY_SCALE);
  });

  it("tells a drafting session the floor two valid answers are compared at, and the export that measures them", () => {
    expect(DRAFTING).toContain(`${String(TIE_TOLERANCE * 100)}%`);
    expect(DRAFTING).toContain("`objective`");
    expect(systemPrompt()).toContain("of the larger measure");
    expect(systemPrompt({ direction: "higher", scale: "unit" })).toContain("on the [0, 1] scale");
  });
});
