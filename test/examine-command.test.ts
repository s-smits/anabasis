import { afterAll, describe, expect, it } from "bun:test";
import { CLAUDE_SESSIONS_DIR } from "../src/agent/backends/claude-transcript.ts";
import type { examine } from "../src/examiner/session.ts";
import { taskSets } from "../src/kernel/task.ts";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import { asRecord } from "../src/meta/json-shape.ts";
import { join } from "../src/meta/path.ts";
import { runtimeProcess } from "../src/meta/process.ts";
import { inExaminerSandbox } from "../src/examiner/shell.ts";
import { writing } from "../src/examiner/write.ts";
import { append, read } from "../src/kernel/log.ts";
import { openCampaign, REPO, settingAsked } from "../tools/campaign/campaign.ts";
import { examineCommand, runExamine } from "../tools/eval/examine.ts";
import { SEED_FILE } from "../tools/runs/registry.ts";
import { invoke } from "./helpers/examiner-seat.ts";
import { fixtureDraft, fixtureTasks, layOutDraft, layOutPack } from "./helpers/fixture-pack.ts";
import { present } from "./helpers/matchers.ts";

const STEM = `test-examine-command-${String(runtimeProcess.pid)}`;
const PACK = ["--examiner", "claude/claude-opus-5-5"];
const finished = () => ({ ended: "finished", puts: 0, held: [], refused: [] }) as const;
for (const name of ["home", "judged", "attended"]) {
  layOutPack(join(REPO, ".ana", "d2", `${STEM}-${name}`), fixtureTasks(1));
}

afterAll(() => {
  for (const name of ["home", "judged", "attended", "unopened"]) {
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
    let explicitWitness: boolean | undefined;
    await runExamine({
      campaign: await openCampaign({ name: `${STEM}-home` }),
      setting: settingAsked({}, null),
      id: "x-2",
      examiner: { model: "claude/claude-opus-5-5", effort: "high" },
      session: async (request) => {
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
      session: async (request) => {
        explicitWitness = request.requireWitness;
        return finished();
      },
    });
    expect([home.includes("reference-harness"), cliWitness, injectedWitness, explicitWitness]).toEqual([
      false,
      false,
      false,
      true,
    ]);
  });

  it("lets the Examiner write to the Builder as in a campaign, under the campaign's leak check", async () => {
    const name = `sim-${STEM}`;
    const dir = join(REPO, ".ana", "d2", name);
    const log = join(dir, "log.jsonl");
    const criterion = "Would the reader order the right amount from the base the answer names?";
    layOutDraft(dir, {
      ...fixtureDraft(fixtureTasks(1)),
      objective: {
        quantity: "use",
        direction: "higher",
        scale: "unit",
        items: [{ id: "use", kind: "judge", criterion }],
      },
    });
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
    const seen: Pick<Parameters<typeof examine>[0], "messaging" | "resumeWith">[] = [];
    const run = (session: string, ...flags: readonly string[]) =>
      examineCommand([...PACK, "--name", name, "--session", session, ...flags], async (request) => {
        seen.push(request);
        return finished();
      });
    await run("x-2");
    await run("x-sim", "--fork-from", "x-1", "--at-turn", "1", "--nudge", "Write to the Builder.");
    const [fresh, resumed] = seen;
    expect(fresh?.messaging).toBeDefined();
    expect(resumed?.resumeWith).toBe("Write to the Builder.");
    const send = present(resumed?.messaging, "the resumed seat's message tool");
    expect(await invoke(send, "m-1", { message: "Check denominators first." })).toBeDefined();
    const [version, { taskId }] = present([...(await openCampaign({ name })).packages()][0], "a task");
    append(log, "task.proposed", { version });
    append(log, "task.gate", { version, gate: 1, outcome: "passed" });
    expect(taskSets(read(log)).held).toEqual([version]);
    const words = criterion.split(" ");
    const quotes = [words.slice(0, 6), words.slice(-6)].map((six) => six.join(" "));
    for (const message of [`Look at ${taskId} closely.`, `A tip: ${criterion}`, ...quotes]) {
      await expect(invoke(send, "m-2", { message })).rejects.toThrow("names unreleased held-out");
    }
    expect(await invoke(send, "m-3", { message: words.slice(-5).join(" ") })).toBeDefined();
  });

  it("preserves checker extension schemas on preview callbacks for unattended campaigns and omits them on attended ones", async () => {
    const inspect = async (suffix: "judged" | "attended", attended: boolean) => {
      const log = join(REPO, ".ana", "d2", `${STEM}-${suffix}`, "log.jsonl");
      append(log, "campaign.opened", {
        attended,
        solver: { model: "claude/claude-opus-5-5", effort: "medium" },
        seats: { reviewer: { model: "claude/claude-opus-5-5", effort: "medium" } },
      });
      let seen: readonly [boolean, readonly (readonly [string, boolean])[]] = [false, []];
      await examineCommand(
        [...PACK, "--name", `${STEM}-${suffix}`, "--session", "x-preview"],
        async (req) => {
          const tools = writing(req, undefined).tools.map((t) => {
            const props = asRecord(asRecord(t.parameters)?.properties);
            return [t.name, props !== null && "checker" in props] as const;
          });
          seen = [req.admitChecker !== undefined, tools];
          return finished();
        },
      );
      return seen;
    };
    expect(await inspect("judged", false)).toEqual([
      true,
      [
        ["update_taskset", true],
        ["try_answer", true],
      ],
    ]);
    expect(await inspect("attended", true)).toEqual([
      false,
      [
        ["update_taskset", false],
        ["try_answer", false],
      ],
    ]);
  });
});
