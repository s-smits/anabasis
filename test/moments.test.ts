import { mkdtempSync, rmSync } from "../src/meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "../src/meta/json-runtime.ts";
import { isRecord, isString } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { capturedExecPath } from "../src/meta/process.ts";
import { join } from "../src/meta/path.ts";

import { afterAll, describe, expect, it } from "bun:test";

import { momentsOf, type ToolInput } from "../tools/runtime/moments.ts";
import { spawnTextSync } from "./helpers/bun-spawn-sync.ts";

const script = join(import.meta.dir, "..", "tools", "runtime", "moments.ts");
const temp = mkdtempSync(join(tmpdir(), "ana-moments-test-"));
afterAll(() => rmSync(temp, { recursive: true, force: true }));

const ids = (input: ToolInput | string, seen: readonly string[] = []): string[] =>
  momentsOf(input, new Set(seen)).map((route) => route.id);

function hook(input: unknown): { status: number | null; said: string } {
  const run = spawnTextSync(capturedExecPath, [script], {
    stdin: isString(input) ? input : (capturedJsonStringify(input) ?? ""),
    env: { ...Bun.env, ANA_TEST_TMPDIR: temp },
  });
  const parsed = run.stdout.trim() === "" ? null : capturedJsonParse(run.stdout);
  const output = isRecord(parsed) ? parsed.hookSpecificOutput : null;
  const context = isRecord(output) ? output.additionalContext : null;
  const said = isString(context) ? context : "";
  return { status: run.status, said };
}

describe("the areas a call enters", () => {
  it("matches shell commands, edited paths and Codex patches", () => {
    expect(ids({ command: "git push --no-verify origin claude/x" })).toEqual(["stack"]);
    expect(ids({ command: "bun run runs fresh truss" })).toEqual(["run"]);
    expect(ids({ command: "bun --env-file=/x/.env tools/runs/cli.ts fresh truss --yes" })).toEqual([
      "run",
      "credentials",
    ]);
    expect(ids({ command: "bun tools/runs/cli.ts launch foo --yes" })).toEqual(["run"]);
    expect(ids({ command: "bun tools/runs/cli.ts view r1" })).toEqual(["reading"]);
    expect(ids({ command: "bun tools/runs/cli.ts rehearse --name r1" })).toEqual(["rehearsal"]);
    expect(ids({ file_path: "/w/anabasis/src/builder/prompt.ts" })).toEqual(["seats", "code"]);
    expect(
      ids({ command: "*** Begin Patch\n*** Update File: src/kernel/compare.ts\n@@ x\n*** End Patch" }),
    ).toEqual(["measurement", "code"]);
    expect(ids({ command: ["bash", "-lc", "bun run test -- test/x.test.ts"] })).toEqual(["suite"]);
    expect(ids({ command: "bun -e 'read(\"data/runs/h/r/log.jsonl\")'" })).toEqual(["reading"]);
    expect(ids({ command: "bun tools/campaign/signal.ts --stop r1" })).toEqual(["run"]);
    expect(ids({ command: "bun tools/eval/examine.ts --name r1" })).toEqual(["run"]);
    expect(ids({ file_path: "/w/anabasis/tools/campaign/harness-builder.ts" })).toEqual([
      "seats",
      "campaign",
      "code",
    ]);
    expect(ids({ file_path: "/w/anabasis/src/sandbox/base.ts" })).toEqual(["wall", "code"]);
  });

  it("omits unrelated calls and routes already delivered", () => {
    expect(ids({ command: "ls -la" })).toEqual([]);
    expect(ids({ file_path: "/w/anabasis/README" })).toEqual([]);
    expect(ids({ command: "git commit -m x" }, ["stack"])).toEqual([]);
    expect(ids("not a call")).toEqual([]);
  });

  it("names the protected files for a campaign's record, and not for an investigation's own report", () => {
    expect(ids({ file_path: "/w/anabasis/.ana/d2/run-a/log.jsonl" })).toEqual(["untouched"]);
    expect(ids({ file_path: "/w/anabasis/data/runs/here/run-a/log.jsonl" })).toEqual(["untouched"]);
    expect(
      ids({ command: "*** Begin Patch\n*** Add File: .ana/moved/run-a/notes.md\n@@ x\n*** End Patch" }),
    ).toEqual(["untouched"]);
    expect(ids({ file_path: "/w/anabasis/.ana/wri/2026-01-01-run-a/lanes/01-report.md" })).toEqual([]);
    expect(
      ids({
        command:
          "*** Begin Patch\n*** Add File: .ana/wri/2026-01-01-run-a/lanes/02-report.md\n@@ x\n*** End Patch",
      }),
    ).toEqual([]);
  });

  it("supplies credential guidance for commands and edits involving env files", () => {
    expect(ids({ command: "cat .env" })).toEqual(["credentials"]);
    expect(ids({ file_path: "/w/anabasis/.env.runs" })).toEqual(["credentials"]);
    expect(ids({ command: "grep environment notes.txt" })).toEqual([]);
  });

  it("names the checks area for a workflow or a hook, and not for a file that only mentions one", () => {
    expect(ids({ file_path: "/w/anabasis/.github/workflows/ci.yml" })).toEqual(["checks"]);
    expect(ids({ file_path: "/w/anabasis/.githooks/pre-push" })).toEqual(["checks"]);
    expect(ids({ file_path: "/w/anabasis/notes/github-workflows.txt" })).toEqual([]);
  });

  it("matches lint config/rules and external benchmark paths to their dedicated routes", () => {
    expect(ids({ file_path: "/w/anabasis/.oxlintrc.json" })).toEqual(["lint"]);
    expect(ids({ file_path: "/w/anabasis/tools/oxlint/ana/index.ts" })).toEqual(["lint", "code"]);
    expect(ids({ file_path: "/w/anabasis/studies/harness2/score.ts" })).toEqual(["outside"]);
  });
});

describe("the hook", () => {
  it("delivers each area once per session through PreToolUse context", () => {
    const call = { session_id: "s-1", tool_name: "Bash", tool_input: { command: "bun run land -- 530" } };
    const first = hook(call);
    expect(first.status).toBe(0);
    expect(first.said).toContain("stack-pr");
    expect(first.said).toContain("Related:");
    expect(first.said).toContain(".claude/skills/consolidate-stack/SKILL.md");
    expect(hook(call)).toEqual({ status: 0, said: "" });
    expect(hook({ ...call, session_id: "s-2" }).said).toContain("stack-pr");
  });

  it("tells the session to read the skill that owns an area, and names none where no skill does", () => {
    const edit = { session_id: "s-3", tool_input: { file_path: "/w/anabasis/src/builder/prompt.ts" } };
    expect(hook(edit).said).toContain(".claude/skills/design-and-seats/SKILL.md");
    const env = { session_id: "s-4", tool_input: { command: "cat .env" } };
    expect(hook(env).said).not.toContain("SKILL.md");
  });

  it("exits successfully on unreadable input and stores no state for unsafe session ids", () => {
    expect(hook("{ torn")).toEqual({ status: 0, said: "" });
    const astray = { session_id: "../../etc", tool_input: { command: "git push" } };
    expect(hook(astray).said).toContain("stack-pr");
    expect(hook(astray).said).toContain("stack-pr");
  });
});
