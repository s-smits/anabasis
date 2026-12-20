#!/usr/bin/env bun
import { type CommandArgs, CommandFailure, runCommand } from "#skills/main/cli.ts";
import { gitMaybe, gitText } from "#src/meta/git.ts";
import { parseJsonAs } from "#src/meta/json-runtime.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import {
  chains,
  doubledLines,
  formatStackSummary,
  ghOrThrow,
  type NativeStack,
  openPulls,
  type Pull,
  STACKS,
  trunkHead,
  trunkOf,
} from "#tools/runtime/pulls.ts";

export function nativeStacks(gh: (args: readonly string[]) => string): NativeStack[] {
  const pages = gh(["api", "--paginate", "--slurp", `${STACKS}?per_page=100`]);
  return parseJsonAs<NativeStack[][]>(pages)
    .flat()
    .filter((stack) => stack.open);
}

export function nativePrefix(line: readonly Pull[], stacks: readonly NativeStack[]) {
  const order = new Map(line.map((pull, index) => [pull.number, index]));
  const groups = stacks
    .flatMap((stack) => {
      const members = stack.pull_requests.filter((pull) => pull.state === "open");
      const start = members.map((pull) => order.get(pull.number)).find((index) => index !== undefined);
      return start === undefined ? [] : [{ number: String(stack.number), members, start }];
    })
    .toSorted((a, b) => a.start - b.start);
  const numbers = groups.map((group) => group.number);
  const members = groups.flatMap((group) => group.members);
  if (members.some((member, index) => member.number !== line[index]?.number)) {
    throw new CommandFailure(
      `GitHub stacks ${numbers.join(", ")} do not form one prefix of the requested chain. Inspect their order before relinking.`,
    );
  }
  if (
    members.some(
      ({ head }, index) => head.ref !== line[index]?.headRefName || head.sha !== line[index]?.headRefOid,
    )
  ) {
    throw new CommandFailure(
      "GitHub stack heads disagree with the open pull requests. Refresh before linking.",
    );
  }
  const missing = line.slice(members.length).map((pull) => String(pull.number));
  const link =
    missing.length === 0 || line.length < 2 ? [] : ["stack", "link", ...numbers.slice(-1), ...missing];
  const boundaries = groups.map(({ number, start }) => [number, start]);
  return { members, link, numbers, boundaries };
}

export function checkLine(line: readonly Pull[], open: readonly Pull[]) {
  const heads = new Set(line.map((pull) => pull.headRefName));
  const numbers = new Set(line.map((pull) => pull.number));
  if (heads.size !== line.length || numbers.size !== line.length || line.length === 0) {
    throw new CommandFailure("Name each stack once");
  }
  const side = open.find((pull) => heads.has(pull.baseRefName) && !numbers.has(pull.number));
  if (side !== undefined)
    throw new CommandFailure(
      `#${String(side.number)} also depends on ${side.baseRefName}. Resolve the fork first.`,
    );
}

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
  const { members, numbers, link } = nativePrefix(line, stacks);
  if (line.length > 1)
    notes.push(
      `native stack${numbers.length > 1 ? "s" : ""} ${numbers.join(", ") || "unlinked"}: ${String(members.length)}/${String(line.length)} through #${String(top.number)}`,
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
