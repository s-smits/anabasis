import { mkdtempSync, realpathSync, rmSync } from "../../src/meta/filesystem.ts";
import { gitMaybe, gitText } from "../../src/meta/git.ts";
import { hold, holderOf, release } from "../../src/meta/holder.ts";
import { tmpdir } from "../../src/meta/os.ts";
import { join } from "../../src/meta/path.ts";
import { runtimeProcess } from "../../src/meta/process.ts";
import { errorMessage } from "../../src/meta/runtime-values.ts";
import { decodeOutput, runSync } from "../../src/meta/subprocess.ts";
import { benchesForRoot, checkPlaces, namedPlaces, type Place } from "../runs/host-config.ts";
import {
  git,
  gitSays,
  lines,
  type Proof,
  reachingWall,
  short,
  TEST_SUITE,
  testsNear,
  UI_ROOT,
  uiTestsNear,
} from "./gate.ts";
import { beneath, chainAbove, gh, openPulls, type Pull } from "./pulls.ts";

interface Claim {
  readonly note: string;
  readonly over: (held: string) => boolean;
}
interface Fixes {
  readonly since: string;
  readonly tests: string;
  readonly uiTests: string;
  readonly count: number;
}
export type FormerHead = (parent: Pull, child: string) => string | null;
export class Unreplayable extends Error {}

export const CI_WORKFLOW = "ci.yml";
export const FIXES = "ci-fixes";

const WATCH_MS = Number(runtimeProcess.env.ANA_LAND_WATCH_MS) || 60_000;
const KINDS = ["proving", "sanitizing", "merging"];
const LAND_ALL_CONCURRENCY = 4;
const TEST_STEP = /^Run bun run test(?: -- \$?\S+)?$/u;
const NOT_TESTS = String.raw`[.jobs[] | select(.conclusion != "success") | if .conclusion == "failure" then (.steps[] | select(.conclusion != "success" and .conclusion != "skipped") | if .conclusion == "failure" then .name else "\(.name) \(.conclusion)" end) else "\(.name) \(.conclusion)" end] | join(", ")`;
const FULL = [
  ".github/",
  "package.json",
  "bun.lock",
  "bunfig.toml",
  "tsconfig.json",
  `${UI_ROOT}/package.json`,
  `${UI_ROOT}/bun.lock`,
  `${UI_ROOT}/bunfig.toml`,
  `${UI_ROOT}/tsconfig.json`,
  TEST_SUITE,
  "src/sandbox/",
];
const HEADER = /^((?:test|packages\/ui\/test)\/[^\s:]+\.test\.tsx?):$/u;
const STAMP = /^\d{4}-\d\d-\d\dT[\d:.]+Z ?/u;
const SUMMARY = /^\d+ tests? failed:$/u;
const HEADS = String.raw`.data.repository.pullRequest.timelineItems.nodes | reverse | .[] | (.beforeCommit.oid // .commit.oid // empty)`;
const TIMELINE =
  "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { " +
  "pullRequest(number: $number) { timelineItems(last: 100, itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT, PULL_REQUEST_COMMIT]) { " +
  "nodes { ... on HeadRefForcePushedEvent { beforeCommit { oid } } ... on PullRequestCommit { commit { oid } } } } } } }";

export async function holdAlone(
  root: string,
  say: (line: string) => void,
  pauseMs = 15_000,
  claim: Claim | null = null,
): Promise<() => void> {
  const [common = ""] = lines(git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
  const lock = join(common, "ana-land.lock");
  let ended = 0;
  for (let looks = 0; ; looks += 1) {
    if (hold(lock, claim?.note)) return () => release(lock);
    const found = holderOf(lock);
    if (found === null) continue;
    const { pid: holder, note: held } = found;
    if (ended !== holder && held !== "" && claim?.over(held) === true) {
      ended = holder;
      say(
        `another land (pid ${String(holder)}, ${held}) covers less than this one; ending it, its passes kept`,
      );
      runtimeProcess.kill(holder, "SIGTERM");
      await Bun.sleep(Math.min(pauseMs, 1000));
      continue;
    }
    if (looks % 20 === 0) {
      say(`another land (pid ${String(holder)}) is running in this clone; waiting for it to end`);
    }
    await Bun.sleep(pauseMs);
  }
}

export function sayingPulls(
  proofs: readonly Proof[],
  pulls: readonly Pick<Pull, "headRefOid" | "number">[],
  say: (line: string) => void,
): (line: string) => void {
  const pullOf = new Map<string, number>();
  let below = 0;
  for (const { commit } of proofs) {
    const pull = pulls[below];
    if (pull !== undefined) pullOf.set(short(commit), pull.number);
    while (pulls[below]?.headRefOid === commit) below += 1;
  }
  return (line) =>
    say(
      line.replace(/^((?:\d+ of \d+, )?)([0-9a-f]{9})\b/u, (named, at: string, sha: string) => {
        const number = pullOf.get(sha);
        return number === undefined ? named : `${at}pr${String(number)} ${sha}`;
      }),
    );
}

export function claimOf(
  root: string,
  target: number,
  mode: { readonly auto: boolean; readonly kind: string; readonly from: number | null },
): Claim {
  const kind = KINDS.indexOf(mode.kind);
  let chain: string[] | null = null;
  return {
    note: `#${String(target)}${mode.auto ? "+" : ""} ${mode.kind}`,
    over: (held) => {
      const [number = "", what = ""] = held.split(" ");
      const theirs = KINDS.indexOf(what);
      if (theirs === -1 || theirs === 2 || theirs > kind || number.endsWith("+")) return false;
      if (chain === null) {
        const open = openPulls(root);
        const named = open.find((pull) => pull.number === target);
        const top = named !== undefined && mode.auto ? (chainAbove(open, named).at(-1) ?? named) : named;
        const pulls = top === undefined ? [] : [...beneath(open, top), top];
        const from = pulls.findIndex((pull) => pull.number === mode.from);
        chain = pulls.slice(Math.max(from, 0)).map((pull) => `#${String(pull.number)}`);
      }
      return chain.includes(number);
    },
  };
}

export function watching(Interrupted: new (message: string) => Error, moved: () => Error | null) {
  const stop = new AbortController();
  const watch = setInterval(() => {
    try {
      const reason = moved();
      if (reason !== null) stop.abort(reason);
    } catch {
      // Transient read failure; next proof start re-reads chain.
    }
  }, WATCH_MS);
  const halt = (): void =>
    stop.abort(
      new Interrupted(
        "interrupted by a signal, which a landing that covers more of the stack also sends (the lock in the Git folder names it, and its passes are this one's); every pass so far is recorded, so landing again starts from there.",
      ),
    );
  runtimeProcess.on("SIGINT", halt).on("SIGTERM", halt);
  return {
    signal: stop.signal,
    end: () => {
      clearInterval(watch);
      runtimeProcess.off("SIGINT", halt).off("SIGTERM", halt);
    },
  };
}

export function whereToProve(
  root: string,
  jobs: number | undefined,
  say: (line: string) => void,
): readonly Place[] | null {
  try {
    const places = checkPlaces(root, jobs);
    if (places[0]?.remote !== undefined) {
      const benched = new Set(
        benchesForRoot(root).flatMap((b) => (b.host === undefined ? [] : [b.host.name])),
      );
      const total = places.reduce(
        (sum, { remote, slots }) => sum + (remote !== undefined && benched.has(remote) ? 0 : slots),
        0,
      );
      if (total > 0) {
        const pooled: readonly Place[] = [
          { remote: "all", slots: Math.min(jobs ?? LAND_ALL_CONCURRENCY, total) },
        ];
        say(`proving on ${namedPlaces(pooled)} at once; ANA_CHECK_HOST=<one> proves at that one.`);
        return pooled;
      }
    }
    return places;
  } catch (error) {
    console.error(
      `land: ${errorMessage(error)}; ANA_CHECK_HOST=here proves on this machine. Nothing was merged.`,
    );
    return null;
  }
}

export const placesOf = (pulls: readonly Pull[]): string =>
  pulls
    .map((pull) => `${String(pull.number)} ${pull.baseRefName} ${pull.headRefOid}`)
    .toSorted()
    .join("\n");

function openOrNull(root: string): Pull[] | null {
  try {
    return openPulls(root);
  } catch {
    return null;
  }
}

export async function follow(
  root: string,
  target: number | null,
  say: (line: string) => void,
  round: () => Promise<number>,
): Promise<number> {
  let [ended, waiting] = [false, false];
  const end = (): void => {
    ended = true;
    if (waiting) runtimeProcess.exit(130);
  };
  runtimeProcess.on("SIGINT", end).on("SIGTERM", end);
  for (;;) {
    const before = placesOf(openOrNull(root) ?? []);
    const code = await round();
    if (ended) return code;
    say("following: landing again once a pull request moves; Ctrl-C ends.");
    waiting = true;
    let open: Pull[] | null = null;
    while (open === null || placesOf(open) === before) {
      await Bun.sleep(WATCH_MS);
      open = openOrNull(root);
    }
    waiting = false;
    if (target !== null && !open.some((pull) => pull.number === target)) {
      say(`#${String(target)} is no longer open; following ends.`);
      return code;
    }
  }
}

export function ciRun(root: string, sha: string): string[] | null | undefined {
  const read = gh(root, [
    "run",
    "list",
    "--workflow",
    CI_WORKFLOW,
    "--commit",
    sha,
    "--json",
    "status,conclusion,databaseId,url,createdAt,displayTitle",
    "--jq",
    String.raw`[.[] | select(.conclusion != "cancelled")] | first // empty | [.status, .conclusion, .databaseId, .url, .createdAt, .displayTitle] | map(tostring) | join("\t")`,
  ]);
  if (!read.ok) return undefined;
  return read.out === "" ? null : read.out.split("\t");
}

export function failedFiles(log: string): string[] {
  const at = new Map<string, string>();
  const found = new Set<string>();
  for (const line of lines(log)) {
    const [job = "", , text = ""] = line.split("\t");
    const said = text.replace(STAMP, "");
    const header = HEADER.exec(said)?.[1];
    if (header !== undefined) at.set(job, header);
    if (SUMMARY.test(said)) at.delete(job);
    const file = at.get(job);
    if (file !== undefined && (said.startsWith("(fail) ") || said.startsWith("# Unhandled error"))) {
      found.add(file);
    }
  }
  return [...found];
}

function failedOf(root: string, id: string, sha: string, full: (why: string) => null): string[] | null {
  const other = gh(root, ["run", "view", id, "--json", "jobs", "--jq", NOT_TESTS]);
  const outside = other.ok ? other.out.split(", ").filter((s) => s !== "" && !TEST_STEP.test(s)) : [];
  if (!other.ok || outside.length > 0) {
    return full(`run ${id} on ${short(sha)} failed beyond its tests (${outside.join(", ") || other.err})`);
  }
  const log = gh(root, ["run", "view", id, "--log-failed"]);
  const failed = log.ok ? failedFiles(log.out) : [];
  return failed.length === 0 ? full(`run ${id}'s failed log names no test file`) : failed;
}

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

export function fixesFor(root: string, top: Pull, say: (line: string) => void): Fixes | null {
  const read = gh(root, [
    "run",
    "list",
    "--workflow",
    CI_WORKFLOW,
    "--branch",
    top.headRefName,
    "--json",
    "headSha,conclusion,databaseId,displayTitle",
    "--jq",
    String.raw`[.[] | select(.conclusion != "cancelled" and .displayTitle != "${FIXES}")] | first // empty | [.headSha, .conclusion, .databaseId] | map(tostring) | join("\t")`,
  ]);
  if (!read.ok) return null;
  const [ran = "", conclusion = "", ranId = ""] = read.out.split("\t");
  const full = (why: string): null => {
    say(`${CI_WORKFLOW} runs in full: ${why}.`);
    return null;
  };
  if (ran === top.headRefOid) return full("its last full run was on this head");
  const trunkRead =
    ran === "" ? gh(root, ["api", "repos/{owner}/{repo}/commits/HEAD", "--jq", ".sha"]) : null;
  const trunk = trunkRead?.ok === true && trunkRead.out !== "" ? trunkRead.out : undefined;
  if (ran === "" && trunk === undefined) return full("the trunk's head could not be read");
  const sha = trunk ?? ran;
  const since = trunk === undefined ? `run ${ranId}` : "the trunk's head";
  if (trunk === undefined && conclusion !== "success" && conclusion !== "failure") {
    return full(`run ${ranId} ended ${conclusion || "without a conclusion"}`);
  }
  const failed = conclusion === "failure" ? failedOf(root, ranId, sha, full) : [];
  if (failed === null) return null;
  if (
    !gitSays(root, ["cat-file", "-e", `${sha}^{commit}`]) &&
    !gitSays(root, ["fetch", "-q", "origin", sha])
  ) {
    return full(`${short(sha)}, the tree ${since} tested, is not on origin`);
  }
  const changed = new Set(lines(git(root, ["diff", "--name-only", sha, top.headRefOid])));
  const wide = [...changed].find((file) => FULL.some((path) => file === path || file.startsWith(path)));
  if (wide !== undefined) return full(`${wide} changed since ${since}`);
  const { near, wall } = onCheckout(root, top.headRefOid, (tree) => ({
    near: [...testsNear(tree, changed), ...uiTestsNear(tree, changed, "all")],
    wall: reachingWall(tree, changed),
  }));
  if (wall !== undefined) return full(`${wall}, which the wall imports, changed since ${since}`);
  const present = new Set(lines(git(root, ["ls-tree", "-r", "--name-only", top.headRefOid])));
  const tests = [...new Set([...failed, ...near])].filter((file) => present.has(file)).toSorted();
  if (tests.length === 0) return full(`no test file is near what changed since ${since}`);
  const ui = (file: string): boolean => file.startsWith(`${UI_ROOT}/`);
  const beyond = tests.every(ui) ? [...changed].find((file) => !ui(file)) : undefined;
  if (beyond !== undefined) return full(`${beyond} changed since ${since}, and only UI tests are near it`);
  return {
    since: `${since} on ${short(sha)}`,
    tests: tests.filter((file) => !ui(file)).join(" "),
    uiTests: tests.filter(ui).join(" "),
    count: tests.length,
  };
}

const holds = (root: string, older: string, newer: string): boolean =>
  gitMaybe(root, "merge-base", "--is-ancestor", older, newer) !== null;
const namedPull = (pull: Pull): string => `#${String(pull.number)}`;

function replayed(root: string, pull: Pull, from: string, onto: string): string {
  const head = pull.headRefOid;
  if (from === head) return onto;
  const range = `${from}..${head}`;
  let said: string;
  try {
    said = gitText(root, "replay", "--ref-action=print", "--onto", onto, "--ref", "refs/ana/replay", range);
  } catch (cause) {
    said = errorMessage(cause);
  }
  const to = /^update \S+ ([0-9a-f]{40})/mu.exec(said)?.[1];
  const subjects = (span: string): string => gitText(root, "log", "--reverse", "--format=%s", span);
  const how = `\`git rebase --onto ${short(onto)} ${short(from)} ${pull.headRefName}\``;
  if (to === undefined) {
    throw new Unreplayable(
      `${namedPull(pull)} does not replay cleanly onto ${short(onto)} (${said.trim()}): resolve it with ${how}`,
    );
  }
  if (subjects(range) !== subjects(`${onto}..${to}`)) {
    throw new Unreplayable(
      `replaying ${namedPull(pull)}'s ${range} dropped or changed commits: replay it with ${how}`,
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
      const { pull: parent } = below;
      const from = holds(root, below.was, head)
        ? below.was
        : parent === null
          ? gitText(root, "merge-base", trunk, head)
          : formerHead(parent, head);
      if (from === null) {
        throw new Unreplayable(
          `${namedPull(pull)} holds none of the heads GitHub records for the pull request beneath it: ` +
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
    const heads = answer.ok ? answer.out.split("\n").filter((sha) => sha !== parent.headRefOid) : [];
    return heads.find((sha) => holds(root, sha, child)) ?? null;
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
  const shown = (open: readonly Pull[]): boolean =>
    moves.every(({ pull, to }) => open.find((each) => each.number === pull.number)?.headRefOid === to);
  for (let looks = 0; looks < 30 && !shown(openPulls(root)); looks += 1) Bun.sleepSync(2000);
  return null;
}

export const movedFrom = (open: readonly Pull[], pulls: readonly Pull[]): number =>
  pulls.findIndex((pull) => {
    const now = open.find((each) => each.number === pull.number);
    return now?.headRefOid !== pull.headRefOid || now.baseRefName !== pull.baseRefName;
  });
