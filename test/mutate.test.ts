import { afterAll, describe, expect, it } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "#src/meta/filesystem.ts";
import { gitText } from "#src/meta/git.ts";
import { tmpdir } from "#src/meta/os.ts";
import { join } from "#src/meta/path.ts";
import { capturedExecPath, processAnswers } from "#src/meta/process.ts";
import { runCaptured } from "#src/meta/subprocess.ts";
import { faultsOf } from "../.claude/skills/test-code-alignment/scripts/faults.ts";
import { inBox } from "../.claude/skills/test-code-alignment/scripts/box.ts";
import {
  answeredIn,
  openNotebook,
  versionsOf,
} from "../.claude/skills/test-code-alignment/scripts/notebook.ts";
import { cleanCopy, verdictOf } from "../.claude/skills/test-code-alignment/scripts/runner.ts";
import { type Batch, type Said, serve } from "../.claude/skills/test-code-alignment/scripts/serve.ts";
import { refusedByTypes } from "../.claude/skills/test-code-alignment/scripts/types.ts";
import { lay } from "./helpers/lay.ts";
import { waitFor } from "./helpers/processes.ts";

const SCRIPTS = join(import.meta.dir, "../.claude/skills/test-code-alignment");
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "ana-mutate-test-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function repository(name: string, files: Readonly<Record<string, string>>): string {
  const tree = join(scratch, name);
  lay(tree, files);
  gitText(tree, "init", "-q");
  gitText(tree, "config", "user.name", "Test");
  gitText(tree, "config", "user.email", "test@example.com");
  save(tree);
  return tree;
}

function save(tree: string): string {
  gitText(tree, "add", "-A");
  gitText(tree, "commit", "-q", "--allow-empty", "-m", "state");
  return gitText(tree, "rev-parse", "HEAD");
}

const mutate = (...args: readonly string[]) =>
  runCaptured([capturedExecPath, join(SCRIPTS, "scripts/mutate.ts"), ...args], {
    env: { ...Bun.env, ANA_CHECK_HOST: "here" },
  });

const LIMITS = `export function isOpen(count: number, limit: number): boolean {
  return count < limit;
}
export function label(count: number): string {
  if (count > 9) return "many";
  return "few";
}
export function size(text: string): number {
  return text.length;
}
`;
const suite = (...tests: readonly string[]) =>
  [
    'import { expect, it } from "bun:test";',
    'import { isOpen, label, size } from "../src/limits.ts";',
    ...tests,
    "",
  ].join("\n");
const EDGE = 'it("stops at the limit", () => expect([isOpen(1, 2), isOpen(2, 2)]).toEqual([true, false]));';
const SIZE = 'it("measures", () => expect(size("ab")).toBe(2));';
const LABEL = 'it("names both sizes", () => expect([label(9), label(10)]).toEqual(["few", "many"]));';
const UNMARKED = [
  'import { readdirSync } from "node:fs";',
  'const marking = readdirSync(import.meta.dir).some((name) => name.startsWith(".ana-begin"));',
  suite(LABEL.replace("it(", "it.skipIf(marking)(")),
].join("\n");

describe("the sweep over a small repository", () => {
  it("keeps what each version of a test noticed, asks only what is open and says what is left", async () => {
    const tree = repository("sweep", {
      "package.json": '{"name":"small","packageManager":"bun@1.5.0"}',
      "tsconfig.json": '{"compilerOptions":{"strict":true,"noEmit":true},"include":["src"]}',
      ".gitignore": ".env\n",
      ".env": "SECRET=1",
      "src/limits.ts": LIMITS,
      "test/limits.test.ts": suite(EDGE, SIZE),
      "test/broken.test.ts": suite('it("fails", () => expect(label(1)).toBe("never"));'),
    });
    const first = await mutate("sweep", tree);
    expect(first.stdout).toMatch(
      /5 {2}waiting {2}\[> -> >=\] {2}if \(count > 9\).* \(test\/broken\.test\.ts fails on sound code: fails\)/u,
    );
    expect(first.stdout).not.toContain("isOpen");
    expect(first.exitCode).toBe(1);

    lay(tree, { "test/broken.test.ts": suite('it("fails no more", () => expect(label(1)).toBe("few"));') });
    const mended = await mutate("sweep", tree);
    expect(mended.stdout).toMatch(/src\/limits\.ts label\n[^]* {2}5 {2}missed {2}\[> -> >=\]/u);

    lay(tree, { "test/elsewhere.test.ts": UNMARKED });
    const waiting = await mutate("status", tree);
    expect(waiting.stdout).toMatch(/waiting {2}\[> -> >=\]/u);
    expect(waiting.stdout).not.toContain("isOpen");
    const second = await mutate("sweep", tree);
    expect(second.stdout).toMatch(/ 0 missed, 0 lost, 0 waiting\n$/u);
    expect(second.exitCode).toBe(0);

    lay(tree, {
      "test/limits.test.ts": suite(EDGE.replace(", isOpen(2, 2)", "").replace(", false", ""), SIZE, LABEL),
    });
    const third = await mutate("sweep", tree, "src/limits.ts");
    expect(third.stdout).toMatch(
      /lost {2}\[< -> <=\] .* \(test\/limits\.test\.ts > stops at the limit noticed it before\)/u,
    );
    expect(third.stdout).not.toContain("label");

    lay(tree, {
      ".claude/skills/test-code-alignment/answered-survivors.tsv":
        "path\tlabel\tsource\tkind\treason\nsrc/limits.ts\t< -> <=\treturn count < limit;\tequivalent\ta fixture\n",
    });
    const fourth = await mutate("status", tree, "--diff", "HEAD");
    expect(fourth.stdout).toContain("0 faults");
    expect((await mutate("status", tree)).stdout).toMatch(/1 answered, 0 missed, 0 lost, 0 waiting/u);
    expect((await mutate("status", tree, "--diff", "nowhere")).exitCode).not.toBe(0);
  }, 180_000);

  it("leaves a dear test out of a whole sweep and asks it last about a change", async () => {
    const tree = repository("dear", { "package.json": '{"name":"dear","packageManager":"bun@1.5.0"}' });
    const slow = LABEL.replace("() => expect", "async () => { await Bun.sleep(150); return expect").replace(
      /\);$/u,
      "});",
    );
    lay(tree, {
      "src/limits.ts": LIMITS,
      "test/weak.test.ts": suite('it("says few", () => expect(label(1)).toBe("few"));', EDGE),
      "test/slow.test.ts": suite(slow),
    });
    save(tree);
    const runs = Array.from({ length: 9000 }, (_, at) =>
      JSON.stringify({
        id: `src/limits.ts:${String(at)}:old`,
        code: "old",
        fn: "old",
        passed: { "test/slow.test.ts": "old" },
      }),
    );
    lay(join(tree, ".git"), { "ana-mutants/facts.jsonl": `${runs.join("\n")}\n` });
    const whole = await mutate("sweep", tree, "src/limits.ts");
    expect(whole.stdout).toMatch(/src\/limits\.ts label\n[^]*missed {2}\[> -> >=\]/u);
    const change = await mutate("sweep", tree, "--diff", "HEAD~1");
    expect(change.stdout).not.toContain("src/limits.ts label");
    expect(change.stdout).toMatch(/ 0 lost, 0 waiting\n$/u);
  }, 180_000);
});

it.skipIf(inBox())(
  "keeps to a box what ends processes in this project, and says so",
  async () => {
    const files = {
      "src/end.ts": "export const end = (pid: number): boolean => pid > 1 && process.kill(pid);\n",
      "test/end.test.ts":
        'import { expect, it } from "bun:test"; import { end } from "../src/end.ts"; it("holds", () => expect(end(0)).toBe(false));\n',
    };
    const own = repository("guarded", { ...files, "package.json": '{"name":"anabasis"}' });
    const kept = await mutate("sweep", own);
    expect(kept.stdout).toMatch(/waiting {2}\[> -> >=\].*\(it ends processes, .* only in a box/u);
    expect(kept.stdout).toMatch(/0 caught, 0 answered, 0 missed/u);
    const toy = repository("toy", { ...files, "package.json": '{"name":"toy"}' });
    expect((await mutate("status", toy)).stdout).toContain("waiting");
  },
  60_000,
);

describe("one host's work", () => {
  const ask = async (
    tree: string,
    faults: Batch["faults"],
    more: Partial<Batch> = {},
    signal = new AbortController().signal,
  ) => {
    const said: Said[] = [];
    const batch = {
      commit: save(tree),
      workers: 2,
      turnMs: 60_000,
      spareMs: 4000,
      sound: [],
      mark: [],
      files: [],
      slow: [],
      faults,
    };
    await serve(
      tree,
      join(scratch, "side", crypto.randomUUID()),
      { ...batch, ...more },
      {
        say: (one) => {
          said.push(one);
        },
        signal,
      },
    );
    return said;
  };
  const faultIn = (tree: string, file: string, label: string, tests: Batch["faults"][number]["tests"]) => {
    const found = faultsOf(tree, file).find((fault) => fault.label === label);
    if (found === undefined) throw new Error(`no ${label} in ${file}`);
    const { id, start, end, text } = found;
    return { id, file, start, end, text, tests };
  };

  it("counts a test that never ends as noticing, ends what it left behind, and gives no verdict on unsound tests", async () => {
    const pidFile = join(scratch, "left-behind");
    const tree = repository("host", {
      "package.json": "{}",
      "src/wait.ts": "export const ready = (n: number): boolean => n > 0;\n",
      "test/hang.test.ts": `import { expect, it } from "bun:test"; import { ready } from "../src/wait.ts";
it("ends", () => { if (!ready(1)) { const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)", import.meta.dir + "/x"], { stdio: ["ignore", "ignore", "ignore"], detached: true }); child.unref(); require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(child.pid)); for (;;); } expect(1).toBe(1); });
`,
      "test/unsound.test.ts":
        'import { expect, it } from "bun:test"; it("never holds", () => expect(1).toBe(2));\n',
      "test/pass.test.ts":
        'import { expect, it } from "bun:test"; it("a", () => expect(1).toBe(1)); it("b", () => expect(1).toBe(1));\n',
      "test/slow.test.ts":
        'import { expect, it } from "bun:test"; it("takes long", async () => { await Bun.sleep(1500); expect(1).toBe(1); });\n',
      "test/names.test.ts": `import { expect, it } from "bun:test"; import { ready } from "../src/wait.ts";
let seen = 0; it("first", () => { seen += 1; expect(ready(1)).toBe(true); }); it("second", () => { expect(seen).toBe(1); expect(ready(1)).toBe(true); });
`,
    });
    const flip = (tests: Batch["faults"][number]["tests"]) => faultIn(tree, "src/wait.ts", "> -> >=", tests);
    const drop = { ...flip([{ test: "test/hang.test.ts", ms: 10 }]), text: "<", start: 47, end: 48 };
    const hang = await ask(tree, [drop]);
    expect(hang).toContainEqual({ answer: { id: drop.id, passed: [], caught: "test/hang.test.ts" } });
    const pid = Number(readFileSync(pidFile, "utf8"));
    await waitFor(() => !processAnswers(pid));

    const all = ["unsound", "pass", "hang"].map((name) => ({ test: `test/${name}.test.ts`, ms: 1000 }));
    const mixed = await ask(tree, [flip(all)]);
    expect(mixed).toContainEqual({ unfit: "test/unsound.test.ts", why: "never holds" });
    expect(mixed.find((one) => "answer" in one)).toEqual({
      answer: { id: flip([]).id, passed: ["test/pass.test.ts", "test/hang.test.ts"] },
    });

    const parted = await ask(tree, [
      { ...drop, tests: [{ test: "test/names.test.ts", only: "^(?:second)$", ms: 100 }] },
    ]);
    expect(parted).toContainEqual({
      answer: { id: drop.id, passed: [], caught: "test/names.test.ts", by: "first" },
    });
    expect(parted.some((one) => "unfit" in one && one.unfit.endsWith(" -t ^(?:second)$"))).toBe(true);

    const hard = flip(["slow", "pass", "hang"].map((name) => ({ test: `test/${name}.test.ts`, ms: 1000 })));
    const easy = ["one", "two"].map((id) => ({ ...hard, id, tests: hard.tests.slice(1, 2) }));
    for (const [faults, tried] of [
      [[hard, ...easy], 1],
      [[hard, ...easy.slice(1)], 3],
    ] as const) {
      const passed = hard.tests.slice(0, tried).map(({ test }) => test);
      expect(await ask(tree, faults)).toContainEqual({ answer: { id: hard.id, passed } });
    }

    const stopped = new AbortController();
    stopped.abort();
    expect(await ask(tree, [drop], {}, stopped.signal)).toEqual([]);
    expect(await ask(tree, [drop], { turnMs: 0 })).toEqual([{ done: true }]);
  }, 120_000);

  it("works in its own copy, which holds no secret and no way out", () => {
    const outside = join(scratch, "outside");
    lay(outside, { "kept.txt": "mine" });
    const tree = repository("copies", {
      ".gitignore": ".env\nnode_modules\n",
      ".env": "SECRET=1",
      "a.txt": "one",
    });
    lay(tree, { "node_modules/dep/index.js": "" });
    const [commit, copy] = [save(tree), join(scratch, "copy")];
    cleanCopy(tree, commit, copy);
    expect(readdirSync(copy).toSorted()).toEqual([".git", ".gitignore", "a.txt", "node_modules"]);
    lay(copy, { "a.txt": "changed", "left/over.txt": "" });
    cleanCopy(tree, commit, copy);
    expect([readFileSync(join(copy, "a.txt"), "utf8"), existsSync(join(copy, "left"))]).toEqual([
      "one",
      false,
    ]);
    rmSync(copy, { recursive: true });
    symlinkSync(outside, copy);
    cleanCopy(tree, commit, copy);
    expect(readFileSync(join(outside, "kept.txt"), "utf8")).toBe("mine");
    expect(readFileSync(join(copy, "a.txt"), "utf8")).toBe("one");
  });

  it("reads bun's last lines, and nothing it cannot read as a verdict", () => {
    const tail = (pass: number, fail: number, more = "", files = 1) =>
      ` ${String(pass)} pass\n${more} ${String(fail)} fail\nRan ${String(pass + fail)} tests across ${String(files)} files. [1.00ms]\n`;
    for (const [exitCode, stderr, files, verdict] of [
      [0, tail(2, 0), 1, false],
      [1, tail(1, 1), 1, true],
      [1, `${tail(1, 1)}Bailed out after 1 failure\n`, 1, true],
      [1, "x\nRan 1 test across 1 file. [1.00ms]\nBailed out after 1 failure", 1, true],
      [null, tail(2, 0), 1, null],
      [0, tail(0, 0), 1, null],
      [1, tail(2, 0), 1, null],
      [0, tail(1, 0, "", 1), 2, null],
      [0, tail(2, 0, "", 2), 2, false],
      [1, "error: cannot find module", 1, null],
      [1, " 0 pass\n 1 fail\n 1 error\nRan 1 test across 1 file. [1.00ms]", 1, null],
    ] as const)
      expect(verdictOf(exitCode, stderr, files)).toBe(verdict);
  });
});

describe("the notebook's keys", () => {
  it("names a fault by what it changes, wherever its line stands", () => {
    const tree = repository("names", { "src/a.ts": LIMITS, "src/b.ts": `const moved = 1;\n\n${LIMITS}` });
    const ids = (file: string) =>
      faultsOf(tree, file).flatMap(({ id, fn }) =>
        fn === "<module>" || fn === "moved" ? [] : [id.slice(file.length)],
      );
    expect(ids("src/a.ts").length).toBeGreaterThan(3);
    expect(ids("src/b.ts")).toEqual(ids("src/a.ts"));
  });

  it("binds a catch to the one test that failed and to what stands outside every test", () => {
    const tree = repository("versions", { "package.json": "{}" });
    const write = (text: string) => lay(tree, { "test/a.test.ts": text, "src/limits.ts": LIMITS });
    write(suite(EDGE, SIZE));
    const key = versionsOf(tree).namedIn("test/a.test.ts", "group > measures");
    expect(key).toBe("test/a.test.ts > measures");
    const [whole, one] = ["test/a.test.ts", key].map((test) => versionsOf(tree).of(test, "src/limits.ts"));
    for (const [text, keeps] of [
      [suite(EDGE, SIZE, LABEL), true],
      [suite(LABEL, SIZE), true],
      [suite(EDGE, SIZE.replace("ab", "abc")), false],
      [`const other = 1;\n${suite(EDGE, SIZE)}`, false],
    ] as const) {
      write(text);
      expect(versionsOf(tree).of(key, "src/limits.ts") === one).toBe(keeps);
      expect(versionsOf(tree).of("test/a.test.ts", "src/limits.ts")).not.toBe(whole);
    }
  });

  it("tells a test from the same text under a describe that skips it", () => {
    const tree = repository("groups", { "src/limits.ts": LIMITS });
    const versionOf = (first: string, second: string) => {
      const group = (head: string, own: string) => `${head}, () => { ${own} });`;
      lay(tree, {
        "test/a.test.ts": suite(group('describe("on"', first), group('describe.skip("off"', second)),
      });
      return versionsOf(tree).of("test/a.test.ts > measures", "");
    };
    expect(versionOf(SIZE, "")).not.toBe(versionOf("", SIZE));
  });

  it("keeps what another version of a test noticed, and reads on after a line cut short", () => {
    const folder = join(scratch, "facts");
    const book = openNotebook(folder, () => 1);
    const fault = { id: "src/a.ts:1:x", code: "c", fn: "f" };
    book.add([{ ...fault, caught: ["t > é", "v1"] }]);
    appendFileSync(join(folder, "facts.jsonl"), '{"id":"src/a.ts:1:x","co');
    const other = openNotebook(folder, () => 1);
    other.add([{ ...fault, caught: ["t > é", "v2"], passed: { u: "v1" } }]);
    book.refresh();
    for (const each of [book, other]) {
      expect([...(each.of(fault).caught.get("t > é") ?? [])]).toEqual(["v1", "v2"]);
      expect([...each.of(fault).passed.keys()]).toEqual(["u"]);
    }
  });

  it("refuses by the types only what errs without a fault in a file it reads", async () => {
    const sources = {
      "src/a.ts":
        'import { helper } from "./b.ts";\nexport function under(limit: number, x: number | null) {\n  return helper(x) < limit;\n}\n',
      "src/b.ts":
        "export function helper(x: number | null) {\n  if (x === null) throw new Error();\n  const n: number = x;\n  return x;\n}\n",
    };
    const copies = ["one", "two"].map((name) => join(scratch, "types", name));
    for (const copy of copies)
      lay(copy, {
        ...sources,
        "tsconfig.json":
          '{"compilerOptions":{"strict":true,"noEmit":true,"allowImportingTsExtensions":true},"include":["src"]}',
      });
    const faults = Object.keys(sources).flatMap((file) => faultsOf(copies[0] ?? "", file));
    const refused = await refusedByTypes(copies, faults, () => false);
    const alone: string[] = [];
    for (const fault of faults) alone.push(...(await refusedByTypes(copies, [fault], () => false)));
    expect(alone.length).toBeGreaterThan(1);
    expect([...refused].toSorted()).toEqual(alone.toSorted());
    expect((await refusedByTypes(copies, faults, () => true)).size).toBe(0);
  });

  it("finds one current fault for every answer in this repository", () => {
    expect(() => answeredIn(join(import.meta.dir, ".."))).not.toThrow();
  });
});
