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
  readFileSync,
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
    expect(HARNESS_ACCOUNT).toContain(EXAMPLE.programs["plan-rota"]);
    expect(HARNESS_ACCOUNT).toContain(EXAMPLE.libraries["rota.py"]);
    expect(HARNESS_ACCOUNT).toContain(EXAMPLE.env);
    expect(HARNESS_ACCOUNT).toContain("ana-tool plan-rota --help");
    expect(HARNESS_ACCOUNT).toContain("chmod +x .toolchain/bin/plan-rota");
    expect(HARNESS_ACCOUNT).toContain(EXAMPLE.hooks.after_command);
    expect(HARNESS_ACCOUNT).not.toMatch(/## Checking the delivery|`\.toolchain\/docs\/`/u);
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
        const [planner] = codingTools(wall, [], (await openHarness(example)).tools);
        expect(existsSync(join(dirs.staged, "tool-cli"))).toBe(false);
        if (planner?.name !== "plan-rota") throw new Error("Missing the worked tool");
        expect(planner.parameters).toMatchObject({
          required: ["limits", "out"],
          properties: { draft: { type: "string" } },
        });
        expect(JSON.stringify(planner.parameters)).not.toContain("~optional");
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
        const cli = async (flags: string) =>
          said(await execute(shell, { command: `ana-tool plan-rota ${flags}` }));
        expect(await cli("--help")).toContain("Path to a rota of your own");
        const looked = (file: string) =>
          execute(shell, {
            command: `"$ANA_TOOLCHAIN/hooks/after_command" '{"tool":"write","changed":["${file}"]}'`,
          });
        rmSync(join(dirs.home, "public", "task.json"));
        expect(said(await looked("over.json"))).toContain("over.json breaks the staff limits: ann 14 of 12.");
        for (const sound of ["rota.json", "limits.json", "absent.json"])
          expect(said(await looked(sound)).trim()).toBe("");
        expect(JSON.parse(said(await execute(shell, { command: "plan-rota --spec" })))).toEqual(
          EXAMPLE.spec.tools[0],
        );
        const run = async (extra = {}) =>
          execute(planner, { limits: "limits.json", out: "new/best.json", ...extra });
        const limitsAre = (value: typeof TASK.publicInput) =>
          writeFileSync(join(dirs.home, "limits.json"), JSON.stringify(value));
        const imported = await execute(shell, {
          command: `cd public && python3 - <<'PY'
import json
from rota import assess, plan
from pathlib import Path
load = lambda name: json.loads(Path("..", name).read_text())
limits = load("limits.json")
print(sum(hours for hours, cap in assess(load("rota.json"), limits).values()))
print(plan(limits, lambda shift: shift["id"]) == plan(limits, lambda shift: 0))
PY`,
        });
        expect(said(imported).trim()).toBe("14\nTrue");
        writeFileSync(join(dirs.home, "public", "unrelated.json"), "{");
        writeFileSync(
          join(dirs.home, "gap.json"),
          JSON.stringify({ assignments: WITHIN.assignments.slice(0, 1) }),
        );
        expect(readHarnessFiles(example, [], []).campaignRefFiles).toEqual([]);
        for (const draft of ["gap.json", "absent.json"]) {
          expect(said(await run({ draft }))).toEndWith("Command exited with code 2");
          expect(existsSync(join(dirs.home, "new"))).toBe(false);
        }
        expect(await cli("--limits limits.json --out new/best.json --draft gap.json")).toContain(
          "uncovered shifts",
        );
        const compared = said(await run({ draft: "over.json" }));
        expect(compared).toContain("your draft: 2 hours over the limits (ann 14 of 12, bo 6 of 8)");
        expect(compared).toContain(
          "Saved 'as listed' to new/best.json. Equally good rotas differ on: nothing.",
        );
        expect(await cli("--limits limits.json --out new/best.json --draft over.json")).toBe(compared);
        expect(readFileSync(join(dirs.home, "new", "best.json"), "utf8").replaceAll(" ", "")).toBe(
          JSON.stringify(WITHIN),
        );
        const staff = (ann: number, bo: number) => [
          { id: "ann", maxHours: ann },
          { id: "bo", maxHours: bo },
        ];
        limitsAre({
          staff: staff(8, 8),
          shifts: [
            { id: "a", hours: 2 },
            { id: "b", hours: 3 },
            { id: "c", hours: 8 },
          ],
        });
        const chosen = await run();
        expect(chosen.isError).not.toBe(true);
        expect(said(chosen)).toContain("as listed: 2 hours over the limits (ann 10 of 8, bo 3 of 8)");
        expect(said(chosen)).toContain(
          "Saved 'longest first' to new/best.json. Equally good rotas differ on: nothing.",
        );
        limitsAre({
          staff: staff(10, 9),
          shifts: [
            { id: "a", hours: 2 },
            { id: "b", hours: 8 },
            { id: "c", hours: 7 },
          ],
        });
        expect(said(await run())).toContain("Equally good rotas differ on: b, c.");
        expect(said(await execute(shell, { command: "plan-rota" }))).toEndWith("Command exited with code 2");
        limitsAre({
          staff: staff(3.3, 1),
          shifts: [
            { id: "early", hours: 1.1 },
            { id: "late", hours: 2.2 },
          ],
        });
        expect(said(await run())).toContain("as listed: 0 hours over the limits (ann 3.3 of 3.3, bo 0 of 1)");
        limitsAre({ staff: staff(1, 1), shifts: [{ id: "early", hours: 8 }] });
        expect(said(await run())).toEndWith("Command exited with code 1");
      } finally {
        rmSync(dirs.root, { recursive: true, force: true });
        rmSync(dirs.host, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
