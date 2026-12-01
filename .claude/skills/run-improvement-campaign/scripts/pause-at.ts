#!/usr/bin/env bun
import { type CommandArgs, CommandFailure, runCommand, SKILL_REPO } from "#skills/main/cli.ts";
import { campaignName } from "#skills/main/logs.ts";
import type { LogEvent } from "#src/kernel/log.ts";
import { capturedExecPath, capturedSpawn } from "#src/meta/process.ts";
import { logEvents } from "#tools/runs/registry.ts";
import { logAcross } from "#tools/runs/snapshots.ts";
import { PROMOTED, REPORTED } from "#tools/runs/summary.ts";

const CADENCE = { comparisons: 4, promotions: 2 } as const;

const POLL_MS = 60_000;
const USAGE = "usage: pause-at.ts <log | folder | name> [--comparisons 4] [--promotions 2] [--eval]";

function armedBy(
  events: readonly LogEvent[],
  bar: { readonly comparisons: number; readonly promotions: number },
): string | null {
  const compared = events.filter(({ kind }) => kind === REPORTED).length;
  const promoted =
    events.filter(({ kind }) => kind === PROMOTED).length -
    events.filter(({ kind }) => kind === "harness.reverted").length;
  if (promoted >= bar.promotions) return `${String(promoted)} promoted in ${String(compared)} compared`;
  if (compared >= bar.comparisons - 1) return `${String(compared)} compared, ${String(promoted)} promoted`;
  return null;
}

if (import.meta.main) {
  await runCommand(
    {
      name: "pause-at",
      usage: USAGE,
      options: { comparisons: "int", promotions: "int", eval: "flag" },
      positionals: 1,
    },
    async (args: CommandArgs) => {
      const bar = {
        comparisons: args.int("comparisons") ?? CADENCE.comparisons,
        promotions: args.int("promotions") ?? CADENCE.promotions,
      };
      if (!(bar.comparisons >= 1 && bar.promotions >= 1)) args.die("both bars are whole numbers >= 1");
      const log = await logAcross(args.positionals[0] ?? "");
      const name = campaignName(log);
      const at = () => `${new Date().toISOString().slice(0, 16)}Z`;
      let size = -1;
      for (;;) {
        const grown = Bun.file(log).size;
        if (grown === size) {
          await Bun.sleep(POLL_MS);
          continue;
        }
        size = grown;
        const events = logEvents(log);
        if (events.at(-1)?.kind === "campaign.ended") {
          return console.log(
            `PAUSE-AT (automated, not operator input) at ${at()}: ${name} ended before the bar`,
          );
        }
        const why = armedBy(events, bar);
        if (why !== null) {
          const pause = ["run", "runs", "pause", name, "--after", "reported", "--yes"];
          const child = capturedSpawn(
            [capturedExecPath, ...pause, ...(args.flag("eval") ? ["--eval"] : [])],
            {
              cwd: SKILL_REPO,
              stdin: "ignore",
              stdout: "inherit",
              stderr: "inherit",
            },
          );
          const code = await child.exited;
          if (code !== 0) {
            throw new CommandFailure(`runs pause ${name} exited ${String(code)} (armed at ${why})`);
          }
          return console.log(
            `PAUSE-AT (automated, not operator input) at ${at()}: ${name} rests, paused after the comparison following ${why}. Open WRI2P2.`,
          );
        }
        await Bun.sleep(POLL_MS);
      }
    },
  );
}
