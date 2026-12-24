import { describe, expect, it } from "bun:test";
import type { Contract } from "../src/kernel/contract.ts";
import { HOOK_NAMES } from "../src/meta/bundle-layout.ts";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { publicResource } from "../src/tools/answer.ts";
import type { NetworkReach } from "../src/tools/command.ts";
import { taskFiles } from "../src/kernel/task.ts";
import { firstTurn, seedHome, type SolvePromptContext, systemPrompt } from "../src/solver/prompt.ts";
import { DELIVERABLES } from "../src/kernel/answer-files.ts";

const CONTRACT: Contract = {
  answerFormat: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
  conventions: "",
  rules: [],
  scope: "Fixture.",
};
const HOME = "/scratch/solve-s1/home";

const TOLD: SolvePromptContext = {
  home: HOME,
  guide: null,
  wallSeconds: 7200,
  limits: { shellDefaultSeconds: 300, shellMaxSeconds: 900 },
  resources: 4,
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
  hooks: [],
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
    for (const fact of ["answer.json", "public/answer-format.json", "public/task.json", "120 minutes"]) {
      expect(prompt).toContain(fact);
    }
    expect(prompt).toMatch(/4 files.*public\/resources\//u);
    expect(systemPrompt({ ...TOLD, resources: 1 })).toContain("1 file under public/resources/");
    expect(systemPrompt({ ...TOLD, resources: 0 })).not.toContain("public/resources/");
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

    const told = HOOK_NAMES.map((name) => systemPrompt({ ...TOLD, capabilities: caps({ hooks: [name] }) }));
    for (const [at, line] of ["Before your first turn", "After a tool call", "`submit` looks"].entries())
      expect(told.map((each) => each.includes(line))).toEqual(HOOK_NAMES.map((_, nth) => nth === at));
    for (const each of told) expect(each).toContain("## What runs by itself");
    expect(systemPrompt({ ...TOLD, capabilities: caps({}) })).not.toContain("## What runs by itself");
  });
});

describe("what a solve opens with", () => {
  const task = { taskId: "t-1", family: "fixture", publicInput: { base: 7 }, hidden: { answer: "42" } };

  it("is the task's public part, as the first message and as files in the home with the answer's format", () => {
    expect(firstTurn(task)).toBe('Task t-1 (family fixture).\n\nPublic input:\n{\n  "base": 7\n}');
    const changed = { ...task, hidden: { answer: "different" } };
    expect(firstTurn(changed)).toBe(firstTurn(task));
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-prompt-home-")));
    try {
      const rules = publicResource("public rules", [{ id: "r1" }]);
      const files = seedHome(home, task, [rules, publicResource("public/rules", [])], CONTRACT.answerFormat);
      expect(files).toEqual({ resources: 2, files: 0 });
      expect(JSON.parse(readFileSync(join(home, "public", "answer-format.json"), "utf8"))).toEqual(
        CONTRACT.answerFormat,
      );
      expect(JSON.parse(readFileSync(join(home, "public", "task.json"), "utf8"))).toEqual({
        taskId: "t-1",
        family: "fixture",
        publicInput: { base: 7 },
      });
      expect(
        JSON.parse(readFileSync(join(home, "public", "resources", "public-rules.json"), "utf8")),
      ).toEqual(rules);
      expect(readFileSync(join(home, "public", "resources", "public-rules-2.json"), "utf8")).toContain(
        '"public/rules"',
      );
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
      expect(seedHome(home, listed, [], CONTRACT.answerFormat)).toEqual({ resources: 0, files: 4 });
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
      expect(JSON.parse(readFileSync(join(home, "public", "task.json"), "utf8"))).toEqual(listed);
      const opening: unknown = JSON.parse(firstTurn(listed).split("Public input:\n")[1] ?? "");
      const rows = listed.publicInput.files;
      expect(opening).toEqual({
        ...listed.publicInput,
        files: [
          { path: "data/sales.csv", file: "data/sales.csv", bytes: 21 },
          { path: "notes/memo.md", file: "notes/memo.md", bytes: 7 },
          { path: "book.xlsx", file: "book.xlsx", bytes: 4 },
          { path: "pack.zip", file: "pack.zip", bytes: readFileSync(join(home, "pack.zip")).length },
          ...rows.slice(4),
        ],
      });
      expect(firstTurn(listed)).not.toContain("region,units");
      expect(firstTurn(listed)).not.toContain("UEsDBA==");
      const other = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-prompt-files-")));
      try {
        const none = { ...listed, publicInput: { files: { "a.csv": "x" } } };
        expect(seedHome(other, none, [], CONTRACT.answerFormat)).toEqual({ resources: 0, files: 0 });
        expect(existsSync(join(other, "public", "files"))).toBe(false);
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("tells the solver where those files are only where a task has them", () => {
    expect(systemPrompt(TOLD)).not.toContain("in your working directory,");
    expect(systemPrompt({ ...TOLD, files: 2 })).toMatch(/in your working directory, 2 files,/u);
    expect(systemPrompt({ ...TOLD, files: 1 })).toMatch(/in your working directory, 1 file,/u);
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

  it("keeps legacy reserved-path input rows on disk under public/files without clobbering host files", () => {
    const legacy = {
      taskId: "t-legacy",
      family: "fixture",
      publicInput: { files: [{ path: "public/spec.json", text: '{"ok":true}' }] },
    };
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-prompt-legacy-")));
    try {
      expect(seedHome(home, legacy, [], CONTRACT.answerFormat)).toEqual({ resources: 0, files: 1 });
      expect(readFileSync(join(home, "public", "files", "public", "spec.json"), "utf8")).toBe('{"ok":true}');
      expect(JSON.parse(readFileSync(join(home, "public", "task.json"), "utf8"))).toEqual(legacy);
      const opening: unknown = JSON.parse(firstTurn(legacy).split("Public input:\n")[1] ?? "");
      expect(opening).toEqual({
        files: [{ path: "public/spec.json", file: "public/files/public/spec.json", bytes: 11 }],
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("bounds oversized inline publicInput in firstTurn on UTF-8 boundaries and points to public/task.json", () => {
    const huge = { taskId: "t-huge", family: "fixture", publicInput: { workspace: "€".repeat(30 * 1024) } };
    const message = firstTurn(huge);
    expect(message).toContain("read public/task.json for the full public input");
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
