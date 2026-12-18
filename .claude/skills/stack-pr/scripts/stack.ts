#!/usr/bin/env bun
import { type CommandArgs, CommandFailure, runCommand } from "#skills/main/cli.ts";
import { gitMaybe, gitText } from "#src/meta/git.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import {
  chains,
  doubledLines,
  formatStackSummary,
  ghOrThrow,
  type NativeStack,
  openPulls,
  type Pull,
  trunkHead,
  trunkOf,
} from "#tools/runtime/pulls.ts";
import { checkLine, nativePrefix, nativeStacks } from "./native.ts";

export function stackNotes(
  root: string,
  line: readonly Pull[],
  trunk: string,
  sha: string,
  stacks: readonly NativeStack[],
) {
  const top = line.at(-1);
  if (top === undefined) return [];
  const notes: string[] = [];
  const { members, number, link } = nativePrefix(line, stacks);
  if (line.length > 1)
    notes.push(
      `native stack ${number === undefined ? "unlinked" : String(number)}: ${String(members.length)}/${String(line.length)} through #${String(top.number)}`,
    );
  let replay = false;
  for (const [index, pull] of line.entries()) {
    const parent = line[index - 1];
    const base = parent?.headRefOid ?? sha;
    const label = parent === undefined ? trunk : `#${String(parent.number)}`;
    const name = `#${String(pull.number)}`;
    if (base === pull.headRefOid)
      return [...notes, `${name} has no commits beyond ${label}. Check its head first.`];
    if (parent === undefined && pull.baseRefName !== trunk) {
      notes.push(`off ${trunk}: ${name} stands on ${pull.baseRefName}`);
      replay = true;
    } else if (gitMaybe(root, "merge-base", "--is-ancestor", base, pull.headRefOid) === null) {
      notes.push(`${name} misses ${label}`);
      replay = true;
    }
  }
  if (replay || link.length > 0)
    notes.push(
      `preview: bun .claude/skills/stack-pr/scripts/republish.ts ${replay ? "--onto-main" : "--link"} ${String(top.number)}`,
    );
  return notes;
}

if (import.meta.main) {
  await runCommand(
    { name: "stack", usage: "stack.ts [--branch <branch>]", options: { branch: "text" } },
    (args: CommandArgs) => {
      const root = runtimeProcess.cwd();
      const open = openPulls(root);
      const repeating = doubledLines(root, open);
      const branch = args.value("branch");
      console.log(formatStackSummary(open, branch).join("\n"));
      const trunk = trunkOf(root);
      const sha = gitText(root, "rev-parse", "--verify", trunkHead(trunk));
      if (repeating.length > 0) console.log(["repeating another's commits:", ...repeating].join("\n  "));
      const lines = chains(open).stacks.filter(
        (line) => branch === null || line.some((pull) => pull.headRefName === branch),
      );
      if (lines.length === 0) return;
      const stacks = lines.some((line) => line.length > 1)
        ? nativeStacks((argv) => ghOrThrow(root, argv))
        : [];
      for (const line of lines) {
        try {
          checkLine(line, open);
          for (const note of stackNotes(root, line, trunk, sha, stacks)) console.log(note);
        } catch (error) {
          if (!(error instanceof CommandFailure)) throw error;
          console.log(error.message);
        }
      }
    },
  );
}
