import { mkdtempSync, realpathSync, rmSync } from "../../src/meta/filesystem.ts";
import { gitMaybe, gitText } from "../../src/meta/git.ts";
import { parseJsonAs } from "../../src/meta/json-runtime.ts";
import { tmpdir } from "../../src/meta/os.ts";
import { join } from "../../src/meta/path.ts";
import { errorMessage } from "../../src/meta/runtime-values.ts";
import { decodeOutput, runSync } from "../../src/meta/subprocess.ts";
import { git, short } from "./gate.ts";

export const MERGEABLE_CONTEXT = "mergeable";
export const STACK_MEMBERS = String.raw`map(select(.open)) | first // empty | "\(.number) \(.pull_requests | map(select(.state == "open") | .number) | join(",")) \(.pull_requests | map(select(.state != "open") | .number) | join(","))"`;
export const STACKS = "repos/{owner}/{repo}/stacks";

const SHOWN = String.raw`.data.repository[] | select(. != null) | .oid as $sha | (.status.contexts // [])[] | [$sha, .context, (.state | ascii_downcase), .description] | join("\t")`;

export interface NativeStack {
  readonly number: number;
  readonly open: boolean;
  readonly pull_requests: readonly {
    readonly number: number;
    readonly state: string;
    readonly head: { readonly ref: string; readonly sha: string };
  }[];
}

export interface Pull {
  readonly number: number;
  readonly headRefName: string;
  readonly baseRefName: string;
  readonly headRefOid: string;
  readonly isDraft: boolean;
  readonly labels: readonly { readonly name: string }[];
}

export type StatusState = "pending" | "success" | "failure" | "error";

interface Status {
  readonly context: string;
  readonly state: StatusState;
  readonly description: string;
  readonly link?: string | undefined;
}

export interface Board {
  readonly read: (shas: readonly string[]) => void;
  readonly post: (sha: string, status: Status) => void;
  readonly settle: () => void;
}

export function gh(root: string, args: readonly string[]): { ok: boolean; out: string; err: string } {
  for (let tries = 1; ; tries += 1) {
    const result = runSync(["gh", ...args], { cwd: root });
    const answer = {
      ok: result.exitCode === 0,
      out: decodeOutput(result.stdout).trim(),
      err: decodeOutput(result.stderr).trim(),
    };
    const writing = args[0] === "stack" || (args[0] === "pr" && (args[1] === "edit" || args[1] === "close"));
    if (answer.ok || tries === 3 || writing || args.includes("PUT") || !/HTTP 50[234]/u.test(answer.err))
      return answer;
    Bun.sleepSync(tries * 1000);
  }
}

export function ghOrThrow(root: string, args: readonly string[]): string {
  const answer = gh(root, args);
  if (!answer.ok) throw new Error(`gh ${args.join(" ")}: ${answer.err}`);
  return answer.out;
}

export const trunkOf = (root: string): string =>
  ghOrThrow(root, ["repo", "view", "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"]);

export const form = (fields: Readonly<Record<string, string | undefined>>): string[] =>
  Object.entries(fields).flatMap(([key, value]) => (value === undefined ? [] : ["-f", `${key}=${value}`]));

export const api = (path: string): string => `repos/{owner}/{repo}/${path}`;

export function stackStart(root: string, pulls: readonly { readonly number: number }[]): number {
  const chain = pulls.map((pull) => String(pull.number));
  for (let at = chain.length - 1; at > 0; at -= 1) {
    const number = chain[at] ?? "";
    const read = gh(root, ["api", api(`stacks?pull_request=${number}`), "--jq", STACK_MEMBERS]);
    if (!read.ok) return 0;
    const members = read.out.split(" ")[1]?.split(",") ?? [];
    if (!members.includes(number)) continue;
    const upTo = members.slice(0, members.indexOf(number) + 1).join(",");
    const start = chain.findIndex((_, index) => index > 0 && chain.slice(index, at + 1).join(",") === upTo);
    return start > 0 && !chain.slice(0, start).some((held) => members.includes(held)) ? start : 0;
  }
  return 0;
}

export const postStatus = (
  root: string,
  sha: string,
  { context, state, description, link }: Status,
): boolean =>
  gh(root, [
    "api",
    "-X",
    "POST",
    api(`statuses/${sha}`),
    ...form({ state, context, description }),
    "--silent",
    ...form({ target_url: link }),
  ]).ok;

export function statusBoard(root: string): Board {
  const shown = new Map<string, string>();
  const asked = new Set<string>();
  const pending = new Set<string>();
  const post = (sha: string, status: Status): void => {
    const key = `${sha}\t${status.context}`;
    const now = `${status.state}\t${status.description}`;
    if (shown.get(key) !== now) {
      if (!postStatus(root, sha, status)) return;
      shown.set(key, now);
    }
    if (status.state === "pending") pending.add(key);
    else pending.delete(key);
  };
  const read = (shas: readonly string[]): void => {
    const objects = shas
      .filter((sha) => !asked.has(sha))
      .map(
        (sha, index) =>
          `c${String(index)}: object(oid: "${sha}") { ... on Commit { oid status { contexts { context state description } } } }`,
      );
    for (const sha of shas) asked.add(sha);
    if (objects.length === 0) return;
    const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${objects.join(" ")} } }`;
    const answer = gh(root, [
      "api",
      "graphql",
      "-F",
      "owner={owner}",
      "-F",
      "name={repo}",
      "--jq",
      SHOWN,
      "-f",
      `query=${query}`,
    ]);
    for (const row of answer.ok ? answer.out.split("\n") : []) {
      const [sha = "", context = "", ...now] = row.split("\t");
      shown.set(`${sha}\t${context}`, now.join("\t"));
    }
  };
  const settle = (): void => {
    for (const key of pending) {
      const [sha = "", context = ""] = key.split("\t");
      post(sha, { context, state: "error", description: "bun run land ended before proving it; land again" });
    }
  };
  return { read, post, settle };
}

function longest(pool: readonly Pull[], bases: readonly string[], seen: ReadonlySet<string>): Pull[] {
  let found: Pull[] = [];
  for (const child of pool
    .filter((pull) => bases.includes(pull.baseRefName) && !seen.has(pull.headRefName))
    .toSorted((a, b) => a.number - b.number)) {
    const chain = [child, ...longest(pool, [child.headRefName], new Set([...seen, child.headRefName]))];
    if (chain.length > found.length) found = chain;
  }
  return found;
}

export function beneath(open: readonly Pull[], pull: Pull): Pull[] {
  const byHead = new Map(open.map((each) => [each.headRefName, each]));
  const found: Pull[] = [];
  for (let below = byHead.get(pull.baseRefName); below !== undefined && below.number !== pull.number; ) {
    if (found.includes(below)) break;
    found.unshift(below);
    below = byHead.get(below.baseRefName);
  }
  return found;
}

export const chainAbove = (open: readonly Pull[], pull: Pull): Pull[] =>
  longest(open, [pull.headRefName], new Set([pull.headRefName]));

export function chains(open: readonly Pull[]): { stacks: Pull[][]; sides: Pull[] } {
  const heads = new Set(open.map((pull) => pull.headRefName));
  const roots = [...new Set(open.map((pull) => pull.baseRefName))].filter((base) => !heads.has(base));
  const stacks: Pull[][] = [];
  let free = open;
  for (
    let line = longest(free, roots, new Set(roots));
    line.length > 0;
    line = longest(free, roots, new Set(roots))
  ) {
    stacks.push(line);
    free = free.filter((pull) => !line.includes(pull));
  }
  return { stacks, sides: [...free] };
}

export const stackHolding = (open: readonly Pull[], number: number): Pull[] | undefined =>
  chains(open).stacks.find((line) => line.some((pull) => pull.number === number));

export function firstStack(open: readonly Pull[]): Pull[] {
  const { stacks } = chains(open);
  const stacked = stacks.filter((line) => line.length > 1);
  const oldest = (line: readonly Pull[]): number => Math.min(...line.map((pull) => pull.number));
  return (stacked.length > 0 ? stacked : stacks).toSorted((a, b) => oldest(a) - oldest(b))[0] ?? [];
}

export const latestTop = (open: readonly Pull[]): number =>
  Math.max(0, ...chains(open).stacks.map((line) => line.at(-1)?.number ?? 0));

export const OPEN_PULL_LIMIT = 200;
export const readPulls = (read: (args: readonly string[]) => string): Pull[] =>
  parseJsonAs<Pull[]>(
    read([
      "pr",
      "list",
      "--state",
      "open",
      "--limit",
      String(OPEN_PULL_LIMIT),
      "--json",
      "number,headRefName,baseRefName,headRefOid,isDraft,labels",
    ]),
  );

export const openPulls = (root: string): Pull[] => readPulls((args) => ghOrThrow(root, args));

export const ranksOf = (pull: Pull): string[] =>
  pull.labels.map((label) => label.name).filter((name) => /^importance:I[0-3]$/u.test(name));

export const trunkHead = (trunk: string): string => `origin/${trunk}^{commit}`;

const said = (pull: Pull) => {
  const [rank, ...more] = ranksOf(pull);
  const label = rank === undefined || more.length > 0 ? "unranked" : rank.slice("importance:".length);
  return `#${String(pull.number)}  ${pull.headRefName}  on ${pull.baseRefName}  ${pull.headRefOid.slice(0, 7)}  ${label}`;
};

const topOf = (line: readonly Pull[]) => {
  const top = line.at(-1);
  return top === undefined
    ? ""
    : `top: #${String(top.number)} ${top.headRefName} at ${top.headRefOid.slice(0, 7)}`;
};

export function formatStackSummary(pulls: readonly Pull[], branch: string | null): string[] {
  const { stacks, sides } = chains(pulls);
  if (branch === null) {
    if (stacks.length === 0) return ["no pull request is open"];
    return [
      ...stacks.flatMap((line) => [...line.map(said), topOf(line)]),
      ...(sides.length === 0
        ? []
        : ["off the middle of a stack:", ...sides.map((pull) => `  ${said(pull)}`)]),
    ];
  }
  const own = pulls.find((pull) => pull.headRefName === branch);
  if (own === undefined) throw new Error(`no open pull request has the head ${branch}`);
  const children = pulls.filter((pull) => pull.baseRefName === branch);
  const mine = stacks.find((line) => line.includes(own));
  return [
    said(own),
    mine === undefined ? "off the middle of a stack" : `on the stack whose ${topOf(mine)}`,
    children.length === 0
      ? "nothing is stacked on it: its commits may still be folded"
      : `stacked on it: ${children.map((pull) => `#${String(pull.number)}`).join(", ")}. It takes new commits only`,
  ];
}

export function doubled(
  open: readonly Pull[],
  holds: (head: string, other: string) => boolean,
): { readonly pull: Pull; readonly repeats: readonly Pull[] }[] {
  return open.flatMap((pull) => {
    const below = beneath(open, pull);
    const repeats = open.filter(
      (other) =>
        other !== pull &&
        !below.includes(other) &&
        !beneath(open, other).includes(pull) &&
        holds(pull.headRefOid, other.headRefOid),
    );
    return repeats.length === 0 ? [] : [{ pull, repeats }];
  });
}

export function doubledLines(
  root: string,
  open: readonly Pull[],
  about: (pull: Pull, repeats: readonly Pull[]) => boolean = () => true,
): string[] {
  if (open.length > 0) gitText(root, "fetch", "-q", "origin", ...open.map((pull) => pull.headRefOid));
  const holds = (head: string, other: string) =>
    gitMaybe(root, "merge-base", "--is-ancestor", other, head) !== null;
  return doubled(open, holds)
    .filter(({ pull, repeats }) => about(pull, repeats))
    .map(({ pull, repeats }) => {
      const nearest = repeats.find((one) =>
        repeats.every((other) => other === one || holds(one.headRefOid, other.headRefOid)),
      );
      const named = repeats.map((other) => `#${String(other.number)}`).join(", ");
      const mend =
        nearest === undefined
          ? "split it from those it holds"
          : `base it on ${nearest.headRefName}, and link its native stack in that order`;
      return `#${String(pull.number)} (${pull.headRefName}, on ${pull.baseRefName}) repeats the commits of ${named}: ${mend}.`;
    });
}

export type FormerHead = (parent: Pull, child: string) => string | null;
export class Unreplayable extends Error {}

const HEADS = String.raw`.data.repository.pullRequest.timelineItems.nodes | reverse | .[] | (.beforeCommit.oid // .commit.oid // empty)`;
const TIMELINE =
  "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { " +
  "pullRequest(number: $number) { timelineItems(last: 100, itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT, PULL_REQUEST_COMMIT]) { " +
  "nodes { ... on HeadRefForcePushedEvent { beforeCommit { oid } } ... on PullRequestCommit { commit { oid } } } } } } }";

const isAncestor = (root: string, older: string, newer: string): boolean =>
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
  let reply: string;
  try {
    reply = gitText(root, "replay", "--ref-action=print", "--onto", onto, "--ref", "refs/ana/replay", range);
  } catch (cause) {
    reply = errorMessage(cause);
  }
  const to = /^update \S+ ([0-9a-f]{40})/mu.exec(reply)?.[1];
  const how = `\`git rebase --onto ${short(onto)} ${short(from)} ${pull.headRefName}\``;
  if (to === undefined) {
    throw new Unreplayable(
      `#${String(pull.number)} does not replay cleanly onto ${short(onto)} (${reply.trim()}): resolve it with ${how}`,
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
    if (!isAncestor(root, below.now, head)) {
      const from = isAncestor(root, below.was, head)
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
        .find((sha) => isAncestor(root, sha, child)) ?? null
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
