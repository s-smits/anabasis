import { solveIsolationPolicy } from "../src/sandbox/isolation.ts";
import { osIsolationSupport } from "./helpers/wall.ts";
import { solveDirs } from "../src/sandbox/policy.ts";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import type { AgentTool } from "../src/agent/session.ts";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { runtimeProcess } from "../src/meta/process.ts";
import { join } from "../src/meta/path.ts";
import { CODING_TOOLS } from "../src/meta/bundle-layout.ts";
import { codingTools, selectedCodingTools } from "../src/tools/answer.ts";
import { type CommandSandbox, makeSolveDirs } from "../src/tools/command.ts";
import { sandboxedEnv } from "../src/tools/env.ts";
import { portableGuide, readHarnessFiles } from "../src/harness/files.ts";
import { openHarness } from "../src/harness/programs.ts";
import { EXAMPLE, HARNESS_ACCOUNT, writeBare, writeStarter } from "../src/harness/starter.ts";
import { writeHarness } from "./helpers/write-harness.ts";

const HOST_ONLY = "## Validity and score";

const TASK = {
  taskId: "t-1",
  family: "rota",
  publicInput: {
    staff: [
      { id: "ann", maxHours: 12 },
      { id: "bo", maxHours: 8 },
    ],
    shifts: [
      { id: "early", hours: 8 },
      { id: "late", hours: 6 },
    ],
  },
};
const WITHIN = {
  assignments: [
    { staff: "ann", shift: "early" },
    { staff: "bo", shift: "late" },
  ],
};
const OVER = { assignments: [...WITHIN.assignments, { staff: "ann", shift: "late" }] };

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-starter-test-")));
const dir = join(root, "starter");
let starter: Awaited<ReturnType<typeof openHarness>>;
beforeAll(async () => {
  writeStarter(dir);
  starter = await openHarness(dir);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("the Starter and its worked harness", () => {
  it("has pi's coding tools selected, no boilerplate guide, optional tools-spec.json, and no program", async () => {
    expect(starter.presets).toEqual([...CODING_TOOLS]);
    expect(selectedCodingTools(starter.presets)).toEqual(["read", "bash", "edit", "write"]);
    expect(() => selectedCodingTools(["read", "grep"])).toThrow("not grep");
    expect(starter.toolTree).toBeNull();
    expect(starter.guide).toBeNull();
    expect(HARNESS_ACCOUNT).toContain(`\`\`\`markdown\n${EXAMPLE.guide.trimEnd()}\n\`\`\``);
    expect(HARNESS_ACCOUNT).toContain(EXAMPLE.programs["check-rota"]);
    expect(HARNESS_ACCOUNT).toContain(EXAMPLE.libraries["rota.py"]);
    expect(HARNESS_ACCOUNT).toContain(EXAMPLE.env);
    expect(HARNESS_ACCOUNT).toContain("ana-tool check-rota --help");
    expect(HARNESS_ACCOUNT).toContain("chmod +x .toolchain/bin/check-rota");
    expect(HARNESS_ACCOUNT).toContain("without assuming flat `./` layout");
    expect(HARNESS_ACCOUNT).not.toMatch(/task_folder|TASK_INSTRUCTIONS|JobBench/u);
    const bare = join(dir, "bare");
    writeBare(bare);
    expect((await openHarness(bare)).digest).toBe(starter.digest);
    expect(existsSync(join(dir, "agent", "tools.ts"))).toBe(false);
    expect(existsSync(join(dir, "agent", "tools-spec.json"))).toBe(false);
    expect(portableGuide(EXAMPLE.guide)).toBe(EXAMPLE.guide);
    expect(EXAMPLE.guide).not.toContain("public/task.json");
    expect(portableGuide(`${HOST_ONLY}\nhidden\n`)).toBe("");
    expect(portableGuide(`# Guide\n\nKeep\n\n${HOST_ONLY}`)).toBe("# Guide\n\nKeep\n");
    expect(portableGuide(`# Guide\n\n${HOST_ONLY} notes\nKeep\n`)).toBe(
      `# Guide\n\n${HOST_ONLY} notes\nKeep\n`,
    );
    expect(portableGuide("# Guide\r\n\r\nKeep\r\n\r\n## Validity and score  \r\nhidden\r\n")).toBe(
      "# Guide\r\n\r\nKeep\r\n",
    );
    expect(portableGuide("# Guide\n\nKeep\n\n### Validity and Score\nhidden\n")).toBe("# Guide\n\nKeep\n");
  });

  it.skipIf(!osIsolationSupport().ok)(
    "runs the worked native tool under the command wall with bash deselected",
    async () => {
      const example = join(root, "example");
      const dirs = solveDirs(`starter-${String(runtimeProcess.pid)}-${String(Date.now())}`);
      try {
        writeHarness(example, EXAMPLE);
        makeSolveDirs(dirs);
        mkdirSync(join(dirs.home, "public"), { recursive: true });
        for (const [file, value] of [
          ["public/task.json", TASK],
          ["rota.json", WITHIN],
          ["over.json", OVER],
          ["limits.json", TASK.publicInput],
        ] as const) {
          writeFileSync(join(dirs.home, file), JSON.stringify(value));
        }
        const base = solveIsolationPolicy({ repoRoot: example });
        if ("unsupported" in base) throw new Error(`this host cannot run the isolation: ${base.unsupported}`);
        const wall: CommandSandbox = {
          base,
          dirs,
          toolTree: join(example, ".toolchain"),
          limits: { shellDefaultSeconds: 60, shellMaxSeconds: 60 },
        };
        const said = (result: Awaited<ReturnType<AgentTool["execute"]>>) =>
          [
            (result.output ?? []).map((part) => (part.type === "text" ? part.text : "")).join(""),
            ...(result.diagnostics ?? []).map(({ message }) => message),
          ].join("\n\n");
        codingTools(wall, ["bash"]);
        const [checker] = codingTools(wall, [], (await openHarness(example)).tools);
        expect(existsSync(join(dirs.staged, "tool-cli"))).toBe(false);
        if (checker?.name !== "check-rota") throw new Error("Missing the worked tool");
        expect(checker.parameters).toMatchObject({
          required: ["limits", "rota"],
          properties: {
            violations: {
              type: "boolean",
              description: "Only show people over their limit. Defaults to false.",
            },
          },
        });
        expect(JSON.stringify(checker.parameters)).not.toContain("~optional");
        const execute = async (tool: AgentTool, args: Record<string, string | boolean>) => {
          const chunks: string[] = [];
          const api: Pick<
            ToolExecutionApi,
            "callId" | "env" | "output" | "outputWindow" | "retainedOutput" | "diagnostic"
          > = {
            callId: "call",
            env: sandboxedEnv(wall),
            output: (chunk) => {
              chunks.push(Buffer.from(chunk).toString("utf8"));
            },
            outputWindow: undefined,
            retainedOutput: () => ({ text: chunks.join(""), truncated: false }),
            diagnostic: () => undefined,
          };
          // SAFETY: bash uses this API subset, with no document or task methods.
          const result = await tool.execute(args, api as ToolExecutionApi, BACKGROUND_CONTEXT);
          if (result.kind !== undefined) return result;
          return { ...result, output: result.output ?? [{ type: "text" as const, text: chunks.join("") }] };
        };
        const [shell] = codingTools(wall, ["bash"], (await openHarness(example)).tools);
        if (shell === undefined) throw new Error("Missing bash");
        const cli = async (flag: string) =>
          said(await execute(shell, { command: `ana-tool check-rota ${flag}` }));
        const help = await cli("--help");
        expect(help).toContain("--violations");
        expect(help).toContain("Only show people over their limit.");
        expect(JSON.parse(said(await execute(shell, { command: "check-rota --spec" })))).toEqual(
          EXAMPLE.spec.tools[0],
        );
        const run = async (rota: string, extra = {}) =>
          execute(checker, { rota, limits: "limits.json", ...extra });
        const imported = await execute(shell, {
          command: `cd public && python3 - <<'PY'
import json
from rota import assess
from pathlib import Path
load = lambda name: json.loads(Path("..", name).read_text())
print(sum(hours for hours, cap in assess(load("rota.json"), load("limits.json")).values()))
PY`,
        });
        expect(said(imported).trim()).toBe("14");
        writeFileSync(join(dirs.home, "public", "unrelated.json"), "{");
        writeFileSync(
          join(dirs.home, "gap.json"),
          JSON.stringify({ assignments: WITHIN.assignments.slice(0, 1) }),
        );
        expect(said(await run("gap.json"))).toContain("uncovered shifts");
        expect(await cli("--rota gap.json --limits limits.json")).toContain("uncovered shifts");
        const within = "ann: 8 of 12 hours, ok\nbo: 6 of 8 hours, ok\n";
        expect(readHarnessFiles(example, [], []).campaignRefFiles).toEqual([]);
        expect(said(await run("rota.json"))).toContain(within);
        const over = await run("over.json");
        expect(said(over)).toContain("ann: 14 of 12 hours, over by 2\nbo: 6 of 8 hours, ok");
        expect(said(await run("over.json", { violations: false }))).toBe(said(over));
        const filtered = said(await run("over.json", { violations: true }));
        expect(filtered).toContain("ann: 14 of 12 hours, over by 2");
        expect(filtered).not.toContain("bo:");
        const flags = "--rota over.json --limits limits.json";
        expect(await cli(`${flags} --violations`)).toBe(filtered);
        expect(await cli(`${flags} --violations false`)).toBe(said(over));
        expect(await cli("--violations invalid")).toContain("expected true or false");
        expect(over.isError).toBe(true);
        expect(said(over)).toEndWith("Command exited with code 1");
        expect(said(await run("absent.json"))).toEndWith("Command exited with code 2");
        writeFileSync(
          join(dirs.home, "limits.json"),
          JSON.stringify({
            staff: [
              { id: "ann", maxHours: 3.3 },
              { id: "bo", maxHours: 8 },
            ],
            shifts: [
              { id: "early", hours: 1.1 },
              { id: "late", hours: 2.2 },
            ],
          }),
        );
        expect(said(await run("over.json"))).toContain("ann: 3.3 of 3.3 hours, ok");
      } finally {
        rmSync(dirs.root, { recursive: true, force: true });
        rmSync(dirs.host, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
