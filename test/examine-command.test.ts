import { afterAll, describe, expect, it } from "bun:test";
import { readdirSync, rmSync } from "../src/meta/filesystem.ts";
import { asRecord } from "../src/meta/json-shape.ts";
import { join } from "../src/meta/path.ts";
import { runtimeProcess } from "../src/meta/process.ts";
import { inExaminerSandbox } from "../src/examiner/shell.ts";
import { writing } from "../src/examiner/write.ts";
import { append } from "../src/kernel/log.ts";
import { openCampaign, REPO, settingAsked } from "../tools/campaign/campaign.ts";
import { examineCommand, runExamine } from "../tools/eval/examine.ts";
import { fixtureTasks, layOutPack } from "./helpers/fixture-pack.ts";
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
