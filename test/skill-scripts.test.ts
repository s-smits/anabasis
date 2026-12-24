import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { gitText } from "#src/meta/git.ts";
import { analyzeStack, formatAnalysis, parseNumstat } from "#skills/consolidate-stack/scripts/analyze.ts";
import { sanitised, seenParts, untested } from "#skills/oracle-handover/scripts/document.ts";
import { bundle, pasted, pullsInto } from "#skills/oracle-handover/scripts/open-pulls.ts";
import {
  keptRepublish,
  pairs,
  planConsolidation,
  planLine,
  pushArgs,
  republish,
} from "#skills/stack-pr/scripts/republish.ts";
import { stackNotes } from "#skills/stack-pr/scripts/stack.ts";
import { follow, hazards, targetOf } from "#tools/runtime/follow.ts";
import { firstStack, type Pull, stackHolding } from "#tools/runtime/pulls.ts";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "../src/meta/filesystem.ts";
import { capturedJsonStringify } from "../src/meta/json-runtime.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { capturedExecPath } from "../src/meta/process.ts";
import { decodeOutput, runSync, runTextSyncOrThrow } from "../src/meta/subprocess.ts";
import { sources } from "../tools/runs/receipt.ts";
import { lay } from "./helpers/lay.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "ana-skill-scripts-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const git = (repo: string, ...args: string[]) =>
  runTextSyncOrThrow(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@t.dev", ...args]);

function cloned(name: string) {
  const [up, co] = [join(root, `${name}-up`), join(root, `${name}-co`)];
  git(root, "init", "-q", "--bare", "-b", "main", up);
  git(root, "clone", "-q", up, co);
  git(co, "config", "user.name", "t");
  git(co, "config", "user.email", "t@t.dev");
  const sha = (ref: string, repo = co) => gitText(repo, "rev-parse", ref);
  return {
    up,
    co,
    sha,
    text: (file: string) => readFileSync(join(co, file), "utf8"),
    commit: (files: Parameters<typeof lay>[1]) => {
      lay(co, files);
      git(co, "add", "-A");
      git(co, "commit", "-q", "-m", "a step");
      return sha("HEAD");
    },
    publish: (heads: Readonly<Record<string, string>>) => {
      const refs = Object.entries(heads).map(([branch, commit]) => `${commit}:refs/heads/${branch}`);
      git(co, "push", "-q", "--force", "origin", ...refs);
      git(co, "fetch", "-q", "origin");
    },
  };
}

const pull = (
  number: number,
  headRefName: string,
  baseRefName: string,
  headRefOid = String(number).repeat(40).slice(0, 40),
  labels: readonly string[] = [],
): Pull => ({
  number,
  headRefName,
  baseRefName,
  headRefOid,
  isDraft: false,
  labels: labels.map((name) => ({ name })),
});

describe("following the stack's top", () => {
  it("follows the end of the stack land lands first, named stack-pr<top>, or the trunk where none is open", () => {
    const open = [pull(193, "a", "main"), pull(194, "b", "a"), pull(199, "c", "b"), pull(4, "lone", "main")];
    expect(targetOf(firstStack([...open, pull(202, "e", "c")]), "main")).toStrictEqual({
      trunk: "main",
      name: "stack-pr202",
      upstream: "origin/e",
      said: "#202 e",
      pulls: [193, 194, 199, 202],
    });
    expect(targetOf(firstStack([]), "main")).toStrictEqual({
      trunk: "main",
      name: "main",
      upstream: "origin/main",
      said: "origin/main",
      pulls: [],
    });
  });

  it("moves a restacked checkout to the new top, keeps its uncommitted change and drops the old branch", () => {
    const { up, co, sha, text, commit, publish } = cloned("follow");
    publish({ main: commit({ "mine.txt": "base\n" }) });
    publish({ "claude/one": commit({ "one.txt": "first\n" }) });
    git(co, "switch", "-q", "--track", "-c", "stack-pr1", "origin/claude/one");
    git(co, "switch", "-q", "--detach", "origin/main");
    publish({ "claude/one": commit({ "one.txt": "rewritten\n" }) });
    publish({ "claude/two": commit({ "two.txt": "second\n" }) });
    git(co, "switch", "-q", "stack-pr1");
    lay(co, { "mine.txt": "changed here\n", "untracked.txt": "kept\n" });

    const top = targetOf([pull(1, "claude/one", "main"), pull(2, "claude/two", "claude/one")], "main");
    const said = follow(co, top);
    expect(said[0]).toStartWith("stack-pr2 at #2 claude/two");
    expect(said).toContain("deleted stack-pr1");
    expect(said).toContain("your uncommitted changes are back");
    expect(sha("HEAD")).toBe(sha("claude/two", up));
    expect(gitText(co, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/claude/two");
    expect(gitText(co, "branch", "--list", "stack-pr*")).toBe("* stack-pr2");
    expect(["mine.txt", "one.txt", "untracked.txt"].map(text)).toEqual([
      "changed here\n",
      "rewritten\n",
      "kept\n",
    ]);
    expect(gitText(co, "stash", "list")).toBe("");
    expect(follow(co, top)[0]).toStartWith("stack-pr2 is already at #2");
  });
});

describe("the hourly follow's reasons not to move", () => {
  const { up, co, text, commit, publish } = cloned("safe");
  publish({ main: commit({ "shared.txt": "base\n", "other.txt": "base\n" }) });
  git(co, "switch", "-q", "--detach");
  publish({ "claude/top": commit({ "shared.txt": "top\n", "new.txt": "top\n" }) });
  const target = targetOf([pull(1, "claude/top", "main")], "main");
  const later = 3_600_000;
  const why = (after = later) => hazards(co, target, Date.now() + after).join("\n");
  beforeEach(() => {
    lay(co, { ".git/info/exclude": "" });
    git(co, "reset", "-q", "--hard");
    git(co, "clean", "-q", "-f", "-d");
    git(co, "switch", "-q", "main");
  });

  it("finds none on a clean checkout, and carries an edit the top does not touch", () => {
    expect(why()).toBe("");
    lay(co, { "other.txt": "mine\n" });
    expect(why()).toBe("");
    expect(why(0)).toContain("edited in the last 10 minutes: other.txt");
    expect(gitText(co, "stash", "list")).toBe("");
  });

  it("names a conflicting edit, a file in the way, a branch it does not own and a git operation under way", () => {
    const blocked = "files the top adds are here already: new.txt";
    lay(co, { "shared.txt": "mine\n", "new.txt": "mine, untracked\n" });
    git(co, "switch", "-q", "-c", "feature");
    const conflict = "would conflict with the top: shared.txt";
    for (const reason of [conflict, blocked, "on feature, which follow does not own"])
      expect(why()).toContain(reason);
    lay(co, { ".git/index.lock": "" });
    expect(why()).toBe("a git operation is under way here (index.lock)");
    rmSync(join(co, ".git/index.lock"));
    lay(co, { ".git/info/exclude": "new.txt\n" });
    expect(why()).toContain(blocked);
    expect(text("shared.txt")).toBe("mine\n");
  });

  it("does not count the follow that asks as work running in the checkout", () => {
    const clean = join(root, "safe-own");
    git(root, "clone", "-q", up, clean);
    const owner = capturedJsonStringify(join(import.meta.dir, "../tools/runtime/follow.ts"));
    lay(root, {
      "tools/runtime/probe.ts": `import { hazards, targetOf } from ${owner};
const target = targetOf([{ number: 1, headRefName: "claude/top", baseRefName: "main" }], "main");
console.log(JSON.stringify(hazards(${capturedJsonStringify(clean)}, target, Date.now() + ${String(later)})));`,
    });
    const asked = runSync([capturedExecPath, join(root, "tools/runtime/probe.ts")], { cwd: clean });
    expect(decodeOutput(asked.stdout).trim(), decodeOutput(asked.stderr)).toBe("[]");
  });

  it("refuses to switch over an ignored file the top adds, and keeps it", () => {
    lay(co, { ".git/info/exclude": "new.txt\n", "new.txt": "mine, ignored\n" });
    expect(() => follow(co, target)).toThrow("would be overwritten");
    expect(text("new.txt")).toBe("mine, ignored\n");
    rmSync(join(co, "new.txt"));
  });
});

describe("republishing a consolidated stack", () => {
  const { up, co, sha, commit, publish } = cloned("over");
  const main0 = commit({ "base.txt": "base\n" });
  const [a0, b0, c0] = [commit({ a: "a\n" }), commit({ b: "b\n" }), commit({ c: "c\n" })];
  const pulls = [pull(1, "a", "main", a0), pull(2, "b", "a", b0), pull(3, "c", "b", c0)];
  git(co, "switch", "-q", "--detach", main0);
  const [a1, b1] = [commit({ a: "a, reviewed\n" }), commit({ bc: "b and c\n" })];
  const heads = pairs("head", [`1=${a1}`, `#2=${b1}`]);
  const absorbed = new Map([[3, 2]]);
  beforeEach(() => publish({ main: main0, a: a0, b: b0, c: c0 }));
  const planned = (given = heads, into = absorbed) => planConsolidation(co, pulls, given, into, "main");

  type Step = readonly string[];
  const PUSHED = ["git push"];
  const STACKS = ["api", "--paginate", "--slurp", "repos/{owner}/{repo}/stacks?per_page=100"];
  const edit = (number: string, base: string): Step => ["pr", "edit", number, "--base", base];
  const DETACH = [["stack", "unstack", "7"], edit("1", "main"), edit("2", "main")];
  const said = `Closed when the stack was consolidated: this change is now part of #2 at ${b1.slice(0, 9)}.`;
  const CLOSE = ["pr", "close", "3", "--comment", said];
  const REBASE = [edit("1", "main"), edit("2", "a")];
  const LINK = ["stack", "link", "1", "2"];
  const stackOf = (number: number, ref: string) =>
    capturedJsonStringify([
      [{ number: 7, open: true, pull_requests: [{ number, state: "open", head: { ref } }] }],
    ]);

  it("prints every publication operation in order in a dry run without changing a head or GitHub", () => {
    const plan = planned();
    const asked: Step[] = [];
    const ask = (args: Step) => {
      asked.push(args);
      return stackOf(1, "a");
    };
    const printed = republish(co, plan, "no-verify", ask, "dry-run");
    expect([sha("a", up), sha("b", up)]).toEqual([a0, b0]);
    expect(asked).toEqual([STACKS]);
    const spelled = (program: string, args: Step) => `${program} ${args.map((arg) => `'${arg}'`).join(" ")}`;
    expect(printed).toEqual([
      ...[...DETACH, CLOSE].map((args) => spelled("gh", args)),
      spelled("git", pushArgs(plan, "no-verify")),
      ...[...REBASE, LINK].map((args) => spelled("gh", args)),
    ]);
  });

  it("unstacks, retargets survivors and closes absorbed pull requests before pushing leased heads, then sets bases and relinks", () => {
    const plan = planned();
    expect(plan.moves.map((move) => [move.pull.number, move.to, move.base])).toEqual([
      [1, a1, "main"],
      [2, b1, "a"],
    ]);
    expect(pushArgs(plan, "no-verify")).toEqual([
      "push",
      "--atomic",
      "--no-verify",
      `--force-with-lease=refs/heads/a:${a0}`,
      `--force-with-lease=refs/heads/b:${b0}`,
      "origin",
      `${a1}:refs/heads/a`,
      `${b1}:refs/heads/b`,
    ]);
    expect(pushArgs(plan, "verify")).not.toContain("--no-verify");
    const asked: Step[] = [];
    republish(co, plan, "no-verify", (args) => {
      if (sha("a", up) === a1 && !asked.includes(PUSHED)) asked.push(PUSHED);
      asked.push(args);
      return args[0] === "api" ? stackOf(3, "c") : "";
    });
    expect([sha("a", up), sha("b", up), sha("c", up)]).toEqual([a1, b1, c0]);
    expect(asked).toEqual([STACKS, ...DETACH, CLOSE, PUSHED, ...REBASE, LINK]);
  });

  it("finishes a republish cut short after its push from its record, detaching and pushing nothing again", () => {
    publish({ a: a1, b: b1 });
    const plan = planned();
    const asked: Step[] = [];
    const answer = (args: Step): string => {
      asked.push(args);
      return args[0] === "api" ? "[]" : "";
    };
    expect(() =>
      republish(co, plan, "no-verify", (args) => {
        if (args.join(" ") === "pr edit 2 --base a") throw new Error("cut short");
        return answer(args);
      }),
    ).toThrow("cut short");
    expect(asked).toEqual([STACKS, ...REBASE.slice(0, 1)]);
    const kept = keptRepublish(co);
    expect(kept?.plan).toStrictEqual(plan);
    asked.length = 0;
    republish(co, kept?.plan ?? plan, kept?.verify ?? "verify", answer);
    expect(asked).toEqual([STACKS, ...REBASE, CLOSE, LINK]);
    expect(keptRepublish(co)).toBeNull();
  });

  it("pushes nothing where a lease fails, and refuses a stack off main or out of order", () => {
    publish({ a: a1, b: b1 });
    const none = new Map<number, number>();
    const plan = planned(pairs("head", [`1=${b0}`, `2=${c0}`]), none);
    expect(() => republish(co, plan, "no-verify", () => "[]")).toThrow();
    expect(keptRepublish(co)?.plan).toStrictEqual(plan);
    rmSync(join(co, ".git/ana-republish.json"));
    expect([sha("a", up), sha("b", up)]).toEqual([a1, b1]);
    for (const [given, into, reason] of [
      [[`1=${b1}`, `2=${a1}`], none, "does not hold #1's"],
      [["9=HEAD"], none, "not on the open stack"],
      [[`1=${a1}`], absorbed, "absorbed into #2, which is given no new head"],
      [["1=x", "1=y"], absorbed, "names #1 twice"],
    ] as const)
      expect(() => planned(pairs("head", [...given]), into)).toThrow(reason);
    git(co, "switch", "-q", "--detach", main0);
    git(co, "commit", "-q", "--amend", "--allow-empty", "--author", "u <u@u.dev>", "-C", "HEAD");
    publish({ main: "HEAD" });
    expect(() => planned()).toThrow("does not hold origin/main");
  });
});

describe("replaying a stack onto main once what it stood on landed", () => {
  const { co, sha, commit, publish } = cloned("replay");
  publish({ main: commit({ "base.txt": "base\n" }) });
  git(co, "switch", "-q", "-c", "lower");
  const lower = commit({ "lower.txt": "lower\n" });
  const [a, b] = [commit({ "a.txt": "a\n" }), commit({ "b.txt": "b\n" })];
  git(co, "switch", "-q", "main");
  git(co, "merge", "-q", "--no-ff", "-m", "Merge lower", lower);
  const merged = sha("main");
  publish({ main: merged, a, b });
  beforeEach(() => {
    git(co, "switch", "-q", "-C", "main", merged);
    publish({ main: merged });
  });
  const line = [pull(1, "a", "lower", a), pull(2, "b", "a", b)];
  const notes = (pulls: readonly Pull[]) => stackNotes(co, pulls, "main", sha("origin/main"), []).join("\n");
  const replayedHeads = (pulls: readonly Pull[]) =>
    new Map(planLine(co, pulls, "main", [2], "replay").moves.map((move) => [move.pull.number, move.to]));

  it("names a head for every pull request, each on main and in its old order, with its commits' trees", () => {
    expect(notes(line)).toContain("off main: #1 stands on lower");
    expect(notes(line)).toContain("republish.ts --onto-main 2");
    const heads = replayedHeads(line);
    const [a1, b1] = [heads.get(1) ?? "", heads.get(2) ?? ""];
    expect([sha(`${a1}^`), sha(`${b1}^`)]).toEqual([sha("origin/main"), a1]);
    const trees = (commits: readonly string[]) => commits.map((each) => sha(`${each}^{tree}`));
    expect(trees([a1, b1])).toEqual(trees([a, b]));
    expect(sha("origin/a"), "a replay moves no ref").toBe(a);
    const { moves } = planConsolidation(co, line, heads, new Map(), "main");
    expect(moves.map((move) => [move.pull.number, move.base])).toEqual([
      [1, "main"],
      [2, "a"],
    ]);
  });

  it("keeps a chain that already holds main, and refuses one that conflicts with it", () => {
    const heads = replayedHeads(line);
    const settled = [pull(1, "a", "main", heads.get(1)), pull(2, "b", "a", heads.get(2))];
    expect(replayedHeads(settled)).toStrictEqual(heads);
    expect(notes(settled)).toContain("--link 2");
    publish({ main: commit({ "a.txt": "a, written on main\n" }) });
    expect(() => replayedHeads(line)).toThrow("does not replay cleanly");
  });

  it("finds the open stack holding a pull request, and refuses one on none", () => {
    expect(stackHolding(line, 2)?.map((each) => each.number)).toEqual([1, 2]);
    expect(stackHolding(line, 9)).toBeUndefined();
  });
});

it("says each launch's commit and what it holds, and nothing a receipt keeps private", () => {
  const { co, commit } = cloned("launched");
  const first = commit({ "first.txt": "" });
  const second = commit({ "src/score.ts": "export const WEIGHTS = 1;\n" });
  const receipt = (at: string, ran: string, dirty: boolean, bun?: string) =>
    JSON.stringify({
      at,
      pid: 1,
      flags: ["--cap", "5"],
      envFile: "/private/x.env",
      commit: ran,
      dirty,
      load: 3.2,
      cores: 8,
      bun,
    });
  const [early, late] = ["2026-10-09T13:00:00.000Z", "2026-10-09T14:00:00.000Z"];
  const folder = join(co, ".ana/d2/buffer");
  lay(folder, {
    "launch-g1.json": receipt(late, second, true, "1.4.3"),
    "launch-b-1.json": receipt(early, first, false),
    "launch-b-1.out": "",
  });
  expect(sources(join(folder, "log.jsonl"), co, [second])).toEqual([
    `b-1  ${early}  ${first.slice(0, 9)}  clean  load 3.2 on 8 cores  bun unknown`,
    "  published on no remote branch",
    "  flags --cap",
    `  does not hold ${second.slice(0, 9)}`,
    `g1  ${late}  ${second.slice(0, 9)}  with uncommitted changes  load 3.2 on 8 cores  bun 1.4.3`,
    "  published on no remote branch",
    "  same login; flags as before",
    `  holds ${second.slice(0, 9)}`,
  ]);
});

it("bundles no folder without a task document, with a credential-shaped line or over its size", () => {
  const key = ["sk-ant-api03-", "Xy7Qm2Lp9RtVw4Zc8Nb1Hj6Kd3Gs0Ge5"].join("");
  const review = { "REVIEW.md": "# Review\n" };
  const leaky = { ...review, "notes/a.md": `Authorization: Bearer ${key}\n` };
  for (const [name, files, size, reason] of [
    ["oracle-b", { "notes/a.md": "x\n" }, 1024, "holds no REVIEW.md"],
    ["oracle-c", leaky, 1024 * 1024, "notes/a.md:1"],
    ["oracle-d", review, 10, "over its"],
  ] as const) {
    const folder = join(root, name);
    lay(folder, files);
    expect(() => bundle(folder, size)).toThrow(reason);
    expect(existsSync(`${folder}.zip`)).toBe(false);
  }
});

describe("an Oracle folder of the open pull requests", () => {
  const { co, commit, publish } = cloned("pulls");
  const base = commit({
    "README.md": "# r\n",
    "src/a.ts": 'import { b } from "./b.ts";\nexport const a = b;\n',
    "src/b.ts": "export const b = 1;\n",
    "src/far.ts": "export const far = 2;\n",
    "src/gone.ts": "export const gone = 3;\n",
    "fixtures/data.json": "{}\n",
    "test/doc.test.ts": 'export const t = "README.md";\n',
    "test/a.test.ts": 'import { a } from "../src/a.ts";\nexport const t = a;\n',
    "test/data.test.ts": 'export const t = "fixtures/data.json";\n',
    "test/far.test.ts": 'import { far } from "../src/far.ts";\nexport const t = far;\n',
  });
  const one = commit({
    "README.md": "# r, read\n",
    "src/a.ts": 'import { b } from "./b.ts";\nexport const a = b + 1;\n',
    "fixtures/data.json": '{"x":1}\n',
  });
  rmSync(join(co, "src/gone.ts"));
  const two = commit({});
  publish({ main: base, one, two });
  const open = [pull(2, "claude/two", "one", two), pull(1, "one", "main", one, ["importance:I2"])];
  const how = {
    web: "https://github.example/o/r",
    at: "now",
    told: (n: string) => `Title ${n}\n\nbody\n`,
    code: true,
  };

  it("writes each pull request's text and its diff against the one beneath, and the code one import away", () => {
    const into = join(root, "pulls-out/pulls");
    const written = pullsInto(co, into, open, how);
    expect(written.slice(0, 5)).toEqual(["README.md", "1-one.md", "1-one.diff", "2-two.md", "2-two.diff"]);
    const whole = pasted(into, written);
    const headings = whole.split("\n").filter((line) => /^#+ /u.test(line));
    expect(headings.slice(0, 11)).toEqual([
      "# The open pull requests of https://github.example/o/r",
      "## On `main`: #1 to #2",
      "## Pull request 1: Title 1",
      "### The diff of pull request 1",
      "#### `README.md`",
      "#### `fixtures/data.json`",
      "#### `src/a.ts`",
      "## Pull request 2: Title 2",
      "### The diff of pull request 2",
      "#### `src/gone.ts`",
      "# The code at #2's head",
    ]);
    expect(headings).toContain("## `src/a.ts`");
    expect(whole).toContain("## `README.md`\n\n```markdown\n# r, read\n```");
    const file = (name: string) => readFileSync(join(into, name), "utf8");
    for (const [name, has, lacks] of [
      ["1-one.diff", "+export const a = b + 1;", "gone.ts"],
      ["2-two.diff", "deleted file mode", "src/a.ts"],
    ] as const) {
      expect(file(name)).toContain(has);
      expect(file(name)).not.toContain(lacks);
    }
    expect(file("2-two.md")).toBe("# Pull request 2: Title 2\n\nbody\n\n");
    const near = ["src/a.ts", "fixtures/data.json", "README.md", "src/b.ts", "test/a.test.ts"];
    const far = ["src/gone.ts", "src/far.ts", "test/far.test.ts", "test/doc.test.ts"];
    const held = [...near, "test/data.test.ts", ...far].filter((name) =>
      existsSync(join(into, "code/2", name)),
    );
    expect(held).toEqual([...near, "test/data.test.ts"]);
    const readme = file("README.md");
    expect(readme.indexOf("[#1]")).toBeLessThan(readme.indexOf("[#2]"));
    expect(readme).toContain(
      "the 3 files the chain changed that it still has, the 1 other one of them imports, and the 2 other test files near them",
    );
    expect(gitText(co, "worktree", "list").split("\n")).toHaveLength(1);
  });

  it("refuses where no pull request is open, and leaves the code out for diffs alone", () => {
    const [none, diffs] = [join(root, "pulls-none"), join(root, "pulls-diffs")];
    expect(() => pullsInto(co, none, [], how)).toThrow("no pull request is open");
    expect(existsSync(none)).toBe(false);
    pullsInto(co, diffs, open, { ...how, code: false });
    expect(["code", "2-two.diff"].map((name) => existsSync(join(diffs, name)))).toEqual([false, true]);
  });
});

describe("an Oracle document's parts", () => {
  it("prints a finding's log parts from its selectors alone, and a pull request's diff without its tests", () => {
    expect(
      seenParts(
        "run-a comparison.reported{1,~1} Builder:b-1{4-7}; run-b absent, run-c shows the gap; run-d cannot show",
      ),
    ).toEqual([["run-a", ["comparison.reported{1,~1}", "Builder:b-1{4-7}"]]]);
    expect(
      seenParts(
        "run-a Builder:b-1[read_opening,compare]{~1}, comparison.reported{2}. (Examiner:x-2{3}); run-b Builder shows it, e.g. v1.2; comparison.reported{9}",
      ),
    ).toEqual([
      ["run-a", ["Builder:b-1[read_opening,compare]{~1}", "comparison.reported{2}", "Examiner:x-2{3}"]],
    ]);
    const file = (path: string) => `diff --git a/${path} b/${path}\n+x\n`;
    expect(untested(file("src/a.ts") + file("test/a.test.ts") + file("tools/test/b.ts"))).toBe(
      file("src/a.ts") + file("tools/test/b.ts"),
    );
  });

  it("gives each machine one alias across its names and drops home folders", () => {
    const made = sanitised("ran on box-two (ssh two-ssh) from /Users/someone/Developer/x and /home/other/y", [
      ["box-one"],
      ["box-two", "two-ssh"],
    ]);
    expect(made.text).toBe("ran on host-b (ssh host-b) from ~/Developer/x and ~/y");
    const bare = sanitised(
      "cwd /Users/someone, BOX-ONE.local, /tmp/-Users-someone-Developer-x, src/home/a/b.ts",
      [["box-one"]],
    );
    expect(bare.text).toBe("cwd ~, host-a.local, /tmp/-~-Developer-x, src/home/a/b.ts");
    const logins = sanitised(
      "on login 3, logins 1 and 4, claude2, ~/.claude-account3/jobs, TOKEN CLAUDE_CODE_OAUTH_TOKEN1",
      [],
    );
    expect(logins.text).toBe(
      "on a login, a login, a login, ~/.claude-account/jobs, TOKEN CLAUDE_CODE_OAUTH_TOKEN",
    );
  });

  it("drops a tree's name, a session's scratchpad and a login's table row, and keeps a path in the repository", () => {
    const made = sanitised(
      [
        "/Users/someone/Developer/anabasis-after-review/src/a.ts",
        "~/Developer/anabasis",
        "/home/other/anabasis-run/x",
        "/private/tmp/claude-501/-Users-someone-x/0d54-436d/scratchpad/lane/report.md",
        "| Login | 4 (the operator's) |",
        "~/.anabasis/AGENTS.md",
        "https://github.com/someone/anabasis/blob/a.ts",
      ].join("\n"),
      [],
    );
    expect(made.text.split("\n")).toEqual([
      "<tree>/src/a.ts",
      "<tree>",
      "<tree>/x",
      "<scratch>/lane/report.md",
      "| Login | a login (the operator's) |",
      "~/.anabasis/AGENTS.md",
      "https://github.com/someone/anabasis/blob/a.ts",
    ]);
  });
});

describe("consolidate-stack overlap and cache analyzer", () => {
  it("flags churn hotspots, side PRs, checkerDigest, linux-bwrap, ledger ordering, tier inversions, and Mode A blocks", () => {
    expect(parseNumstat("10\t2\tsrc/a.ts\n-\t-\tbin/logo.png\n")).toEqual(
      new Map([
        ["src/a.ts", { adds: 10, dels: 2 }],
        ["bin/logo.png", { adds: 0, dels: 0 }],
      ]),
    );
    const p1 = pull(10, "b-10", "main", undefined, ["importance:I2"]);
    const p2 = pull(11, "b-11", "b-10", undefined, ["importance:I2"]);
    const p3 = pull(12, "b-12", "b-11", undefined, ["importance:I1"]);
    const side = pull(13, "b-side", "b-10", undefined, ["importance:I3"]);
    const base = "0".repeat(40);
    const diffs = new Map<string, string>([
      [`${base}..${p1.headRefOid}`, "50\t0\tsrc/hot.ts\n5\t0\ttools/oxlint/rule.ts\n"],
      [`${p1.headRefOid}..${p2.headRefOid}`, "5\t45\tsrc/hot.ts\n1\t0\ttools/oxlint/not-slop.tsv\n"],
      [
        `${p2.headRefOid}..${p3.headRefOid}`,
        "3\t1\tsrc/sandbox/linux-bwrap.ts\n2\t1\ttools/runtime/gate.ts\n",
      ],
      [
        `${base}..${p3.headRefOid}`,
        "10\t0\tsrc/hot.ts\n5\t0\ttools/oxlint/rule.ts\n1\t0\ttools/oxlint/not-slop.tsv\n3\t1\tsrc/sandbox/linux-bwrap.ts\n2\t1\ttools/runtime/gate.ts\n",
      ],
    ]);
    const report = analyzeStack([p1, p2, p3, side], "main", base, {
      diffNumstat: (from, to) => diffs.get(`${from}..${to}`) ?? "",
      commitCount: () => 2,
    });
    expect(report.spans.map(({ number }) => number)).toEqual([10, 11, 12]);
    expect(report.sides.map(({ number }) => number)).toEqual([13]);
    expect(report.modeABlocks).toEqual([[10, 11]]);
    expect(report.hotspots[0]).toMatchObject({ path: "src/hot.ts", touches: 2, gross: 100, net: 10 });
    const rendered = formatAnalysis(report);
    expect(rendered).toContain("checkerDigest: #12");
    expect(rendered).toContain("linux-ci: #12");
    expect(rendered).toContain("ledger-order: #11");
    expect(rendered).toContain("side-prs: #13");
    expect(rendered).toContain("tier-order: higher-priority PRs above lower tiers: #12(I1)");
    expect(rendered).toContain("mode-A adjacent blocks (0 cache invalidation): #10->#11");
    expect(rendered).toContain("10.00x  2t  gross 100 / net 10  src/hot.ts  (#10,#11)");
  });
});
