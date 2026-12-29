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
import {
  firstTurn,
  INDEX_BYTES,
  seedHome,
  type SolvePromptContext,
  systemPrompt,
} from "../src/solver/prompt.ts";
import { DELIVERABLES, taskFiles } from "../src/kernel/answer-files.ts";

const TOLD: SolvePromptContext = {
  guide: null,
  wallSeconds: 7200,
  limits: { shellDefaultSeconds: 300, shellMaxSeconds: 900 },
  network: "uv",
  search: null,
};

const caps = (
  over: Partial<NonNullable<SolvePromptContext["capabilities"]>> = {},
): NonNullable<SolvePromptContext["capabilities"]> => ({
  programs: [],
  envScript: false,
  docs: [],
  hasBuild: false,
  programIndex: [],
  thirdPartyBins: [],
  moduleIndex: [],
  otherLibraryDirs: [],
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

  it("names the search a model has, beside whatever its commands can reach", () => {
    const told = (search: string | null, network: NetworkReach = "uv") =>
      systemPrompt({ ...TOLD, network, search });
    expect(told(null)).not.toContain("<rules>");
    for (const network of ["uv", "unreached"] as const) {
      const prompt = told("web_search", network);
      expect(prompt).toMatch(
        /pi, a coding agent harness\.\n\n<rules>\n- Use web_search when [^\n]+ web_search works whatever the commands can reach\.\n<\/rules>\n\n<addendum>/u,
      );
      expect(prompt.split("web_search")).toHaveLength(3);
    }
  });

  it("states the role, duty, working directory and wall facts without duplicating tool schemas or micro-rules", () => {
    const prompt = systemPrompt(TOLD);
    expect(prompt).toContain("coding assistant operating inside pi");
    for (const fact of ["Requirements are in INSTRUCTION.md.", "call submit", "120 minutes"]) {
      expect(prompt).toContain(fact);
    }
    expect(prompt).not.toContain("<cwd>");
    expect(prompt).toContain("$TMPDIR");
    expect(prompt).toContain("Commands have network access");
    expect(commandLimits(prompt)).toEqual([300, 900, 60]);
    expect(prompt).not.toContain("<tools>");
    expect(prompt).not.toContain("<rules>");
    expect(prompt).not.toContain("instead of cat or sed");
  });

  it("states the command limits and progressively injects <harness_toolkit> without host paths", () => {
    expect(systemPrompt(TOLD)).not.toContain("<harness_toolkit>");
    expect(systemPrompt(TOLD)).not.toContain("built on other tasks of related kinds");
    const prompt = systemPrompt({
      ...TOLD,
      limits: { shellDefaultSeconds: 30, shellMaxSeconds: 60 },
      capabilities: caps({
        programs: ["inspect_table"],
        programIndex: [{ name: "inspect_table", summary: null }],
      }),
    });
    expect(commandLimits(prompt)).toEqual([30, 60, 60]);
    for (const [wallSeconds, reserve] of [
      [300, 37],
      [480, 60],
      [7200, 60],
    ] as const) {
      expect(commandLimits(systemPrompt({ ...TOLD, wallSeconds }))).toEqual([300, 900, reserve]);
    }
    expect(prompt).toContain("<harness_toolkit>");
    expect(prompt).toContain("- `inspect_table`");
    expect(prompt).toContain("built on other tasks of related kinds");
    expect(prompt).toContain("trust your check");
    expect(prompt).not.toContain("before writing custom code");
    const tools = caps({ programs: ["a"], programIndex: [{ name: "a", summary: null }] });
    for (const guide of [null, "# How this is done well"])
      for (const capabilities of [undefined, caps(), tools]) {
        const told = systemPrompt({ ...TOLD, guide, capabilities });
        expect(told.includes("at the moment it names")).toBe(guide !== null);
        expect(told.includes("Use the tools that help")).toBe(capabilities === tools);
      }

    const libOnly = systemPrompt({
      ...TOLD,
      capabilities: caps({
        envScript: true,
        moduleIndex: [{ name: "anastat.survey", path: "lib/anastat/survey.py", summary: null, defs: [] }],
        otherLibraryDirs: [{ dir: "R/", count: 1 }],
      }),
    });
    expect(libOnly).toContain("`$ANA_TOOLCHAIN/env.sh` is sourced automatically");
    expect(libOnly).toContain("import by name in working scripts");
    expect(libOnly).toContain("copy the needed package folder cleanly beside it");
    expect(libOnly).toContain("- `anastat.survey`");
    expect(libOnly).toContain("Other files under `$ANA_TOOLCHAIN`: `R/` (1).");
    expect(libOnly).not.toContain("do not import these modules");
    expect(libOnly).not.toContain("$ANA_TOOLCHAIN_BUILD");
    expect(systemPrompt({ ...TOLD, capabilities: caps({ hasBuild: true }) })).toContain(
      "$ANA_TOOLCHAIN_BUILD",
    );
  });

  it("scales <harness_toolkit> across 0-60 programs and 0-30 modules within INDEX_BYTES while never dropping own names", () => {
    for (const [nProg, nMod] of [
      [0, 0],
      [4, 1],
      [18, 7],
      [35, 15],
      [60, 30],
    ] as const) {
      const programIndex = Array.from({ length: nProg }, (_, i) => ({
        name: `tool-${String(i)}`,
        summary: `Compute domain step ${String(i)} on structured inputs and save summary output cleanly.`,
      }));
      const moduleIndex = Array.from({ length: nMod }, (_, i) => ({
        name: `mod_${String(i)}`,
        path: `lib/mod_${String(i)}.py`,
        summary: `Reusable calculations for family ${String(i)} with explicit arguments and checked units.`,
        defs: Array.from({ length: 6 }, (_fn, j) => `fn_${String(i)}_${String(j)}(data, opts=None)`),
      }));
      const prompt = systemPrompt({
        ...TOLD,
        capabilities: caps({ programs: programIndex.map((p) => p.name), programIndex, moduleIndex }),
      });
      if (nProg === 0 && nMod === 0) {
        expect(prompt).not.toContain("<harness_toolkit>");
        continue;
      }
      const match = /<harness_toolkit>[\s\S]*<\/harness_toolkit>/u.exec(prompt);
      expect(match).not.toBeNull();
      const block = match?.[0] ?? "";
      expect(Buffer.byteLength(block, "utf8")).toBeLessThanOrEqual(INDEX_BYTES);
      for (const { name } of programIndex) expect(block).toContain(`\`${name}\``);
      for (const { name } of moduleIndex) expect(block).toContain(`\`${name}\``);
      expect(block).not.toMatch(/\/Users\/|\/home\/|\/tmp\//u);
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
      seedHome(home, task, [rules]);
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
      seedHome(home, listed, []);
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
        seedHome(other, none, []);
        expect(readdirSync(other)).toEqual(["INSTRUCTION.md"]);
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps the solver system prompt free of per-task file counts and scratch paths for prompt caching", () => {
    expect(systemPrompt(TOLD)).not.toContain("task file");
    expect(systemPrompt(TOLD)).not.toContain("<cwd>");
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

  it("lists installed .toolchain/docs/ in <harness_toolkit> only when present and omits Programs on PATH when programIndex is empty", () => {
    expect(systemPrompt(TOLD)).not.toContain("Reference docs");
    const withDocs = systemPrompt({ ...TOLD, capabilities: caps({ docs: ["audit.md"] }) });
    expect(withDocs).toContain("Reference docs (`$ANA_HARNESS_DOCS`): `audit.md`.");
    const regOnly = systemPrompt({
      ...TOLD,
      capabilities: caps({
        registered: true,
        programs: ["native-tool", "pytest"],
        programIndex: [],
        thirdPartyBins: [{ dir: "venv/bin/", count: 1 }],
      }),
    });
    expect(regOnly).not.toContain("Programs on PATH");
    expect(regOnly).toContain("Other executables on PATH: `venv/bin/` (1).");
  });
});
