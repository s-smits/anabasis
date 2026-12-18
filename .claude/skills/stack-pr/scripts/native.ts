import { CommandFailure } from "#skills/main/cli.ts";
import { parseJsonAs } from "#src/meta/json-runtime.ts";
import { type NativeStack, type Pull, STACKS } from "#tools/runtime/pulls.ts";

export function nativeStacks(gh: (args: readonly string[]) => string): NativeStack[] {
  const pages = gh(["api", "--paginate", "--slurp", `${STACKS}?per_page=100`]);
  return parseJsonAs<NativeStack[][]>(pages)
    .flat()
    .filter((stack) => stack.open);
}

export function nativePrefix(line: readonly Pull[], stacks: readonly NativeStack[]) {
  const numbers = new Set(line.map((pull) => pull.number));
  const found = stacks.filter((stack) =>
    stack.pull_requests.some((pull) => pull.state === "open" && numbers.has(pull.number)),
  );
  const first = found[0];
  const members = first?.pull_requests.filter((pull) => pull.state === "open") ?? [];
  if (found.length > 1 || members.some((member, index) => member.number !== line[index]?.number)) {
    throw new CommandFailure(
      `GitHub stacks ${found.map((stack) => String(stack.number)).join(", ")} do not form one prefix of the requested chain. Inspect their order before relinking.`,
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
    missing.length === 0 || line.length < 2
      ? []
      : ["stack", "link", ...(first === undefined ? [] : [String(first.number)]), ...missing];
  return { members, link, number: first?.number };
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
