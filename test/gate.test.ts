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
import { checkReleaseProofs } from "../tools/runtime/release-proof.ts";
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
  readonly family: "claude" | "openai-codex";
  readonly modelOverride?: string;
  readonly execSeatModel?: string;
  readonly execSeatEffort?: string;
  readonly execRefereeEffort?: string;
  readonly execFindingEffort?: string;
  readonly execJudgeModel?: string;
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
  readonly genuineStage1Screen?: boolean;
  readonly unclearForgedStop?: "capped" | "check-defects";
  readonly laterDisputeOverlap?: "no-step" | "promo";
  readonly cappedTail?: boolean;
  readonly fabricatedCappedAmple?: boolean;
  readonly fabricatedBrokenStop?: boolean;
  readonly overwrittenWithStopped?: "final" | "intermediate";
  readonly malformedDefects?: boolean;
  readonly omittedMixedAA?: "zero" | "partial4" | "complete4";
  readonly settledStarter?: boolean;
  readonly emptyCheckerRows?: boolean;
  readonly checkerFaults?: boolean;
  readonly missingDraft?: boolean;
  readonly omittedDeclaredCheck?: boolean;
  readonly lateFreeze?: boolean;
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
}

function appendDraftAndChecker(
  emit: (kind: EventKind, data: JsonObject) => void,
  opts: ProofRunOpts,
  model: string,
  revEffort: string,
): void {
  const validDigest = checkerDigest({ contract: "c-hash", checks: "k-hash", tools: "t-hash" });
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
            ...(opts.unadmittedCheck === true ? [{ id: "c1", instrument: "author" }] : []),
            ...(opts.unadmittedJudge === true
              ? [{ id: "j1", instrument: "judge" }]
              : opts.misclassifiedJudge === true
                ? [{ id: "j1", instrument: "pack" }]
                : []),
            ...(opts.extraCheckerRow === true ? [{ id: "c-extra", instrument: "author" }] : []),
          ],
    admitted: ["c0"],
    admittedJudge: [],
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
        ...(opts.unadmittedJudge === true || opts.misclassifiedJudge === true
          ? {
              objective: {
                quantity: "quality",
                direction: "higher",
                scale: "unit",
                items: [{ id: "j1", kind: "judge", weight: 1, criterion: "clear" }],
              },
            }
          : {}),
      },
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
    admitted: ["c0"],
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

describe("dual-family release proof gate", () => {
  const HEAD = "a".repeat(40);
  const OTHER = "b".repeat(40);
  const STARTER = "1".repeat(64);
  const AT = "2026-12-09T00:00:00.000Z";

  function writeProofRun(dir: string, opts: ProofRunOpts): string {
    mkdirSync(dir, { recursive: true });
    const log = join(dir, "log.jsonl");
    const lines: string[] = [];
    const recorded: LogEvent[] = [];
    const emit = (kind: EventKind, data: JsonObject) => {
      const ev: LogEvent = { at: AT, kind, data };
      recorded.push(ev);
      lines.push(JSON.stringify(ev));
    };
    const model =
      opts.modelOverride ??
      (opts.family === "claude" ? "claude/claude-opus-5-5" : "openai-codex/gpt-6.2-sol");
    const eff = opts.efforts ?? ["high", "high", "medium", "medium"];
    const revModel = opts.mixedReviewer === true ? "claude/claude-opus-5-5" : model;
    emit("campaign.opened", {
      project: opts.project ?? opts.domain ?? "buffer",
      prompt: opts.domain ?? "buffer",
      seats: {
        builder: { model, effort: eff[0] ?? "high" },
        examiner: { model, effort: eff[1] ?? "high" },
        reviewer: { model: revModel, effort: eff[2] ?? "medium" },
      },
      solver: { model, effort: eff[3] ?? "medium" },
    });
    appendDraftAndChecker(emit, opts, model, eff[2] ?? "medium");
    if (opts.execSeatModel !== undefined || opts.execSeatEffort !== undefined) {
      emit("build.started", {
        session: "b-1",
        model: opts.execSeatModel ?? model,
        effort: opts.execSeatEffort ?? eff[0] ?? "high",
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
      if ((e.kind === "solve.started" || e.kind === "solve.finished") && isString(e.data.condition)) {
        const mapped = idMap.get(e.data.condition);
        if (mapped !== undefined) {
          emit(e.kind, { ...e.data, condition: mapped });
          if (
            e.kind === "solve.finished" &&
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
    const emitComparison = (spec: {
      readonly session: string;
      readonly pair: readonly [string, string];
      readonly tasks: readonly string[];
      readonly outcomes: Readonly<Record<string, string>>;
      readonly reportExtra?: JsonObject;
      readonly startExtra?: JsonObject;
      readonly lateStart?: boolean;
      readonly dupStart?: boolean;
    }) => {
      const built = roundSolves(spec.session, spec.pair, spec.outcomes);
      const conds = built.events.filter((ev) => ev.kind === "condition.recorded");
      const rest = built.events.filter((ev) => ev.kind !== "condition.recorded");
      for (const ev of conds) pushEvent(ev);
      const startEvent: LogEvent = {
        at: AT,
        kind: "comparison.started",
        data: {
          session: spec.session,
          old: spec.pair[0],
          fresh: spec.pair[1],
          starter: STARTER,
          setting: built.terms.setting,
          solves: built.terms.solves,
          level: 0.02,
          tasks: [...spec.tasks],
          ...spec.startExtra,
        },
      };
      if (spec.lateStart !== true) {
        pushEvent(startEvent);
        if (spec.dupStart === true) pushEvent(startEvent);
      }
      for (const ev of rest) pushEvent(ev);
      if (spec.lateStart === true) pushEvent(startEvent);
      const fixed = fixedIn(recorded, spec.session);
      const folded = fixed === null ? null : compared(recorded, fixed, NO_LABELS);
      pushEvent({
        at: AT,
        kind: "comparison.reported",
        data: {
          session: spec.session,
          old: spec.pair[0],
          fresh: spec.pair[1],
          starter: STARTER,
          level: 0.02,
          settled: UNSETTLED,
          ...built.terms,
          ...(folded === null
            ? {}
            : {
                reading: folded.reading,
                versions: [...folded.versions],
                short: [...folded.short],
                aside: [...folded.aside],
                scored: { differences: [...folded.scored.differences] },
                noise:
                  folded.noise === null
                    ? null
                    : { differences: [...folded.noise.differences], judging: folded.noise.judging },
              }),
          ...spec.reportExtra,
        },
      });
      return built;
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
          ...(opts.execJudgeModel === undefined ? {} : { judge: { reviewer: opts.execJudgeModel } }),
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
        const built = roundSolves("g-cap", [prev, "9".repeat(64)], { [capTasks[0] ?? "cap-0"]: "PF PP" });
        for (const ev of built.events.filter((e) => e.kind === "condition.recorded")) pushEvent(ev);
        pushEvent({
          at: AT,
          kind: "comparison.started",
          data: {
            session: "g-cap",
            old: prev,
            fresh: "9".repeat(64),
            starter: STARTER,
            setting: built.terms.setting,
            solves: built.terms.solves,
            level: 0.02,
            cap: opts.cappedTail === true ? { dollars: 12, reserve: 3 } : { dollars: 1000, reserve: 3 },
            tasks: capTasks,
          },
        });
        let billedOnce = false;
        for (const ev of built.events.filter((e) => e.kind !== "condition.recorded")) {
          if (ev.kind === "solve.finished" && !billedOnce) {
            billedOnce = true;
            pushEvent({ ...ev, data: { ...ev.data, billed: 10 } });
          } else {
            pushEvent(ev);
          }
        }
        const firstScored =
          opts.overwrittenWithStopped === undefined
            ? null
            : (() => {
                const fixed = fixedIn(recorded, "g-cap");
                const folded = fixed === null ? null : compared(recorded, fixed, NO_LABELS);
                return {
                  at: AT,
                  kind: "comparison.reported" as const,
                  data: {
                    session: "g-cap",
                    old: prev,
                    fresh: "9".repeat(64),
                    starter: STARTER,
                    level: 0.02,
                    settled: UNSETTLED,
                    ...built.terms,
                    ...(folded === null
                      ? {}
                      : {
                          reading: folded.reading,
                          versions: [...folded.versions],
                          short: [...folded.short],
                          aside: [...folded.aside],
                          scored: { differences: [...folded.scored.differences] },
                          noise:
                            folded.noise === null
                              ? null
                              : { differences: [...folded.noise.differences], judging: folded.noise.judging },
                        }),
                  },
                };
              })();
        if (firstScored !== null) pushEvent(firstScored);
        pushEvent({
          at: AT,
          kind: "comparison.reported",
          data: {
            session: "g-cap",
            old: prev,
            fresh: "9".repeat(64),
            starter: STARTER,
            level: 0.02,
            settled: UNSETTLED,
            ...built.terms,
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
        const built = emitComparison({
          session: "g-lad",
          pair: [prev, "8".repeat(64)],
          tasks: lTasks,
          outcomes: promoOutcomes(lTasks, opts.ladderHideAA === true),
          reportExtra: { ladder: true },
        });
        if (opts.supersededLadder === true) {
          const fixed = fixedIn(recorded, "g-lad");
          const folded = fixed === null ? null : compared(recorded, fixed, NO_LABELS);
          pushEvent({
            at: AT,
            kind: "comparison.reported",
            data: {
              session: "g-lad",
              old: prev,
              fresh: "8".repeat(64),
              starter: STARTER,
              level: 0.02,
              settled: UNSETTLED,
              ...built.terms,
              ...(folded === null
                ? {}
                : {
                    reading: folded.reading,
                    versions: [...folded.versions],
                    short: [...folded.short],
                    aside: [...folded.aside],
                    scored: { differences: [...folded.scored.differences] },
                    noise:
                      folded.noise === null
                        ? null
                        : { differences: [...folded.noise.differences], judging: folded.noise.judging },
                  }),
            },
          });
        }
      }
      if (opts.fakeStage1Screen === true || opts.genuineStage1Screen === true) {
        const sTasks = Array.from({ length: 16 }, (_, i) => `scr-${String(i)}`);
        emitTasks(sTasks, "x-scr");
        const firstEight = sTasks.slice(0, 8);
        const restEight = sTasks.slice(8);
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
          reportExtra:
            opts.fakeStage1Screen === true
              ? {
                  screened: true,
                  reading: "no-step",
                  versions: firstEight,
                  scored: { differences: firstEight.map(() => 0) },
                  noise: { differences: firstEight.map(() => 0), judging: "none" },
                }
              : {
                  screened: true,
                  reading: "no-step",
                  versions: firstEight,
                  scored: { differences: firstEight.map((_, i) => (i < 2 ? -1000 : 0)) },
                  noise: { differences: firstEight.map(() => 0), judging: "none" },
                },
        });
      }
      if (opts.unclearForgedStop !== undefined) {
        const uTasks = Array.from({ length: 9 }, (_, i) => `unc-${String(i)}`);
        emitTasks(uTasks, "x-unc");
        const outcomes: Record<string, string> = {
          [uTasks[0] ?? "unc-0"]: "PF PP",
          ...promoOutcomes(uTasks.slice(1), true),
        };
        const built = roundSolves("g-unc", [prev, "6".repeat(64)], outcomes);
        const conds = built.events.filter((ev) => ev.kind === "condition.recorded");
        const rest = built.events.filter((ev) => ev.kind !== "condition.recorded");
        for (const ev of conds) pushEvent(ev);
        pushEvent({
          at: AT,
          kind: "comparison.started",
          data: {
            session: "g-unc",
            old: prev,
            fresh: "6".repeat(64),
            starter: STARTER,
            setting: built.terms.setting,
            solves: built.terms.solves,
            level: 0.02,
            tasks: uTasks,
          },
        });
        let markedUnclear = false;
        for (const ev of rest) {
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
            session: "g-unc",
            old: prev,
            fresh: "6".repeat(64),
            starter: STARTER,
            level: 0.02,
            settled: UNSETTLED,
            ...built.terms,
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
        const built = roundSolves("g-def", [prev, "4".repeat(64)], outcomes);
        for (const ev of built.events.filter((e) => e.kind === "condition.recorded")) pushEvent(ev);
        pushEvent({
          at: AT,
          kind: "comparison.started",
          data: {
            session: "g-def",
            old: prev,
            fresh: "4".repeat(64),
            starter: STARTER,
            setting: built.terms.setting,
            solves: built.terms.solves,
            level: 0.02,
            defects: 3,
            tasks: dTasks,
          },
        });
        const defectSet = new Set(dTasks.slice(0, defectCount));
        for (const ev of built.events.filter((e) => e.kind !== "condition.recorded")) {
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
            session: "g-def",
            old: prev,
            fresh: "4".repeat(64),
            starter: STARTER,
            level: 0.02,
            settled: UNSETTLED,
            ...built.terms,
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
    const emitMixedAaTail = () => {
      if (opts.omittedMixedAA === undefined) return;
      const four = opts.omittedMixedAA !== "zero";
      const mTasks = Array.from({ length: four ? 8 : 6 }, (_, i) => `mix-${String(i)}`);
      emitTasks(mTasks, "x-mix");
      const built = roundSolves(
        "g-mix",
        [prev, "a".repeat(64)],
        Object.fromEntries(mTasks.map((v) => [v, four ? "PPPP PPPP" : "PP PP"])),
      );
      for (const ev of built.events.filter((e) => e.kind === "condition.recorded")) pushEvent(ev);
      pushEvent({
        at: AT,
        kind: "comparison.started",
        data: {
          session: "g-mix",
          old: prev,
          fresh: "a".repeat(64),
          starter: STARTER,
          setting: latestSetting ?? built.terms.setting,
          solves: built.terms.solves,
          level: 0.02,
          tasks: mTasks,
          objective: { direction: "higher", scale: "unit" },
          judge: { weights: { code: 1, judge: 0, tieBreak: true }, reviewer: model },
        },
      });
      for (const ev of built.events.filter((e) => e.kind !== "condition.recorded")) pushEvent(ev);
      const fixed = fixedIn(recorded, "g-mix");
      if (four && fixed !== null) {
        const left = judgingLeft(recorded, fixed, "mirrored");
        const cast = opts.omittedMixedAA === "partial4" ? left.slice(0, -1) : left;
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
      }
      const folded = fixed === null ? null : compared(recorded, fixed, NO_LABELS);
      pushEvent({
        at: AT,
        kind: "comparison.reported",
        data: {
          session: "g-mix",
          old: prev,
          fresh: "a".repeat(64),
          starter: STARTER,
          level: 0.02,
          settled: UNSETTLED,
          ...built.terms,
          setting: latestSetting ?? built.terms.setting,
          ...(folded === null
            ? {}
            : {
                reading: folded.reading,
                versions: [...folded.versions],
                short: [...folded.short],
                aside: [...folded.aside],
                scored: { differences: [...folded.scored.differences] },
                noise:
                  folded.noise === null
                    ? null
                    : { differences: [...folded.noise.differences], judging: folded.noise.judging },
              }),
        },
      });
    };
    emitExtraTail();
    emitMixedAaTail();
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
        at: AT,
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

  it("requires fresh clean Claude and Codex proofs at top commit, scales by semver tier, and honours explicit waivers", () => {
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

      expect(checkReleaseProofs({ tag: "v0.15.1", headSha: HEAD, proofs: [], waive: null }).ok).toBe(false);
      expect(
        checkReleaseProofs({ tag: "v0.15.1", headSha: HEAD, proofs: [codexOne], waive: null }),
      ).toMatchObject({
        ok: false,
        reasons: [expect.stringContaining("missing fresh claude proof")],
      });
      const patchOk = checkReleaseProofs({
        tag: "v0.15.1",
        headSha: HEAD,
        proofs: [claudeOne, codexOne],
        waive: null,
      });
      expect(patchOk.ok).toBe(true);
      expect(patchOk.lines.join("\n")).toContain("claude/claude-opus-5-5 hhmm");
      expect(patchOk.lines.join("\n")).toContain("openai-codex/gpt-6.2-sol hhmm");

      expect(
        checkReleaseProofs({ tag: "v0.16.0", headSha: HEAD, proofs: [claudeOne, codexOne], waive: null }).ok,
      ).toBe(false);
      expect(
        checkReleaseProofs({ tag: "v0.16.0", headSha: HEAD, proofs: [claudeTwo, codexTwo], waive: null }).ok,
      ).toBe(true);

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
      expect(
        checkReleaseProofs({
          tag: "v1.0.0",
          headSha: HEAD,
          proofs: [claudeSixA, claudeSixB, codexSixA, codexSixB],
          waive: null,
        }),
      ).toMatchObject({
        ok: false,
        reasons: [expect.stringContaining("claude proofs cover 1 domain; v1.0.0 requires >= 2")],
      });
      expect(
        checkReleaseProofs({
          tag: "v1.0.0",
          headSha: HEAD,
          proofs: [claudeSixA, claudeSixTruss, codexSixA, codexSixB],
          waive: null,
        }).ok,
      ).toBe(true);

      const hostile: readonly [string, Parameters<typeof writeProofRun>[1], RegExp][] = [
        ["seeded", { family: "claude", seeded: true }, /seeded run/u],
        ["dirty", { family: "claude", dirty: true }, /uncommitted changes/u],
        ["wrong-sha", { family: "claude", commit: OTHER }, /not stack top/u],
        ["mixed", { family: "openai-codex", mixedReviewer: true }, /mixed model providers/u],
        [
          "wrong-model",
          { family: "openai-codex", modelOverride: "openai-codex/gpt-6.2-astra" },
          /does not match policy/u,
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
          /executed build\.started on .*\/medium, expected policy .*\/high/u,
        ],
        [
          "exec-referee-effort",
          { family: "claude", execRefereeEffort: "high" },
          /executed referee\.pair on .*\/high, expected policy .*\/medium/u,
        ],
        [
          "exec-finding-effort",
          { family: "claude", execFindingEffort: "high" },
          /executed referee\.finding on .*\/high, expected policy .*\/medium/u,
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
          "wrong-effort",
          { family: "claude", efforts: ["xhigh", "xhigh", "high", "high"] },
          /seat efforts are xhigh\/xhigh\/high\/high, expected policy high\/high\/medium\/medium/u,
        ],
        [
          "bogus-effort",
          { family: "claude", efforts: ["huge", "high", "medium", "medium"] },
          /seat efforts are huge\/high\/medium\/medium, expected policy high\/high\/medium\/medium/u,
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
          "omitted-mixed-aa",
          { family: "claude", confirmed: 2, omittedMixedAA: "zero" },
          /omitted mirrored A\/A judging/u,
        ],
        [
          "partial-4solve-aa",
          { family: "claude", confirmed: 2, omittedMixedAA: "partial4" },
          /omitted mirrored A\/A judging/u,
        ],
      ];
      const complete4Ok = writeProofRun(join(root, "complete-4solve-aa"), {
        family: "claude",
        confirmed: 2,
        domain: "truss",
        omittedMixedAA: "complete4",
      });
      expect(
        checkReleaseProofs({ tag: "v0.16.0", headSha: HEAD, proofs: [complete4Ok, codexTwo], waive: null })
          .ok,
      ).toBe(true);
      const cappedOk = writeProofRun(join(root, "capped-after-two"), {
        family: "claude",
        confirmed: 2,
        domain: "truss",
        cappedTail: true,
      });
      expect(
        checkReleaseProofs({ tag: "v0.16.0", headSha: HEAD, proofs: [cappedOk, codexTwo], waive: null }).ok,
      ).toBe(true);
      const settledOk = writeProofRun(join(root, "settled-starter"), {
        family: "claude",
        confirmed: 1,
        domain: "buffer",
        settledStarter: true,
      });
      expect(
        checkReleaseProofs({ tag: "v0.15.1", headSha: HEAD, proofs: [settledOk, codexOne], waive: null }).ok,
      ).toBe(true);
      const genuineScreenOk = writeProofRun(join(root, "genuine-stage1-screen"), {
        family: "claude",
        confirmed: 1,
        domain: "buffer",
        genuineStage1Screen: true,
      });
      expect(
        checkReleaseProofs({
          tag: "v0.15.1",
          headSha: HEAD,
          proofs: [genuineScreenOk, codexOne],
          waive: null,
        }).ok,
      ).toBe(true);
      const laterDisputeOk = writeProofRun(join(root, "later-dispute-no-step"), {
        family: "claude",
        confirmed: 2,
        domain: "truss",
        laterDisputeOverlap: "no-step",
      });
      expect(
        checkReleaseProofs({
          tag: "v0.16.0",
          headSha: HEAD,
          proofs: [laterDisputeOk, codexTwo],
          waive: null,
        }),
      ).toMatchObject({ ok: true, reasons: [] });
      const settledDefectStopOk = writeProofRun(join(root, "settled-defect-stop"), {
        family: "claude",
        confirmed: 2,
        domain: "truss",
        defectStopTail: "settled-valid",
      });
      expect(
        checkReleaseProofs({
          tag: "v0.16.0",
          headSha: HEAD,
          proofs: [settledDefectStopOk, codexTwo],
          waive: null,
        }),
      ).toMatchObject({ ok: true, reasons: [] });
      const postFreezeSame = writeProofRun(join(root, "post-freeze-same"), {
        family: "claude",
        confirmed: 1,
        domain: "buffer",
        postFreezeRecheck: "same",
      });
      expect(
        checkReleaseProofs({ tag: "v0.15.1", headSha: HEAD, proofs: [postFreezeSame, codexOne], waive: null })
          .ok,
      ).toBe(true);
      const priorNoStepOk = writeProofRun(join(root, "prior-no-step-ok"), {
        family: "claude",
        confirmed: 1,
        domain: "buffer",
        priorNoStepBeforeStep: true,
      });
      expect(
        checkReleaseProofs({ tag: "v0.15.1", headSha: HEAD, proofs: [priorNoStepOk, codexOne], waive: null })
          .ok,
      ).toBe(true);
      const repromoOverride = writeProofRun(join(root, "repromo-override"), {
        family: "claude",
        confirmed: 1,
        domain: "buffer",
        repromoteA: "override",
      });
      expect(
        checkReleaseProofs({
          tag: "v0.16.0",
          headSha: HEAD,
          proofs: [repromoOverride, codexTwo],
          waive: null,
        }),
      ).toMatchObject({
        ok: false,
        reasons: [expect.stringContaining("claude proof reached 1/2 confirmed promotions")],
      });
      const repromoSupported = writeProofRun(join(root, "repromo-supported"), {
        family: "claude",
        confirmed: 1,
        domain: "buffer",
        repromoteA: "supported",
      });
      expect(
        checkReleaseProofs({
          tag: "v0.16.0",
          headSha: HEAD,
          proofs: [repromoSupported, codexTwo],
          waive: null,
        }).ok,
      ).toBe(true);
      for (const [name, opts, pattern] of hostile) {
        const bad = writeProofRun(join(root, name), opts);
        const res = checkReleaseProofs({
          tag: "v0.15.1",
          headSha: HEAD,
          proofs: [bad, codexOne],
          waive: null,
        });
        expect(res.ok).toBe(false);
        expect(res.reasons.join("\n")).toMatch(pattern);
      }

      expect(checkReleaseProofs({ tag: "v0.15.1", headSha: HEAD, proofs: [], waive: "   " }).ok).toBe(false);
      expect(
        checkReleaseProofs({ tag: "v0.15.1", headSha: HEAD, proofs: [], waive: "operator emergency patch" }),
      ).toMatchObject({
        ok: true,
        lines: ["release proof gate waived for v0.15.1: operator emergency patch"],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
