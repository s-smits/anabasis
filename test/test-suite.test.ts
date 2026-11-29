/**
 * The suite's wrapper: a failed test is the verdict at any load, with `ANA_TEST_BAIL` as the
 * pre-push hook and `bun run land` run it, and without as CI does. `ANA_TEST_HOST_LOAD` pins the
 * host's load.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { dirname, join } from "../src/meta/path.ts";
import { capturedExecPath, runtimeProcess } from "../src/meta/process.ts";
import { SUITE_SCRATCH_ROOT } from "../src/sandbox/policy.ts";

import { afterAll, describe, expect, it } from "bun:test";

import { spawnTextSync } from "./helpers/bun-spawn-sync.ts";

const suite = join(import.meta.dir, "..", "tools", "runtime", "test-suite.ts");
const fixture = mkdtempSync(join(tmpdir(), "ana-suite-bail-"));
afterAll(() => rmSync(fixture, { recursive: true, force: true }));

/** Runs a file that passes on any later run, then a file after it, at the given load; `first` is
 *  its one test's body, which fails the first time. */
function suiteAt(load: string, bail: boolean, first = "expect(seen).toBe(true);") {
  const work = mkdtempSync(join(fixture, "run-"));
  const marker = join(work, "marker");
  const after = join(work, "after");
  writeFileSync(
    join(work, "a-flaky.test.ts"),
    `import { expect, it } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
it("fails its first run only", async () => {
  const seen = existsSync(${JSON.stringify(marker)});
  writeFileSync(${JSON.stringify(marker)}, "");
  if (!seen) { ${first} }
}, 200);
`,
  );
  writeFileSync(
    join(work, "b-after.test.ts"),
    `import { it } from "bun:test";
import { appendFileSync } from "node:fs";
it("runs after the flaky file", () => appendFileSync(${JSON.stringify(after)}, "ran\\n"));
`,
  );
  const result = spawnTextSync(
    capturedExecPath,
    [suite, "--cwd", work, "./a-flaky.test.ts", "./b-after.test.ts"],
    {
      env: {
        ...Bun.env,
        // A proof sets it for this test too, so a run that does not bail clears it.
        ANA_TEST_BAIL: bail ? "1" : "",
        ANA_TEST_WORKERS: "1",
        ANA_TEST_HOST_LOAD: load,
      },
      timeout: 120_000,
    },
  );
  return {
    status: result.status,
    ran: existsSync(after) ? readFileSync(after, "utf8").split("\n").length - 1 : 0,
  };
}

it("ends the processes a test left: one in the suite's group, one in a group of its own naming the root", () => {
  const work = mkdtempSync(join(fixture, "left-"));
  const pidFile = join(work, "pid");
  // A sleeper started as checker-commands.test.ts starts rehearse, and one with the root on its
  // command line, detached with its own stdio as the UI's browser tests start serve.ts.
  writeFileSync(
    join(work, "leaves.test.ts"),
    `import { it } from "bun:test";
import { writeFileSync } from "node:fs";
import { tmpdir } from "${join(import.meta.dir, "..", "src", "meta", "os.ts")}";
it("starts two sleepers and never stops them", () => {
  const sleeper = [process.execPath, "-e", "await Bun.sleep(300000)"];
  const quiet = { stdio: ["ignore", "ignore", "ignore"] } as const;
  const left = [Bun.spawn(sleeper, quiet), Bun.spawn([...sleeper, tmpdir()], { ...quiet, detached: true })];
  for (const child of left) child.unref();
  writeFileSync(${JSON.stringify(pidFile)}, left.map((child) => child.pid).join(" "));
});
`,
  );
  const result = spawnTextSync(capturedExecPath, [suite, "--cwd", work, "./leaves.test.ts"], {
    env: { ...Bun.env, ANA_TEST_WORKERS: "1" },
    timeout: 120_000,
  });
  const pids = readFileSync(pidFile, "utf8").split(" ").map(Number);
  const alive = (pid: number) => {
    try {
      runtimeProcess.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  // A killed process answers until its new parent reaps it, which takes a moment on a loaded Linux
  // runner; a missed sleeper sleeps for minutes, so the wait still fails on it.
  const until = Date.now() + 5000;
  while (pids.some(alive) && Date.now() < until) Bun.sleepSync(20);
  const left = pids.filter(alive);
  for (const pid of left) runtimeProcess.kill(pid, "SIGKILL");
  expect({ status: result.status, left }).toEqual({ status: 0, left: [] });
});

it("claims its root under the suites' parent while it runs, and removes the root and the claim at its end", () => {
  const work = mkdtempSync(join(fixture, "claim-"));
  const seen = join(work, "seen");
  const src = join(import.meta.dir, "..", "src");
  writeFileSync(
    join(work, "claims.test.ts"),
    `import { it } from "bun:test";
import { writeFileSync } from "node:fs";
import { tmpdir } from ${JSON.stringify(join(src, "meta", "os.ts"))};
import { claimed } from ${JSON.stringify(join(src, "sandbox", "sandbox-root.ts"))};
it("reads its root and whether a live process claims it", () => {
  writeFileSync(${JSON.stringify(seen)}, tmpdir() + "\\n" + String(claimed(tmpdir())));
});
`,
  );
  const result = spawnTextSync(capturedExecPath, [suite, "--cwd", work, "./claims.test.ts"], {
    env: { ...Bun.env, ANA_TEST_WORKERS: "1" },
    timeout: 120_000,
  });
  expect(result.status).toBe(0);
  const [root = "", held] = readFileSync(seen, "utf8").split("\n");
  expect(dirname(root)).toBe(SUITE_SCRATCH_ROOT);
  expect(held).toBe("true");
  expect([existsSync(root), existsSync(`${root}.owner`)]).toEqual([false, false]);
});

describe("a failed test", () => {
  it.each(["0", "999"])("stops a bailing run at a load of %s, and the files after it never run", (load) => {
    expect(suiteAt(load, true)).toEqual({ status: 1, ran: 0 });
  });

  it("stands on a crowded host where a run goes on to the files after it", () => {
    expect(suiteAt("999", false)).toEqual({ status: 1, ran: 1 });
  });

  it("stands on a crowded host where its clock ended it", () => {
    expect(suiteAt("999", true, "await Bun.sleep(5000);")).toEqual({ status: 1, ran: 0 });
  });
});
