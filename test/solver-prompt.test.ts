import { describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { publicResource } from "../src/tools/answer.ts";
import type { NetworkReach } from "../src/tools/command.ts";
import { taskFiles } from "../src/kernel/task.ts";
import { firstTurn, seedHome, type SolvePromptContext, systemPrompt } from "../src/solver/prompt.ts";
import { DELIVERABLES } from "../src/kernel/answer-files.ts";

const HOME = "/scratch/solve-s1/home";

const TOLD: SolvePromptContext = {
  home: HOME,
  guide: null,
  wallSeconds: 7200,
  limits: { shellDefaultSeconds: 300, shellMaxSeconds: 900 },
  files: 0,
  network: "uv",
};

const caps = (
  over: Partial<NonNullable<SolvePromptContext["capabilities"]>> = {},
): NonNullable<SolvePromptContext["capabilities"]> => ({
  programs: [],
  libraries: [],
  envScript: false,
  docs: [],
  hasBuild: false,
  ...over,
});

function commandLimits(prompt: string): number[] {
  return (
    prompt
      .split("\n")
      .find((line) => line.startsWith("- A command "))
      ?.match(/\d+/gu)
      ?.map(Number) ?? []
  );
}

describe("the solver's system prompt", () => {
  it("names uv for Python packages where the wall found it, pip where it did not, and neither offline", () => {
    const told = (network: NetworkReach) => systemPrompt({ ...TOLD, network });
    for (const verb of ["uv add", "uv remove", "uv tree"]) expect(told("uv")).toContain(verb);
    expect(told("pip")).toContain("use pip for Python packages");
    expect(told("pip")).not.toContain("uv add");
    expect(told("unreached")).not.toMatch(/\buv\b|\bpip\b/u);
  });

  it("states the role, duty, working directory and wall facts without duplicating tool schemas or micro-rules", () => {
    const prompt = systemPrompt(TOLD);
    expect(prompt).toContain("coding assistant operating inside pi");
    for (const fact of ["Requirements are in INSTRUCTION.md.", "call submit", "120 minutes"]) {
      expect(prompt).toContain(fact);
    }
    expect(prompt).toContain(`<cwd>\n${HOME}\n</cwd>`);
    expect(prompt).toContain("$TMPDIR");
    expect(prompt).toContain("Commands have network access");
    expect(commandLimits(prompt)).toEqual([300, 900, 60]);
    expect(prompt).not.toContain("<tools>");
    expect(prompt).not.toContain("<rules>");
    expect(prompt).not.toContain("instead of cat or sed");
  });

  it("states the command limits and progressively injects grouped harness capabilities without host paths", () => {
    expect(systemPrompt(TOLD)).not.toContain("<harness_capabilities>");
    expect(systemPrompt(TOLD)).not.toContain("built on other tasks of related kinds");
    const prompt = systemPrompt({
      ...TOLD,
      limits: { shellDefaultSeconds: 30, shellMaxSeconds: 60 },
      capabilities: caps({ programs: ["inspect_table"] }),
    });
    expect(commandLimits(prompt)).toEqual([30, 60, 60]);
    for (const [wallSeconds, reserve] of [
      [300, 37],
      [480, 60],
      [7200, 60],
    ] as const) {
      expect(commandLimits(systemPrompt({ ...TOLD, wallSeconds }))).toEqual([300, 900, reserve]);
    }
    expect(prompt).toContain("Harness executables on PATH: `inspect_table`.");
    expect(prompt).toContain("built on other tasks of related kinds");
    expect(prompt).toContain("trust your check");
    expect(prompt).not.toContain("before writing custom code");
    expect(prompt).not.toContain("## CLI programs");

    const libOnly = systemPrompt({
      ...TOLD,
      capabilities: caps({ envScript: true, libraries: ["lib/anastat/survey.py", "R/fit.R"] }),
    });
    expect(libOnly).toContain("## Libraries and runtime environment");
    expect(libOnly).toContain("`$ANA_TOOLCHAIN/env.sh` is sourced automatically");
    expect(libOnly).toContain("Reusable files under `$ANA_TOOLCHAIN` (inspect with `read` or `bash`):");
    expect(libOnly).toContain("- `lib/anastat/`: `survey.py`");
    expect(libOnly).toContain("- `R/`: `fit.R`");
    expect(libOnly).not.toContain("## CLI programs");
    expect(libOnly).not.toContain("$ANA_TOOLCHAIN_BUILD");
    expect(systemPrompt({ ...TOLD, capabilities: caps({ hasBuild: true }) })).toContain(
      "$ANA_TOOLCHAIN_BUILD",
    );
    for (const [folders, rest] of [
      [8, 0],
      [9, 1],
    ] as const) {
      const libraries = Array.from({ length: folders }, (_, i) => `lib${String(i)}/fit.R`);
      const listed = systemPrompt({ ...TOLD, capabilities: caps({ libraries }) });
      expect(listed.split("`fit.R`")).toHaveLength(9);
      expect(/and (\d+) more/u.exec(listed)?.[1]).toBe(rest === 0 ? undefined : String(rest));
    }
  });
});

describe("what a solve opens with", () => {
  const task = {
    taskId: "t-1",
    family: "fixture",
    publicInput: { instruction: "Write the area.", base: 7 },
    hidden: { answer: "42" },
  };

  it("is the task's public part and its public resources, as the first message and as a file in the home", () => {
    const rules = publicResource("public rules", [{ id: "r1" }]);
    const opening = firstTurn(task, [rules, publicResource("house style", "Plain words.\n")]);
    expect(opening).toStartWith('Write the area.\n\n```json\n{\n  "base": 7\n}\n```');
    expect(opening).toMatch(
      /## public rules\n\n```json\n[^`]*"r1"[^`]*```\n\n## house style\n\nPlain words\.$/u,
    );
    const changed = { ...task, hidden: { answer: "different" } };
    expect(firstTurn(changed)).toBe(firstTurn(task));
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-prompt-home-")));
    try {
      expect(seedHome(home, task, [rules])).toEqual({ files: 0 });
      expect(readdirSync(home)).toEqual(["INSTRUCTION.md"]);
      expect(readFileSync(join(home, "INSTRUCTION.md"), "utf8")).toBe(`${firstTurn(task, [rules])}\n`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("writes each file the public input lists as that file, and nothing a row's path would put elsewhere", () => {
    const listed = {
      taskId: "t-2",
      family: "fixture",
      publicInput: {
        note: "the rows are data a practitioner is handed",
        files: [
          { path: "public/spec.json", text: '{"ok":true}' },
          { path: "data/sales.csv", text: "region,units\nnorth,3\n" },
          { path: "notes/memo.md", text: "# Memo\n" },
          { path: "book.xlsx", base64: "UEsDBA==" },
          { path: "pack.zip", entries: [{ path: "a.txt", text: "ok" }] },
          { path: "bad.bin", base64: "not valid base64!" },
          { path: "data", text: "a file where a folder already stands" },
          { path: "notes/memo.md/under", text: "a folder where a file already stands" },
          { path: "data/sales.csv", text: "a second row of one path" },
          { path: "nul\0.txt", text: "a name no file may have" },
          { path: `${"n".repeat(300)}.txt`, text: "a name past the length a file may have" },
          { path: "../outside.txt", text: "leaves the folder" },
          { path: "/etc/absolute.txt", text: "names a root" },
          { path: "data/../../climbs.txt", text: "leaves it by a detour" },
          { path: "no-content.txt" },
          { text: "no path" },
          "not a row",
        ],
      },
    };
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-prompt-files-")));
    try {
      expect(seedHome(home, listed, [])).toEqual({ files: 5 });
      expect(readFileSync(join(home, "public", "spec.json"), "utf8")).toBe('{"ok":true}');
      expect(readFileSync(join(home, "data", "sales.csv"), "utf8")).toBe("region,units\nnorth,3\n");
      expect(readFileSync(join(home, "notes", "memo.md"), "utf8")).toBe("# Memo\n");
      expect(readFileSync(join(home, "book.xlsx"))).toEqual(Buffer.from("UEsDBA==", "base64"));
      expect(readFileSync(join(home, "pack.zip")).subarray(0, 4)).toEqual(
        Buffer.from([0x50, 0x4b, 0x03, 0x04]),
      );
      for (const stray of [
        join(home, "public", "outside.txt"),
        join(home, "climbs.txt"),
        join(home, "public", "climbs.txt"),
        join(home, "no-content.txt"),
        join(home, "bad.bin"),
        join(home, "etc", "absolute.txt"),
      ]) {
        expect(existsSync(stray)).toBe(false);
      }
      const opening: unknown = JSON.parse(firstTurn(listed));
      const rows = listed.publicInput.files;
      expect(opening).toEqual({
        ...listed.publicInput,
        files: [
          { path: "public/spec.json", bytes: 11 },
          { path: "data/sales.csv", bytes: 21 },
          { path: "notes/memo.md", bytes: 7 },
          { path: "book.xlsx", bytes: 4 },
          { path: "pack.zip", bytes: readFileSync(join(home, "pack.zip")).length },
          ...rows.slice(5),
        ],
      });
      expect(firstTurn(listed)).not.toContain("region,units");
      expect(firstTurn(listed)).not.toContain("UEsDBA==");
      const other = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-prompt-files-")));
      try {
        const none = { ...listed, publicInput: { files: { "a.csv": "x" } } };
        expect(seedHome(other, none, [])).toEqual({ files: 0 });
        expect(readdirSync(other)).toEqual(["INSTRUCTION.md"]);
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("tells the solver where those files are only where a task has them", () => {
    expect(systemPrompt(TOLD)).not.toContain("task file");
    expect(systemPrompt({ ...TOLD, files: 2 })).toContain("with 2 task files in your working directory");
    expect(systemPrompt({ ...TOLD, files: 1 })).toContain("with 1 task file in your working directory");
  });

  it("caps taskFiles at exact DELIVERABLES.bytes without spilling past the byte ceiling", () => {
    const half = "a".repeat(DELIVERABLES.bytes / 2);
    const exact = taskFiles({
      files: [
        { path: "a.txt", text: half },
        { path: "b.txt", text: half },
        { path: "c.txt", text: "x" },
      ],
    });
    expect([...exact.keys()]).toEqual(["a.txt", "b.txt"]);
    const over = taskFiles({
      files: [
        { path: "a.txt", text: half },
        { path: "b.txt", text: `${half}x` },
      ],
    });
    expect([...over.keys()]).toEqual(["a.txt"]);
  });

  it("bounds oversized inline publicInput in firstTurn on UTF-8 boundaries and points to INSTRUCTION.md", () => {
    const huge = { taskId: "t-huge", family: "fixture", publicInput: { workspace: "€".repeat(30 * 1024) } };
    const message = firstTurn(huge);
    expect(message).toContain("read INSTRUCTION.md for the full instructions");
    expect(message).not.toContain("\uFFFD");
    expect(Buffer.byteLength(message, "utf8")).toBeLessThan(70 * 1024);
  });

  it("lists installed .toolchain/docs/ in <harness_capabilities> only when present", () => {
    expect(systemPrompt(TOLD)).not.toContain("## Reference docs");
    const withDocs = systemPrompt({ ...TOLD, capabilities: caps({ docs: ["audit.md"] }) });
    expect(withDocs).toContain("## Reference docs (`$ANA_HARNESS_DOCS`)");
    expect(withDocs).toContain("Installed docs: `audit.md`.");
  });
});
