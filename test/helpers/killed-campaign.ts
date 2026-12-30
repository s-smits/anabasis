import { examine } from "#src/examiner/session.ts";
import { comparisonFloor, DEFAULT_LEVEL } from "#src/kernel/compare.ts";
import { read } from "#src/kernel/log.ts";
import { existsSync } from "#src/meta/filesystem.ts";
import { dirname, join } from "#src/meta/path.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import { campaignLog } from "#tools/campaign/campaign.ts";
import type { Seats } from "#tools/campaign/campaign-terms.ts";
import { harnessBuilder } from "#tools/campaign/harness-builder.ts";
import { scriptedSeats } from "#tools/runs/rehearse.ts";
import { AIM, answered, handed } from "./examiner-seat.ts";
import {
  fixtureTasks,
  gradedOf,
  INSTRUCTION,
  layOutPack,
  OPENED_FROM,
  scriptedModel,
} from "./fixture-pack.ts";

export const PACK_TASKS = fixtureTasks(16);
const WRITTEN = comparisonFloor(DEFAULT_LEVEL);
const baseOf = (id: string): number => 1000 * Number(id.replaceAll(/\D/gu, ""));

const written = Array.from({ length: 12 * WRITTEN }, (_, index) => {
  const [session, task] = [Math.floor(index / WRITTEN) + 1, (index % WRITTEN) + 1];
  return {
    taskId: `x-${String(session)}-${String(task).padStart(3, "0")}`,
    ...answered(String((1000 * session + task) * 6)),
    refusedBy: null,
  };
});
if (import.meta.main) {
  const [root = "", name = "", moves = ""] = runtimeProcess.argv.slice(2);
  if (!existsSync(campaignLog(name))) layOutPack(dirname(campaignLog(name)), PACK_TASKS);
  const strayed: string[] = [];
  const base = scriptedSeats(
    { held: { old: "none", fresh: "pass" }, starter: "none" },
    [...gradedOf(PACK_TASKS), ...written],
    strayed,
  );
  const seats: Seats = {
    seated: (campaign, given) => {
      const original = base(campaign, given);
      const answering = name.endsWith("answering");
      if (!read(campaign.log).some(({ kind }) => kind === "build.call"))
        return answering
          ? {
              ...original,
              builder: scriptedModel([
                ["bash", { command: `echo "A rehearsal added this line." >> harness/agent/BUILT_AGENTS.md` }],
                {
                  wait: async () => {
                    runtimeProcess.kill(runtimeProcess.pid, "SIGKILL");
                    return ["finish", { note: "Unreached." }];
                  },
                },
              ]),
            }
          : original;
      if (!answering && !name.endsWith("build-call-1")) return original;
      return {
        ...original,
        builder: scriptedModel([
          {
            wait: async (context) => {
              if (!JSON.stringify(context.messages).includes("A rehearsal added this line."))
                throw new Error("Missing first edit");
              return ["bash", { command: "cat harness/agent/BUILT_AGENTS.md" }];
            },
          },
          ["finish", { note: "Done." }],
          ["finish", { note: "Done." }],
        ]),
      };
    },
    examine: (request) => {
      const tasks = Array.from({ length: WRITTEN }, (_, index) => ({
        family: `written-${String(baseOf(request.id) + index + 1)}`,
        public_input: { instruction: INSTRUCTION, base: baseOf(request.id) + index + 1 },
        hidden: null,
        aim: AIM,
        ...handed(String((baseOf(request.id) + index + 1) * 6)),
      }));
      const note = "Eight more.";
      return examine({
        ...request,
        ...scriptedModel([
          {
            wait: async () => {
              while (existsSync(join(root, `${name}.hold`))) await Bun.sleep(5);
              return ["update_taskset", { add: tasks }];
            },
          },
          ["finish", { note }],
          ["finish", { note }],
        ]),
      });
    },
  };
  await harnessBuilder(
    [
      "--name",
      name,
      "--project",
      "fixture-products",
      ...OPENED_FROM,
      ..."--admit check-product --practice 2 --target".split(" "),
      String(WRITTEN),
      "--patience",
      "1",
      "--moves",
      moves,
    ],
    seats,
  );
  if (strayed.length > 0) throw new Error(`solves that ended otherwise than scripted: ${strayed.join("; ")}`);
  runtimeProcess.exit(0);
}
