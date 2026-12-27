import { afterAll, describe, expect, it } from "bun:test";
import { CLAUDE_SESSIONS_DIR } from "../src/agent/backends/claude-transcript.ts";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import { join } from "../src/meta/path.ts";
import { runtimeProcess } from "../src/meta/process.ts";
import { inExaminerSandbox } from "../src/examiner/shell.ts";
import { append } from "../src/kernel/log.ts";
import { openCampaign, REPO, settingAsked } from "../tools/campaign/campaign.ts";
import { examineCommand, runExamine } from "../tools/eval/examine.ts";
import { SEED_FILE } from "../tools/runs/registry.ts";
import { fixtureTasks, layOutPack } from "./helpers/fixture-pack.ts";
import { present } from "./helpers/matchers.ts";

const STEM = `test-examine-command-${String(runtimeProcess.pid)}`;
const PACK = ["--examiner", "claude/claude-opus-5-5"];
const finished = () => ({ ended: "finished", puts: 0, held: [], refused: [] }) as const;
layOutPack(join(REPO, ".ana", "d2", `${STEM}-home`), fixtureTasks(1));

afterAll(() => {
  for (const name of ["home", "unopened"]) {
    rmSync(join(REPO, ".ana", "d2", `${STEM}-${name}`), { recursive: true, force: true });
  }
  rmSync(join(REPO, ".ana", "d2", `sim-${STEM}`), { recursive: true, force: true });
});

describe("the Examiner command", () => {
  it("opens the session's home with nothing of the reference harness in it and defaults requireWitness to true", async () => {
    let home: string[] = [];
    let cliWitness: boolean | undefined;
    await examineCommand([...PACK, "--name", `${STEM}-home`, "--session", "x-1"], async (request, wall) => {
      cliWitness = request.requireWitness;
      home = await inExaminerSandbox(request, present(wall, "the session's wall"), async ({ shell }) =>
        readdirSync(shell.dirs.home),
      );
      return finished();
    });
    let injectedWitness: boolean | undefined;
    const puts: number[] = [];
    let explicitWitness: boolean | undefined;
    await runExamine({
      campaign: await openCampaign({ name: `${STEM}-home` }),
      setting: settingAsked({}, null),
      id: "x-2",
      examiner: { model: "claude/claude-opus-5-5", effort: "high" },
      session: async (request) => {
        puts.push(request.limits.puts);
        injectedWitness = request.requireWitness;
        return finished();
      },
    });
    await runExamine({
      campaign: await openCampaign({ name: `${STEM}-home` }),
      setting: settingAsked({}, null),
      id: "x-3",
      examiner: { model: "claude/claude-opus-5-5", effort: "high" },
      requireWitness: true,
      tasks: 40,
      session: async (request) => {
        puts.push(request.limits.puts);
        explicitWitness = request.requireWitness;
        return finished();
      },
    });
    expect(puts).toEqual([36, 72]);
    expect([home.includes("reference-harness"), cliWitness, injectedWitness, explicitWitness]).toEqual([
      false,
      false,
      false,
      true,
    ]);
  });

  it("goes on from a turn of an earlier Claude session with the words the operator gives", async () => {
    const name = `sim-${STEM}`;
    const dir = join(REPO, ".ana", "d2", name);
    const log = join(dir, "log.jsonl");
    layOutPack(dir, fixtureTasks(1));
    mkdirSync(join(dir, CLAUDE_SESSIONS_DIR), { recursive: true });
    writeFileSync(
      join(dir, CLAUDE_SESSIONS_DIR, "x-1.jsonl"),
      [
        JSON.stringify({
          type: "assistant",
          uuid: "a1",
          sessionId: "11111111-2222-3333-4444-555555555555",
          message: {
            id: "m1",
            model: "claude-opus-5-5",
            content: [{ type: "tool_use", id: "t1", name: "bash" }],
          },
        }),
        JSON.stringify({
          type: "user",
          uuid: "u1",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
        }),
      ].join("\n"),
    );
    writeFileSync(join(dir, SEED_FILE), JSON.stringify({ from: dir }));
    append(log, "exam.started", { session: "x-1" });
    append(log, "exam.turn", { session: "x-1", turn: 1 });
    append(log, "exam.call", {
      session: "x-1",
      turn: 1,
      toolCallId: "t1",
      tool: "bash",
      args: {},
      text: "ok",
    });
    const seen: (string | undefined)[] = [];
    const run = (session: string, ...flags: readonly string[]) =>
      examineCommand([...PACK, "--name", name, "--session", session, ...flags], async ({ resumeWith }) => {
        seen.push(resumeWith);
        return finished();
      });
    await run("x-2");
    await run("x-sim", "--fork-from", "x-1", "--at-turn", "1", "--nudge", "Go on with the second task.");
    expect(seen).toEqual([undefined, "Go on with the second task."]);
  });
});
