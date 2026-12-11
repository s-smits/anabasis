#!/usr/bin/env bun
import { runCommand } from "#skills/main/cli.ts";
import type { CommandArgs } from "#skills/main/cli.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import { doubledLines, formatStackSummary, offMain, openPulls, trunkOf } from "#tools/runtime/pulls.ts";

if (import.meta.main) {
  await runCommand(
    { name: "stack", usage: "stack.ts [--branch <branch>]", options: { branch: "text" } },
    (args: CommandArgs) => {
      const root = runtimeProcess.cwd();
      const open = openPulls(root);
      const repeating = doubledLines(root, open);
      console.log(formatStackSummary(open, args.value("branch")).join("\n"));
      for (const line of offMain(root, open, trunkOf(root))) console.log(line);
      if (repeating.length > 0) console.log(["repeating another's commits:", ...repeating].join("\n  "));
    },
  );
}
