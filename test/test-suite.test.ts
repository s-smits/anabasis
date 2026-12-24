import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { capturedExecPath } from "../src/meta/process.ts";
import { dirname, join } from "../src/meta/path.ts";
import { claimed, SUITE_SCRATCH_ROOT } from "../src/sandbox/policy.ts";
import { afterAll, describe, expect, it } from "bun:test";
import { leftAlive, waitFor } from "./helpers/processes.ts";

const SUITE = join(import.meta.dir, "..", "tools", "runtime", "test-suite.ts");
const fixture = mkdtempSync(join(tmpdir(), "ana-suite-"));
afterAll(() => rmSync(fixture, { recursive: true, force: true }));

const PRELUDE = `import { expect, it } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
const note = (...words) => appendFileSync(process.env.SUITE_NOTES, words.join(" ") + "\\n");
const runs = (file) => readFileSync(process.env.SUITE_NOTES, "utf8").split("\\n").filter((line) => line === "ran " + file).length;
const root = process.env.ANA_TEST_TMPDIR;
const leave = (detached, ...args) => {
  const sleeper = [process.execPath, "-e", "await Bun.sleep(300000)", ...args];
  const child = Bun.spawn(sleeper, { detached, stdio: ["ignore", "ignore", "ignore"] });
  child.unref();
  note("pid", child.pid);
};
`;
const GO = `while (!readFileSync(process.env.SUITE_NOTES, "utf8").includes("go\\n")) await Bun.sleep(20);`;
const HANG = "await Bun.sleep(50000);";
const FAIL = "expect(1).toBe(2);";
const thenOnce = (file: string, then: string) =>
  `}); it("rest", async () => { note("ran ${file}-rest"); if (runs("${file}-rest") === 1) ${then}`;
const thenSilentOnce = (file: string) => thenOnce(file, HANG);
const LEAVE = `note("pid", process.pid); note("root", root); leave(false); leave(true); leave(true, root);`;

async function suiteRun(
  bodies: Readonly<Record<string, string>>,
  env: Readonly<Record<string, string>> = {},
  signal: "SIGTERM" | "SIGKILL" | null = null,
) {
  const work = mkdtempSync(join(fixture, "run-"));
  const notes = join(work, "notes");
  writeFileSync(notes, "");
  for (const [file, body] of Object.entries(bodies))
    writeFileSync(
      join(work, `${file}.test.ts`),
      `${PRELUDE}it("${file}", async () => { note("ran ${file}"); ${body} });\n`,
    );
  const noted = (kind: string) =>
    readFileSync(notes, "utf8")
      .split("\n")
      .flatMap((line) => (line.startsWith(`${kind} `) ? [line.slice(kind.length + 1)] : []));
  const [only = "", ...more] = Object.keys(bodies);
  const files = more.length === 0 ? `./${only}.test.ts` : "./";
  const run = Bun.spawn([capturedExecPath, SUITE, "--cwd", work, files], {
    env: { ...Bun.env, ANA_TEST_WORKERS: "1", SUITE_NOTES: notes, ...env },
    stdio: ["ignore", "ignore", "ignore"],
  });
  await waitFor(() => noted("ready").length > 0 || run.exitCode !== null, 50);
  const [root = ""] = noted("root");
  const held = claimed(root);
  if (signal === null) appendFileSync(notes, "go\n");
  else run.kill(signal);
  await run.exited;
  return {
    code: run.exitCode,
    ran: noted("ran").toSorted().join(" "),
    left: await leftAlive(noted("pid").map(Number)),
    held,
    root,
  };
}

describe.concurrent("the test runner", () => {
  it.each([
    ["stops at a failure when it bails", { a: FAIL, b: "" }, { ANA_TEST_BAIL: "1" }, 1, "a"],
    ["goes on past a failure and still fails", { a: FAIL, b: "" }, {}, 1, "a b"],
    [
      "runs a silent file again, and the files after it",
      { a: `if (runs("a") === 1) ${HANG}`, b: "" },
      { ANA_TEST_IDLE_SECONDS: "3" },
      0,
      "a a b",
    ],
    [
      "runs every file again that fell silent after a passed test, and no other",
      { a: "", b: thenSilentOnce("b"), c: thenSilentOnce("c") },
      { ANA_TEST_IDLE_SECONDS: "3", ANA_TEST_WORKERS: "2" },
      0,
      "a b b b-rest b-rest c c c-rest c-rest",
    ],
    [
      "runs nothing again after an error outside any test",
      { a: `}); Promise.reject(new Error("stray")); it("rest", () => {`, b: `if (runs("b") === 1) ${HANG}` },
      { ANA_TEST_IDLE_SECONDS: "3", ANA_TEST_WORKERS: "2" },
      1,
      "a b",
    ],
    [
      "runs a file again that stopped after a passed test and hears no signal to list it",
      { a: thenOnce("a", "for (;;);") },
      { ANA_TEST_IDLE_SECONDS: "3" },
      0,
      "a a a-rest a-rest",
    ],
    [
      "takes a file named by a test for no part of the list of unfinished files",
      { a: `console.error("  a.test.ts");`, b: `if (runs("b") === 1) ${HANG}` },
      { ANA_TEST_IDLE_SECONDS: "3", ANA_TEST_WORKERS: "2" },
      0,
      "a b b",
    ],
    ["refuses an idle limit that is no number", { a: "" }, { ANA_TEST_IDLE_SECONDS: "" }, 1, ""],
    ["fails a file that is silent twice", { a: HANG }, { ANA_TEST_IDLE_SECONDS: "3" }, 1, "a a"],
    [
      "passes its own clean-up flag to nothing a test starts",
      {
        a: `const child = [process.execPath, "-e", "console.log(process.env.BUN_FEATURE_FLAG_NO_ORPHANS)"];
          const said = [Bun.spawnSync(child), Bun.spawnSync({ cmd: child }), Bun.spawnSync(child, { env: { ...Bun.env } })];
          expect(said.map(({ stdout }) => stdout.toString())).toEqual(Array(3).fill("undefined\\n"));`,
      },
      {},
      0,
      "a",
    ],
    [
      "keeps the repository a git command runs it for from the tests",
      { a: `expect([process.env.GIT_DIR, process.env.GIT_WORK_TREE]).toEqual([undefined, undefined]);` },
      { GIT_DIR: "/nowhere", GIT_WORK_TREE: "/nowhere" },
      0,
      "a",
    ],
    [
      "runs nothing again once a file has failed",
      { a: FAIL, b: HANG },
      { ANA_TEST_IDLE_SECONDS: "3" },
      1,
      "a b",
    ],
  ] as const)("%s", async (_, bodies, env, code, ran) => {
    expect(await suiteRun(bodies, { ANA_TEST_BAIL: "", ...env })).toMatchObject({ code, ran });
  });

  it.each([
    ["it ends by itself", GO, null, 0],
    ["SIGTERM ends it", HANG, "SIGTERM", 130],
    ["SIGKILL ends it", HANG, "SIGKILL", null],
    ["the idle limit ends one that hears no signal", "for (;;);", null, 1],
  ] as const)("leaves no process and no claim behind when %s", async (_, then, signal, code) => {
    const ended = await suiteRun(
      { a: `${LEAVE} note("ready", 1); ${then}` },
      { ANA_TEST_IDLE_SECONDS: "3" },
      signal,
    );
    expect(ended).toMatchObject({ code, left: [], held: true });
    expect(dirname(ended.root)).toBe(SUITE_SCRATCH_ROOT);
    expect(claimed(ended.root)).toBe(false);
    const kept = [ended.root, `${ended.root}.owner`].filter(existsSync);
    for (const path of kept) rmSync(path, { recursive: true, force: true });
    if (signal !== "SIGKILL") expect(kept).toEqual([]);
  });
});
