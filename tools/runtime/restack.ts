import { mkdtempSync, realpathSync, rmSync } from "../../src/meta/filesystem.ts";
import { gitMaybe, gitText } from "../../src/meta/git.ts";
import { tmpdir } from "../../src/meta/os.ts";
import { join } from "../../src/meta/path.ts";
import { errorMessage } from "../../src/meta/runtime-values.ts";
import { decodeOutput, runSync } from "../../src/meta/subprocess.ts";
import { git, short } from "./gate.ts";
import { gh, openPulls } from "./pulls.ts";
import type { Pull } from "./pulls.ts";

export type FormerHead = (parent: Pull, child: string) => string | null;
export class Unreplayable extends Error {}

const HEADS = String.raw`.data.repository.pullRequest.timelineItems.nodes | reverse | .[] | (.beforeCommit.oid // .commit.oid // empty)`;
const TIMELINE =
  "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { " +
  "pullRequest(number: $number) { timelineItems(last: 100, itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT, PULL_REQUEST_COMMIT]) { " +
  "nodes { ... on HeadRefForcePushedEvent { beforeCommit { oid } } ... on PullRequestCommit { commit { oid } } } } } } }";

const holds = (root: string, older: string, newer: string): boolean =>
  gitMaybe(root, "merge-base", "--is-ancestor", older, newer) !== null;

export function onCheckout<T>(root: string, sha: string, read: (tree: string) => T): T {
  const tree = realpathSync(mkdtempSync(join(tmpdir(), "ana-checkout-")));
  rmSync(tree, { recursive: true, force: true });
  git(root, ["worktree", "add", "-q", "--detach", tree, sha]);
  try {
    return read(tree);
  } finally {
    git(root, ["worktree", "remove", "--force", tree]);
  }
}

function replayed(root: string, pull: Pull, from: string, onto: string): string {
  if (from === pull.headRefOid) return onto;
  const range = `${from}..${pull.headRefOid}`;
  let said: string;
  try {
    said = gitText(root, "replay", "--ref-action=print", "--onto", onto, "--ref", "refs/ana/replay", range);
  } catch (cause) {
    said = errorMessage(cause);
  }
  const to = /^update \S+ (?<part>[0-9a-f]{40})/mu.exec(said)?.[1];
  const how = `\`git rebase --onto ${short(onto)} ${short(from)} ${pull.headRefName}\``;
  if (to === undefined) {
    throw new Unreplayable(
      `#${String(pull.number)} does not replay cleanly onto ${short(onto)} (${said.trim()}): resolve it with ${how}`,
    );
  }
  const subjects = (span: string) => gitText(root, "log", "--reverse", "--format=%s", span);
  if (subjects(range) !== subjects(`${onto}..${to}`)) {
    throw new Unreplayable(
      `replaying #${String(pull.number)}'s ${range} dropped or changed commits: replay it with ${how}`,
    );
  }
  return to;
}

export function restacked(
  root: string,
  line: readonly Pull[],
  trunk: string,
  formerHead: FormerHead,
): Map<number, string> {
  const heads = new Map<number, string>();
  let below: { pull: Pull | null; was: string; now: string } = { pull: null, was: trunk, now: trunk };
  for (const pull of line) {
    const head = pull.headRefOid;
    let to = head;
    if (!holds(root, below.now, head)) {
      const from = holds(root, below.was, head)
        ? below.was
        : below.pull === null
          ? gitText(root, "merge-base", trunk, head)
          : formerHead(below.pull, head);
      if (from === null) {
        throw new Unreplayable(
          `#${String(pull.number)} holds none of the heads GitHub records for the pull request beneath it: ` +
            `replay it with \`git rebase --onto ${short(below.now)} <the head it was built on> ${pull.headRefName}\``,
        );
      }
      to = replayed(root, pull, from, below.now);
    }
    heads.set(pull.number, to);
    below = { pull, was: head, now: to };
  }
  return heads;
}

export const formerHeadOnGitHub =
  (root: string): FormerHead =>
  (parent, child) => {
    const answer = gh(root, [
      "api",
      "graphql",
      "-F",
      "owner={owner}",
      "-F",
      "name={repo}",
      "-F",
      `number=${String(parent.number)}`,
      "-f",
      `query=${TIMELINE}`,
      "--jq",
      HEADS,
    ]);
    return (
      (answer.ok ? answer.out.split("\n") : [])
        .filter((sha) => sha !== parent.headRefOid)
        .find((sha) => holds(root, sha, child)) ?? null
    );
  };

export const leasedPush = (
  moves: readonly { readonly pull: Pull; readonly to: string }[],
  verify: "verify" | "no-verify",
): string[] => [
  "push",
  "--atomic",
  ...(verify === "verify" ? [] : ["--no-verify"]),
  ...moves.map(({ pull }) => `--force-with-lease=refs/heads/${pull.headRefName}:${pull.headRefOid}`),
  "origin",
  ...moves.map(({ pull, to }) => `${to}:refs/heads/${pull.headRefName}`),
];

export function movesOf(root: string, line: readonly Pull[], trunk: string): { pull: Pull; to: string }[] {
  const heads = restacked(root, line, trunk, formerHeadOnGitHub(root));
  return line.flatMap((pull) => {
    const to = heads.get(pull.number) ?? pull.headRefOid;
    return to === pull.headRefOid ? [] : [{ pull, to }];
  });
}

export function pushMoves(
  root: string,
  moves: readonly { readonly pull: Pull; readonly to: string }[],
  say: (line: string) => void,
): string | null {
  const pushed = runSync(["git", ...leasedPush(moves, "verify")], { cwd: root });
  if (pushed.exitCode !== 0) return decodeOutput(pushed.stderr).trim();
  for (const { pull, to } of moves) {
    say(
      `whoever builds on ${pull.headRefName}: git rebase --onto ${short(to)} ${short(pull.headRefOid)} ${pull.headRefName}`,
    );
  }
  const shown = (open: readonly Pull[]) =>
    moves.every(({ pull, to }) => open.find((each) => each.number === pull.number)?.headRefOid === to);
  for (let looks = 0; looks < 30 && !shown(openPulls(root)); looks += 1) Bun.sleepSync(2000);
  return null;
}

export const movedFrom = (open: readonly Pull[], pulls: readonly Pull[]): number =>
  pulls.findIndex((pull) => {
    const now = open.find((each) => each.number === pull.number);
    return now?.headRefOid !== pull.headRefOid || now.baseRefName !== pull.baseRefName;
  });
