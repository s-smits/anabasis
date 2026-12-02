import { afterAll, describe, expect, it } from "bun:test";
import type { LogEvent } from "../src/kernel/log.ts";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { folderOf, passGapMs } from "../tools/runs/pulse-readers.ts";
import { READERS, readersFor } from "../tools/wri/derive.ts";
import {
  centerVectors,
  cleanErrorText,
  cleanTaskInput,
  dot,
  type Embed,
  ensureSidecar,
  medoidClusters,
  semanticLines,
} from "../tools/wri/semantics.ts";

const folders: string[] = [];
afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

function scratch(): string {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-semantics-")));
  folders.push(folder);
  return folder;
}

function unit(values: readonly number[]): Float32Array {
  const scale = Math.hypot(...values) || 1;
  return Float32Array.from(values, (val) => val / scale);
}

describe("semantic vector geometry and cleaning", () => {
  it("removes shared domain boilerplate via mean-centring while preserving clones", () => {
    const [s0, s1, s2, s3] = [0.95, 0.95, 0.95, 0.95] as const;
    const cloneA = unit([s0 + 0.1, s1 - 0.1, s2, s3]);
    const cloneB = unit([s0 + 0.105, s1 - 0.095, s2, s3]);
    const otherC = unit([s0 - 0.1, s1 + 0.1, s2 + 0.05, s3 - 0.05]);
    const otherD = unit([s0, s1, s2 - 0.1, s3 + 0.1]);

    expect(dot(cloneA, otherC)).toBeGreaterThan(0.95);
    const [c0, c1, c2] = centerVectors([cloneA, cloneB, otherC, otherD]);
    expect(c0 !== undefined && c1 !== undefined && c2 !== undefined).toBe(true);
    if (c0 === undefined || c1 === undefined || c2 === undefined) return;
    expect(dot(c0, c1)).toBeGreaterThan(0.99);
    expect(dot(c0, c2)).toBeLessThan(0.1);
  });

  it("clusters by centroid and picks the true medoid without transitive chaining", () => {
    const a = unit([1, 0, 0]);
    const b = unit([0.82, 0.57, 0]);
    const c = unit([0.35, 0.93, 0]);
    expect(dot(a, b)).toBeGreaterThan(0.8);
    expect(dot(b, c)).toBeGreaterThan(0.8);
    expect(dot(a, c)).toBeLessThan(0.5);

    const clusters = medoidClusters([a, b, c], 0.8);
    expect(clusters).toHaveLength(2);
    expect(clusters[0]?.members).toEqual([0, 1]);
    expect(clusters[1]?.members).toEqual([2]);
  });

  it("strips JSON noise, solve footers, paths, and numbers from inputs and errors", () => {
    expect(cleanTaskInput({ metric: "arop", n: 4200, ratio: 0.2178 })).toBe("metric arop n <N> ratio <N>");
    const rawErr = [
      "Traceback (most recent call last):",
      '  File "/tmp/work/solve_12/run.py", line 42, in <module>',
      "    df.to_excel(xw, 'ASR')",
      "IndexError: At least one sheet must be visible",
      "[Solve time used: 01:12 of 08:00. Turn 4 of 24]",
      "Command exited with status 1",
    ].join("\n");
    expect(cleanErrorText(rawErr)).toBe("IndexError: At least one sheet must be visible");
  });
});

describe("semanticLines dedupeCache and three surfaces", () => {
  const AT = "2026-12-02T12:00:00.000Z";

  function scriptedEmbed(basis: ReadonlyMap<string, Float32Array>, seen: string[]): Embed {
    return async (texts) => {
      seen.push(...texts);
      return texts.map((words) => {
        for (const [needle, vector] of basis) {
          if (words.includes(needle)) return vector;
        }
        return unit([0, 0, 0, 1]);
      });
    };
  }

  it("detects cross-family clones, split rulings, harness-only errors, caches incrementally, and hides task prose", async () => {
    const dir = scratch();
    const log = join(dir, "log.jsonl");
    const store = join(dir, "store");
    writeFileSync(log, "");

    const events: LogEvent[] = [
      {
        at: AT,
        kind: "task.proposed",
        data: {
          version: "t1",
          taskId: "t1",
          session: "x-1",
          family: "alpha",
          task: { taskId: "t1", family: "alpha", publicInput: "SECRET_PROMPT_ONE cohort survival" },
        },
      },
      {
        at: AT,
        kind: "task.proposed",
        data: {
          version: "t2",
          taskId: "t2",
          session: "x-1",
          family: "beta",
          task: { taskId: "t2", family: "beta", publicInput: "SECRET_PROMPT_TWO cohort survival" },
        },
      },
      {
        at: AT,
        kind: "task.proposed",
        data: {
          version: "t3",
          taskId: "t3",
          session: "x-2",
          family: "gamma",
          task: { taskId: "t3", family: "gamma", publicInput: "SECRET_PROMPT_THREE regression panel" },
        },
      },
      { at: AT, kind: "solve.finished", data: { solve: "s1", harness: "aaaaaaaa1111" } },
      { at: AT, kind: "solve.finished", data: { solve: "s2", harness: "aaaaaaaa1111" } },
      { at: AT, kind: "solve.finished", data: { solve: "s3", harness: "bbbbbbbb2222" } },
      {
        at: AT,
        kind: "referee.finding",
        data: { solve: "s1", task: "t1", ruling: "solver-fail", reason: "n_cohort mismatch 1999 vs 2000" },
      },
      {
        at: AT,
        kind: "referee.finding",
        data: {
          solve: "s2",
          task: "t2",
          ruling: "unclear",
          reason: "n_cohort discrepancy 1999 against 2000",
        },
      },
      ...Array.from({ length: 4 }, (_, i) => ({
        at: AT,
        kind: "solve.call" as const,
        data: {
          solve: i < 2 ? "s1" : "s2",
          isError: true,
          text: `IndexError: At least one sheet must be visible\n[Solve time used: 00:1${String(i)} of 08:00. Turn 1 of 10]`,
        },
      })),
      {
        at: AT,
        kind: "solve.call",
        data: { solve: "s1", isError: true, text: "ModuleNotFoundError: No module named 'lifelines'" },
      },
      {
        at: AT,
        kind: "solve.call",
        data: { solve: "s3", isError: true, text: "ModuleNotFoundError: No module named 'lifelines'" },
      },
    ];

    const basis = new Map<string, Float32Array>([
      ["cohort survival", unit([0.9, 0.4, 0, 0])],
      ["regression panel", unit([0.9, -0.4, 0.1, 0])],
      ["n_cohort", unit([0, 0, 1, 0])],
      ["At least one sheet", unit([0, 1, 0, 0.1])],
      ["lifelines", unit([0, -1, 0, 0.1])],
      ["new timeout", unit([0, 0, 0, -1])],
    ]);

    const firstSeen: string[] = [];
    const first = await semanticLines(log, events, {
      store,
      load: async () => scriptedEmbed(basis, firstSeen),
    });
    const textOut = first.join("\n");
    expect(textOut).toContain("cross-family clone: 2 tasks across 2 families (alpha, beta)");
    expect(textOut).toContain("split ruling: 2 on 2 tasks (solver-fail 1, unclear 1");
    expect(textOut).toContain("harness-only error: 4 calls across 2 solves (aaaaaaaa:4; kind IndexError)");
    expect(textOut).toContain(
      "error cluster: 2 calls across 2 solves (aaaaaaaa:1 bbbbbbbb:1; kind ModuleNotFoundError)",
    );
    expect(textOut).not.toContain("SECRET_PROMPT_ONE");
    expect(textOut).not.toContain("SECRET_PROMPT_TWO");
    expect(textOut).not.toContain("n_cohort");
    expect(textOut).not.toContain("At least one sheet");
    expect(firstSeen.length).toBeGreaterThan(0);

    let loadedAgain = false;
    const second = await semanticLines(log, events, {
      store,
      load: async () => {
        loadedAgain = true;
        return scriptedEmbed(basis, []);
      },
    });
    expect(loadedAgain).toBe(false);
    expect(second[0]).toContain("0 embedded,");

    const cacheDir = folderOf(store, log);
    const cacheFile = readdirSync(cacheDir).find((name) => name.startsWith("vectors-"));
    expect(cacheFile).toBeDefined();
    if (cacheFile === undefined) return;
    appendFileSync(join(cacheDir, cacheFile), "\n{torn json line\n");

    const thirdSeen: string[] = [];
    const appended: LogEvent[] = [
      ...events,
      { at: AT, kind: "solve.call", data: { solve: "s3", isError: true, text: "TimeoutError: new timeout" } },
    ];
    const third = await semanticLines(log, appended, {
      store,
      load: async () => scriptedEmbed(basis, thirdSeen),
    });
    expect(thirdSeen).toEqual(["TimeoutError: new timeout"]);
    expect(third[0]).toContain("1 embedded,");
  });

  it("degrades cleanly when the optional sidecar is uninstalled and respects pulse gap and --no-embed", async () => {
    const dir = scratch();
    const log = join(dir, "log.jsonl");
    const store = join(dir, "store");
    writeFileSync(log, "");
    const events: LogEvent[] = [
      { at: AT, kind: "solve.call", data: { solve: "s1", isError: true, text: "ValueError: bad" } },
    ];
    const lines = await semanticLines(log, events, { store, load: async () => null });
    expect(lines[0]).toContain("optional embed sidecar not installed");

    const sidecarDir = join(dir, "sidecar");
    expect(await ensureSidecar(sidecarDir, false)).toBeNull();
    expect(existsSync(join(sidecarDir, "package.json"))).toBe(false);

    expect(passGapMs(null)).toBe(130_000);
    expect(passGapMs(180)).toBe(130_000);
    expect(passGapMs(290)).toBe(240_000);
    expect(passGapMs(60)).toBe(30_000);

    expect(READERS.some((reader) => reader.name === "semantics" && reader.embeds === true)).toBe(true);
    expect(readersFor(true).some((reader) => reader.name === "semantics")).toBe(false);
    expect(readersFor(true).some((reader) => reader.name === "nearness")).toBe(true);
  });
});
