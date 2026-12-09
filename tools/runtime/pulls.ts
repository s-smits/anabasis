import { gitMaybe, gitText } from "../../src/meta/git.ts";
import { parseJsonAs } from "../../src/meta/json-runtime.ts";
import { decodeOutput, runSync } from "../../src/meta/subprocess.ts";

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
    readonly head: { readonly ref: string };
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
    if (answer.ok || tries === 3 || args.includes("PUT") || !/HTTP 50[234]/u.test(answer.err)) return answer;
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

export const openPulls = (root: string): Pull[] =>
  parseJsonAs<Pull[]>(
    ghOrThrow(root, [
      "pr",
      "list",
      "--state",
      "open",
      "--limit",
      "200",
      "--json",
      "number,headRefName,baseRefName,headRefOid,isDraft,labels",
    ]),
  );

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

export function offMain(root: string, pulls: readonly Pull[], trunk: string): string[] {
  const head = gitMaybe(root, "rev-parse", "--verify", "-q", trunkHead(trunk));
  if (head === null) return [];
  return chains(pulls).stacks.flatMap((line) => {
    const [bottom, top] = [line[0], line.at(-1)];
    if (bottom === undefined || top === undefined) return [];
    const holds = gitMaybe(root, "merge-base", "--is-ancestor", head, bottom.headRefOid) !== null;
    if (bottom.baseRefName === trunk && holds) return [];
    const why =
      bottom.baseRefName === trunk
        ? `misses ${trunk} at ${head.slice(0, 7)}`
        : `stands on ${bottom.baseRefName}`;
    return [
      `off ${trunk}: #${String(bottom.number)} ${why}; replay the stack with ` +
        `bun .claude/skills/stack-pr/scripts/republish.ts --onto-main ${String(top.number)} --yes`,
    ];
  });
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
