import { copyFileSync, cpSync, mkdtempSync, readFileSync, rmSync } from "../src/meta/filesystem.ts";
import { isString } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { capturedExecPath } from "../src/meta/process.ts";
import { join } from "../src/meta/path.ts";
import { runCaptured } from "../src/meta/subprocess.ts";

import { afterAll, describe, expect, it } from "bun:test";

import { execTextSync, spawnTextSync } from "./helpers/bun-spawn-sync.ts";
import { fakeBun, gatesRun, logLines, wherePassesRan } from "./helpers/fake-bun.ts";
import { STACK_MEMBERS } from "../tools/runtime/pulls.ts";
import { lay } from "./helpers/lay.ts";

const land = join(import.meta.dir, "..", "tools", "runtime", "land.ts");
const fixture = mkdtempSync(join(tmpdir(), "ana-land-"));
const [templateWork, templateOrigin] = [join(fixture, "template-work"), join(fixture, "template-origin.git")];
const bin = join(fixture, "bin");
lay(bin, { ".": null });
const fake = fakeBun(bin, "");
const [COMMIT, MERGE_GATE] = ["ana/commit", "ana/stack-gate"];

const GH = String.raw`#!/bin/sh
printf '%s\n' "$*" >> "$ANA_GH_LOG"
case "$*" in
"pr list"*) if [ -n "$ANA_FAKE_PULLS_DOWN_MERGED" ] && grep -q merge-async "$ANA_GH_LOG"; then
  echo "gh: Bad Gateway (HTTP 502)" >&2; exit 1
elif [ -n "$ANA_FAKE_PULLS_NEXT" ] && [ -e "$ANA_FAKE_PULLS_NEXT.read" ]; then
  cat "$ANA_FAKE_PULLS_NEXT"
elif [ -n "$ANA_FAKE_PULLS_LATER" ] && [ -e "$ANA_FAKE_PULLS_LATER.read" ]; then
  cat "$ANA_FAKE_PULLS_LATER"
elif [ -n "$ANA_FAKE_PULLS_ORIGIN" ]; then
  out=$ANA_FAKE_PULLS
  for ref in $(git -C "$ANA_FAKE_PULLS_ORIGIN" for-each-ref --format='%(refname:short)' refs/heads); do
    out=$(printf '%s' "$out" | sed "s|\"@$ref\"|\"$(git -C "$ANA_FAKE_PULLS_ORIGIN" rev-parse "$ref")\"|g")
  done
  printf '%s\n' "$out"
else
  printf '%s\n' "$ANA_FAKE_PULLS"
fi ;;
"repo view"*) echo main ;;
"api graphql"*timelineItems*) printf '%s\n' "$ANA_FAKE_TIMELINE" ;;
"api graphql"*) [ -z "$ANA_FAKE_SHOWN" ] || cat "$ANA_FAKE_SHOWN" ;;
"run list --workflow ci.yml --branch"*) printf '%s\n' "$ANA_FAKE_CI_BRANCH" ;;
"run list"*) if [ -n "$ANA_FAKE_CI_STATES" ]; then
  row=$(head -n 1 "$ANA_FAKE_CI_STATES")
  [ "$(wc -l < "$ANA_FAKE_CI_STATES")" -le 1 ] || { tail -n +2 "$ANA_FAKE_CI_STATES" > "$ANA_FAKE_CI_STATES.n"; mv "$ANA_FAKE_CI_STATES.n" "$ANA_FAKE_CI_STATES"; }
  case "$row" in down) echo "gh: Bad Gateway (HTTP 502)" >&2; exit 1 ;; none) ;; *) printf '%s\n' "$row" ;; esac
elif [ -z "$ANA_FAKE_CI_AFTER" ] || [ -e "$ANA_FAKE_CI_AFTER" ]; then
  if [ -n "$ANA_FAKE_CI" ]; then printf '%s\n' "$ANA_FAKE_CI"; else printf 'completed\tsuccess\t1\thttps://ci/1\n'; fi
fi ;;
"run view"*"no runner took"*) [ -z "$ANA_FAKE_UNTAKEN" ] || printf '%s\n' "$ANA_FAKE_UNTAKEN" ;;
"run view"*"if .conclusion"*) printf '%s\n' "$ANA_FAKE_CI_STEPS" ;;
"run view"*"--log-failed") [ -z "$ANA_FAKE_LOG_DOWN" ] || { echo "gh: Bad Gateway (HTTP 502)" >&2; exit 1; }
  if [ -n "$ANA_FAKE_FAILED_LOG" ]; then cat "$ANA_FAKE_FAILED_LOG"
  else printf 'darwin\tRun the suite\t(fail) a test that broke on the clean runner\n'; fi ;;
"run view"*) echo "darwin: Run the suite" ;;
"workflow run"*) [ -z "$ANA_FAKE_CI_AFTER" ] || touch "$ANA_FAKE_CI_AFTER" ;;
"api -X PUT"*"/merge-async"*) [ "$ANA_FAKE_STACK_END" != refused ] || { echo "gh: Stack is not mergeable (HTTP 422)" >&2; exit 1; }
  printf 'pending\t%s\t\t\n' "$ANA_FAKE_STACK_UUID" ;;
"api repos/{owner}/{repo}/pulls/"*"/merge-async/"*) printf '%s\t\t%s\t%s\n' "$ANA_FAKE_STACK_END" "$ANA_FAKE_STACK_SHA" "$ANA_FAKE_STACK_END" ;;
"api repos/{owner}/{repo}/stacks"*) [ "$ANA_FAKE_STACK" != down ] || { echo "gh: Bad Gateway (HTTP 502)" >&2; exit 1; }
  asked=$(printf '%s' "$ANA_FAKE_TOP_STACK" | cut -d' ' -f1)
  if [ -n "$ANA_FAKE_LINKED" ] && grep -q '^stack link' "$ANA_GH_LOG"; then printf '%s\n' "$ANA_FAKE_LINKED"
  elif [ -n "$ANA_FAKE_TOP_STACK" ] && case "$*" in *"pull_request=$asked "*) true ;; *) false ;; esac; then
    printf '%s\n' "$ANA_FAKE_TOP_STACK" | cut -d' ' -f2-
  else printf '%s\n' "$ANA_FAKE_STACK"; fi ;;
"stack link"*) ;;
"api -X"*) case "$*" in *"state=success -f context=mergeable"*)
  [ -z "$ANA_FAKE_PULLS_NEXT" ] || touch "$ANA_FAKE_PULLS_NEXT.read" ;; esac ;;
"api repos/"*) echo true ;;
esac
`;

type Env = Record<string, string | undefined>;
type Files = Readonly<Record<string, string>>;
const initGit = (...args: string[]): string => execTextSync("git", args, { cwd: templateWork }).trim();
function initCommit(files: Files, message: string): string {
  lay(templateWork, files);
  initGit("add", "-A");
  initGit("commit", "-qm", message);
  return initGit("rev-parse", "HEAD");
}
const branch = (name: string, from: string): string => initGit("checkout", "-q", "-b", name, from);
const short = (sha: string): string => sha.slice(0, 9);
const workflow = (dispatch: string): Files => ({
  ".github/workflows/ci.yml": `name: ci\non:\n  pull_request:\n${dispatch}jobs: {}\n`,
});
const readsA = 'import { a } from "../src/a.ts";\nexport { a };\n';

lay(bin, { gh: [GH, 0o755] });
lay(templateWork, { ".": null });
initGit("init", "-q", "-b", "main");
initGit("config", "user.email", "fixture@localhost");
initGit("config", "user.name", "fixture");
initCommit(
  {
    ...workflow("  workflow_dispatch:\n"),
    "README.md": "one\n",
    "src/owner.ts": "export const owner = 1;\n",
    "test/owner.test.ts": 'import { owner } from "../src/owner.ts";\nexport { owner };\n',
  },
  "base",
);
branch("a", "main");
const lower = initCommit({ "src/a.ts": "export const a = 1;\n" }, "a");
const lowerMore = initCommit({ "src/owner.ts": "export const owner = 2;\n" }, "a more");
const lowerDocs = initCommit({ "README.md": "two\n" }, "a docs");
branch("b", "a");
const upper = initCommit({ "src/b.ts": "export const b = 1;\n" }, "b");
branch("beside", "main");
const beside = initCommit({ "src/c.ts": "export const c = 1;\n" }, "beside");
branch("merged", "beside");
initGit("merge", "-qm", "merge a through the second parent", "a");
const merged = initGit("rev-parse", "HEAD");
branch("tests", "main");
initCommit({ "test/c.test.ts": "export {};\n" }, "a test");
const testsTop = initCommit({ "src/d.ts": "export const d = 1;\n" }, "d");
branch("nodispatch", "main");
const noDispatch = initCommit(workflow(""), "no dispatch");
branch("c", "b");
const stacked = initCommit({ "src/e.ts": "export const e = 1;\n" }, "c");
function fixed(name: string, files: Files): readonly [broken: string, fix: string] {
  branch(name, "b");
  const inputs = workflow("  workflow_dispatch:\n    inputs:\n      tests:\n      ui_tests:\n");
  const broken = initCommit({ ...inputs, "test/a.test.ts": readsA, ...files }, "a head ci.yml failed on");
  return [broken, initCommit({ "src/a.ts": "export const a = 2;\n" }, "the fix")];
}
const [broken, fix] = fixed("fix", { "test/far.test.ts": "export {};\n" });
const [wallBroken, wallFix] = fixed("wallfix", {
  "src/sandbox/policy.ts": 'import { a } from "../a.ts";\nexport { a };\n',
});
initGit("checkout", "-q", "b");
execTextSync("git", ["init", "-q", "--bare", templateOrigin]);
execTextSync("git", ["-C", templateOrigin, "config", "uploadpack.allowAnySHA1InWant", "true"]);
execTextSync("git", ["-C", templateOrigin, "fetch", "-q", templateWork, "+refs/heads/*:refs/heads/*"]);
initGit("remote", "add", "origin", templateOrigin);

afterAll(() => rmSync(fixture, { recursive: true, force: true }));

const LABELS = ["importance:I2", "landing"];
const pull = (number: number, head: string, base: string, sha: string, labels = LABELS) => ({
  number,
  headRefName: head,
  baseRefName: base,
  headRefOid: sha,
  isDraft: false,
  labels: labels.map((name) => ({ name })),
});
const A = pull(11, "a", "main", lowerDocs, ["importance:I0", "docs"]);
const B = pull(12, "b", "a", upper);
const BESIDE = pull(13, "beside", "main", beside);
const C = pull(15, "c", "b", stacked);
const pulls = (...open: ReturnType<typeof pull>[]) => ({ ANA_FAKE_PULLS: JSON.stringify(open) });
const OPENED = { ...pulls(A, B, BESIDE, C), ANA_FAKE_STACK_SHA: stacked };
const DIVIDED = { ...OPENED, ANA_FAKE_TOP_STACK: "15 8 15" };
const OPENED_ABOVE = { ...OPENED, ANA_FAKE_STACK: "7 11", ANA_FAKE_TOP_STACK: "12 8 12" };
const LONE = { ANA_FAKE_STACK: "", ANA_FAKE_STACK_SHA: beside };
const FIX = { ...pulls(A, pull(12, "fix", "a", fix)), ANA_FAKE_STACK_SHA: fix };
const WALL_FIX = { ...pulls(A, pull(12, "wallfix", "a", wallFix)), ANA_FAKE_STACK_SHA: wallFix };

function sandbox() {
  const dir = mkdtempSync(join(fixture, "case-"));
  const [work, origin] = [join(dir, "work"), join(dir, "origin.git")];
  const [ghLog, gateLog] = [join(dir, "gh.log"), join(dir, "gates.log")];
  cpSync(templateWork, work, { recursive: true });
  cpSync(templateOrigin, origin, { recursive: true });
  const git = (...args: string[]): string => execTextSync("git", args, { cwd: work }).trim();
  const atOrigin = (...args: string[]): string => execTextSync("git", ["-C", origin, ...args]).trim();
  git("remote", "set-url", "origin", origin);
  const landEnv = (env: Env = {}): Env => ({
    ...Bun.env,
    ANA_GATE_FRESH: "",
    ANA_CI_POLL_MS: "10",
    ...fake,
    ANA_FAKE_LOG: gateLog,
    ANA_HOSTS: "",
    EVAL_RUNNER: "",
    ANA_RUNNER_SPARE_HELD: undefined,
    ANA_GH_LOG: ghLog,
    ...pulls(A, B, BESIDE),
    ANA_FAKE_STACK: "7 11,12",
    ANA_FAKE_STACK_END: "merged",
    ANA_FAKE_STACK_UUID: "u1",
    ANA_FAKE_STACK_SHA: upper,
    ...env,
  });
  const calls = (starting = ""): string[] => logLines(ghLog).filter((line) => line.startsWith(starting));
  const posted = () =>
    calls().flatMap((line) => {
      const [, sha = "", state = "", context = "", description = "", link] =
        /\/statuses\/(\w+) -f state=(\w+) -f context=(\S+) -f description=(.+) --silent(?: -f target_url=(\S+))?$/u.exec(
          line,
        ) ?? [];
      return sha === "" ? [] : [{ sha, state, context, description, link }];
    });
  const of = (context: string) => posted().filter((row) => row.context === context);
  const ends = async (status: number, args: string | readonly string[], env: Env = {}) => {
    const argv = isString(args) ? args.split(" ") : args;
    const result = await runCaptured([capturedExecPath, land, ...argv], { cwd: work, env: landEnv(env) });
    expect(result.exitCode, `${argv.join(" ")}: ${result.stdout}${result.stderr}`).toBe(status);
    return result;
  };
  const file = (name: string, text: string): string => {
    lay(dir, { [name]: text });
    return join(dir, name);
  };
  return {
    dir,
    work,
    git,
    atOrigin,
    landEnv,
    ends,
    calls,
    posted,
    commit: (files: Files, message: string): string => {
      lay(work, files);
      git("add", "-A");
      git("commit", "-qm", message);
      return git("rev-parse", "HEAD");
    },
    publish: () => atOrigin("fetch", "-q", work, "+refs/heads/*:refs/heads/*"),
    file,
    ciStates: (...rows: string[]) => ({ ANA_FAKE_CI_STATES: file("ci-states", `${rows.join("\n")}\n`) }),
    moves: (when: "NEXT" | "LATER", ...open: ReturnType<typeof pull>[]) => ({
      [`ANA_FAKE_PULLS_${when}`]: file("moved-pulls", JSON.stringify(open)),
    }),
    statuses: (context: string) => of(context).map(({ sha, state }) => `${state} ${sha}`),
    described: (context: string) => of(context).map(({ sha, description }) => `${sha} ${description}`),
    leftPending: (context: string) => {
      const last = new Map(of(context).map(({ sha, state }) => [sha, state]));
      return [...last].flatMap(([sha, state]) => (state === "pending" ? [sha] : []));
    },
    writes: () => calls().filter((line) => line.includes("-X") || /^(?:workflow|stack link)/u.test(line)),
    gates: () => gatesRun(gateLog),
    gateLines: () => logLines(gateLog),
    places: () => wherePassesRan(gateLog),
    clear: () => {
      for (const log of [ghLog, gateLog]) rmSync(log, { force: true });
    },
    passes: join(work, ".git", "ana-gate-passed"),
  };
}
type Box = ReturnType<typeof sandbox>;

let provedPasses: Promise<string> | null = null;
function rememberedPasses(): Promise<string> {
  provedPasses ??= (async () => {
    const seed = sandbox();
    const landings: readonly (readonly [string, Env])[] = [
      ["12", {}],
      ["13", LONE],
      ["15", OPENED],
      ["12", FIX],
      ["12", WALL_FIX],
    ];
    for (const [args, env] of landings) await seed.ends(0, args, env);
    return seed.passes;
  })();
  return provedPasses;
}

async function provedSandbox(): Promise<Box> {
  const box = sandbox();
  copyFileSync(await rememberedPasses(), box.passes);
  return box;
}

const askedMerge = (number: number, sha: string): string =>
  `api -X PUT repos/{owner}/{repo}/pulls/${String(number)}/merge-async -f merge_method=merge -f merge_action=direct_merge -f sha=${sha}`;

describe.concurrent("bun run land", () => {
  it("proves each commit once, shows the verdicts only when asked, and merges over the same passes", async () => {
    const { ends, gates, clear, calls, writes, described, statuses } = sandbox();
    const proved = await ends(0, "12");
    expect(gates()).toEqual([`${lower} -`, `${lowerMore} test/owner.test.ts`, `${upper} suite`]);
    expect(proved.stdout).toContain(`3 of 4, pr11 ${short(lowerDocs)}: documentation only.`);
    expect(proved.stdout).toContain(`4 of 4, pr12 ${short(upper)}: passed.`);
    expect(writes()).toEqual([]);
    clear();
    const sanitized = await ends(0, "12 --sanitize");
    expect(sanitized.stdout).toContain("passed earlier on these exact bytes");
    expect(described(COMMIT)).toEqual([
      `${lower} its static steps and nearby tests passed on its own checkout`,
      `${lowerMore} its static steps and nearby tests passed on its own checkout`,
      `${lowerDocs} documentation only`,
      `${upper} passed the whole gate on its own checkout`,
    ]);
    expect(statuses("mergeable")).toEqual([`success ${lowerDocs}`, `success ${upper}`]);
    expect(writes().filter((line) => !/context=(?:ana\/commit|mergeable) /u.test(line))).toEqual([]);
    expect(calls("run list")).toEqual([]);
    await ends(0, "12 --merge");
    expect(gates()).toEqual([]);
  });

  it("posts only what GitHub does not show already, and a verdict again once the landing turned it pending", async () => {
    const { file, passes, ends, posted, clear, calls, described, statuses } = sandbox();
    await ends(0, "12 --sanitize");
    const latest = new Map(
      posted().map(({ sha, context, state, description }) => [
        `${sha} ${context}`,
        [sha, context, state, description],
      ]),
    );
    const shows = (rows: typeof latest) =>
      file("shown", `${[...rows.values()].map((row) => row.join("\t")).join("\n")}\n`);
    const stale = [upper, COMMIT, "pending", "an earlier landing"];
    clear();
    await ends(0, "12 --sanitize", {
      ANA_FAKE_SHOWN: shows(new Map([...latest, [`${upper} ${COMMIT}`, stale]])),
    });
    expect(described(COMMIT)).toEqual([`${upper} ${String(latest.get(`${upper} ${COMMIT}`)?.[3])}`]);
    expect(statuses("mergeable")).toEqual([]);
    expect(calls("pr list")).toHaveLength(1);
    clear();
    rmSync(passes);
    await ends(0, "12 --sanitize", { ANA_FAKE_SHOWN: shows(latest) });
    for (const context of [COMMIT, "mergeable"])
      expect(statuses(context).filter((row) => row.endsWith(upper))).toEqual([
        `pending ${upper}`,
        `success ${upper}`,
      ]);
  });

  it("with --auto lands a pull request stacked on the top during its proof, and merges the new top", async () => {
    const { moves, ends, gates, calls } = sandbox();
    await ends(0, "12 --auto --merge", {
      ...moves("NEXT", A, B, BESIDE, C),
      ANA_FAKE_STACK: "7 11,12,15",
      ANA_FAKE_STACK_SHA: stacked,
    });
    expect(gates()).toContain(`${stacked} suite`);
    const merges = calls("api -X PUT").filter((line) => line.includes("/merge-async"));
    expect(merges.map((line) => /pulls\/(\d+)\//u.exec(line)?.[1])).toEqual(["15"]);
  });

  it.each([
    ["the stack that holds the oldest stacked pull request", "--sanitize", "7 11,12", "#11, #12 onto main"],
    ["with latest named, the stack whose top is highest", "latest --sanitize", "8 16", "#16 onto main"],
  ])("with no pull request named lands %s", async (_what, args, stack, says) => {
    const { ends } = sandbox();
    const open = pulls(pull(9, "beside", "main", beside), A, B, pull(16, "tests", "main", testsTop));
    const { stdout } = await ends(0, args, { ...open, ANA_FAKE_STACK: stack });
    expect(stdout).toContain(says);
  });

  it("proves every landing head, also a draft's and one below a merge's second parent, and marks no draft ready", async () => {
    const { ends, gates, statuses, calls } = sandbox();
    await ends(0, "12 --sanitize", pulls(A, { ...pull(12, "merged", "a", merged), isDraft: true }));
    expect(statuses("mergeable")).toEqual([
      `pending ${merged}`,
      `pending ${lowerDocs}`,
      `success ${lowerDocs}`,
      `success ${merged}`,
    ]);
    expect(statuses(COMMIT)).toContain(`success ${lowerDocs}`);
    expect(gates()).toContain(`${lowerMore} test/owner.test.ts`);
    expect(gates().at(-1)).toBe(`${merged} suite`);
    expect(calls("pr ready")).toEqual([]);
  });

  it("proves only the commits from the pull request --from names, and turns no head green", async () => {
    const { ends, gates, statuses } = sandbox();
    const result = await ends(0, "12 --sanitize --from 12", { ANA_FAKE_FAIL: `${lower} lint` });
    expect(gates()).toEqual([`${upper} suite`]);
    expect(statuses(COMMIT)).toEqual([`pending ${upper}`, `success ${upper}`]);
    expect(result.stdout).toContain(`1 of 1, pr12 ${short(upper)}: passed.`);
    expect(statuses("mergeable")).toEqual([]);
  });

  it("stops at the first commit that fails and names its pull request and where the fix goes", async () => {
    const { ends, gates, statuses } = sandbox();
    const { stderr } = await ends(1, "12 --sanitize", { ANA_FAKE_FAIL: `${lower} lint` });
    expect(gates()).toEqual([`${lower} -`]);
    expect(stderr).toContain(`the fix belongs in ${short(lower)}, on #11 (a)`);
    expect(stderr).toContain(`git commit --fixup=${short(lower)}`);
    expect(stderr).toContain("then replay #12 on it");
    expect(stderr.trimEnd().split("\n").at(-1)).toStartWith(`land: ${short(lower)} FAILS lint ON ITS OWN.`);
    expect(statuses(COMMIT)).toEqual([`pending ${lower}`, `failure ${lower}`]);
    expect(statuses("mergeable")).toEqual([
      `pending ${lowerDocs}`,
      `pending ${upper}`,
      `failure ${lowerDocs}`,
      `failure ${upper}`,
    ]);
    expect(statuses(MERGE_GATE)).toEqual([]);
  });

  it.each([
    ["255", "12 --sanitize"],
    ["75", "12 --sanitize --from 12"],
    ["69", "12 --sanitize --from 12"],
  ])(
    "runs a step once more where its runner exited %s, and reads a second such exit as no verdict",
    async (code, args) => {
      const drops = { ANA_FAKE_DROP: `${upper} test`, ANA_FAKE_DROP_CODE: code };
      const [once, twice] = [sandbox(), sandbox()];
      const [, { stderr }] = await Promise.all([
        once.ends(0, args, drops),
        twice.ends(1, args, { ...drops, ANA_FAKE_DROPS: "2" }),
      ]);
      expect(once.gateLines().filter((line) => line === `${upper}\trun test`)).toHaveLength(2);
      expect(once.statuses(COMMIT)).toContain(`success ${upper}`);
      expect(stderr).toContain(`land: ${short(upper)} GAVE NO VERDICT ON test`);
      expect(stderr).not.toContain("the fix belongs in");
      expect(twice.statuses(COMMIT)).toContain(`error ${upper}`);
      expect(twice.statuses("mergeable").slice(2)).toEqual(
        code === "255" ? [`success ${lowerDocs}`, `error ${upper}`] : [],
      );
    },
  );

  const host = (name: string, checks?: number) => ({
    name,
    ssh: name,
    tree: "/srv/tree",
    bun: "bun",
    checks,
  });
  const HOSTS = [host("alpha", 1), host("unset"), host("beta", 3)];
  const BENCH = { name: "outside", host: "bench", store: "store", sitting: "sit", packs: ["outside"] };
  const pooled: readonly (readonly [
    string,
    string,
    ReturnType<typeof host>[],
    Env,
    string | null,
    string,
  ])[] = [
    ["every check host", "", HOSTS, {}, "all (4)", "all"],
    ["every check host for a blank choice", "", HOSTS, { ANA_CHECK_HOST: "   " }, "all (4)", "all"],
    ["no more than there is room for", " --jobs 50", HOSTS, {}, "all (6)", "all"],
    ["all but a benchmark's host", "", [host("alpha", 1), host("bench", 4)], {}, "all (1)", "all"],
    ["a benchmark's host where there is no other", "", [host("bench", 4)], {}, null, "bench"],
    ["the one place that is named", "", HOSTS, { ANA_CHECK_HOST: "here" }, null, "here"],
  ];
  it.each(pooled)("proves on %s", async (_what, ...row) => {
    const [flags, hosts, env, pool, place] = row;
    const { ends, places, gateLines, statuses } = sandbox();
    const { stdout } = await ends(0, `12 --sanitize${flags}`, {
      ANA_HOSTS: JSON.stringify(hosts),
      ANA_CHECK_HOST: undefined,
      EVAL_RUNNER: hosts === HOSTS ? "" : JSON.stringify([BENCH]),
      ...env,
    });
    expect(/proving on (.+) at once/u.exec(stdout)?.[1] ?? null).toBe(pool);
    expect(places()).toContain(`${upper} ${place}`);
    expect(places().filter((line) => !line.endsWith(` ${place}`))).toEqual([]);
    expect(gateLines().includes(`spare\t${upper}\t${place}`)).toBe(place !== "here");
    expect(statuses(COMMIT)).toContain(`success ${upper}`);
  });

  it("replays a pull request whose parent was rewritten onto it, pushes and proves it, and refuses before pushing", async () => {
    const { git, atOrigin, commit, publish, ends, gates } = sandbox();
    git("checkout", "-q", "-b", "ra", lowerMore);
    const rewritten = commit({ "README.md": "two, fixed\n" }, "a docs");
    git("branch", "rb", upper);
    git("checkout", "-q", "b");
    publish();
    const moved = (labels?: string[]) => ({
      ...pulls(pull(21, "ra", "main", "@ra"), pull(22, "rb", "ra", "@rb", labels)),
      ANA_FAKE_PULLS_ORIGIN: join(git("remote", "get-url", "origin")),
      ANA_FAKE_TIMELINE: `${rewritten}\n${lowerDocs}`,
      ANA_FAKE_STACK: "8 21,22",
    });
    expect((await ends(1, "22", moved())).stderr).toContain("#22 (rb) does not contain #21's head");
    const unlabelled = await ends(1, "22 --sanitize", moved([]));
    expect(unlabelled.stderr).toContain("#22 carries no importance label");
    expect([gates(), atOrigin("rev-parse", "rb")]).toEqual([[], upper]);
    const { stdout } = await ends(0, "22 --sanitize", moved());
    const head = atOrigin("rev-parse", "rb");
    expect(stdout).toContain(`git rebase --onto ${short(head)} ${short(upper)} rb`);
    expect(git("rev-parse", `${head}^`)).toBe(rewritten);
    expect(git("show", `${head}:README.md`)).toBe("two, fixed");
    expect(git("show", `${head}:src/b.ts`)).toBe("export const b = 1;");
    expect(gates().at(-1)).toBe(`${head} suite`);
  });

  it.each<[string, string, Env]>([
    ["beside another open chain when --alone names it", "13 --merge --alone", LONE],
    ["with no other chain on main", "13 --merge", { ...pulls(A, BESIDE), ...LONE }],
  ])(
    "merges a lone pull request through its own merge, pinned to its gated head, %s",
    async (_what, args, env) => {
      const { ends, calls } = await provedSandbox();
      const { stdout } = await ends(0, args, env);
      expect(stdout).toContain(`land: #13 merged into main as #13, at ${short(beside)}: ${short(beside)}.`);
      const [asked = "", ...more] = calls("api -X PUT");
      expect(asked).toStartWith(`${askedMerge(13, beside)} --jq`);
      expect(more).toEqual([]);
    },
  );

  const NATIVE = "GitHub holds #11, #12, #15 as native stacks from";
  it.each<[string, string, Env, says: string, links: string | null]>([
    [
      "a pull request opened above GitHub's top",
      "15 --sanitize",
      { ...OPENED, ANA_FAKE_LINKED: "7 11,12,15" },
      "land: linked #11, #12, #15 into one stack",
      "11 12 15",
    ],
    [
      "the members a partial merge left closed below, since a link that drops them is refused",
      "15 --sanitize",
      { ...OPENED, ANA_FAKE_STACK: "7 11,12 9,10", ANA_FAKE_LINKED: "7 11,12,15 9,10" },
      "",
      "9 10 11 12 15",
    ],
    [
      "several pull requests in no stack, which merge as one",
      "12 --merge",
      { ANA_FAKE_STACK: "", ANA_FAKE_LINKED: "7 11,12" },
      "land: #11, #12 merged into main as stack 7",
      "11 12",
    ],
    [
      "from the stack beneath a top opened in no stack above a divided chain",
      "15 --sanitize",
      { ...OPENED_ABOVE, ANA_FAKE_LINKED: "8 12,15" },
      `${NATIVE} #11, #12; proving them all.`,
      "12 15",
    ],
    ["nothing in a divided chain", "15 --sanitize", DIVIDED, `${NATIVE} #11, #15; proving them all.`, null],
    ["nothing without a flag, and says the link", "15", OPENED, "runs gh stack link 11 12 15.", null],
  ])("links %s", async (_what, args, env, says, links) => {
    const { ends, calls, statuses, writes } = await provedSandbox();
    const { stdout } = await ends(0, args, env);
    expect(stdout).toContain(says);
    expect(calls("stack link")).toEqual(links === null ? [] : [`stack link ${links}`]);
    const lines = calls();
    expect(lines.findIndex((line) => line.startsWith("stack link"))).toBeLessThan(
      Math.max(
        0,
        lines.findIndex((line) => line.includes("/statuses/")),
      ),
    );
    if (args === "15") expect(writes()).toEqual([]);
    else expect(statuses(COMMIT)).toContain(`success ${lower}`);
    if (env !== DIVIDED) return;
    expect(statuses("mergeable")).toEqual([lowerDocs, upper, stacked].map((head) => `success ${head}`));
  });

  it("ends on a signal, and with --watch lands again until its pull request is closed", async () => {
    const landed = async (box: Box, env: Env, mark: string, onMark: (landing: Bun.Subprocess) => void) => {
      const landing = Bun.spawn(
        [capturedExecPath, land, "12", ...("ANA_FAKE_SUITE" in env ? [] : ["--watch"])],
        {
          cwd: box.work,
          env: box.landEnv({ ANA_LAND_WATCH_MS: "20", ...env }),
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const errors = new Response(landing.stderr).text();
      let said = "";
      for await (const chunk of landing.stdout) {
        const marked = said.includes(mark);
        said += new TextDecoder().decode(chunk);
        if (!marked && said.includes(mark)) onMark(landing);
      }
      return [await landing.exited, said + (await errors)] as const;
    };
    const proved = await provedSandbox();
    const follow = proved.moves("LATER", BESIDE);
    const [[proving, why], [waiting]] = await Promise.all([
      landed(sandbox(), { ANA_FAKE_SUITE: "slow" }, "1 of 4", (landing) => landing.kill("SIGINT")),
      landed(proved, follow, "Ctrl-C ends", (landing) => landing.kill("SIGINT")),
    ]);
    expect([proving, why.includes("interrupted by a signal"), waiting]).toEqual([1, true, 130]);
    const [code, said] = await landed(proved, follow, "Ctrl-C ends", () => {
      proved.file("moved-pulls.read", "");
    });
    expect([code, said.includes("#12 is no longer open")]).toEqual([0, true]);
  });

  it("ends a held landing only where this one proves its pull request, from the trunk or --from", async () => {
    const { work, landEnv } = sandbox();
    const landing = JSON.stringify(join(import.meta.dir, "../tools/runtime/landing.ts"));
    const covers = async (env: Env, from: number | null): Promise<string> => {
      const program = `import { claimOf } from ${landing};
        const claim = claimOf(".", 15, { auto: false, kind: "sanitizing", from: ${String(from)} });
        console.log(["#11", "#12", "#15"].filter((pull) => claim.over(pull + " sanitizing")).join(" "));`;
      const ran = await runCaptured([capturedExecPath, "-e", program], { cwd: work, env: landEnv(env) });
      return ran.stdout.trim();
    };
    for (const env of [OPENED, DIVIDED, OPENED_ABOVE]) expect(await covers(env, null)).toBe("#11 #12 #15");
    expect([await covers(OPENED, 15), await covers(OPENED, 12)]).toEqual(["#15", "#12 #15"]);
  });

  const WHOLE = { ANA_FAKE_STACK: "7 11,12,14" };

  it("merges a landing GitHub holds as a stack whole, through the stack's merge, after the statuses", async () => {
    const { ends, calls, statuses } = await provedSandbox();
    const { stdout } = await ends(0, "12 --merge", WHOLE);
    expect(stdout).toContain(`#11, #12 merged into main as stack 7, at ${short(upper)}: ${short(upper)}.`);
    expect(statuses(MERGE_GATE)).toEqual([`success ${lowerDocs}`, `success ${upper}`]);
    const lines = calls();
    const asked = lines.findIndex((line) => line.startsWith(askedMerge(12, upper)));
    expect(lines.findLastIndex((line) => line.includes(`context=${MERGE_GATE}`))).toBeLessThan(asked);
    expect(lines.slice(asked + 1).map((line) => line.split(/ --j(?:q|son)/u)[0])).toEqual([
      "api repos/{owner}/{repo}/pulls/12/merge-async/u1",
      "pr list --state open --limit 200",
    ]);
    expect(lines.some((line) => /pulls\/\d+\/merge -f/u.test(line) || line.includes("-X PATCH"))).toBe(false);
  });

  it.each<[string, Env, says: string, edits: string[]]>([
    [
      "moves a pull request left on the merged top's branch onto main",
      pulls(A, B, BESIDE, C),
      "land: #15 is based on main.",
      ["pr edit 15 --base main"],
    ],
    [
      "still ends as merged where the open pull requests cannot be read",
      { ANA_FAKE_PULLS_DOWN_MERGED: "1" },
      "land: could not list the open pull requests",
      [],
    ],
  ])("%s", async (_what, env, says, edits) => {
    const { ends, calls } = await provedSandbox();
    const { stdout } = await ends(0, "12 --merge", env);
    expect(stdout).toContain("merged into main as stack 7");
    expect(stdout).toContain(says);
    expect(calls("pr edit")).toEqual(edits);
  });

  it("cuts a release after the merge, its proofs advisory for 0.x and waived with a reason for a major", async () => {
    for (const [tag, waive, says] of [
      ["v0.9.9", [], "release proof advisory for v0.9.9"],
      ["v1.0.0", ["--waive-proof", "operator approved"], "waived via --waive-proof (operator approved)"],
    ] as const) {
      const { ends, calls } = await provedSandbox();
      expect((await ends(0, ["12", "--merge", "--tag", tag, ...waive], WHOLE)).stdout).toContain(says);
      const lines = calls();
      const cut = lines.indexOf(`release create ${tag} --target ${upper} --title ${tag} --generate-notes`);
      expect(cut).toBeGreaterThan(lines.findIndex((line) => line.startsWith(askedMerge(12, upper))));
    }
  });

  it.each([
    ["failed", "did not merge stack 7: its merge ended failed: failed"],
    ["refused", "did not merge stack 7: gh: Stack is not mergeable (HTTP 422)"],
    ["enqueued", "merge of stack 7 went into the merge queue"],
  ])("takes the status back from every head when GitHub's merge ended %s", async (end, why) => {
    const { ends, statuses } = await provedSandbox();
    const { stderr } = await ends(1, "12 --merge", { ...WHOLE, ANA_FAKE_STACK_END: end });
    expect(stderr).toContain(why);
    expect(stderr.includes("land: nothing merged; #11, #12 are open.")).toBe(end !== "enqueued");
    expect(statuses(MERGE_GATE)).toEqual(
      ["success", "pending"].flatMap((state) => [`${state} ${lowerDocs}`, `${state} ${upper}`]),
    );
  });

  it("dispatches ci.yml on the top's head before gating when it has no run, and waits for it", async () => {
    const { dir, ends, calls, statuses } = await provedSandbox();
    const { stdout } = await ends(0, "12 --merge", { ANA_FAKE_CI_AFTER: join(dir, "ci-dispatched") });
    const lines = calls();
    const dispatch = lines.indexOf("workflow run ci.yml --ref b");
    expect(dispatch).toBeGreaterThan(-1);
    expect(dispatch).toBeLessThan(lines.findIndex((line) => line.includes(`context=${COMMIT}`)));
    expect(calls("run list").filter((line) => !line.includes(`--commit ${upper}`))).toEqual([]);
    expect(stdout).toContain(`ci.yml passed on #12's head ${short(upper)}: https://ci/1`);
    expect(statuses("ci.yml")).toEqual([`success ${upper}`]);
  });

  it("shows on the top's head that it waits for the ci.yml run it reuses, linked, until that run passes", async () => {
    const { ends, calls, posted, ciStates } = await provedSandbox();
    const run = (state: string) => `${state}\t5\thttps://ci/5\t2026-10-28T19:49:13Z`;
    const waiting = run("in_progress\t");
    await ends(0, "12 --merge", ciStates(waiting, waiting, run("completed\tsuccess")));
    const shown = posted().filter(({ context }) => context === "ci.yml");
    expect(shown.map(({ sha, state, link }) => [sha, state, link])).toEqual([
      [upper, "pending", "https://ci/5"],
      [upper, "success", "https://ci/5"],
    ]);
    const lines = calls();
    expect(calls("workflow run")).toEqual([]);
    expect(lines.findLastIndex((line) => line.includes("context=ci.yml"))).toBeLessThan(
      lines.findIndex((line) => line.includes("/merge-async")),
    );
  });

  it("refuses to merge when ci.yml failed on the top's head, brings its failed log home, and does not dispatch it again", async () => {
    const { git, ends, calls, statuses } = await provedSandbox();
    const failed = { ANA_FAKE_CI: "completed\tfailure\t9\thttps://ci/9" };
    const { stderr } = await ends(1, "12 --merge", failed);
    const logs = git("rev-parse", "--path-format=absolute", "--git-path", "ana-gate");
    const log = join(logs, `land-ci-${short(upper)}.log`);
    expect(stderr).toContain("(fail) a test that broke on the clean runner");
    expect(stderr).toContain(`ci.yml ended failure on #12's head ${short(upper)}: https://ci/9.`);
    expect(stderr).toContain(log);
    expect(readFileSync(log, "utf8")).toContain("(fail) a test that broke on the clean runner");
    expect(statuses("ci.yml")).toEqual([`failure ${upper}`]);
    expect(statuses(MERGE_GATE)).toEqual([]);
    expect(calls().filter((line) => /^(?:workflow run|run rerun)|\/merge/u.test(line))).toEqual([]);
    await ends(1, "12 --merge", { ...failed, ANA_FAKE_LOG_DOWN: "1" });
    expect(readFileSync(log, "utf8")).toContain("gh: Bad Gateway (HTTP 502)");
  });

  describe.concurrent("where a head moves while it is proved", () => {
    it("restores no green once a parent moved off its child, and leaves nothing pending", async () => {
      const { moves, ends, statuses, leftPending } = sandbox();
      const env = moves("NEXT", pull(11, "a", "main", beside), B);
      expect((await ends(1, "12 --sanitize", env)).stderr).toContain("#12 holds none of the heads");
      expect(statuses("mergeable")).toEqual([
        `pending ${lowerDocs}`,
        `pending ${upper}`,
        `success ${lowerDocs}`,
        `error ${upper}`,
      ]);
      expect(leftPending(COMMIT)).toEqual([]);
    });

    it("lands again on the heads as they stand, over the passes it has", async () => {
      const { moves, ends, gates, statuses } = sandbox();
      await ends(0, "12 --sanitize", moves("NEXT", pull(11, "a", "main", lowerMore), B));
      expect(statuses("mergeable")).toEqual([
        `pending ${lowerDocs}`,
        `pending ${upper}`,
        `success ${lowerDocs}`,
        `success ${lowerMore}`,
        `success ${upper}`,
      ]);
      expect(gates().filter((gate) => gate.startsWith(upper))).toEqual([`${upper} suite`]);
    });

    it("proves the new commits and not the old head, since it reads the chain before each proof", async () => {
      const { moves, ends, gates, statuses, leftPending } = sandbox();
      await ends(0, "12 --sanitize", moves("NEXT", A, pull(12, "b", "a", stacked)));
      expect(gates()).not.toContain(`${upper} suite`);
      expect(gates().filter((gate) => gate.startsWith(upper))).toHaveLength(1);
      expect(gates().at(-1)).toBe(`${stacked} suite`);
      expect(statuses("mergeable").findLast((row) => row.endsWith(stacked))).toBe(`success ${stacked}`);
      expect(statuses("mergeable").at(-1)).toBe(`error ${upper}`);
      expect(leftPending("mergeable")).toEqual([]);
    });

    it("stops the whole gate under way", async () => {
      const { dir, moves, ends, gates, leftPending } = sandbox();
      const { stdout } = await ends(0, "12 --sanitize", {
        ...moves("LATER", A, pull(12, "b", "a", stacked)),
        ANA_FAKE_SUITE: "(pass) one",
        ANA_FAKE_SUITE_TOUCH: join(dir, "moved-pulls.read"),
        ANA_LAND_WATCH_MS: "100",
      });
      expect(stdout).toContain(`${short(upper)}: stopped.`);
      const proved = gates().map((gate) => gate.split(" ")[0]);
      expect(proved.slice(-3)).toEqual([upper, upper, stacked]);
      expect(leftPending(COMMIT)).toEqual([]);
    });
  });

  describe.concurrent("after a full run failed in its tests on an earlier head of the top's branch", () => {
    const step = "Run bun run test -- $TESTS";
    const failedLog = [
      "linux test/owner.test.ts:",
      "darwin test/far.test.ts:",
      "linux (fail) the owner > holds one [1.00ms]",
      "darwin (pass) far > stays [1.00ms]",
      "darwin # Unhandled error between tests",
      "linux test/far.test.ts:",
      "linux 1 tests failed:",
      "linux (fail) the owner > holds one [1.00ms]",
    ].map((line, at) => {
      const [job = "", ...said] = line.split(" ");
      return `${job}\t${step}\t2026-11-07T10:00:00.${String(at + 1)}Z ${said.join(" ")}`;
    });
    const fixesLand = async (env: Env) => {
      const box = await provedSandbox();
      const { stdout } = await box.ends(0, "12 --merge", {
        ...FIX,
        ...box.ciStates("none", "completed\tsuccess\t3\thttps://ci/3\t2026-11-07T11:00:00Z\tci-fixes"),
        ANA_FAKE_FAILED_LOG: box.file("failed.log", failedLog.join("\n")),
        ANA_FAKE_CI_BRANCH: `${broken}\tfailure\t9`,
        ...env,
      });
      return { stdout, box };
    };

    it("dispatches ci-fixes with the files that failed and the tests one import from the fix, and merges once it passes", async () => {
      const { box } = await fixesLand({});
      expect(box.calls("workflow run")).toEqual([
        "workflow run ci.yml --ref fix -f tests=test/a.test.ts test/far.test.ts test/owner.test.ts -f ui_tests=",
      ]);
      expect(box.described("ci.yml").at(-1)).toBe(`${fix} ci.yml's ci-fixes run 3 passed on this head`);
    });

    it.each<[why: string, Env, ref?: string]>([
      [
        "failed beyond its tests (The climb simulation)",
        { ANA_FAKE_CI_STEPS: `${step}, The climb simulation` },
        "fix",
      ],
      [`failed beyond its tests (${step} cancelled)`, { ANA_FAKE_CI_STEPS: `${step} cancelled` }, "fix"],
      [
        "src/a.ts, which the wall imports, changed since run 9.",
        { ...WALL_FIX, ANA_FAKE_CI_BRANCH: `${wallBroken}\tfailure\t9` },
        "wallfix",
      ],
      [
        ".github/workflows/ci.yml changed since run 9.",
        { ANA_FAKE_CI_BRANCH: `${upper}\tfailure\t9` },
        "fix",
      ],
      ...["timed_out", "action_required", "stale", ""].map((ended): [string, Env, string] => [
        `run 9 ended ${ended || "without a conclusion"}.`,
        { ANA_FAKE_CI_BRANCH: `${broken}\t${ended}\t9` },
        "fix",
      ]),
    ])("dispatches the full run: %s", async (why, env, ref) => {
      const { stdout, box } = await fixesLand(env);
      expect(box.calls("workflow run")).toEqual([`workflow run ci.yml --ref ${String(ref)}`]);
      expect(/ci\.yml runs in full: (.+)/u.exec(stdout)?.[1]).toContain(why);
    });
  });
});

const UNRANKED = pulls(
  pull(11, "a", "main", lowerDocs, []),
  pull(12, "b", "a", upper, ["importance:I1", "importance:I3", "runs"]),
  pull(13, "beside", "main", beside, []),
);
const RANKS =
  "land: #11 carries no importance label, and no category label; #12 carries importance:I1 and importance:I3. Give each";
const refused: readonly (readonly [string, string | readonly string[], (box: Box) => Env, number, string])[] =
  [
    ["latest with nothing open", "latest --sanitize", () => pulls(), 1, "no pull request is open"],
    [
      "an unreadable host list",
      "12 --sanitize",
      () => ({ ANA_HOSTS: "[{", ANA_CHECK_HOST: undefined }),
      2,
      "land: ANA_HOSTS is not JSON",
    ],
    ["an unknown flag", "12 --sanitise", () => ({}), 2, "Unknown option '--sanitise'"],
    [
      "--from a pull request outside the landing",
      "12 --sanitize --from 13",
      () => ({}),
      1,
      "#13 is not in #11, #12.",
    ],
    ["--from with --merge", "12 --merge --from 12", () => ({}), 2, "usage:"],
    ["no or two importance labels", "12", () => UNRANKED, 1, RANKS],
    ["the same with --sanitize", "12 --sanitize", () => UNRANKED, 1, RANKS],
    ["the same with --merge", "12 --merge", () => UNRANKED, 1, RANKS],
    [
      "no category label",
      "12",
      () => pulls(pull(11, "a", "main", lowerDocs, ["importance:I0", "bug"]), B),
      1,
      "land: #11 carries no category label. Give each",
    ],
    [
      "a merge that holds a draft",
      "12 --merge",
      () => pulls(A, { ...B, isDraft: true }),
      1,
      "land: #12: no merge takes a draft",
    ],
    [
      "a bottom that does not hold main's head",
      "12 --sanitize",
      ({ git, commit, publish }) => {
        git("checkout", "-q", "main");
        commit({ "src/owner.ts": "export const owner = 3;\n" }, "hotfix");
        publish();
        return {};
      },
      1,
      "#11 does not replay cleanly onto ",
    ],
    [
      "a head holding none of the heads beneath it",
      "12 --sanitize",
      () => pulls(A, pull(12, "b", "a", beside)),
      1,
      "#12 holds none of the heads GitHub records for the pull request beneath it",
    ],
    [
      "a head repeating another pull request's commits",
      "14",
      () => pulls(A, B, pull(14, "c", "a", stacked)),
      1,
      "#14 (c, on a) repeats the commits of #12: base it on b",
    ],
    [
      "a bottom based on neither main nor an open pull request",
      "12",
      () => pulls(B),
      1,
      "#12 (b) is based on a, which is neither main nor an open pull request's head.",
    ],
    [
      "a merge beside another chain on main",
      "13 --merge",
      () => LONE,
      1,
      "#11 (a) starts another chain on main",
    ],
    [
      "a merge of the upper of divided stacks",
      "15 --merge",
      () => DIVIDED,
      1,
      "GitHub's stack holding #15 starts at #15: land the stacks beneath first.",
    ],
    [
      "a stack GitHub did not say",
      "12 --merge",
      () => ({ ANA_FAKE_STACK: "down" }),
      1,
      "GitHub did not say which stack #11 is in: gh: Bad Gateway (HTTP 502)",
    ],
    [
      "a native stack in another order than the bases, to merge",
      "12 --merge",
      () => ({ ANA_FAKE_STACK: "7 13,12" }),
      1,
      "run gh stack unstack 7, then gh stack link 11 12, and land again. Nothing was merged.",
    ],
    [
      "a native stack in another order than the bases, to sanitize",
      "12 --sanitize",
      () => ({ ANA_FAKE_STACK: "7 12,11", ANA_FAKE_LINKED: "7 11,12" }),
      1,
      "GitHub's stack 7 holds #12, #11, and the chain of bases up to #12 holds #11, #12.",
    ],
    [
      "no ci.yml run and no dispatch to start one",
      "15 --merge",
      ({ ciStates }) => ({
        ...pulls(pull(15, "nodispatch", "main", noDispatch)),
        ANA_FAKE_STACK: "",
        ...ciStates("none"),
      }),
      1,
      `no ci.yml run exists on #15's head ${short(noDispatch)}, and ci.yml there takes no workflow_dispatch`,
    ],
    [
      "a ci.yml run list GitHub failed to give",
      "12 --merge",
      ({ ciStates }) => ciStates("down", "down", "down", "completed\tsuccess\t19\thttps://ci/19"),
      1,
      `GitHub did not list ci.yml's runs on #12's head ${short(upper)}. Land again.`,
    ],
    [
      "a proof that is not there",
      "12 --merge --tag v0.9.9 --proof /no/such/run",
      () => ({}),
      1,
      "--proof path does not exist:",
    ],
    ["a proof without a tag", "12 --merge --proof /no/such/run", () => ({}), 2, "usage:"],
    ["a waiver without a tag", ["12", "--merge", "--waive-proof", "no tag"], () => ({}), 2, "usage:"],
    ["a blank waiver", ["12", "--merge", "--tag", "v1.0.0", "--waive-proof", "  "], () => ({}), 2, "usage:"],
    [
      "a major release without its proofs",
      "12 --merge --tag v1.0.0",
      () => ({}),
      1,
      "v1.0.0 requires the 4-cell single-campaign release proof bar",
    ],
    [
      "a tag origin holds",
      "12 --merge --tag v9.9.8",
      ({ atOrigin }) => {
        atOrigin("tag", "v9.9.8", upper);
        return {};
      },
      1,
      "v9.9.8 is already a tag on origin.",
    ],
    [
      "a tag origin could not be asked about",
      "12 --merge --tag v9.9.7",
      ({ git, dir }) => {
        git("remote", "set-url", "origin", join(dir, "nowhere.git"));
        return {};
      },
      1,
      "origin could not be asked whether it holds v9.9.7.",
    ],
  ];

describe.concurrent("a landing refused before anything is proved or written", () => {
  it.each(refused)("%s", async (_what, args, set, status, says) => {
    const box = sandbox();
    const { stderr } = await box.ends(status, args, set(box));
    expect(stderr).toContain(says);
    expect(stderr).not.toContain("land.ts:");
    expect([box.gates(), box.writes()]).toEqual([[], []]);
  });
});

it("leaves the members already merged out of the next landing's chain", () => {
  const states = { 11: "closed", 12: "open", 13: "open" };
  const pull_requests = Object.entries(states).map(([number, state]) => ({ number: Number(number), state }));
  const read = spawnTextSync("jq", ["-r", STACK_MEMBERS], {
    stdin: JSON.stringify([{ number: 7, open: true, pull_requests }]),
  });
  expect(read.stdout.trim()).toBe("7 12,13 11");
});
