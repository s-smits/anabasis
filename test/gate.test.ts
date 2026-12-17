import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { parseJsonAs } from "../src/meta/json-runtime.ts";
import { asRecord, isString, type JsonObject } from "../src/meta/json-shape.ts";
import { hostname, tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { capturedExecPath, runtimeProcess } from "../src/meta/process.ts";
import { runCaptured } from "../src/meta/subprocess.ts";
import { holdAlone, sayingPulls } from "../tools/runtime/landing.ts";
import { checkReleaseProofs, inspectRunIntegrity } from "../tools/runtime/release-proof.ts";
import { testsNear } from "../tools/runtime/gate.ts";
import { compared, fixedIn, judgingLeft, NO_LABELS, UNSETTLED } from "../src/campaign/comparison.ts";
import { settleReading } from "../src/campaign/settle.ts";
import { checkerDigest } from "../src/kernel/acceptance.ts";
import { type Condition, conditionId, settingId } from "../src/kernel/condition.ts";
import type { EventKind, LogEvent } from "../src/kernel/log.ts";
import { ranUnder, solvesIn } from "../src/kernel/solves.ts";
import { SEED_FILE } from "../tools/runs/registry.ts";
import { roundSolves } from "./helpers/logged-round.ts";

import { afterAll, describe, expect, it } from "bun:test";

import { execTextSync } from "./helpers/bun-spawn-sync.ts";
import { fakeBun, gatesRun, wherePassesRan } from "./helpers/fake-bun.ts";

const fixture = mkdtempSync(join(tmpdir(), "ana-gate-"));
const templateWork = join(fixture, "template-work");
const bin = join(fixture, "bin");
mkdirSync(bin);
const fake = fakeBun(bin, join(fixture, "unused.log"));

const initGit = (...args: string[]): string => execTextSync("git", args, { cwd: templateWork }).trim();
function initCommit(file: string, text: string, message: string): string {
  writeFileSync(join(templateWork, file), text);
  initGit("add", file);
  initGit("commit", "-qm", message);
  return initGit("rev-parse", "HEAD");
}
const short = (sha: string): string => sha.slice(0, 9);

function driverOf(gate: string): string {
  const path = join(fixture, `prove-${String(gate.length)}-${short(Bun.hash(gate).toString(16))}.ts`);
  writeFileSync(
    path,
    `import { proveCommits } from ${JSON.stringify(gate)};
const proofs = Bun.argv.slice(2).map((pair) => {
  const [commit = "", pass = ""] = pair.split(":");
  return { commit, pass: pass === "-" ? null : pass };
});
const failed = await proveCommits(process.cwd(), proofs, {
  who: "land",
  // "alpha:1,beta:2" names made-up hosts and their slots, as land reads them from the host list.
  places: process.env.DRIVER_PLACES
    ? process.env.DRIVER_PLACES.split(",").map((place) => {
        const [remote = "", slots = ""] = place.split(":");
        return { remote, slots: Number(slots) };
      })
    : [{ slots: Number(process.env.DRIVER_JOBS ?? "1") }],
  // As land stops its proofs once a head moved under one, or on a signal: here once the fake's log
  // holds DRIVER_STOP_AT, so the stop lands at a step and not at a time a loaded host may miss.
  stop: process.env.DRIVER_STOP_AT ? stopAt(process.env.DRIVER_STOP_AT) : undefined,
  say: (line) => console.error("prove: " + line),
  // As land's mark throws Moved once a head moved under the proof.
  mark: (commit, state) => {
    if (state === "success" && commit === process.env.DRIVER_MOVED_AT) throw new Error("moved");
  },
}).catch((error) => {
  console.error("REJECTED " + String(error));
  process.exit(3);
});
if (failed !== null) console.error("FAILS " + failed.step + " Log: " + failed.log);
process.exit(failed === null ? 0 : 1);

function stopAt(text) {
  const stop = new AbortController();
  const look = setInterval(async () => {
    const log = Bun.file(process.env.ANA_FAKE_LOG ?? "");
    if ((await log.exists()) && (await log.text()).includes(text)) stop.abort();
  }, 20);
  look.unref();
  return stop.signal;
}
`,
  );
  return path;
}
const ownDriver = driverOf(join(import.meta.dir, "..", "tools", "runtime", "gate.ts"));

mkdirSync(join(templateWork, "src"), { recursive: true });
mkdirSync(join(templateWork, "test"));
initGit("init", "-q", "-b", "main");
initGit("config", "user.email", "fixture@localhost");
initGit("config", "user.name", "fixture");
writeFileSync(join(templateWork, "src", "b.ts"), "export const b = 1;\n");
writeFileSync(
  join(templateWork, "test", "owner.test.ts"),
  'import { owner } from "../src/owner.ts";\nexport { owner };\n',
);
initGit("add", "-A");
const base = initCommit("src/owner.ts", "export const owner = 1;\n", "base");
initCommit("README.md", "two\n", "docs");
const source = initCommit("src/owner.ts", "export const owner = 2;\n", "source");
const second = initCommit("src/b.ts", "export const b = 2;\n", "second");
initGit("update-ref", "refs/remotes/origin/main", base);

afterAll(() => rmSync(fixture, { recursive: true, force: true }));

const landing = [`${source}:static`, `${second}:whole`];
let round = 0;

function sandbox() {
  round += 1;
  const work = join(fixture, `work-${String(round)}`);
  const log = join(fixture, `gates-${String(round)}.log`);
  cpSync(templateWork, work, { recursive: true });
  const git = (...args: string[]): string => execTextSync("git", args, { cwd: work }).trim();
  const blob = (text: string): string =>
    execTextSync("git", ["hash-object", "-w", "--stdin"], { cwd: work, stdin: text }).trim();
  const withFile = (from: string, name: string): string =>
    execTextSync("git", ["mktree"], {
      cwd: work,
      stdin: `${[git("ls-tree", from), `100644 blob ${blob(name)}\t${name}`].filter((row) => row !== "").join("\n")}\n`,
    }).trim();
  const prove = async (pairs: readonly string[], env: Record<string, string> = {}, driver = ownDriver) => {
    const result = await runCaptured([capturedExecPath, driver, ...pairs], {
      cwd: work,
      env: { ...Bun.env, ANA_GATE_FRESH: "", ...fake, ANA_FAKE_LOG: log, ...env },
    });
    return { ...result, status: result.exitCode };
  };
  const forgetPasses = (): void => rmSync(join(work, ".git", "ana-gate-passed"), { force: true });
  return { work, log, git, blob, withFile, prove, forgetPasses };
}

describe.concurrent("proveCommits", () => {
  it("gives a static pass its steps and nearby tests, and a whole pass the suite", async () => {
    const { log, prove } = sandbox();
    expect((await prove(landing)).status).toBe(0);
    expect(gatesRun(log)).toEqual([`${source} test/owner.test.ts`, `${second} suite`]);
    const steps = readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line.startsWith(source));
    const ran = steps.map((line) => line.split("\t")[1] ?? "");
    expect(ran.slice(0, 3)).toEqual(["install --frozen-lockfile", "run format:check", "run secrets"]);
    expect(ran.slice(3).toSorted((one, other) => one.localeCompare(other))).toEqual([
      "run lint -- --strict",
      "run simplify -- --gate",
      "run test -- test/owner.test.ts",
      "run typecheck",
      "tools/loc/source-policy.ts",
    ]);
  });

  it("chooses no test for a script whose comments alone changed, and its importers' for one whose code did", async () => {
    const { work, log, git, blob, prove } = sandbox();
    const mktree = (rows: readonly string[]): string =>
      execTextSync("git", ["mktree"], { cwd: work, stdin: `${rows.join("\n")}\n` }).trim();
    const rewritten = (from: string, text: string): string => {
      const src = git("ls-tree", `${from}:src`)
        .split("\n")
        .map((row) => (row.endsWith("\towner.ts") ? `100644 blob ${blob(text)}\towner.ts` : row));
      const top = git("ls-tree", from)
        .split("\n")
        .map((row) => (row.endsWith("\tsrc") ? `040000 tree ${mktree(src)}\tsrc` : row));
      return git("commit-tree", mktree(top), "-p", from, "-m", "rewritten");
    };
    const comment = rewritten(source, "/** The owner, said once. */\nexport const owner = 2;\n");
    const code = rewritten(comment, "/** The owner, said once. */\nexport const owner = 3;\n");
    expect((await prove([`${comment}:static`, `${code}:static`])).status).toBe(0);
    expect(gatesRun(log)).toEqual([`${comment} -`, `${code} test/owner.test.ts`]);
  });

  it("runs the UI's whole gate over the UI, its tests within three imports over what it imports, and nothing over the rest", async () => {
    const { work, log, git, blob, withFile, prove, forgetPasses } = sandbox();
    const tree = (rows: readonly string[]): string =>
      execTextSync("git", ["mktree"], { cwd: work, stdin: `${rows.join("\n")}\n` }).trim();
    const file = (name: string, text: string): string => `100644 blob ${blob(text)}\t${name}`;
    const lines = (text: string): string[] => text.split("\n").filter((row) => row !== "");
    const into = (from: string, name: string, sub: string): string =>
      tree([
        ...lines(git("ls-tree", from)).filter((row) => !row.endsWith(`\t${name}`)),
        `040000 tree ${sub}\t${name}`,
      ]);
    const tests = tree([
      file("browser-page.test.ts", 'import "../../../src/b.ts";\n'),
      file("deep.test.ts", 'import "./h1.ts";\n'),
      file("h1.ts", 'import "./h2.ts";\n'),
      file("h2.ts", 'import "../../../src/b.ts";\n'),
      file("far.test.ts", 'import "./f1.ts";\n'),
      file("f1.ts", 'import "./f2.ts";\n'),
      file("f2.ts", 'import "./f3.ts";\n'),
      file("f3.ts", 'import "../../../src/b.ts";\n'),
    ]);
    const ui = tree([file("package.json", "{}\n"), `040000 tree ${tests}\ttest`]);
    const held = git(
      "commit-tree",
      into(second, "packages", tree([`040000 tree ${ui}\tui`])),
      "-p",
      second,
      "-m",
      "the UI",
    );
    const away = git("commit-tree", withFile(held, "c.ts"), "-p", held, "-m", "away from the UI");
    const src = tree([
      ...lines(git("ls-tree", `${away}:src`)).filter((row) => !row.endsWith("\tb.ts")),
      file("b.ts", "export const b = 3;\n"),
    ]);
    const imported = git("commit-tree", into(away, "src", src), "-p", away, "-m", "what the UI imports");
    const head = git("commit-tree", withFile(imported, "d.ts"), "-p", imported, "-m", "head");
    const config = git("commit-tree", withFile(away, "tsconfig.json"), "-p", away, "-m", "a config");
    const lock = git("commit-tree", withFile(config, "bun.lock"), "-p", config, "-m", "the lockfile");
    const ran = (sha: string): string[] =>
      readFileSync(log, "utf8")
        .split("\n")
        .filter((row) => row.startsWith(sha))
        .map((row) => row.split("\t")[1] ?? "")
        .filter((args) => args.startsWith("run ui:") || args.startsWith("run test -- packages/ui/"));
    const near = (...names: string[]): string[] => [
      "run ui:deps",
      "run ui:build",
      `run test -- ${names.map((name) => `packages/ui/test/${name}`).join(" ")}`,
    ];
    expect(
      (await prove([`${held}:static`, `${away}:static`, `${imported}:static`, `${head}:whole`])).status,
    ).toBe(0);
    expect(ran(held)).toEqual(["run ui:deps", "run ui:gate"]);
    expect(ran(away)).toEqual(["run ui:deps"]);
    expect(ran(imported)).toEqual(near("deep.test.ts"));
    expect(ran(head)).toEqual(["run ui:deps", "run ui:gate"]);
    expect((await prove([`${config}:static`, `${lock}:static`])).status).toBe(0);
    expect(ran(config)).toEqual(["run ui:deps"]);
    expect(ran(lock)).toEqual(["run ui:deps", "run ui:gate"]);
    git("update-ref", "refs/remotes/origin/main", away);
    rmSync(log, { force: true });
    forgetPasses();
    expect((await prove([`${imported}:static`, `${head}:whole`])).status).toBe(0);
    expect(ran(head)).toEqual(near("browser-page.test.ts", "deep.test.ts"));
    git("update-ref", "refs/remotes/origin/main", imported);
    rmSync(log, { force: true });
    forgetPasses();
    expect((await prove([`${head}:whole`])).status).toBe(0);
    expect(ran(head)).toEqual(["run ui:deps"]);
  });

  it("runs a tree again once code the gate runs changed, and not for a neighbour it never imports or a comment", async () => {
    const { log, prove } = sandbox();
    const checker = join(fixture, "checker");
    for (const part of ["package.json", "tools/runtime", "tools/runs/host-config.ts", "src/meta"]) {
      cpSync(join(import.meta.dir, "..", part), join(checker, part), { recursive: true });
    }
    const driver = driverOf(join(checker, "tools", "runtime", "gate.ts"));
    expect((await prove(landing, {}, driver)).status).toBe(0);
    rmSync(log, { force: true });
    expect((await prove(landing, {}, driver)).status).toBe(0);
    expect(gatesRun(log)).toEqual([]);
    appendFileSync(join(checker, "tools", "runtime", "lint.ts"), "\n// a step the target runs as its own\n");
    expect((await prove(landing, {}, driver)).status).toBe(0);
    expect(gatesRun(log)).toEqual([]);
    appendFileSync(
      join(checker, "src", "meta", "subprocess.ts"),
      "\n// the gate's import, its comment changed\n",
    );
    expect((await prove(landing, {}, driver)).status).toBe(0);
    expect(gatesRun(log)).toEqual([]);
    appendFileSync(
      join(checker, "src", "meta", "subprocess.ts"),
      '\nprocess.env.ANA_GATE_IMPORT_CHANGED ??= "1";\n',
    );
    expect((await prove(landing, {}, driver)).status).toBe(0);
    expect(gatesRun(log)).toEqual([`${source} test/owner.test.ts`, `${second} suite`]);
  });

  it("keys a pass by the Bun its commit pins, which the router runs it under, not the landing's own", async () => {
    const { work, log, git, blob, prove } = sandbox();
    const manifest = blob('{ "packageManager": "bun@0.0.1+sha" }\n');
    const tree = execTextSync("git", ["mktree"], {
      cwd: work,
      stdin: `${[...git("ls-tree", second).split("\n"), `100644 blob ${manifest}\tpackage.json`].join("\n")}\n`,
    }).trim();
    const head = git("commit-tree", tree, "-p", second, "-m", "pin a Bun");
    expect((await prove([`${second}:static`, `${head}:static`])).status).toBe(0);
    const keys = readFileSync(join(work, ".git", "ana-gate-passed"), "utf8")
      .trim()
      .split("\n");
    expect(keys.map((key) => key.split(" bun-")[1])).toEqual([Bun.version, "0.0.1"]);
    rmSync(log, { force: true });
    expect((await prove([`${head}:static`])).status).toBe(0);
    expect(gatesRun(log)).toEqual([]);
  });

  it("lets a running proof finish and keep its pass before a rejected mark removes the checkouts", async () => {
    const { prove } = sandbox();
    const result = await prove([`${second}:static`, `${source}:static`], {
      DRIVER_JOBS: "2",
      DRIVER_MOVED_AT: second,
      ANA_FAKE_TOGETHER: "2",
      ANA_FAKE_SUITE: "(pass) one",
    });
    expect(result.status).toBe(3);
    expect((await prove([`${source}:static`])).stderr).toContain("passed earlier on these exact bytes");
  });

  it("spreads static passes over the places by their room, and gives the whole pass the first once nothing runs", async () => {
    const { log, prove, forgetPasses } = sandbox();
    const spread = await prove([`${second}:static`, `${source}:static`], {
      DRIVER_PLACES: "alpha:1,beta:2",
      ANA_FAKE_TOGETHER: "2",
    });
    expect(spread.status).toBe(0);
    expect(wherePassesRan(log).toSorted()).toEqual([`${second} beta`, `${source} alpha`].toSorted());
    forgetPasses();
    rmSync(log, { force: true });
    expect((await prove(landing, { DRIVER_PLACES: "alpha:1,beta:2" })).status).toBe(0);
    expect(wherePassesRan(log).toSorted()).toEqual([`${source} beta`, `${second} alpha`].toSorted());
  });

  it("proves a pass again elsewhere where its place gave no verdict, and sends that place no more", async () => {
    const { log, prove } = sandbox();
    const pairs = [`${source}:static`, `${second}:static`];
    const result = await prove(pairs, { DRIVER_PLACES: "alpha:2,beta:1", ANA_FAKE_DOWN: "alpha" });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("alpha gave no verdict, so takes no more; proving it elsewhere");
    const ran = wherePassesRan(log);
    expect(ran.slice(0, 2).toSorted()).toEqual([`${source} alpha`, `${second} alpha`].toSorted());
    expect(ran.slice(2).toSorted()).toEqual([`${source} beta`, `${second} beta`].toSorted());
    rmSync(log, { force: true });
    expect((await prove(pairs)).status).toBe(0);
    expect(gatesRun(log)).toEqual([]);
  });

  for (const code of ["255", "75"]) {
    it(`gives no verdict as before where its one place exited ${code} twice`, async () => {
      const { log, prove } = sandbox();
      const result = await prove([`${source}:static`], {
        DRIVER_PLACES: "alpha:2",
        ANA_FAKE_DOWN: "alpha",
        ANA_FAKE_DROP_CODE: code,
      });
      expect(result.status).toBe(1);
      expect(result.stderr).not.toContain("takes no more");
      expect(result.stderr.trimEnd().split("\n").at(-1)).toStartWith("FAILS secrets Log: ");
      expect(wherePassesRan(log)).toEqual([`${source} alpha`]);
    });
  }

  it("stops at the commit that fails and names the failing step and its log", async () => {
    const { log, prove } = sandbox();
    const result = await prove(landing, { ANA_FAKE_FAIL: `${source} lint` });
    expect(result.status).toBe(1);
    expect(gatesRun(log)).toEqual([`${source} test/owner.test.ts`]);
    const last = result.stderr.trimEnd().split("\n").at(-1) ?? "";
    expect(last).toStartWith("FAILS lint Log: ");
    expect(readFileSync(last.slice(last.indexOf("Log: ") + 5), "utf8")).toContain(
      "gate: step lint failed (exit 1)",
    );
    expect((await prove(landing)).stderr).not.toContain("passed earlier");
  });

  it("prints each failed test's assertion once, however far above the log's end it stands", async () => {
    const { prove } = sandbox();
    const after = Array.from({ length: 40 }, (_, line) => `later output ${String(line)}`).join("\n");
    const result = await prove([`${source}:whole`], {
      ANA_FAKE_FAIL: `${source} test`,
      ANA_FAKE_SUITE: `(pass) one\nerror: expect(received).toBe(expected)\nReceived: 31.5\n(fail) two [5.00ms]\n1 tests failed:\n(fail) two [5.00ms]\n${after}`,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("error: expect(received).toBe(expected)\nReceived: 31.5\n(fail) two");
    expect(result.stderr.match(/\(fail\) two/gu)).toHaveLength(1);
    expect(result.stderr).not.toContain("(pass) one");
    expect(result.stderr).toContain("later output 39");
  });

  it("ends a pass under way when stopped, records nothing of it and starts no other", async () => {
    const { log, prove } = sandbox();
    const result = await prove(landing, {
      ANA_FAKE_SUITE: "(pass) one",
      DRIVER_STOP_AT: `workers\t${source}`,
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain(`${short(source)}: stopped.`);
    expect(gatesRun(log).map((gate) => gate.split(" ")[0])).toEqual([source]);
    expect((await prove(landing)).status).toBe(0);
    const proved = gatesRun(log).map((gate) => gate.split(" ")[0]);
    expect(proved, "the stopped pass is proved again").toEqual([source, source, second]);
  });

  const red = "\u001B[0m\u001B[31m";
  const pulses = [
    [
      "an idle-wall rerun",
      `${red}idle-wall: retrying 1 interrupted and 0 unfinished file(s) one at a time in one fresh process: test/two.test.ts`,
      true,
    ],
    ["an idle-wall error", `${red}idle-wall: error: the suite was ended by the idle wall`, false],
  ] as const;
  it.each(pulses)(
    "reports counts and rerun state after %s",
    async (_name, wall, rerunning) => {
      const { prove } = sandbox();
      const result = await prove([`${source}:whole`], {
        ANA_FAKE_SUITE: `(pass) one\n(fail) two [5.00ms]\n1 tests failed:\n(fail) two [5.00ms]\n${wall}\n(pass) two`,
        ANA_GATE_PULSE_SECONDS: "1",
      });
      expect(result.status).toBe(0);
      const named = /Log: (\/\S+\.log)/u.exec(result.stderr)?.[1] ?? "";
      expect(readFileSync(named, "utf8")).toContain("(pass) two");
      expect(result.stderr).toContain(
        `prove: ${short(source)} still running after 0 min: 2 tests passed, 1 failed`,
      );
      expect(result.stderr.includes("are running again one at a time")).toBe(rerunning);
    },
    20_000,
  );
});

describe.concurrent("one landing of a clone at a time", () => {
  const recordOf = (pid: number): string =>
    `${String(pid)} ${hostname()} ${execTextSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
      env: { ...runtimeProcess.env, TZ: "UTC", LC_ALL: "C" },
    }).trim()}`;

  it("waits while a live process holds the clone, and takes the lock over once its holder is gone", async () => {
    const clone = mkdtempSync(join(fixture, "alone-"));
    execTextSync("git", ["init", "-q"], { cwd: clone });
    const lock = join(clone, ".git", "ana-land.lock");
    const mine = String(runtimeProcess.pid);
    symlinkSync(recordOf(runtimeProcess.pid), lock);
    const said: string[] = [];
    const held = holdAlone(
      clone,
      (line) => {
        said.push(line);
      },
      20,
    );
    const early = await Promise.race([held.then(() => "held"), Bun.sleep(200).then(() => "waiting")]);
    expect(early).toBe("waiting");
    expect(said).toEqual([`another land (pid ${mine}) is running in this clone; waiting for it to end`]);
    rmSync(lock);
    symlinkSync("4194399", lock);
    const release = await held;
    expect(readlinkSync(lock)).toBe(recordOf(runtimeProcess.pid));
    release();
    const again = await holdAlone(clone, () => undefined, 20);
    expect(readlinkSync(lock)).toBe(recordOf(runtimeProcess.pid));
    again();
  });

  it("ends a live holder whose note it covers, and waits out one it does not", async () => {
    const held = (): { clone: string; lock: string; holder: Bun.Subprocess } => {
      const clone = mkdtempSync(join(fixture, "alone-"));
      execTextSync("git", ["init", "-q"], { cwd: clone });
      const lock = join(clone, ".git", "ana-land.lock");
      const holder = Bun.spawn(["sleep", "30"]);
      symlinkSync(`${recordOf(holder.pid)} #5 sanitizing`, lock);
      return { clone, lock, holder };
    };
    const over = (note: string): boolean => note === "#5 sanitizing";
    const apart = held();
    const waiting = holdAlone(apart.clone, () => undefined, 20, {
      note: "#4 sanitizing",
      over: () => false,
    });
    const early = await Promise.race([waiting.then(() => "held"), Bun.sleep(200).then(() => "waiting")]);
    expect(early, "a holder outside its claim is waited for").toBe("waiting");
    expect(apart.holder.killed).toBe(false);
    apart.holder.kill();
    (await waiting)();

    const { clone, lock, holder } = held();
    const said: string[] = [];
    const release = await holdAlone(
      clone,
      (line) => {
        said.push(line);
      },
      20,
      {
        note: "#6 sanitizing",
        over,
      },
    );
    await holder.exited;
    expect(holder.signalCode).toBe("SIGTERM");
    expect(said.join("\n")).toContain(`pid ${String(holder.pid)}, #5 sanitizing`);
    expect(readlinkSync(lock)).toBe(`${recordOf(runtimeProcess.pid)} #6 sanitizing`);
    release();
  });

  it("lets one of many landings take a dead holder's lock, and the others wait for it", async () => {
    const clone = mkdtempSync(join(fixture, "alone-"));
    execTextSync("git", ["init", "-q"], { cwd: clone });
    symlinkSync("4194399", join(clone, ".git", "ana-land.lock"));
    const taker = join(clone, "taker.ts");
    const landingPath = JSON.stringify(join(import.meta.dir, "..", "tools", "runtime", "landing.ts"));
    writeFileSync(
      taker,
      [
        `import { holdAlone } from ${landingPath};`,
        `await Bun.sleep(Math.max(0, ${String(Date.now() + 1000)} - Date.now()));`,
        `await holdAlone(${JSON.stringify(clone)}, () => console.log("waiting"), 20);`,
        `console.log("held");`,
        "await Bun.sleep(30000);",
      ].join("\n"),
    );
    const takers = Array.from({ length: 8 }, () => Bun.spawn([capturedExecPath, taker], { stdout: "pipe" }));
    const firstLine = async (one: (typeof takers)[number]): Promise<string> => {
      const reader = one.stdout.getReader();
      let text = "";
      while (!text.includes("\n")) {
        const { done, value } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
      }
      return text.split("\n")[0] ?? "";
    };
    const said = await Promise.all(takers.map(firstLine));
    for (const one of takers) one.kill();
    expect(said.filter((one) => one === "held")).toHaveLength(1);
    expect(said.filter((one) => one === "waiting")).toHaveLength(7);
  }, 30_000);

  it("reads a holder whose live pid started at another time as gone, and ends nothing", async () => {
    const clone = mkdtempSync(join(fixture, "alone-"));
    execTextSync("git", ["init", "-q"], { cwd: clone });
    const lock = join(clone, ".git", "ana-land.lock");
    const stranger = Bun.spawn(["sleep", "30"]);
    symlinkSync(`${String(stranger.pid)} ${hostname()} Thu Jan  1 00:00:00 1970 #5 sanitizing`, lock);
    const held = holdAlone(clone, () => undefined, 20, { note: "#6 sanitizing", over: () => true });
    const early = await Promise.race([held.then(() => "held"), Bun.sleep(500).then(() => "waiting")]);
    expect(early).toBe("held");
    expect(stranger.killed || stranger.signalCode !== null).toBe(false);
    stranger.kill();
    (await held)();
  });

  it("names each commit's pull request on the lines that name the commit", () => {
    const said: string[] = [];
    const proofs = ["a", "b", "c", "d"].map((letter) => ({ commit: letter.repeat(40), pass: null }));
    const pulls = [1, 2, 3].map((number) => ({ number, headRefOid: (number === 3 ? "d" : "b").repeat(40) }));
    const say = sayingPulls(proofs, pulls, (line) => {
      said.push(line);
    });
    say(`1 of 4, ${"a".repeat(9)}: documentation only.`);
    say(`${"c".repeat(9)} still running after 1 min`);
    say(`4 of 4, ${"d".repeat(9)}: passed.`);
    say("#1, #2, #3 onto main: 4 commits.");
    expect(said).toEqual([
      `1 of 4, pr1 ${"a".repeat(9)}: documentation only.`,
      `pr3 ${"c".repeat(9)} still running after 1 min`,
      `4 of 4, pr3 ${"d".repeat(9)}: passed.`,
      "#1, #2, #3 onto main: 4 commits.",
    ]);
  });
});

describe("the tests a change is near", () => {
  it("names a test one import from the change, and not one two imports away", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "gate-near-")));
    try {
      mkdirSync(join(root, "test"));
      mkdirSync(join(root, "src"));
      writeFileSync(join(root, "test", "a.test.ts"), 'export { b } from "../src/b";\n');
      writeFileSync(join(root, "src", "b.ts"), 'export { c as b } from "./c";\n');
      writeFileSync(join(root, "src", "c.ts"), "export const c = 1;\n");
      expect((await runCaptured(["git", "init", "-q"], { cwd: root })).exitCode).toBe(0);
      expect(testsNear(root, new Set(["src/b.ts"]))).toEqual(["test/a.test.ts"]);
      expect(testsNear(root, new Set(["src/c.ts"]))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

interface ProofRunOpts {
  readonly family: "claude" | "openai-codex" | "antigravity" | "openrouter" | "faux";
  readonly modelOverride?: string;
  readonly openingDrift?: boolean;
  readonly execSolveMissing?: boolean;
  readonly execSeatModel?: string;
  readonly execSeatEffort?: string;
  readonly execRefereeEffort?: string;
  readonly execFindingEffort?: string;
  readonly execJudgeModel?: string;
  readonly execJudgeMissing?: boolean;
  readonly execSolveModel?: string;
  readonly execSolveEffort?: string;
  readonly malformedObjectiveItems?: boolean;
  readonly commit?: string;
  readonly dirty?: boolean;
  readonly seeded?: boolean;
  readonly mixedReviewer?: boolean;
  readonly confirmed?: number;
  readonly project?: string;
  readonly domain?: string;
  readonly aaFalse?: boolean;
  readonly noPoweredAA?: boolean;
  readonly selectionOnly?: boolean;
  readonly unfrozen?: boolean;
  readonly missingFrozenTools?: boolean;
  readonly missingCheckerRead?: boolean;
  readonly mismatchedCheckerRead?: boolean;
  readonly mismatchedCheckerTools?: boolean;
  readonly mismatchedConditionTools?: boolean;
  readonly mismatchedDraftAudit?: boolean;
  readonly zeroDraftAudit?: boolean;
  readonly unknownInstrument?: boolean;
  readonly misclassifiedCheck?: boolean;
  readonly misclassifiedJudge?: boolean;
  readonly extraCheckerRow?: boolean;
  readonly readBeforeDraft?: boolean;
  readonly postFreezeRecheck?: "same" | "bad" | "empty-rows" | "altered-row";
  readonly postFreezeAdmitHide?: boolean;
  readonly impossibleStep?: boolean;
  readonly duplicateVersions?: boolean;
  readonly relaxedLevel?: boolean;
  readonly unadjudicated?: boolean;
  readonly fabricatedAA?: boolean;
  readonly spoofedAaUnbilled?: boolean;
  readonly hiddenAaNull?: boolean;
  readonly hiddenAaOmitted?: boolean;
  readonly stepNullScored?: boolean;
  readonly lateStart?: boolean;
  readonly dupStart?: boolean;
  readonly bogusSettled?: boolean;
  readonly fakeCappedOnComplete?: boolean;
  readonly screenedStepClaim?: boolean;
  readonly ladderHideAA?: boolean;
  readonly supersededLadder?: boolean;
  readonly defectStopTail?: "below-allowance" | "settled-valid";
  readonly staleWrittenAfter?: boolean;
  readonly fakeStage1Screen?: boolean;
  readonly genuineStage1Screen?: boolean | "signed-rank";
  readonly mismatchedObjective?: boolean;
  readonly unclearForgedStop?: "capped" | "check-defects";
  readonly laterDisputeOverlap?: "no-step" | "promo";
  readonly cappedTail?: boolean;
  readonly fabricatedCappedAmple?: boolean;
  readonly fabricatedBrokenStop?: boolean;
  readonly overwrittenWithStopped?: "final" | "intermediate";
  readonly malformedDefects?: boolean;
  readonly omittedJudgeAA?: "zero" | "partial4" | "missingCandidate4" | "complete4" | "missingDecl" | "mixed";
  readonly settledStarter?: boolean;
  readonly emptyCheckerRows?: boolean;
  readonly checkerFaults?: boolean;
  readonly missingDraft?: boolean;
  readonly omittedDeclaredCheck?: boolean;
  readonly lateFreeze?: boolean;
  readonly preFreezeCalibrate?: boolean;
  readonly mismatchedConditionContract?: boolean;
  readonly repromoteA?: "override" | "supported";
  readonly frozenFaults?: boolean;
  readonly despiteOverride?: boolean;
  readonly overturnedRests?: boolean;
  readonly priorNoStepBeforeStep?: boolean;
  readonly screenedStepOnly?: boolean;
  readonly efforts?: readonly [string, string, string, string];
  readonly reverted?: boolean;
  readonly unadmittedCheck?: boolean;
  readonly unadmittedJudge?: boolean;
  readonly measuredAt?: string;
  readonly receiptAt?: string;
}

function appendDraftAndChecker(
  emit: (kind: EventKind, data: JsonObject) => void,
  opts: ProofRunOpts,
  model: string,
  revEffort: string,
): void {
  const validDigest = checkerDigest({ contract: "c-hash", checks: "k-hash", tools: "t-hash" });
  const hasPureJudge = opts.omittedJudgeAA !== undefined && opts.omittedJudgeAA !== "mixed";
  const hasMixedJudge = opts.omittedJudgeAA === "mixed";
  const hasCodeObj =
    hasMixedJudge || opts.genuineStage1Screen === "signed-rank" || opts.mismatchedObjective === true;
  const hasJudgedExam = hasPureJudge || hasMixedJudge;
  const checkerReadData = {
    contract: opts.mismatchedCheckerRead === true ? "other-c" : "c-hash",
    checks: "k-hash",
    tools: opts.mismatchedCheckerTools === true ? "other-t" : "t-hash",
    faults: opts.checkerFaults === true ? ["bad check"] : [],
    rows:
      opts.emptyCheckerRows === true
        ? []
        : [
            {
              id: "c0",
              instrument:
                opts.unknownInstrument === true
                  ? "custom:foo"
                  : opts.misclassifiedCheck === true
                    ? "pack"
                    : "author",
            },
            ...(hasCodeObj ? [{ id: "objective", instrument: "author" }] : []),
            ...(hasJudgedExam ? [{ id: "j1", instrument: "judge" }] : []),
            ...(opts.unadmittedCheck === true ? [{ id: "c1", instrument: "author" }] : []),
            ...(opts.unadmittedJudge === true
              ? [{ id: "j1", instrument: "judge" }]
              : opts.misclassifiedJudge === true
                ? [{ id: "j1", instrument: "pack" }]
                : []),
            ...(opts.extraCheckerRow === true ? [{ id: "c-extra", instrument: "author" }] : []),
          ],
    admitted: hasMixedJudge
      ? ["c0", "objective", "j1"]
      : hasCodeObj
        ? ["c0", "objective"]
        : hasPureJudge
          ? ["c0", "j1"]
          : ["c0"],
    admittedJudge: hasJudgedExam ? ["j1"] : [],
  };
  if (opts.readBeforeDraft === true) emit("checker.read", checkerReadData);
  if (opts.missingDraft !== true) {
    if (opts.zeroDraftAudit !== true) {
      emit("referee.draft", {
        session: "d-1",
        verdict: "sound",
        instrumentDigest: opts.mismatchedDraftAudit === true ? "stale-instrument-digest" : validDigest,
        model,
        effort: revEffort,
      });
    }
    emit("exam.drafted", {
      session: "d-1",
      draft: {
        checks: [
          { id: "c0" },
          ...(opts.omittedDeclaredCheck === true ? [{ id: "c-missing" }] : []),
          ...(opts.unadmittedCheck === true ? [{ id: "c1" }] : []),
        ],
        ...(opts.malformedObjectiveItems === true
          ? { objective: { quantity: "q", direction: "higher", scale: "unit", items: [null] } }
          : opts.unadmittedJudge === true || opts.misclassifiedJudge === true || hasPureJudge
            ? {
                objective: {
                  quantity: "quality",
                  direction: "higher",
                  scale: "unit",
                  items: [{ id: "j1", kind: "judge", weight: 1, criterion: "clear" }],
                },
              }
            : hasMixedJudge
              ? {
                  objective: {
                    quantity: "quality",
                    direction: "higher",
                    scale: "unit",
                    items: [
                      { id: "c-score", kind: "code", weight: 0.5 },
                      { id: "j1", kind: "judge", weight: 0.5, criterion: "clear" },
                    ],
                  },
                }
              : opts.genuineStage1Screen === "signed-rank" || opts.mismatchedObjective === true
                ? {
                    objective: {
                      quantity: "score",
                      direction: "higher",
                      scale: "unit",
                    },
                  }
                : {}),
      },
    });
  }
  if (opts.preFreezeCalibrate === true) {
    const solverEffort = opts.efforts?.[3] ?? "medium";
    const calCond: Condition = {
      contract: "pre-freeze-draft-contract",
      harness: "0".repeat(64),
      task: "ex-001",
      model,
      effort: solverEffort,
      prices: { [model]: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
      runtime: { bun: "1.0" },
      compaction: "off",
      solverTools: "s-tools",
      verifierTools: "pre-freeze-draft-tools",
      sandbox: "seatbelt",
      limits: {
        wallSeconds: 60,
        turns: 20,
        shellDefaultSeconds: 10,
        shellMaxSeconds: 30,
        concurrency: 2,
      },
      host: "darwin-arm64",
      side: "calibrate",
    };
    const calId = conditionId(calCond);
    emit("condition.recorded", {
      id: calId,
      condition: parseJsonAs<JsonObject>(JSON.stringify(calCond)),
    });
    emit("solve.started", {
      solve: "cal-s-1",
      comparison: "d-1",
      condition: calId,
      task: "ex-001",
      model,
      effort: solverEffort,
    });
  }
  if (opts.unfrozen === true || opts.lateFreeze === true) return;
  if (opts.missingCheckerRead !== true && opts.readBeforeDraft !== true) {
    emit("checker.read", checkerReadData);
  }
  emit("contract.frozen", {
    contract: "c-hash",
    checks: "k-hash",
    ...(opts.missingFrozenTools === true ? {} : { tools: "t-hash" }),
    ...(opts.frozenFaults === true ? { faults: 1 } : {}),
    admitted: checkerReadData.admitted,
  });
  if (opts.postFreezeRecheck === "same") {
    emit("checker.read", checkerReadData);
  } else if (opts.postFreezeRecheck === "bad") {
    emit("checker.read", { ...checkerReadData, faults: ["post-freeze regression"] });
  } else if (opts.postFreezeRecheck === "empty-rows") {
    emit("checker.read", { ...checkerReadData, rows: [] });
  } else if (opts.postFreezeRecheck === "altered-row") {
    emit("checker.read", {
      ...checkerReadData,
      rows: [{ id: "c0", instrument: "author", passed: 0, missing: ["other"] }],
    });
  } else if (opts.postFreezeAdmitHide === true) {
    emit("checker.read", { ...checkerReadData, admitted: ["c0", "c1"] });
  }
}

function promoReportExtraOf(opts: ProofRunOpts, promoTasks: readonly string[]): JsonObject {
  const poweredAA = { differences: [-1000, 1000, -1000, 1000, -1000, 1000] };
  const falseAA = { differences: [1000, 1000, 1000, 1000, 1000, 1000] };
  const noise: JsonObject =
    opts.fabricatedAA === true
      ? { noise: { differences: [1000, -1000, 1000, -1000, 1000, -1000] } }
      : opts.spoofedAaUnbilled === true
        ? { noise: { ...falseAA, unbilled: poweredAA.differences } }
        : opts.hiddenAaNull === true
          ? { noise: null }
          : opts.hiddenAaOmitted === true
            ? { noise: { ...falseAA, judging: "omitted" } }
            : {};
  const screenedSpec =
    opts.screenedStepOnly === true
      ? { screened: true, reading: "no-step" }
      : opts.screenedStepClaim === true
        ? { screened: true, reading: "step" }
        : {};
  return {
    ...(opts.impossibleStep === true || opts.relaxedLevel === true ? { reading: "step" } : {}),
    ...screenedSpec,
    ...(opts.relaxedLevel === true ? { level: 0.05 } : {}),
    ...(opts.duplicateVersions === true
      ? { versions: Array.from({ length: 6 }, () => promoTasks[0] ?? "p-1") }
      : opts.unadjudicated === true
        ? { versions: [...promoTasks], reading: "step" }
        : {}),
    ...(opts.stepNullScored === true ? { scored: null } : {}),
    ...(opts.bogusSettled === true ? { settled: { labels: {}, passes: { "no-such-solve": "wrong" } } } : {}),
    ...(opts.fakeCappedOnComplete === true
      ? {
          reading: "not-scored",
          capped: true,
          scored: null,
          noise: null,
          versions: [],
          short: [],
          aside: [],
        }
      : {}),
    ...noise,
  };
}

function promoPlanOf(
  opts: ProofRunOpts,
  p: number,
  promoOutcomes: (versions: readonly string[], aaFalse: boolean) => Record<string, string>,
): { readonly tasks: readonly string[]; readonly outcomes: Record<string, string> } {
  const tasks =
    opts.impossibleStep === true || opts.duplicateVersions === true
      ? [`p-${String(p)}`]
      : opts.screenedStepOnly === true
        ? Array.from({ length: 12 }, (_, i) => `p-${String(p)}-${String(i)}`)
        : opts.relaxedLevel === true
          ? Array.from({ length: 5 }, (_, i) => `p-${String(p)}-${String(i)}`)
          : Array.from({ length: 6 }, (_, i) => `p-${String(p)}-${String(i)}`);
  const outcomes =
    opts.impossibleStep === true || opts.duplicateVersions === true
      ? { [tasks[0] ?? "p-1"]: "FF PP" }
      : opts.screenedStepOnly === true
        ? Object.fromEntries(tasks.slice(0, 6).map((v) => [v, "PF FF"]))
        : opts.noPoweredAA === true
          ? Object.fromEntries(tasks.map((v) => [v, "FF PP"]))
          : promoOutcomes(
              tasks,
              opts.aaFalse === true || opts.hiddenAaNull === true || opts.hiddenAaOmitted === true,
            );
  return { tasks, outcomes };
}

describe("dual-family release proof advisory", () => {
  const HEAD = "a".repeat(40);
  const OTHER = "b".repeat(40);
  const STARTER = "1".repeat(64);
  const AT = "2026-12-09T00:00:00.000Z";

  const DEFAULT_MODELS: Readonly<Record<ProofRunOpts["family"], string>> = {
    claude: "claude/claude-opus-5-5",
    "openai-codex": "openai-codex/gpt-6.3-astra",
    antigravity: "antigravity/gemini-4-neon",
    openrouter: "openrouter/deepseek/deepseek-v4.1-flash-1017",
    faux: "faux/sim-model",
  };

  function emitOpeningAndSeats(
    emit: (kind: EventKind, data: JsonObject) => void,
    opts: ProofRunOpts,
    model: string,
    eff: readonly [string, string, string, string],
  ): void {
    const revModel = opts.mixedReviewer === true ? "claude/claude-opus-5-5" : model;
    const open = (builderEffort: string) =>
      emit("campaign.opened", {
        project: opts.project ?? opts.domain ?? "buffer",
        prompt: opts.domain ?? "buffer",
        seats: {
          builder: { model, effort: builderEffort },
          examiner: { model, effort: eff[1] },
          reviewer: { model: revModel, effort: eff[2] },
        },
        solver: { model, effort: eff[3] },
      });
    if (opts.openingDrift === true) open("low");
    open(eff[0]);
    appendDraftAndChecker(emit, opts, model, eff[2]);
    if (opts.execSeatModel !== undefined || opts.execSeatEffort !== undefined) {
      emit("build.started", {
        session: "b-1",
        model: opts.execSeatModel ?? model,
        effort: opts.execSeatEffort ?? eff[0],
      });
    }
    if (opts.execRefereeEffort !== undefined) {
      emit("referee.pair", { session: "g-1a", model, effort: opts.execRefereeEffort });
    }
    if (opts.execFindingEffort !== undefined) {
      emit("referee.finding", {
        solve: "s-1",
        reader: "r-1",
        model,
        effort: opts.execFindingEffort,
      });
    }
    emit("referee.finding", { solve: "s-shortcut", ruling: "solver-fail" });
    if (opts.execSolveModel !== undefined || opts.execSolveEffort !== undefined) {
      emit("solve.started", {
        solve: "s-drift",
        condition: "c-drift",
        model: opts.execSolveModel ?? model,
        effort: opts.execSolveEffort ?? eff[3],
      });
    }
    if (opts.execJudgeMissing === true) {
      emit("comparison.started", {
        session: "g-missing-rev",
        judge: { weights: { code: 1, judge: 1, step: 0.01 } },
      });
    }
  }

  function writeProofRun(dir: string, opts: ProofRunOpts): string {
    mkdirSync(dir, { recursive: true });
    const log = join(dir, "log.jsonl");
    const lines: string[] = [];
    const recorded: LogEvent[] = [];
    const emit = (kind: EventKind, data: JsonObject) => {
      const at =
        opts.measuredAt !== undefined &&
        (kind === "draft.started" ||
          kind === "exam.started" ||
          kind === "build.started" ||
          kind === "comparison.started" ||
          kind === "solve.started")
          ? opts.measuredAt
          : AT;
      const ev: LogEvent = { at, kind, data };
      recorded.push(ev);
      lines.push(JSON.stringify(ev));
    };
    const model = opts.modelOverride ?? DEFAULT_MODELS[opts.family];
    const eff = opts.efforts ?? (["high", "high", "medium", "medium"] as const);
    emitOpeningAndSeats(emit, opts, model, eff);
    const promoOutcomes = (versions: readonly string[], aaFalse: boolean) =>
      Object.fromEntries(versions.map((v, i) => [v, aaFalse ? (i % 2 === 0 ? "FP PP" : "PF PP") : "PF PP"]));
    const idMap = new Map<string, string>();
    let latestSetting: string | null = null;
    const pushEvent = (e: LogEvent) => {
      if (e.kind === "condition.recorded") {
        const cond = asRecord(e.data.condition);
        if (cond !== null && isString(e.data.id)) {
          const nextCond = {
            ...cond,
            contract: opts.mismatchedConditionContract === true ? "other-c" : "c-hash",
            model,
            effort: eff[3] ?? "medium",
            verifierTools: opts.mismatchedConditionTools === true ? "stale-t" : "t-hash",
            prices: { [model]: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
          };
          const typed = parseJsonAs<Condition>(nextCond);
          const nextId = conditionId(typed);
          latestSetting = settingId(typed);
          idMap.set(e.data.id, nextId);
          emit(e.kind, { ...e.data, id: nextId, condition: nextCond });
          return;
        }
      }
      if (e.kind === "solve.started" && isString(e.data.condition)) {
        emit(e.kind, {
          ...e.data,
          condition: idMap.get(e.data.condition) ?? e.data.condition,
          ...(opts.execSolveMissing === true ? {} : { model, effort: eff[3] }),
        });
        return;
      }
      if (e.kind === "solve.finished") {
        emit(e.kind, e.data);
        if (
          opts.unadjudicated !== true &&
          isString(e.data.solve) &&
          asRecord(e.data.ending)?.kind === "rejected"
        ) {
          emit("referee.finding", {
            solve: e.data.solve,
            ruling: "solver-fail",
            model,
            effort: eff[2] ?? "medium",
          });
        }
        return;
      }
      if (
        (e.kind === "comparison.started" || e.kind === "comparison.reported") &&
        latestSetting !== null &&
        isString(e.data.setting)
      ) {
        emit(e.kind, { ...e.data, setting: latestSetting });
        return;
      }
      emit(e.kind, e.data);
    };
    interface FixtureComparison {
      readonly session: string;
      readonly pair: readonly [string, string];
      readonly tasks: readonly string[];
      readonly outcomes: Readonly<Record<string, string>>;
      readonly startExtra?: JsonObject;
      readonly solves?: number;
      readonly lateStart?: boolean;
      readonly dupStart?: boolean;
    }
    const startComparison = (spec: FixtureComparison) => {
      const {
        session,
        pair: [old, fresh],
        tasks,
        outcomes,
        startExtra,
      } = spec;
      const { terms, events } = roundSolves(session, spec.pair, outcomes);
      for (const ev of events) if (ev.kind === "condition.recorded") pushEvent(ev);
      const common = {
        session,
        old,
        fresh,
        starter: STARTER,
        level: 0.02,
        setting: terms.setting,
        solves: spec.solves ?? terms.solves,
      };
      const start: LogEvent = {
        at: AT,
        kind: "comparison.started",
        data: { ...common, tasks, ...startExtra },
      };
      const rest = events.filter((ev) => ev.kind !== "condition.recorded");
      if (spec.lateStart === true) for (const ev of rest) pushEvent(ev);
      pushEvent(start);
      if (spec.dupStart === true) pushEvent(start);
      return {
        pending: spec.lateStart === true ? [] : rest,
        report: { ...terms, ...common, settled: UNSETTLED },
      };
    };
    const scoredReport = (
      report: ReturnType<typeof startComparison>["report"],
      extra?: JsonObject,
    ): LogEvent => {
      const fixed = fixedIn(recorded, report.session);
      if (fixed === null) throw new Error("missing fixture comparison terms");
      const {
        reading,
        versions,
        short: missing,
        aside,
        scored,
        noise,
      } = compared(recorded, fixed, NO_LABELS);
      return {
        at: AT,
        kind: "comparison.reported",
        data: {
          ...report,
          reading,
          versions,
          short: missing,
          aside,
          scored: { differences: scored.differences },
          noise: noise === null ? null : { differences: noise.differences, judging: noise.judging },
          ...(fixed.objective === undefined
            ? {}
            : {
                objective: {
                  direction: fixed.objective.direction,
                  ...(fixed.objective.scale === undefined ? {} : { scale: fixed.objective.scale }),
                },
              }),
          ...extra,
        },
      };
    };
    const emitComparison = (spec: FixtureComparison & { readonly reportExtra?: JsonObject }) => {
      const { pending, report } = startComparison(spec);
      for (const ev of pending) pushEvent(ev);
      if (
        opts.omittedJudgeAA !== undefined &&
        opts.omittedJudgeAA !== "missingDecl" &&
        opts.omittedJudgeAA !== "mixed"
      ) {
        const fixed = fixedIn(recorded, report.session);
        if (fixed !== null) {
          for (const { first, second: other } of judgingLeft(recorded, fixed)) {
            emit("referee.pair", {
              comparison: report.session,
              solve: first,
              old: other,
              judge: 0,
              holistic: 0,
              model,
              effort: eff[2] ?? "medium",
            });
          }
        }
      }
      pushEvent(scoredReport(report, spec.reportExtra));
      return report;
    };
    const emitTasks = (versions: readonly string[], session?: string) => {
      for (const version of versions) {
        pushEvent({
          at: AT,
          kind: "task.proposed",
          data: {
            version,
            taskId: version,
            ...(session === undefined ? {} : { session }),
            task: { taskId: version, family: "f", publicInput: {}, hidden: null },
          },
        });
        pushEvent({ at: AT, kind: "task.gate", data: { version, gate: 1, outcome: "passed" } });
      }
    };
    let prev = STARTER;
    for (let p = 1; p <= (opts.confirmed ?? 1); p += 1) {
      const next = String(p + 1).repeat(64);
      const { tasks: promoTasks, outcomes: promoOut } = promoPlanOf(opts, p, promoOutcomes);
      emitTasks(promoTasks);
      if (opts.priorNoStepBeforeStep === true || opts.laterDisputeOverlap === "no-step") {
        const noStepTasks =
          opts.laterDisputeOverlap === "no-step" ? [`ns-${String(p)}-0`, ...promoTasks.slice(1)] : promoTasks;
        if (opts.laterDisputeOverlap === "no-step") emitTasks([`ns-${String(p)}-0`]);
        emitComparison({
          session: `g-${String(p)}z`,
          pair: [prev, next],
          tasks: noStepTasks,
          outcomes: Object.fromEntries(noStepTasks.map((v) => [v, "PP PP"])),
        });
      }
      emitComparison({
        session: `g-${String(p)}a`,
        pair: [prev, next],
        tasks: promoTasks,
        outcomes: promoOut,
        ...(p === 1 ? { lateStart: opts.lateStart, dupStart: opts.dupStart } : {}),
        reportExtra: promoReportExtraOf(opts, promoTasks),
        startExtra: {
          ...(opts.genuineStage1Screen === "signed-rank"
            ? { objective: { direction: "higher", scale: "unit" } }
            : opts.mismatchedObjective === true
              ? { objective: { direction: "lower", scale: "unit" } }
              : {}),
          ...(opts.execJudgeModel === undefined
            ? opts.omittedJudgeAA !== undefined &&
              opts.omittedJudgeAA !== "missingDecl" &&
              opts.omittedJudgeAA !== "mixed"
              ? { judge: { weights: { code: 0, judge: 1, step: 0.15 }, reviewer: model } }
              : {}
            : { judge: { reviewer: opts.execJudgeModel } }),
          ...(opts.screenedStepOnly === true ? { screen: 6 } : {}),
          ...(opts.malformedDefects === true && p === 1 ? { defects: "no" } : {}),
        },
      });
      if (opts.staleWrittenAfter === true && p === 1) emitTasks(["prior-unseen-0"]);
      pushEvent({
        at: AT,
        kind: "harness.promoted",
        data: {
          harness: next,
          from: prev,
          rests: [
            ...(opts.priorNoStepBeforeStep === true ? [{ comparison: `g-${String(p)}z` }] : []),
            { comparison: `g-${String(p)}a` },
          ],
          ...(opts.despiteOverride === true ? { despite: "operator override" } : {}),
        },
      });
      const postTasks = Array.from({ length: 6 }, (_, i) => `c-${String(p)}-${String(i)}`);
      emitTasks(postTasks, `x-${String(p)}`);
      const tasks = opts.staleWrittenAfter === true && p === 1 ? ["prior-unseen-0", ...postTasks] : postTasks;
      emitComparison({
        session: `g-${String(p)}s`,
        pair: [next, STARTER],
        tasks,
        outcomes: Object.fromEntries(
          tasks.map((version) => [version, opts.selectionOnly === true ? "PP PP" : "PP FF"]),
        ),
        startExtra: {
          ...(opts.genuineStage1Screen === "signed-rank"
            ? { objective: { direction: "higher", scale: "unit" } }
            : {}),
          ...(opts.omittedJudgeAA !== undefined &&
          opts.omittedJudgeAA !== "missingDecl" &&
          opts.omittedJudgeAA !== "mixed"
            ? { judge: { weights: { code: 0, judge: 1, step: 0.15 }, reviewer: model } }
            : {}),
        },
      });
      prev = next;
    }
    const emitExtraTail = () => {
      if (
        opts.cappedTail === true ||
        opts.fabricatedCappedAmple === true ||
        opts.fabricatedBrokenStop === true ||
        opts.overwrittenWithStopped !== undefined
      ) {
        const capTasks = Array.from({ length: 6 }, (_, i) => `cap-${String(i)}`);
        emitTasks(capTasks, "x-cap");
        const { pending, report } = startComparison({
          session: "g-cap",
          pair: [prev, "9".repeat(64)],
          tasks: capTasks,
          outcomes: { [capTasks[0] ?? "cap-0"]: "PF PP" },
          startExtra: { cap: { dollars: opts.cappedTail === true ? 12 : 1000, reserve: 3 } },
        });
        let billedOnce = false;
        for (const ev of pending) {
          if (ev.kind === "solve.finished" && !billedOnce) {
            billedOnce = true;
            pushEvent({ ...ev, data: { ...ev.data, billed: 10 } });
          } else {
            pushEvent(ev);
          }
        }
        const firstScored = opts.overwrittenWithStopped === undefined ? null : scoredReport(report);
        if (firstScored !== null) pushEvent(firstScored);
        pushEvent({
          at: AT,
          kind: "comparison.reported",
          data: {
            ...report,
            reading: "not-scored",
            capped: opts.fabricatedBrokenStop !== true,
            ...(opts.fabricatedBrokenStop === true ? { broken: "synthetic-stop" } : {}),
            scored: null,
            noise: null,
            versions: [],
            short: capTasks.slice(1),
            aside: [],
          },
        });
        if (opts.overwrittenWithStopped === "intermediate" && firstScored !== null) pushEvent(firstScored);
      }
      if (opts.ladderHideAA === true || opts.supersededLadder === true) {
        const lTasks = Array.from({ length: 6 }, (_, i) => `lad-${String(i)}`);
        emitTasks(lTasks, "x-lad");
        const report = emitComparison({
          session: "g-lad",
          pair: [prev, "8".repeat(64)],
          tasks: lTasks,
          outcomes: promoOutcomes(lTasks, opts.ladderHideAA === true),
          reportExtra: { ladder: true },
        });
        if (opts.supersededLadder === true) pushEvent(scoredReport(report));
      }
      if (opts.fakeStage1Screen === true || opts.genuineStage1Screen !== undefined) {
        const sTasks = Array.from({ length: 16 }, (_, i) => `scr-${String(i)}`);
        emitTasks(sTasks, "x-scr");
        const firstEight = sTasks.slice(0, 8);
        const restEight = sTasks.slice(8);
        const signedRankVec = [28, -8, 427, -167, -20, -61, -24, -102] as const;
        if (opts.genuineStage1Screen === "signed-rank") {
          const { pending, report } = startComparison({
            session: "g-scr",
            pair: [prev, "7".repeat(64)],
            tasks: sTasks,
            outcomes: Object.fromEntries(firstEight.map((v) => [v, "PP PP"])),
            startExtra: { screen: 8, objective: { direction: "higher", scale: "unit" } },
          });
          const seenFresh = new Map<string, number>();
          const emitVerdictFor = (solveId: string) => {
            const ran = ranUnder(recorded).find((s) => s.id === solveId);
            if (ran === undefined) return;
            const diff = signedRankVec[firstEight.indexOf(ran.under.task)] ?? 0;
            const isFresh = ran.under.harness !== prev;
            const slot = (seenFresh.get(ran.under.task) ?? 0) + (isFresh ? 1 : 0);
            if (isFresh) seenFresh.set(ran.under.task, slot);
            const delta = !isFresh ? 0 : Math.abs(diff) < 10 ? (slot === 1 ? 2 * diff : 0) : diff;
            emit("verdict", {
              solve: solveId,
              task: ran.under.task,
              kind: "pass",
              objective: 0.5 + delta / 1000,
            });
          };
          for (const ev of pending) {
            if (ev.kind === "solve.finished" && isString(ev.data.solve)) emitVerdictFor(ev.data.solve);
            pushEvent(ev);
          }
          pushEvent({
            at: AT,
            kind: "comparison.reported",
            data: {
              ...report,
              objective: { direction: "higher", scale: "unit" },
              screened: true,
              reading: "no-step",
              versions: firstEight,
              scored: { differences: [...signedRankVec] },
              noise: { differences: firstEight.map(() => 0), judging: "none" },
            },
          });
        } else {
          const outcomes =
            opts.fakeStage1Screen === true
              ? {
                  ...Object.fromEntries(firstEight.map((v) => [v, "PP PP"])),
                  ...promoOutcomes(restEight, true),
                }
              : Object.fromEntries(firstEight.map((v, i) => [v, i < 2 ? "PP FF" : "PP PP"]));
          emitComparison({
            session: "g-scr",
            pair: [prev, "7".repeat(64)],
            tasks: sTasks,
            outcomes,
            startExtra: { screen: 8 },
            reportExtra: {
              screened: true,
              reading: "no-step",
              versions: firstEight,
              scored: {
                differences: firstEight.map((_, i) => (opts.fakeStage1Screen !== true && i < 2 ? -1000 : 0)),
              },
              noise: { differences: firstEight.map(() => 0), judging: "none" },
            },
          });
        }
      }
      if (opts.unclearForgedStop !== undefined) {
        const uTasks = Array.from({ length: 9 }, (_, i) => `unc-${String(i)}`);
        emitTasks(uTasks, "x-unc");
        const outcomes: Record<string, string> = {
          [uTasks[0] ?? "unc-0"]: "PF PP",
          ...promoOutcomes(uTasks.slice(1), true),
        };
        const { pending, report } = startComparison({
          session: "g-unc",
          pair: [prev, "6".repeat(64)],
          tasks: uTasks,
          outcomes,
        });
        let markedUnclear = false;
        for (const ev of pending) {
          pushEvent(ev);
          if (
            !markedUnclear &&
            ev.kind === "solve.finished" &&
            isString(ev.data.solve) &&
            asRecord(ev.data.ending)?.kind === "rejected"
          ) {
            markedUnclear = true;
            emit("referee.finding", {
              solve: ev.data.solve,
              ruling: "unclear",
              model,
              effort: eff[2] ?? "medium",
            });
          }
        }
        pushEvent({
          at: AT,
          kind: "comparison.reported",
          data: {
            ...report,
            reading: opts.unclearForgedStop === "capped" ? "not-scored" : "check-defects",
            capped: opts.unclearForgedStop === "capped",
            scored: null,
            noise: null,
            versions: [],
            short: [],
            aside: [uTasks[0] ?? "unc-0"],
          },
        });
      }
      if (opts.laterDisputeOverlap !== undefined) {
        const targetTask = opts.laterDisputeOverlap === "no-step" ? "ns-1-0" : "p-1-0";
        const dTasks = [targetTask, ...Array.from({ length: 5 }, (_, i) => `ov-${String(i)}`)];
        emitTasks(dTasks.slice(1), "x-ov");
        emitComparison({
          session: "g-ov",
          pair: [prev, "5".repeat(64)],
          tasks: dTasks,
          outcomes: {
            [targetTask]: "PF PP",
            ...Object.fromEntries(dTasks.slice(1).map((v) => [v, "PP PP"])),
          },
        });
      }
    };
    const emitDefectAndStaleTail = () => {
      if (opts.defectStopTail !== undefined) {
        const defectCount = opts.defectStopTail === "below-allowance" ? 3 : 4;
        const dTasks = Array.from({ length: 10 }, (_, i) => `def-${String(i)}`);
        emitTasks(dTasks, "x-def");
        const outcomes: Record<string, string> = {
          ...Object.fromEntries(dTasks.slice(0, defectCount).map((v) => [v, "PF PP"])),
          ...promoOutcomes(dTasks.slice(defectCount), opts.defectStopTail === "below-allowance"),
        };
        const { pending, report } = startComparison({
          session: "g-def",
          pair: [prev, "4".repeat(64)],
          tasks: dTasks,
          outcomes,
          startExtra: { defects: 3 },
        });
        const defectSet = new Set(dTasks.slice(0, defectCount));
        for (const ev of pending) {
          pushEvent(ev);
          if (ev.kind === "solve.finished" && isString(ev.data.solve)) {
            const ran = ranUnder(recorded).find((s) => s.id === ev.data.solve);
            if (
              ran !== undefined &&
              defectSet.has(ran.under.task) &&
              asRecord(ev.data.ending)?.kind === "rejected"
            ) {
              emit("referee.finding", {
                solve: ev.data.solve,
                ruling: "check-defect",
                model,
                effort: eff[2] ?? "medium",
              });
            }
          }
        }
        pushEvent({
          at: AT,
          kind: "comparison.reported",
          data: {
            ...report,
            reading: "check-defects",
            capped: false,
            scored: null,
            noise: null,
            versions: [],
            short: [],
            aside: dTasks.slice(0, defectCount),
          },
        });
      }
      if (opts.staleWrittenAfter === true) {
        const sTasks = ["c-1-0", ...Array.from({ length: 5 }, (_, i) => `st-${String(i)}`)];
        emitTasks(sTasks.slice(1), "x-st");
        emitComparison({
          session: "g-st",
          pair: [prev, "4".repeat(64)],
          tasks: sTasks,
          outcomes: { "c-1-0": "PF PP", ...Object.fromEntries(sTasks.slice(1).map((v) => [v, "PP PP"])) },
        });
      }
    };
    const emitJudgeAaTail = () => {
      if (opts.omittedJudgeAA === undefined || opts.omittedJudgeAA === "mixed") return;
      const four = opts.omittedJudgeAA !== "zero" && opts.omittedJudgeAA !== "missingDecl";
      const mTasks = Array.from({ length: four ? 8 : 6 }, (_, i) => `mix-${String(i)}`);
      emitTasks(mTasks, "x-mix");
      const { pending, report } = startComparison({
        session: "g-mix",
        pair: [prev, "a".repeat(64)],
        tasks: mTasks,
        solves: four ? 4 : 2,
        outcomes: Object.fromEntries(mTasks.map((v) => [v, four ? "PPPP PPPP" : "PP PP"])),
        startExtra:
          opts.omittedJudgeAA === "missingDecl"
            ? {}
            : { judge: { weights: { code: 0, judge: 1, step: 0.15 }, reviewer: model } },
      });
      for (const ev of pending) pushEvent(ev);
      if (four) {
        const fixed = fixedIn(recorded, report.session);
        if (fixed === null) throw new Error("missing judged comparison terms");
        const allLeft = judgingLeft(recorded, fixed);
        expect(allLeft).toHaveLength(48);
        const mirroredPairs = allLeft.slice(32);
        expect(mirroredPairs).toHaveLength(16);
        const mirroredOnly =
          opts.omittedJudgeAA === "partial4" || opts.omittedJudgeAA === "missingCandidate4";
        const partial = opts.omittedJudgeAA === "partial4";
        const cast = mirroredOnly ? (partial ? mirroredPairs.slice(0, -1) : mirroredPairs) : allLeft;
        for (const { first, second: other } of cast) {
          emit("referee.pair", {
            comparison: "g-mix",
            solve: first,
            old: other,
            judge: 0,
            holistic: 0,
            model,
            effort: eff[2] ?? "medium",
          });
        }
        expect(judgingLeft(recorded, fixed)).toHaveLength(mirroredOnly ? (partial ? 33 : 32) : 0);
      }
      pushEvent(scoredReport(report));
    };
    emitExtraTail();
    emitJudgeAaTail();
    emitDefectAndStaleTail();
    if (opts.repromoteA !== undefined) {
      const digestA = "2".repeat(64);
      const digestB = "3".repeat(64);
      pushEvent({
        at: AT,
        kind: "harness.promoted",
        data: { harness: digestB, from: digestA, rests: [], despite: "operator override" },
      });
      if (opts.repromoteA === "supported") {
        const rePromoTasks = Array.from({ length: 6 }, (_, i) => `p-re-${String(i)}`);
        emitTasks(rePromoTasks);
        emitComparison({
          session: "g-re-a",
          pair: [digestB, digestA],
          tasks: rePromoTasks,
          outcomes: promoOutcomes(rePromoTasks, false),
        });
        pushEvent({
          at: AT,
          kind: "harness.promoted",
          data: { harness: digestA, from: digestB, rests: [{ comparison: "g-re-a" }] },
        });
      } else {
        pushEvent({
          at: AT,
          kind: "harness.promoted",
          data: { harness: digestA, from: digestB, rests: [], despite: "operator override" },
        });
      }
      const reTasks = Array.from({ length: 6 }, (_, i) => `c-re-${String(i)}`);
      emitTasks(reTasks, "x-re");
      emitComparison({
        session: "g-re-s",
        pair: [digestA, STARTER],
        tasks: reTasks,
        outcomes: Object.fromEntries(reTasks.map((version) => [version, "PP FF"])),
      });
    }
    if (opts.lateFreeze === true) {
      emit("checker.read", {
        contract: "c-hash",
        checks: "k-hash",
        tools: "t-hash",
        faults: [],
        rows: [{ id: "c0", instrument: "author" }],
        admitted: ["c0"],
        admittedJudge: [],
      });
      emit("contract.frozen", { contract: "c-hash", checks: "k-hash", tools: "t-hash" });
    }
    if (opts.reverted === true) pushEvent({ at: AT, kind: "harness.reverted", data: { harness: STARTER } });
    writeFileSync(log, `${lines.join("\n")}\n`);
    const applySettlements = () => {
      if (opts.overturnedRests === true) {
        const freshPasses = ranUnder(recorded)
          .filter(
            (s) =>
              s.start.comparison === "g-1a" && s.under.harness !== STARTER && s.ending?.outcome === "pass",
          )
          .slice(0, 6);
        settleReading(log, "g-1a", new Map(), new Map(freshPasses.map((s) => [s.id, "wrong"] as const)));
      }
      if (opts.settledStarter === true) {
        const firstPass = solvesIn(recorded).find(
          (s) => s.start.comparison === "g-1s" && s.ending?.outcome === "pass",
        );
        if (firstPass !== undefined)
          settleReading(log, "g-1s", new Map(), new Map([[firstPass.id, "wrong"]]));
      }
      if (opts.laterDisputeOverlap !== undefined) {
        const rejSolve = solvesIn(recorded).find(
          (s) => s.start.comparison === "g-ov" && asRecord(s.ending)?.kind === "rejected",
        );
        if (rejSolve !== undefined) settleReading(log, "g-ov", new Map([[rejSolve.id, "check-defect"]]));
      }
      if (opts.defectStopTail === "settled-valid") {
        const defectSolves = solvesIn(recorded)
          .filter((s) => s.start.comparison === "g-def" && asRecord(s.ending)?.kind === "rejected")
          .slice(0, 3);
        settleReading(log, "g-def", new Map(defectSolves.map((s) => [s.id, "solver-fail"] as const)));
      }
      if (opts.staleWrittenAfter === true) {
        const rejSolve = solvesIn(recorded).find(
          (s) => s.start.comparison === "g-st" && asRecord(s.ending)?.kind === "rejected",
        );
        if (rejSolve !== undefined) settleReading(log, "g-st", new Map([[rejSolve.id, "check-defect"]]));
      }
    };
    applySettlements();
    if (opts.seeded === true) writeFileSync(join(dir, SEED_FILE), JSON.stringify({ from: "old", events: 1 }));
    writeFileSync(
      join(dir, "launch-run-1.json"),
      JSON.stringify({
        at: opts.receiptAt ?? AT,
        commit: opts.commit ?? HEAD,
        dirty: opts.dirty ?? false,
        command: [],
        load: 1,
        cores: 8,
        payer: "test",
      }),
    );
    return dir;
  }

  it("advises on fresh clean proofs at top commit, scales by semver tier, preserves partial verified evidence, and validates recorded seats", () => {
    const root = mkdtempSync(join(tmpdir(), "ana-release-proof-"));
    try {
      const claudeOne = writeProofRun(join(root, "claude-one"), {
        family: "claude",
        confirmed: 1,
        domain: "buffer",
      });
      const codexOne = writeProofRun(join(root, "codex-one"), {
        family: "openai-codex",
        confirmed: 1,
        domain: "buffer",
      });
      const codexSolOne = writeProofRun(join(root, "codex-sol-one"), {
        family: "openai-codex",
        modelOverride: "openai-codex/gpt-6.2-sol",
        efforts: ["xhigh", "xhigh", "high", "high"],
        confirmed: 1,
        domain: "buffer",
      });
      const agyOne = writeProofRun(join(root, "agy-one"), {
        family: "antigravity",
        efforts: ["medium", "medium", "medium", "medium"],
        confirmed: 1,
        domain: "buffer",
      });
      const claudeTwo = writeProofRun(join(root, "claude-two"), {
        family: "claude",
        confirmed: 2,
        domain: "truss",
      });
      const codexTwo = writeProofRun(join(root, "codex-two"), {
        family: "openai-codex",
        confirmed: 2,
        domain: "truss",
      });

      expect(checkReleaseProofs({ tag: "v0.15.1", headSha: HEAD, proofs: [] })).toMatchObject({
        met: false,
        blocking: false,
      });
      expect(checkReleaseProofs({ tag: "v0.15.1", headSha: HEAD, proofs: [codexOne] })).toMatchObject({
        met: false,
        blocking: false,
        verified: [expect.stringContaining("openai-codex/gpt-6.3-astra high/high/medium/medium")],
        notes: [expect.stringContaining("missing fresh claude proof")],
      });
      const patchOk = checkReleaseProofs({
        tag: "v0.15.1",
        headSha: HEAD,
        proofs: [claudeOne, codexOne],
      });
      expect(patchOk.met).toBe(true);
      expect(patchOk.lines.join("\n")).toContain("claude/claude-opus-5-5 high/high/medium/medium");
      expect(patchOk.lines.join("\n")).toContain("openai-codex/gpt-6.3-astra high/high/medium/medium");

      const nestedModelOk = writeProofRun(join(root, "openrouter-nested"), {
        family: "openrouter",
        confirmed: 1,
        domain: "buffer",
      });
      const altModelsOk = checkReleaseProofs({
        tag: "v0.15.1",
        headSha: HEAD,
        proofs: [claudeOne, codexSolOne, agyOne, nestedModelOk],
      });
      expect(altModelsOk.met).toBe(true);
      expect(altModelsOk.verified.join("\n")).toContain("openai-codex/gpt-6.2-sol xhigh/xhigh/high/high");
      expect(altModelsOk.verified.join("\n")).toContain(
        "antigravity/gemini-4-neon medium/medium/medium/medium",
      );
      expect(altModelsOk.verified.join("\n")).toContain("openrouter/deepseek/deepseek-v4.1-flash-1017");

      expect(checkReleaseProofs({ tag: "v0.16.0", headSha: HEAD, proofs: [claudeOne, codexOne] }).met).toBe(
        false,
      );
      const claudeTwoEarlier = writeProofRun(join(root, "claude-two-earlier"), {
        family: "claude",
        confirmed: 1,
        project: "truss",
        domain: "truss",
      });
      expect(
        checkReleaseProofs({ tag: "v0.16.0", headSha: HEAD, proofs: [claudeTwoEarlier, claudeTwo, codexTwo] })
          .met,
      ).toBe(true);
      expect(
        checkReleaseProofs({ tag: "v0.16.0", headSha: HEAD, proofs: [claudeTwo, claudeTwoEarlier, codexTwo] })
          .met,
      ).toBe(true);
      const claudeOverturned = writeProofRun(join(root, "claude-overturned-copy"), {
        family: "claude",
        confirmed: 1,
        domain: "buffer",
        overturnedRests: true,
      });
      for (const pair of [
        [claudeOne, claudeOverturned],
        [claudeOverturned, claudeOne],
      ]) {
        expect(
          checkReleaseProofs({ tag: "v0.15.1", headSha: HEAD, proofs: [...pair, codexOne] }),
        ).toMatchObject({
          met: false,
          notes: [expect.stringContaining("claude proof reached 0/1 confirmed promotions")],
        });
      }
      expect(checkReleaseProofs({ tag: "v0.16.0", headSha: HEAD, proofs: [claudeTwo, codexTwo] }).met).toBe(
        true,
      );

      const claudeSixA = writeProofRun(join(root, "claude-six-a"), {
        family: "claude",
        confirmed: 6,
        project: "buffer-run-a",
        domain: "buffer",
      });
      const claudeSixB = writeProofRun(join(root, "claude-six-b"), {
        family: "claude",
        confirmed: 6,
        project: "totally-different-project-name",
        domain: "buffer",
      });
      const claudeSixTruss = writeProofRun(join(root, "claude-six-truss"), {
        family: "claude",
        confirmed: 6,
        project: "truss-run-a",
        domain: "truss",
      });
      const codexSixA = writeProofRun(join(root, "codex-six-a"), {
        family: "openai-codex",
        confirmed: 6,
        project: "buffer-run-c",
        domain: "buffer",
      });
      const codexSixB = writeProofRun(join(root, "codex-six-b"), {
        family: "openai-codex",
        confirmed: 6,
        project: "truss-run-a",
        domain: "truss",
      });
      const claudeThreeBuffer = writeProofRun(join(root, "claude-three-buffer"), {
        family: "claude",
        confirmed: 3,
        project: "buffer-run-3",
        domain: "buffer",
      });
      const claudeThreeTruss = writeProofRun(join(root, "claude-three-truss"), {
        family: "claude",
        confirmed: 3,
        project: "truss-run-3",
        domain: "truss",
      });
      const codexThreeBuffer = writeProofRun(join(root, "codex-three-buffer"), {
        family: "openai-codex",
        confirmed: 3,
        project: "buffer-run-c3",
        domain: "buffer",
      });
      const codexThreeTruss = writeProofRun(join(root, "codex-three-truss"), {
        family: "openai-codex",
        confirmed: 3,
        project: "truss-run-c3",
        domain: "truss",
      });
      expect(
        checkReleaseProofs({
          tag: "v1.0.0",
          headSha: HEAD,
          proofs: [claudeThreeBuffer, claudeThreeTruss, codexThreeBuffer, codexThreeTruss],
        }).met,
      ).toBe(true);
      const claudeTwoBufA = writeProofRun(join(root, "claude-two-buf-a"), {
        family: "claude",
        confirmed: 2,
        project: "buffer-run-2a",
        domain: "buffer",
      });
      const claudeTwoBufB = writeProofRun(join(root, "claude-two-buf-b"), {
        family: "claude",
        confirmed: 2,
        project: "buffer-run-2b",
        domain: "buffer-rev2",
      });
      const claudeTwoTruss = writeProofRun(join(root, "claude-two-truss"), {
        family: "claude",
        confirmed: 2,
        project: "truss-run-2",
        domain: "truss",
      });
      const codexTwoBuf = writeProofRun(join(root, "codex-two-buf"), {
        family: "openai-codex",
        confirmed: 2,
        project: "buffer-run-c2",
        domain: "buffer",
      });
      const codexTwoTruss = writeProofRun(join(root, "codex-two-truss"), {
        family: "openai-codex",
        confirmed: 2,
        project: "truss-run-c2",
        domain: "truss",
      });
      const claudeOneTruss = writeProofRun(join(root, "claude-one-truss"), {
        family: "claude",
        confirmed: 1,
        project: "truss-run-1",
        domain: "truss",
      });
      expect(checkReleaseProofs({ tag: "v1.0.0", headSha: HEAD, proofs: [] })).toMatchObject({
        met: false,
        blocking: true,
        waived: false,
      });
      const waivedV1 = checkReleaseProofs({
        tag: "v1.0.0",
        headSha: HEAD,
        proofs: [],
        waiveProof: "operator approved dry run",
      });
      expect(waivedV1).toMatchObject({ met: false, blocking: false, waived: true });
      expect(waivedV1.lines.join("\n")).toContain("waived via --waive-proof (operator approved dry run)");
      expect(
        checkReleaseProofs({
          tag: "v1.0.0",
          headSha: HEAD,
          proofs: [claudeOne, claudeOneTruss, codexTwoBuf, codexTwoTruss],
        }),
      ).toMatchObject({
        met: false,
        blocking: true,
        notes: [expect.stringContaining("reached at most 1/2 confirmed promotions in a single campaign")],
      });
      expect(
        checkReleaseProofs({
          tag: "v1.0.0",
          headSha: HEAD,
          proofs: [claudeTwoBufA, claudeOneTruss, codexTwoBuf, codexTwoTruss],
        }),
      ).toMatchObject({
        met: false,
        blocking: true,
        notes: [
          expect.stringContaining(
            "claude proofs cover 1 domain with >= 2 confirmed promotions in a single campaign; v1.0.0 requires >= 2",
          ),
        ],
      });
      const fourCellOk = checkReleaseProofs({
        tag: "v1.0.0",
        headSha: HEAD,
        proofs: [claudeTwoBufA, claudeTwoTruss, codexTwoBuf, codexTwoTruss],
      });
      expect(fourCellOk).toMatchObject({ met: true, blocking: false, waived: false });
      expect(fourCellOk.lines.join("\n")).toContain("4-cell single-campaign bar met");
      expect(
        checkReleaseProofs({
          tag: "v1.0.0",
          headSha: HEAD,
          proofs: [claudeTwoBufA, claudeTwoBufB, claudeTwoTruss, codexThreeBuffer, codexThreeTruss],
        }),
      ).toMatchObject({ met: true, blocking: false });
      const claudeSixBufRev2 = writeProofRun(join(root, "claude-six-buf-rev2"), {
        family: "claude",
        confirmed: 6,
        project: "buffer-run-rev2",
        domain: "buffer prompt revision 2",
      });
      expect(
        checkReleaseProofs({
          tag: "v1.0.0",
          headSha: HEAD,
          proofs: [claudeSixA, claudeSixBufRev2, codexSixA, codexSixB],
        }),
      ).toMatchObject({
        met: false,
        blocking: true,
        notes: [
          expect.stringContaining(
            "claude proofs cover 1 domain with >= 2 confirmed promotions in a single campaign; v1.0.0 requires >= 2",
          ),
        ],
      });
      expect(
        checkReleaseProofs({
          tag: "v1.0.0",
          headSha: HEAD,
          proofs: [claudeSixA, claudeSixB, codexSixA, codexSixB],
        }),
      ).toMatchObject({
        met: false,
        blocking: true,
        notes: [
          expect.stringContaining(
            "claude proofs cover 1 domain with >= 2 confirmed promotions in a single campaign; v1.0.0 requires >= 2",
          ),
        ],
      });
      expect(
        checkReleaseProofs({
          tag: "v1.0.0",
          headSha: HEAD,
          proofs: [claudeSixA, claudeSixTruss, codexSixA, codexSixB],
        }),
      ).toMatchObject({ met: true, blocking: false });
      const codexTwoKernel = writeProofRun(join(root, "codex-two-kernel"), {
        family: "openai-codex",
        confirmed: 2,
        project: "kernel-run-c2",
        domain: "kernel",
      });
      const codexTwoSeating = writeProofRun(join(root, "codex-two-seating"), {
        family: "openai-codex",
        confirmed: 2,
        project: "seating-run-c2",
        domain: "seating",
      });
      expect(
        checkReleaseProofs({
          tag: "v1.0.0",
          headSha: HEAD,
          proofs: [claudeTwoBufA, claudeTwoTruss, codexTwoKernel, codexTwoSeating],
        }),
      ).toMatchObject({
        met: false,
        blocking: true,
        notes: [expect.stringContaining("proofs share 0 domains across claude + openai-codex")],
      });
      const claudeCalibrated = writeProofRun(join(root, "claude-calibrated"), {
        family: "claude",
        confirmed: 1,
        preFreezeCalibrate: true,
      });
      expect(
        checkReleaseProofs({ tag: "v0.15.1", headSha: HEAD, proofs: [claudeCalibrated, codexOne] }),
      ).toMatchObject({ met: true, notes: [] });

      const hostile: readonly [string, Parameters<typeof writeProofRun>[1], RegExp][] = [
        ["seeded", { family: "claude", seeded: true }, /seeded run/u],
        ["dirty", { family: "claude", dirty: true }, /uncommitted changes/u],
        ["wrong-sha", { family: "claude", commit: OTHER }, /not stack top/u],
        ["mixed", { family: "openai-codex", mixedReviewer: true }, /mixed model providers/u],
        ["faux-provider", { family: "faux" }, /synthetic faux provider/u],
        ["bad-model-id", { family: "claude", modelOverride: "no-slash-model" }, /invalid seat model/u],
        ["blank-model-id", { family: "claude", modelOverride: "claude/ " }, /invalid seat model/u],
        ["double-slash-model", { family: "claude", modelOverride: "claude//" }, /invalid seat model/u],
        ["opening-drift", { family: "claude", openingDrift: true }, /drifted across campaign\.opened/u],
        ["exec-solve-model", { family: "claude", execSolveModel: "faux/fake" }, /executed solve\.started/u],
        ["exec-solve-effort", { family: "claude", execSolveEffort: "low" }, /executed solve\.started/u],
        ["exec-solve-missing", { family: "claude", execSolveMissing: true }, /executed solve\.started/u],
        ["missing-judge-rev", { family: "claude", execJudgeMissing: true }, /comparison judge ran \?/u],
        [
          "malformed-objective-items",
          { family: "claude", malformedObjectiveItems: true },
          /malformed proof data/u,
        ],
        [
          "exec-seat",
          { family: "claude", execSeatModel: "claude/claude-sonnet-4-5" },
          /executed build\.started on/u,
        ],
        [
          "exec-judge",
          { family: "claude", execJudgeModel: "claude/claude-sonnet-4-5" },
          /comparison judge ran/u,
        ],
        ["aa", { family: "claude", aaFalse: true }, /A\/A false step/u],
        ["no-aa", { family: "claude", noPoweredAA: true }, /no powered A\/A control/u],
        ["unfrozen", { family: "claude", unfrozen: true }, /never frozen/u],
        ["selection-only", { family: "claude", selectionOnly: true }, /0\/1 confirmed/u],
        ["reverted", { family: "claude", reverted: true }, /revert/u],
        ["unadmitted", { family: "claude", unadmittedCheck: true }, /unadmitted instrument/u],
        ["unadmitted-judge", { family: "claude", unadmittedJudge: true }, /unadmitted instrument/u],
        ["missing-read", { family: "claude", missingCheckerRead: true }, /missing fault-free checker\.read/u],
        [
          "mismatch-read",
          { family: "claude", mismatchedCheckerRead: true },
          /missing fault-free checker\.read/u,
        ],
        [
          "mismatch-tools",
          { family: "claude", mismatchedCheckerTools: true },
          /missing fault-free checker\.read/u,
        ],
        ["empty-rows", { family: "claude", emptyCheckerRows: true }, /missing fault-free checker\.read/u],
        ["checker-faults", { family: "claude", checkerFaults: true }, /missing fault-free checker\.read/u],
        ["frozen-faults", { family: "claude", frozenFaults: true }, /frozen despite faults/u],
        ["despite", { family: "claude", despiteOverride: true }, /0\/1 confirmed/u],
        ["overturned", { family: "claude", overturnedRests: true }, /0\/1 confirmed/u],
        ["screened-step", { family: "claude", screenedStepOnly: true }, /0\/1 confirmed/u],
        [
          "exec-seat-effort",
          { family: "claude", execSeatEffort: "medium" },
          /executed build\.started on .*\/medium, expected recorded .*\/high/u,
        ],
        [
          "exec-referee-effort",
          { family: "claude", execRefereeEffort: "high" },
          /executed referee\.pair on .*\/high, expected recorded .*\/medium/u,
        ],
        [
          "exec-finding-effort",
          { family: "claude", execFindingEffort: "high" },
          /executed referee\.finding on .*\/high, expected recorded .*\/medium/u,
        ],
        [
          "missing-frozen-tools",
          { family: "claude", missingFrozenTools: true },
          /lacks verifier tools identity/u,
        ],
        [
          "mismatch-cond-tools",
          { family: "claude", mismatchedConditionTools: true },
          /condition verifierTools differs/u,
        ],
        [
          "unknown-instrument",
          { family: "claude", unknownInstrument: true },
          /missing fault-free checker\.read/u,
        ],
        ["missing-draft", { family: "claude", missingDraft: true }, /missing drafted exam session/u],
        [
          "mismatch-cond-contract",
          { family: "claude", mismatchedConditionContract: true },
          /condition contract differs/u,
        ],
        [
          "omitted-declared-check",
          { family: "claude", omittedDeclaredCheck: true },
          /omitted declared row\(s\): c-missing/u,
        ],
        ["late-freeze", { family: "claude", lateFreeze: true }, /preceded contract\.frozen/u],
        [
          "mismatched-draft-audit",
          { family: "claude", mismatchedDraftAudit: true },
          /audited exam instrument differs/u,
        ],
        ["zero-draft-audit", { family: "claude", zeroDraftAudit: true }, /no independent audit/u],
        [
          "bogus-effort",
          { family: "claude", efforts: ["huge", "high", "medium", "medium"] },
          /unrecognised seat effort "huge"/u,
        ],
        [
          "misclassified-check",
          { family: "claude", misclassifiedCheck: true },
          /mismatched instrument "pack" for declared row c0/u,
        ],
        [
          "misclassified-judge",
          { family: "claude", misclassifiedJudge: true },
          /mismatched instrument "pack" for declared row j1/u,
        ],
        ["extra-row", { family: "claude", extraCheckerRow: true }, /undeclared row\(s\): c-extra/u],
        ["read-before-draft", { family: "claude", readBeforeDraft: true }, /preceded exam\.drafted/u],
        [
          "post-freeze-bad-read",
          { family: "claude", postFreezeRecheck: "bad" },
          /contradictory checker\.read recorded after contract\.frozen/u,
        ],
        [
          "post-freeze-empty-rows",
          { family: "claude", postFreezeRecheck: "empty-rows" },
          /contradictory checker\.read recorded after contract\.frozen/u,
        ],
        [
          "post-freeze-altered-row",
          { family: "claude", postFreezeRecheck: "altered-row" },
          /contradictory checker\.read recorded after contract\.frozen/u,
        ],
        [
          "post-freeze-admit-hide",
          { family: "claude", unadmittedCheck: true, postFreezeAdmitHide: true },
          /unadmitted instrument\(s\): c1/u,
        ],
        [
          "impossible-step",
          { family: "claude", impossibleStep: true },
          /recorded reading "step" instead of "no-step"/u,
        ],
        [
          "screened-step-claim",
          { family: "claude", screenedStepClaim: true },
          /without a valid preregistered screen/u,
        ],
        [
          "ladder-hide-aa",
          { family: "claude", confirmed: 2, ladderHideAA: true },
          /legacy ladder report in a fresh release proof/u,
        ],
        [
          "superseded-ladder",
          { family: "claude", confirmed: 1, supersededLadder: true },
          /legacy ladder report in a fresh release proof/u,
        ],
        [
          "defects-below-allowance",
          { family: "claude", confirmed: 2, defectStopTail: "below-allowance" },
          /invalid stopped comparison report/u,
        ],
        [
          "stale-written-after-dispute",
          { family: "claude", confirmed: 1, staleWrittenAfter: true },
          /0\/1 confirmed/u,
        ],
        [
          "fake-stage1-screen",
          { family: "claude", confirmed: 2, fakeStage1Screen: true },
          /claimed Stage 1 screening despite executed Stage 2 solves/u,
        ],
        [
          "unclear-forged-capped",
          { family: "claude", confirmed: 2, unclearForgedStop: "capped" },
          /invalid stopped comparison report/u,
        ],
        [
          "unclear-forged-defects",
          { family: "claude", confirmed: 2, unclearForgedStop: "check-defects" },
          /invalid stopped comparison report/u,
        ],
        [
          "later-dispute-invalidates-promo",
          { family: "claude", confirmed: 1, laterDisputeOverlap: "promo" },
          /0\/1 confirmed/u,
        ],
        [
          "duplicate-versions",
          { family: "claude", duplicateVersions: true },
          /task versions that disagree with eligible solves/u,
        ],
        [
          "relaxed-level",
          { family: "claude", relaxedLevel: true },
          /report terms disagree with preregistered comparison\.started/u,
        ],
        [
          "unadjudicated-rejections",
          { family: "claude", unadjudicated: true },
          /task versions that disagree with eligible solves/u,
        ],
        [
          "fabricated-aa",
          { family: "claude", fabricatedAA: true },
          /A\/A differences that disagree with mirrored reference solves/u,
        ],
        [
          "spoofed-aa-unbilled",
          { family: "claude", aaFalse: true, spoofedAaUnbilled: true },
          /A\/A differences that disagree with mirrored reference solves/u,
        ],
        [
          "hidden-aa-null",
          { family: "claude", confirmed: 2, hiddenAaNull: true },
          /omitted A\/A noise present in mirrored reference solves/u,
        ],
        [
          "hidden-aa-omitted",
          { family: "claude", confirmed: 2, hiddenAaOmitted: true },
          /A\/A differences that disagree with mirrored reference solves/u,
        ],
        [
          "step-null-scored",
          { family: "claude", stepNullScored: true },
          /recorded reading "step" without scored evidence/u,
        ],
        [
          "late-start",
          { family: "claude", lateStart: true },
          /ran solves or judging before comparison\.started/u,
        ],
        [
          "dup-start",
          { family: "claude", dupStart: true },
          /missing unique preregistered comparison\.started/u,
        ],
        ["bogus-settled", { family: "claude", bogusSettled: true }, /settlement labelled invalid pass/u],
        [
          "fake-capped-on-complete",
          { family: "claude", fakeCappedOnComplete: true },
          /invalid stopped comparison report/u,
        ],
        [
          "fabricated-capped-ample",
          { family: "claude", confirmed: 2, fabricatedCappedAmple: true },
          /invalid stopped comparison report/u,
        ],
        [
          "fabricated-broken-stop",
          { family: "claude", confirmed: 2, fabricatedBrokenStop: true },
          /unsupported broken stop/u,
        ],
        [
          "overwritten-with-stopped",
          { family: "claude", confirmed: 2, overwrittenWithStopped: "final" },
          /altered scored or capped status across reports/u,
        ],
        [
          "intermediate-contradictory-report",
          { family: "claude", confirmed: 2, overwrittenWithStopped: "intermediate" },
          /altered scored or capped status across reports/u,
        ],
        [
          "malformed-defects",
          { family: "claude", malformedDefects: true },
          /preregistered invalid task versions or test terms/u,
        ],
        [
          "omitted-judge-aa",
          { family: "claude", confirmed: 2, omittedJudgeAA: "zero" },
          /omitted mirrored A\/A judging/u,
        ],
        [
          "partial-4solve-aa",
          { family: "claude", confirmed: 2, omittedJudgeAA: "partial4" },
          /omitted mirrored A\/A judging/u,
        ],
        [
          "missing-candidate-4solve-judge",
          { family: "claude", confirmed: 2, omittedJudgeAA: "missingCandidate4" },
          /omitted 32 required judge votes/u,
        ],
        [
          "missing-judge-declaration",
          { family: "claude", confirmed: 2, omittedJudgeAA: "missingDecl" },
          /preregistered judge terms disagree with the frozen exam/u,
        ],
        [
          "mixed-missing-judge-declaration",
          { family: "claude", confirmed: 2, omittedJudgeAA: "mixed" },
          /preregistered judge terms disagree with the frozen exam/u,
        ],
        [
          "mismatched-preregistered-objective",
          { family: "claude", confirmed: 1, mismatchedObjective: true },
          /preregistered objective terms disagree with the frozen exam/u,
        ],
        [
          "invalid-measured-timestamp",
          {
            family: "claude",
            confirmed: 2,
            measuredAt: "not-a-timestamp",
            receiptAt: "2026-12-13T00:00:00.000Z",
          },
          /post-dates or cannot verify the first measured event/u,
        ],
        [
          "impossible-measured-date",
          {
            family: "claude",
            confirmed: 2,
            measuredAt: "2026-02-30T00:00:00.000Z",
            receiptAt: "2026-12-13T00:00:00.000Z",
          },
          /post-dates or cannot verify the first measured event/u,
        ],
        [
          "non-canonical-offset-timestamp",
          {
            family: "claude",
            confirmed: 2,
            measuredAt: "2026-12-12T00:00:00+00:00",
            receiptAt: "2026-12-13T00:00:00.000Z",
          },
          /post-dates or cannot verify the first measured event/u,
        ],
      ];
      const complete4Ok = writeProofRun(join(root, "complete-4solve-aa"), {
        family: "claude",
        confirmed: 2,
        domain: "truss",
        omittedJudgeAA: "complete4",
      });
      const complete4Res = checkReleaseProofs({
        tag: "v0.16.0",
        headSha: HEAD,
        proofs: [complete4Ok, codexTwo],
      });
      expect(complete4Res.notes).toEqual([]);
      expect(complete4Res.met).toBe(true);
      const mixedDir = writeProofRun(join(root, "mixed-direct-integrity"), {
        family: "claude",
        confirmed: 2,
        omittedJudgeAA: "mixed",
      });
      const mixedChecked = inspectRunIntegrity(mixedDir, HEAD);
      expect("reason" in mixedChecked && mixedChecked.reason).toMatch(
        /preregistered judge terms disagree with the frozen exam/u,
      );
      const cappedOk = writeProofRun(join(root, "capped-after-two"), {
        family: "claude",
        confirmed: 2,
        domain: "truss",
        cappedTail: true,
      });
      expect(checkReleaseProofs({ tag: "v0.16.0", headSha: HEAD, proofs: [cappedOk, codexTwo] }).met).toBe(
        true,
      );
      const settledOk = writeProofRun(join(root, "settled-starter"), {
        family: "claude",
        confirmed: 1,
        domain: "buffer",
        settledStarter: true,
      });
      expect(checkReleaseProofs({ tag: "v0.15.1", headSha: HEAD, proofs: [settledOk, codexOne] }).met).toBe(
        true,
      );
      const genuineScreenOk = writeProofRun(join(root, "genuine-stage1-screen"), {
        family: "claude",
        confirmed: 1,
        domain: "buffer",
        genuineStage1Screen: true,
      });
      expect(
        checkReleaseProofs({ tag: "v0.15.1", headSha: HEAD, proofs: [genuineScreenOk, codexOne] }).met,
      ).toBe(true);
      const signedRankScreenOk = writeProofRun(join(root, "signed-rank-stage1-screen"), {
        family: "claude",
        confirmed: 1,
        domain: "buffer",
        genuineStage1Screen: "signed-rank",
      });
      expect(
        checkReleaseProofs({ tag: "v0.15.1", headSha: HEAD, proofs: [signedRankScreenOk, codexOne] }).met,
      ).toBe(true);
      const laterDisputeOk = writeProofRun(join(root, "later-dispute-no-step"), {
        family: "claude",
        confirmed: 2,
        domain: "truss",
        laterDisputeOverlap: "no-step",
      });
      expect(
        checkReleaseProofs({ tag: "v0.16.0", headSha: HEAD, proofs: [laterDisputeOk, codexTwo] }),
      ).toMatchObject({ met: true, notes: [] });
      const settledDefectStopOk = writeProofRun(join(root, "settled-defect-stop"), {
        family: "claude",
        confirmed: 2,
        domain: "truss",
        defectStopTail: "settled-valid",
      });
      expect(
        checkReleaseProofs({ tag: "v0.16.0", headSha: HEAD, proofs: [settledDefectStopOk, codexTwo] }),
      ).toMatchObject({ met: true, notes: [] });
      const postFreezeSame = writeProofRun(join(root, "post-freeze-same"), {
        family: "claude",
        confirmed: 1,
        domain: "buffer",
        postFreezeRecheck: "same",
      });
      expect(
        checkReleaseProofs({ tag: "v0.15.1", headSha: HEAD, proofs: [postFreezeSame, codexOne] }).met,
      ).toBe(true);
      const priorNoStepOk = writeProofRun(join(root, "prior-no-step-ok"), {
        family: "claude",
        confirmed: 1,
        domain: "buffer",
        priorNoStepBeforeStep: true,
      });
      expect(
        checkReleaseProofs({ tag: "v0.15.1", headSha: HEAD, proofs: [priorNoStepOk, codexOne] }).met,
      ).toBe(true);
      const repromoOverride = writeProofRun(join(root, "repromo-override"), {
        family: "claude",
        confirmed: 1,
        domain: "buffer",
        repromoteA: "override",
      });
      expect(
        checkReleaseProofs({ tag: "v0.16.0", headSha: HEAD, proofs: [repromoOverride, codexTwo] }),
      ).toMatchObject({
        met: false,
        notes: [expect.stringContaining("claude proof reached 1/2 confirmed promotions")],
      });
      const repromoSupported = writeProofRun(join(root, "repromo-supported"), {
        family: "claude",
        confirmed: 1,
        domain: "buffer",
        repromoteA: "supported",
      });
      expect(
        checkReleaseProofs({ tag: "v0.16.0", headSha: HEAD, proofs: [repromoSupported, codexTwo] }).met,
      ).toBe(true);
      for (const [name, opts, pattern] of hostile) {
        const bad = writeProofRun(join(root, name), opts);
        const res = checkReleaseProofs({
          tag: "v0.15.1",
          headSha: HEAD,
          proofs: [bad, codexOne],
        });
        expect(res.met).toBe(false);
        expect(res.verified.length).toBeGreaterThanOrEqual(1);
        expect(res.notes.join("\n")).toMatch(pattern);
      }
      for (const seat of ["solver", "builder", "examiner", "reviewer"] as const) {
        const bad = writeProofRun(join(root, `missing-${seat}`), { family: "claude" });
        const logPath = join(bad, "log.jsonl");
        const lines = readFileSync(logPath, "utf8").trim().split("\n");
        const opened = asRecord(JSON.parse(lines[0] ?? "{}"));
        const data = asRecord(opened?.data);
        const holder = seat === "solver" ? data : asRecord(data?.seats);
        if (holder !== null) Reflect.deleteProperty(holder, seat);
        writeFileSync(logPath, `${[JSON.stringify(opened), ...lines.slice(1)].join("\n")}\n`);
        const res = checkReleaseProofs({ tag: "v0.15.1", headSha: HEAD, proofs: [bad, codexOne] });
        expect(res.met).toBe(false);
        expect(res.notes.join("\n")).toContain("missing seat record(s) in campaign.opened");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
