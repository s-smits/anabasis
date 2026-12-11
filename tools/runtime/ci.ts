import { runtimeProcess } from "../../src/meta/process.ts";
import { decodeOutput, runSync } from "../../src/meta/subprocess.ts";
import { plural, textOr } from "../../src/meta/text.ts";
import {
  git,
  gitSays,
  lines,
  reachingWall,
  short,
  TEST_SUITE,
  testsNear,
  UI_ROOT,
  uiTestsNear,
} from "./gate.ts";
import { Refusal } from "./landing.ts";
import { gh, ghOrThrow, postStatus } from "./pulls.ts";
import type { Pull, StatusState } from "./pulls.ts";
import { onCheckout } from "./restack.ts";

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
const HEADER = /^(?<part>(?:test|packages\/ui\/test)\/[^\s:]+\.test\.tsx?):$/u;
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
