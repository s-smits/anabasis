import { hold, holderOf, release } from "../../src/meta/holder.ts";
import { join } from "../../src/meta/path.ts";
import { runtimeProcess } from "../../src/meta/process.ts";
import { errorMessage } from "../../src/meta/runtime-values.ts";
import { decodeOutput, runSync } from "../../src/meta/subprocess.ts";
import { plural, textOr } from "../../src/meta/text.ts";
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
import {
  beneath,
  chainAbove,
  gh,
  ghOrThrow,
  onCheckout,
  openPulls,
  postStatus,
  type Pull,
  type StatusState,
} from "./pulls.ts";

interface Claim {
  readonly note: string;
  readonly over: (held: string) => boolean;
}

export class Refusal extends Error {}
export class Moved extends Refusal {}

const WATCH_MS = Number(runtimeProcess.env.ANA_LAND_WATCH_MS) || 60_000;
const KINDS = ["proving", "sanitizing", "merging"];
const LAND_ALL_CONCURRENCY = 4;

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
    if (ended !== found.pid && found.note !== "" && claim?.over(found.note) === true) {
      ended = found.pid;
      say(
        `another land (pid ${String(found.pid)}, ${found.note}) covers less than this one; ending it, its passes kept`,
      );
      try {
        runtimeProcess.kill(found.pid, "SIGTERM");
      } catch {
        // Prior holder exited between `holderOf` and `kill`.
      }
      await Bun.sleep(Math.min(pauseMs, 1000));
      continue;
    }
    if (looks % 20 === 0) {
      say(`another land (pid ${String(found.pid)}) is running in this clone; waiting for it to end`);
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

export function watching(moved: () => Error | null): { signal: AbortSignal; end: () => void } {
  const stop = new AbortController();
  const watch = setInterval(() => {
    try {
      const reason = moved();
      if (reason !== null) stop.abort(reason);
    } catch {
      // Transient GitHub read error; next proof start re-reads chain.
    }
  }, WATCH_MS);
  const halt = (): void =>
    stop.abort(
      new Refusal(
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

export async function follow(
  root: string,
  target: number | null,
  say: (line: string) => void,
  round: () => Promise<number>,
): Promise<number> {
  const openOrNull = () => {
    try {
      return openPulls(root);
    } catch {
      return null;
    }
  };
  let [ended, waiting] = [false, false];
  const end = (): void => {
    ended = true;
    if (waiting) runtimeProcess.exit(130);
  };
  runtimeProcess.on("SIGINT", end).on("SIGTERM", end);
  for (;;) {
    const before = placesOf(openOrNull() ?? []);
    const code = await round();
    if (ended) return code;
    say("following: landing again once a pull request moves; Ctrl-C ends.");
    waiting = true;
    let open: Pull[] | null = null;
    while (open === null || placesOf(open) === before) {
      await Bun.sleep(WATCH_MS);
      open = openOrNull();
    }
    waiting = false;
    if (target !== null && !open.some((pull) => pull.number === target)) {
      say(`#${String(target)} is no longer open; following ends.`);
      return code;
    }
  }
}

interface Fixes {
  readonly since: string;
  readonly tests: string;
  readonly uiTests: string;
  readonly count: number;
}

const CI_WORKFLOW = "ci.yml";
const CI_CONTEXT = "ci.yml";
const FIXES = "ci-fixes";
const CI_POLL_MS = Number(runtimeProcess.env.ANA_CI_POLL_MS) || 20_000;
const CI_WAIT_MS = 75 * 60_000;
const CI_FAILED = String.raw`.jobs[] | select(.conclusion == "failure") | "\(.name): \([.steps[] | select(.conclusion == "failure") | .name] | join(", "))"`;
const CI_UNTAKEN = String.raw`[.jobs[] | select(.conclusion != "success")] | select(length > 0 and all(.steps | length == 0)) | "no runner took " + (map(.name) | join(", "))`;
const CI_TAIL = 40;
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

function ciRun(root: string, sha: string): string[] | null | undefined {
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
  return read.ok ? (read.out === "" ? null : read.out.split("\t")) : undefined;
}

function failedFiles(log: string): string[] {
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

function fixesFor(root: string, top: Pull, say: (line: string) => void): Fixes | null {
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
  const [sha, since] = [trunk ?? ran, trunk === undefined ? `run ${ranId}` : "the trunk's head"];
  if (trunk === undefined && conclusion !== "success" && conclusion !== "failure") {
    return full(`run ${ranId} ended ${conclusion || "without a conclusion"}`);
  }
  let failed: string[] = [];
  if (conclusion === "failure") {
    const other = gh(root, ["run", "view", ranId, "--json", "jobs", "--jq", NOT_TESTS]);
    const outside = other.ok ? other.out.split(", ").filter((s) => s !== "" && !TEST_STEP.test(s)) : [];
    if (!other.ok || outside.length > 0) {
      return full(
        `run ${ranId} on ${short(sha)} failed beyond its tests (${outside.join(", ") || other.err})`,
      );
    }
    const log = gh(root, ["run", "view", ranId, "--log-failed"]);
    failed = log.ok ? failedFiles(log.out) : [];
    if (failed.length === 0) return full(`run ${ranId}'s failed log names no test file`);
  }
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

export function startCi(root: string, top: Pull, say: (line: string) => void): void {
  const head = `#${String(top.number)}'s head ${short(top.headRefOid)}`;
  const ci = ciRun(root, top.headRefOid);
  if (ci === undefined) {
    throw new Refusal(`GitHub did not list ${CI_WORKFLOW}'s runs on ${head}. Land again.`);
  }
  if (ci !== null) {
    const [status = "", conclusion, id = "", url, at] = ci;
    const untaken =
      conclusion === "failure" ? gh(root, ["run", "view", id, "--json", "jobs", "--jq", CI_UNTAKEN]).out : "";
    if (untaken !== "") {
      ghOrThrow(root, ["run", "rerun", id, "--failed"]);
      say(
        `${CI_WORKFLOW} run ${id} failed on ${head} where ${untaken}; its failed jobs run again: ${url ?? ""}`,
      );
      return;
    }
    say(
      `${CI_WORKFLOW} run ${id} of ${at ?? "an earlier landing"} is already on ${head}, ${textOr(conclusion, status)}; its verdict stands: ${url ?? ""}`,
    );
    return;
  }
  const workflow = decodeOutput(
    runSync(["git", "show", `${top.headRefOid}:.github/workflows/${CI_WORKFLOW}`], { cwd: root }).stdout,
  );
  if (!/^[^#\n]*\bworkflow_dispatch\b/mu.test(workflow)) {
    throw new Refusal(
      `no ${CI_WORKFLOW} run exists on ${head}, and ${CI_WORKFLOW} there takes no workflow_dispatch to start one. Land again once a run exists.`,
    );
  }
  const fixes = /^\s+ui_tests:/mu.test(workflow) ? fixesFor(root, top, say) : null;
  const inputs = fixes === null ? [] : ["-f", `tests=${fixes.tests}`, "-f", `ui_tests=${fixes.uiTests}`];
  ghOrThrow(root, ["workflow", "run", CI_WORKFLOW, "--ref", top.headRefName, ...inputs]);
  const what =
    fixes === null ? CI_WORKFLOW : `${FIXES}, ${plural(fixes.count, "test file")} since ${fixes.since},`;
  say(`dispatched ${what} on ${head}; it runs while the commits are gated here.`);
}

export async function awaitCi(root: string, top: Pull, say: (line: string) => void): Promise<void> {
  const deadline = Date.now() + CI_WAIT_MS;
  let ci = ciRun(root, top.headRefOid);
  const show = (state: StatusState, description: string): void => {
    postStatus(root, top.headRefOid, { context: CI_CONTEXT, state, description, link: ci?.[3] });
  };
  if (ci?.[0] !== "completed") show("pending", "waiting for the ci.yml run that bun run land started");
  while (ci?.[0] !== "completed" && Date.now() < deadline) {
    await Bun.sleep(CI_POLL_MS);
    ci = ciRun(root, top.headRefOid) ?? ci;
  }
  const [status, conclusion, id = "", url, , title = "ci"] = ci ?? [];
  const head = `#${String(top.number)}'s head ${short(top.headRefOid)}`;
  const name = title === FIXES ? `${CI_WORKFLOW}'s ${FIXES}` : CI_WORKFLOW;
  if (conclusion === "success") {
    show("success", `${name} run ${id} passed on this head`);
    say(`${name} passed on ${head}: ${url ?? ""}`);
    return;
  }
  show(
    status === "completed" ? "failure" : "pending",
    `${name} run ${id} ${textOr(conclusion, "has not finished")}`,
  );
  if (status !== "completed") {
    throw new Refusal(
      `${CI_WORKFLOW} on ${head} has not finished: ${url ?? "no run has started"}. Land again once it has.`,
    );
  }
  const steps = gh(root, ["run", "view", id, "--json", "jobs", "--jq", CI_FAILED]).out;
  const fetched = gh(root, ["run", "view", id, "--log-failed"]);
  const failed = fetched.ok ? fetched.out : `gh could not fetch the failed jobs' log: ${fetched.err}`;
  const logs = git(root, ["rev-parse", "--path-format=absolute", "--git-path", "ana-gate"]);
  const log = `${logs}/land-ci-${short(top.headRefOid)}.log`;
  await Bun.write(log, `${failed}\n`);
  if (steps !== "") console.error(steps);
  console.error(failed.split("\n").slice(-CI_TAIL).join("\n"));
  const files = failedFiles(failed);
  if (files.length > 0) console.error(`land: failed test files: ${files.join(" ")}`);
  throw new Refusal(
    `${CI_WORKFLOW} ended ${conclusion ?? ""} on ${head}: ${url ?? ""}. Its failed jobs' log: ${log}. Fix the ` +
      `commit it names, or run gh run rerun ${id} if the runner was at fault, and land again.`,
  );
}
