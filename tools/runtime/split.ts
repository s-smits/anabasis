import { repoRoot } from "../../src/meta/git.ts";
import { parseJsonAs } from "../../src/meta/json-runtime.ts";
import { runtimeProcess } from "../../src/meta/process.ts";
import { errorMessage } from "../../src/meta/runtime-values.ts";
import { runSync, runTextSyncOrThrow } from "../../src/meta/subprocess.ts";
import { argsOr, git, gitSays, lines, short } from "./gate.ts";
import {
  api,
  beneath,
  chainAbove,
  ghOrThrow,
  openPulls,
  STACK_MEMBERS,
  stackHolding,
  trunkOf,
} from "./pulls.ts";
import type { Pull } from "./pulls.ts";
import { leasedPush } from "./restack.ts";

const USAGE = "usage: bun run split -- <pull request> [--yes]";

interface Cut {
  readonly state: string;
  readonly headRefName: string;
  readonly headRefOid: string;
}

function copies(root: string, commits: readonly string[], from: string, onto: string): Map<string, string> {
  const copied = new Map([[from, onto]]);
  for (const commit of commits) {
    const raw = Buffer.from(runSync(["git", "cat-file", "commit", commit], { cwd: root }).stdout).toString(
      "latin1",
    );
    const end = raw.indexOf("\n\n");
    const parents = raw
      .slice(0, end)
      .replaceAll(
        /^parent (?<part>\S+)$/gmu,
        (_, parent: string) => `parent ${copied.get(parent) ?? parent}`,
      );
    const made = runTextSyncOrThrow(["git", "hash-object", "-t", "commit", "-w", "--stdin"], {
      cwd: root,
      input: Buffer.from(parents + raw.slice(end), "latin1"),
    });
    copied.set(commit, made.trim());
  }
  return copied;
}

function relink(root: string, members: readonly Pull[], base: string): void {
  const [bottom] = members;
  if (bottom === undefined) return;
  const query = api(`stacks?pull_request=${String(bottom.number)}`);
  const [stack = ""] = ghOrThrow(root, ["api", query, "--jq", STACK_MEMBERS]).split(" ");
  if (stack !== "") ghOrThrow(root, ["stack", "unstack", stack]);
  if (members.length < 2) return;
  const numbers = members.map((pull) => String(pull.number));
  ghOrThrow(root, ["stack", "link", "--base", base, ...numbers]);
  console.log(`Linked ${numbers.map((number) => `#${number}`).join(" ")} on ${base}.`);
}

function split(root: string, number: number, yes: boolean): void {
  const {
    state,
    headRefName,
    headRefOid: head,
  } = parseJsonAs<Cut>(
    ghOrThrow(root, ["pr", "view", String(number), "--json", "state,headRefName,headRefOid"]),
  );
  if (yes && state === "OPEN") {
    const open = openPulls(root);
    const cut = open.find((pull) => pull.number === number);
    const above = cut === undefined ? [] : chainAbove(open, cut);
    if (cut === undefined || above.length === 0) {
      throw new Error(`no open pull request is based on #${String(number)}'s head.`);
    }
    relink(root, [...beneath(open, cut), cut], trunkOf(root));
    relink(root, above, cut.headRefName);
    return;
  }
  const merged = state === "MERGED";
  if (!merged && yes) throw new Error(`#${String(number)} is ${state}: nothing moves.`);
  const trunk = trunkOf(root);
  const open = openPulls(root).filter((pull) => pull.number !== number);
  git(root, ["fetch", "-q", "origin", trunk, head, ...open.map((pull) => pull.headRefOid)]);
  const holding = open.filter((pull) =>
    gitSays(root, ["merge-base", "--is-ancestor", head, pull.headRefOid]),
  );
  if (holding.length === 0) throw new Error(`no open pull request stands on #${String(number)}.`);
  const trunkHead = git(root, ["rev-parse", `origin/${trunk}`]);
  const onto = merged
    ? trunkHead
    : git(root, ["commit-tree", `${head}^{tree}`, "-p", trunkHead, "-p", head, "-m", "the merge to come"]);
  if (!gitSays(root, ["diff", "--quiet", onto, head])) {
    throw new Error(
      `${trunk} at ${short(onto)} holds another tree than #${String(number)}'s head, so a copy would keep no pass. Replay these by hand (stack-pr, section 8).`,
    );
  }
  const range = [...holding.map((pull) => pull.headRefOid), "--not", head, onto];
  const joined = lines(git(root, ["rev-list", "--merges", ...range]));
  if (joined[0] !== undefined) throw new Error(`${short(joined[0])} is a merge; replay these by hand.`);
  const commits = lines(git(root, ["rev-list", "--reverse", "--topo-order", ...range]));
  const copied = copies(root, commits, head, onto);
  const moved = holding.map((pull) => ({ pull, to: copied.get(pull.headRefOid) ?? pull.headRefOid }));
  for (const { pull, to } of moved) {
    console.log(`#${String(pull.number)} ${pull.headRefName} ${short(pull.headRefOid)} -> ${short(to)}`);
  }
  console.log(`${String(commits.length)} commits copied onto ${short(onto)}, every tree as it was.`);
  if (!yes) {
    console.log("Nothing moved without --yes.");
    return;
  }
  git(root, leasedPush(moved, "no-verify"));
  console.log(`Pushed ${String(moved.length)} branches.`);
  const rebased = open.map((pull) =>
    holding.includes(pull) && pull.baseRefName === headRefName ? { ...pull, baseRefName: trunk } : pull,
  );
  for (const pull of rebased.filter((each, at) => each !== open[at])) {
    ghOrThrow(root, ["pr", "edit", String(pull.number), "--base", trunk]);
    console.log(`#${String(pull.number)} is based on ${trunk}.`);
  }
  relink(root, stackHolding(rebased, holding[0]?.number ?? number) ?? [], trunk);
  console.log("bun run land -- <top> --sanitize shows the passes again on the new heads.");
}

if (import.meta.main) {
  const parsed = argsOr(Bun.argv.slice(2), USAGE, { yes: { type: "boolean", default: false } });
  if (parsed === null) runtimeProcess.exit(2);
  else {
    const number = Number(parsed.positionals[0]);
    if (parsed.positionals.length !== 1 || !Number.isInteger(number) || number <= 0) {
      console.error(USAGE);
      runtimeProcess.exit(2);
    } else {
      try {
        split(repoRoot(), number, parsed.values.yes);
        runtimeProcess.exit(0);
      } catch (error) {
        console.error(`split: ${errorMessage(error)}`);
        runtimeProcess.exit(1);
      }
    }
  }
}
