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
import { asRecord, type JsonObject } from "../src/meta/json-shape.ts";
import { hostname, tmpdir } from "../src/meta/os.ts";
import { capturedExecPath, runtimeProcess } from "../src/meta/process.ts";
import { join } from "../src/meta/path.ts";
import { runCaptured } from "../src/meta/subprocess.ts";
import { holdAlone, sayingPulls } from "../tools/runtime/landing.ts";
import { checkReleaseProofs } from "../tools/runtime/release-proof.ts";
import { testsNear } from "../tools/runtime/gate.ts";
import { compared, fixedIn, NO_LABELS, UNSETTLED } from "../src/campaign/comparison.ts";
import { settleReading } from "../src/campaign/round.ts";
import { checkerDigest } from "../src/kernel/acceptance.ts";
import { append, type EventKind, type LogEvent } from "../src/kernel/log.ts";
import { ranUnder } from "../src/kernel/solves.ts";
import { roundSolves } from "./helpers/logged-round.ts";
import { afterAll, describe, expect, it } from "bun:test";
import { execTextSync, spawnTextSync } from "./helpers/bun-spawn-sync.ts";
import { fakeBun, gatesRun, wherePassesRan } from "./helpers/fake-bun.ts";
import { containing } from "./helpers/matchers.ts";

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

it("rejects an invalid intermediate commit even when the outgoing tip is clean", () => {
  const { work, git } = sandbox();
  const hook = join(import.meta.dir, "..", "tools/runtime/pre-push.ts");
  const check = (sha: string) =>
    spawnTextSync(capturedExecPath, [hook], {
      cwd: work,
      stdin: `refs/heads/topic ${sha} refs/heads/topic ${second}\n`,
    });
  expect(check("0".repeat(40)).status).toBe(0);
  writeFileSync(join(work, "README.md"), "trailing space \n");
  git("commit", "-qam", "broken");
  const broken = git("rev-parse", "HEAD");
  writeFileSync(join(work, "README.md"), "clean\n");
  git("commit", "-qam", "clean");
  const refused = check(git("rev-parse", "HEAD"));
  expect(refused.status).toBe(1);
  expect(refused.stderr).toContain(short(broken));
});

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
      `${red}idle-wall: retrying 1 unfinished file(s) one at a time in one fresh process: test/two.test.ts`,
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
    const waiting = holdAlone(apart.clone, () => undefined, 20, { note: "#4 sanitizing", over: () => false });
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
      { note: "#6 sanitizing", over },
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
      writeFileSync(join(root, "test", "a.test.ts"), '#!/usr/bin/env bun\nexport { b } from "../src/b";\n');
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

describe("release proofs", () => {
  const [HEAD, STARTER] = ["a".repeat(40), "1".repeat(64)];
  const AT = "2026-12-09T00:00:00.000Z";
  const CHECKER = { contract: "c-hash", checks: "k-hash", tools: "t-hash" };
  const MODELS = {
    claude: "claude/claude-opus-5-5",
    "openai-codex": "openai-codex/gpt-6.3-astra",
    antigravity: "antigravity/gemini-4-neon",
    openrouter: "openrouter/deepseek/deepseek-v4.1-flash-1017",
    faux: "faux/sim-model",
  };
  type Outcomes = Readonly<Record<string, string>>;
  interface Campaign {
    readonly emit: (kind: EventKind, data: JsonObject) => void;
    readonly compare: (
      session: string,
      pair: readonly [string, string],
      outcomes: Outcomes,
      stopped?: "not-scored" | "check-defects",
    ) => void;
    readonly promote: (harness: string, from: string) => void;
  }
  interface ProofRun {
    readonly family?: keyof typeof MODELS;
    readonly confirmed?: number;
    readonly domain?: string;
    readonly project?: string;
    readonly commit?: string;
    readonly promoted?: readonly string[];
    readonly after?: Outcomes;
    readonly tail?: (campaign: Campaign) => void;
    readonly edits?: Partial<Record<EventKind, (data: JsonObject) => JsonObject | null>>;
    readonly settle?: (log: string, recorded: readonly LogEvent[]) => void;
    readonly late?: true;
  }
  const spelled = (prefix: string, ...each: readonly string[]): Outcomes =>
    Object.fromEntries(
      Array.from({ length: 6 }, (_, i) => [`${prefix}-${String(i)}`, each[i % each.length] ?? ""]),
    );
  const harnessOf = (nth: number) => String(nth + 1).repeat(64);
  const solvesOf = (recorded: readonly LogEvent[], session: string, harness: string, outcome: string) =>
    ranUnder(recorded).flatMap(({ id, start, under, ending }) =>
      start.comparison === session && under.harness === harness && ending?.outcome === outcome ? [id] : [],
    );

  function writeProofRun(name: string, run: ProofRun = {}): string {
    const { family = "claude", confirmed = 1, domain = "buffer", promoted = ["PF PP"] } = run;
    const recorded: LogEvent[] = [];
    const emit = (kind: EventKind, data: JsonObject) => {
      recorded.push({ at: new Date(Date.parse(AT) + 2 * recorded.length).toISOString(), kind, data });
    };
    const compare: Campaign["compare"] = (session, [old, fresh], outcomes, stopped) => {
      const { events, terms } = roundSolves(session, [old, fresh], outcomes);
      const { setting, solves, versions: tasks } = terms;
      const known = new Set(recorded.map(({ data }) => data.version));
      for (const version of tasks.filter((task) => !known.has(task))) {
        const task = { taskId: version, family: "f", publicInput: {}, hidden: null };
        emit("task.proposed", { version, taskId: version, task, session: `x-${session}` });
        emit("task.gate", { version, gate: 1, outcome: "passed" });
      }
      const started = { session, old, fresh, starter: STARTER, level: 0.02, setting, solves };
      recorded.push(...events.filter(({ kind }) => kind === "condition.recorded"));
      emit("comparison.started", { ...started, tasks });
      for (const { kind, data } of events.filter((one) => one.kind !== "condition.recorded")) {
        emit(kind, data);
        if (asRecord(data.ending)?.kind === "rejected")
          emit("referee.finding", { solve: data.solve ?? "", ruling: "solver-fail" });
      }
      const fixed = fixedIn(recorded, session);
      if (fixed === null) throw new Error("missing fixture comparison terms");
      const { reading, versions, scored, noise } = compared(recorded, fixed, NO_LABELS);
      emit("comparison.reported", {
        ...started,
        settled: UNSETTLED,
        ...(stopped === undefined
          ? {
              reading,
              versions,
              scored: { differences: scored.differences },
              noise: noise === null ? null : { differences: noise.differences, judging: noise.judging },
            }
          : { reading: stopped, versions: [], scored: null, noise: null }),
      });
    };
    const promote: Campaign["promote"] = (harness, from) => emit("harness.promoted", { harness, from });
    const seat = { model: MODELS[family], effort: "high" };
    emit("campaign.opened", {
      project: run.project ?? domain,
      prompt: domain,
      seats: { builder: seat, examiner: seat, reviewer: seat },
      solver: { ...seat, effort: "medium" },
    });
    emit("referee.draft", {
      session: "d-1",
      verdict: "sound",
      instrumentDigest: checkerDigest(CHECKER),
      model: seat.model,
    });
    emit("exam.drafted", { session: "d-1", draft: { checks: [{ id: "c0" }] } });
    emit("checker.read", { ...CHECKER, rows: [{ id: "c0", instrument: "author" }], admitted: ["c0"] });
    emit("contract.frozen", { ...CHECKER, admitted: ["c0"] });
    for (let nth = 1; nth <= confirmed; nth += 1) {
      const [from, next, tag] = [harnessOf(nth - 1), harnessOf(nth), String(nth)];
      compare(`g-${tag}a`, [from, next], spelled(`p-${tag}`, ...promoted));
      promote(next, from);
      compare(`g-${tag}s`, [next, STARTER], run.after ?? spelled(`c-${tag}`, "PP FF"));
    }
    run.tail?.({ emit, compare, promote });
    const written = recorded.flatMap((event) => {
      const edit = run.edits?.[event.kind];
      const data = edit === undefined ? event.data : edit(event.data);
      return data === null ? [] : [JSON.stringify({ ...event, data })];
    });
    const dir = join(fixture, "proofs", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "log.jsonl"), `${written.join("\n")}\n`);
    run.settle?.(join(dir, "log.jsonl"), recorded);
    const started = Date.parse(recorded.find(({ kind }) => kind === "comparison.started")?.at ?? AT);
    const receipt = {
      at: run.late ? new Date(started + 1).toISOString() : AT,
      commit: run.commit ?? HEAD,
      dirty: false,
    };
    writeFileSync(join(dir, "launch-run-1.json"), JSON.stringify(receipt));
    return dir;
  }
  const check = (tag: string, proofs: readonly string[], waiveProof: string | null = null) =>
    checkReleaseProofs({ tag, headSha: HEAD, proofs, waiveProof });

  it("scales the bar by version, reads each campaign once at its longest copy, and blocks a major release until waived", () => {
    const cell = (
      family: "claude" | "openai-codex",
      domain: string,
      confirmed: number,
      project = `${domain}-run-1`,
    ) =>
      writeProofRun(`${family}-${domain.replaceAll(" ", "-")}-${String(confirmed)}-${project}`, {
        family,
        domain,
        confirmed,
        project,
      });
    const [claudeOne, codexOne] = [cell("claude", "buffer", 1), cell("openai-codex", "buffer", 1)];
    const [claudeTwo, codexTwo] = [cell("claude", "buffer", 2), cell("openai-codex", "buffer", 2)];
    const [claudeTruss, codexTruss] = [cell("claude", "truss", 2), cell("openai-codex", "truss", 2)];
    const others = (["antigravity", "openrouter"] as const).map((family) =>
      writeProofRun(family, {
        family,
        tail: ({ emit }) => {
          const seat = { model: MODELS[family], effort: "high" };
          const seats = { builder: { ...seat, effort: "low" }, examiner: seat, reviewer: seat };
          emit("campaign.opened", {
            project: "buffer",
            prompt: "buffer",
            seats,
            solver: { ...seat, effort: "medium" },
          });
        },
      }),
    );
    const overturned = writeProofRun("overturned-copy", {
      project: "buffer-run-1",
      settle: (log, recorded) => {
        const passes = solvesOf(recorded, "g-1a", harnessOf(1), "pass").slice(0, 6);
        settleReading(log, "g-1a", new Map(), new Map(passes.map((id) => [id, "wrong"] as const)));
      },
    });
    const single = "confirmed promotions in a single campaign";
    const cases: readonly (readonly [string, readonly string[], readonly string[]])[] = [
      ["v0.15.1", [claudeOne, codexOne, ...others], []],
      ["v0.15.1", [codexOne], ["missing fresh claude proof"]],
      ["v0.15.1", [claudeOne, overturned, codexOne], ["claude proof reached 0/1"]],
      ["v0.15.1", [overturned, claudeOne, codexOne], ["claude proof reached 0/1"]],
      ["v0.16.0", [claudeOne, codexTwo], ["claude proof reached 1/2"]],
      ["v0.16.0", [claudeTwo, claudeOne, codexTwo], []],
      ["v0.16.0", [claudeOne, claudeTwo, codexTwo], []],
      ["v1.0.0", [claudeTwo, claudeTruss, codexTwo, codexTruss], []],
      [
        "v1.0.0",
        [claudeTwo, cell("claude", "truss", 1), codexTwo, codexTruss],
        [`claude proofs cover 1 domain with >= 2 ${single}`],
      ],
      [
        "v1.0.0",
        [claudeOne, cell("claude", "truss", 1), codexTwo, codexTruss],
        [`claude proof reached at most 1/2 ${single}`],
      ],
      [
        "v1.0.0",
        [claudeTwo, cell("claude", "buffer prompt two", 2, "buffer-run-2"), codexTwo, codexTruss],
        ["claude proofs cover 1 domain"],
      ],
      [
        "v1.0.0",
        [claudeTwo, cell("claude", "buffer", 2, "another-name"), codexTwo, codexTruss],
        ["claude proofs cover 1 domain"],
      ],
      [
        "v1.0.0",
        [claudeTwo, claudeTruss, cell("openai-codex", "kernel", 2), cell("openai-codex", "seating", 2)],
        ["proofs share 0 domains across claude + openai-codex"],
      ],
    ];
    for (const [tag, proofs, notes] of cases) {
      const read = check(tag, proofs);
      expect(read.notes).toEqual(notes.map((note) => containing(note)));
      expect(read).toMatchObject({ met: notes.length === 0, blocking: tag === "v1.0.0" && notes.length > 0 });
      expect(read.lines.some((line) => line.includes("inter-run spread"))).toBe(
        notes.length === 0 && tag !== "v0.15.1",
      );
    }
    expect(check("v0.15.1", [claudeOne, codexOne, ...others]).verified).toEqual(
      [
        `${MODELS.claude} high`,
        `${MODELS["openai-codex"]} high`,
        `${MODELS.antigravity} high then low`,
        `${MODELS.openrouter} high then low`,
      ].map((seats) => containing(`(${seats}/high/high/medium): 1 confirmed promotion at`)),
    );
    expect(check("v1.0.0", [])).toMatchObject({ met: false, blocking: true, waived: false });
    const freshProof = writeProofRun("fresh-incumbent-proof", {
      confirmed: 0,
      edits: { "campaign.opened": (data) => ({ ...data, freshIncumbent: true }) },
      tail: ({ emit, compare, promote }) => {
        emit("build.checkpoint", { harness: harnessOf(1), incumbent: STARTER });
        compare("g-1a", [STARTER, harnessOf(1)], spelled("p-1", "PF PP"));
        promote(harnessOf(1), STARTER);
      },
    });
    const freshChecked = check("v0.15.1", [freshProof, codexOne]);
    expect(freshChecked).toMatchObject({ met: true });
    expect(freshChecked.verified[0]).toContain("1 fresh promotion at");
    const staleFreshProof = writeProofRun("fresh-incumbent-pre-checkpoint", {
      confirmed: 0,
      edits: { "campaign.opened": (data) => ({ ...data, freshIncumbent: true }) },
      tail: ({ emit, compare, promote }) => {
        const outcomes = spelled("p-1", "PF PP");
        for (const version of Object.keys(outcomes)) {
          const task = { taskId: version, family: "f", publicInput: {}, hidden: null };
          emit("task.proposed", { version, taskId: version, task, session: "x-pre" });
          emit("task.gate", { version, gate: 1, outcome: "passed" });
        }
        emit("build.checkpoint", { harness: harnessOf(1), incumbent: STARTER });
        compare("g-1a", [STARTER, harnessOf(1)], outcomes);
        promote(harnessOf(1), STARTER);
      },
    });
    expect(check("v0.15.1", [staleFreshProof, codexOne])).toMatchObject({ met: false });
    const waived = check("v1.0.0", [], "operator approved dry run");
    expect(waived).toMatchObject({ met: false, blocking: false, waived: true });
    expect(waived.lines[0]).toContain("waived via --waive-proof (operator approved dry run)");
  });

  it("counts a promotion only while a held-out step and its unseen starter read both stand under today's rulings", () => {
    const codex = writeProofRun("codex", { family: "openai-codex" });
    const sound = "recommended bar met";
    const none = "claude proof reached 0/1 confirmed promotions";
    const without = (seat: string) => (data: JsonObject) => ({
      ...data,
      seats: Object.fromEntries(Object.entries(asRecord(data.seats) ?? {}).filter(([name]) => name !== seat)),
    });
    const more = (extra: JsonObject) => (data: JsonObject) => ({ ...data, ...extra });
    const rows = (...instruments: readonly string[]) =>
      more({ rows: instruments.map((instrument, i) => ({ id: `c${String(i)}`, instrument })) });
    const disputed = (task: string, late = "PF PP", by = "settled"): Pick<ProofRun, "tail" | "settle"> => ({
      tail: ({ compare, emit }) => {
        compare("g-late", [harnessOf(1), harnessOf(8)], { [task]: "PF PP", ...spelled("late", late) });
        if (by === "retired") emit("task.state", { version: task, state: "refused", by: "examiner" });
      },
      settle: (log, recorded) => {
        const [rejected = ""] = solvesOf(recorded, "g-late", harnessOf(1), "fail");
        if (by === "auditor") append(log, "referee.finding", { solve: rejected, ruling: "check-defect" });
        else settleReading(log, "g-late", new Map([[rejected, "check-defect"]]));
      },
    });
    const claude = { model: MODELS.claude, effort: "high" };
    const reopened = (over: JsonObject): ProofRun => ({
      tail: ({ emit }) => {
        const seats = { builder: claude, examiner: claude, reviewer: claude };
        emit("campaign.opened", {
          project: "buffer",
          seats,
          solver: { ...claude, effort: "medium" },
          ...over,
        });
      },
    });
    const cases: Readonly<Record<string, readonly [ProofRun, string]>> = {
      "another commit": [{ commit: "b".repeat(40) }, "not stack top"],
      "receipt after the run began": [{ late: true }, "post-dates"],
      "two families": [
        { edits: { "referee.draft": more({ model: MODELS["openai-codex"] }) } },
        "mixed model providers (claude, openai-codex)",
      ],
      "solver changed on reopening": [
        reopened({ solver: { ...claude, effort: "high" } }),
        "the solver changed",
      ],
      "reviewer changed on reopening": [
        reopened({
          seats: {
            builder: claude,
            examiner: claude,
            reviewer: { ...claude, model: MODELS["openai-codex"] },
          },
        }),
        "mixed model providers",
      ],
      "synthetic model": [{ family: "faux" }, "synthetic faux provider"],
      "no solver": [{ edits: { "campaign.opened": more({ solver: null }) } }, "missing seat record"],
      ...Object.fromEntries(
        ["builder", "examiner", "reviewer"].map((seat) => [
          `no ${seat}`,
          [{ edits: { "campaign.opened": without(seat) } }, "missing seat record"] as const,
        ]),
      ),
      unfrozen: [{ edits: { "contract.frozen": () => null } }, "never frozen"],
      "frozen with a fault": [{ edits: { "contract.frozen": more({ faults: 1 }) } }, "frozen despite faults"],
      "frozen on the operator's word": [
        { edits: { "contract.frozen": more({ despite: "accepted" }) } },
        "frozen despite faults",
      ],
      "no audit": [{ edits: { "referee.draft": () => null } }, "no independent audit"],
      "unsound audit": [{ edits: { "referee.draft": more({ verdict: "unsound" }) } }, "did not return sound"],
      "another exam audited": [
        { edits: { "referee.draft": more({ instrumentDigest: "older" }) } },
        "audited exam instrument differs",
      ],
      "unadmitted check": [
        { edits: { "checker.read": rows("author", "author") } },
        "unadmitted instrument(s): c1",
      ],
      "unadmitted judge": [
        { edits: { "checker.read": rows("author", "judge") } },
        "unadmitted instrument(s): c1",
      ],
      "no powered control": [{ promoted: ["FF PP"] }, "no powered A/A control"],
      "false control": [{ promoted: ["FP PP", "PF PP"] }, "A/A false step"],
      reverted: [
        {
          tail: ({ emit }) => {
            emit("harness.reverted", { harness: STARTER });
          },
        },
        "recorded 1 revert",
      ],
      "promoted on the operator's word": [
        { edits: { "harness.promoted": more({ despite: "override" }) } },
        none,
      ],
      "step on today's labels alone": [
        { edits: { "comparison.reported": more({ reading: "no-step" }) } },
        none,
      ],
      "found faulty after the freeze": [
        {
          tail: ({ emit }) => {
            emit("checker.read", { ...CHECKER, rows: [], faults: ["c0 gives two verdicts on one answer"] });
          },
        },
        "read faulty later",
      ],
      "gain on the promotion's own tasks alone": [
        { after: { ...spelled("p-1", "PP FF"), ...spelled("c-1", "PP PP") } },
        none,
      ],
      "unseen gain lost to a later defect": [
        { after: { ...spelled("p-1", "PP FF"), ...spelled("c-1", "PP FF") }, ...disputed("c-1-0") },
        none,
      ],
      "control task found defective later": [disputed("p-1-0", "PP PP"), "no powered A/A control"],
      "promotion task found defective later": [disputed("p-1-0"), none],
      "unseen task found defective later": [disputed("c-1-0"), none],
      "unseen task the Auditor found defective later": [disputed("c-1-0", "PF PP", "auditor"), none],
      "retired task found defective later": [disputed("c-1-0", "PF PP", "retired"), none],
      "unrelated task found defective later": [disputed("late-0"), sound],
      "starter passes on one task found wrong": [
        {
          settle: (log, recorded) => {
            const passes = solvesOf(recorded, "g-1s", harnessOf(1), "pass").slice(0, 2);
            settleReading(log, "g-1s", new Map(), new Map(passes.map((id) => [id, "wrong"] as const)));
          },
        },
        none,
      ],
      "step that stands on reference passes found wrong": [
        {
          promoted: ["PP PP"],
          settle: (log, recorded) => {
            const oneEach = new Map(
              ranUnder(recorded).flatMap(({ id, start, under }) =>
                start.comparison === "g-1a" && under.harness === harnessOf(0)
                  ? [[under.task, id] as const]
                  : [],
              ),
            );
            settleReading(
              log,
              "g-1a",
              new Map(),
              new Map([...oneEach.values()].map((id) => [id, "wrong"] as const)),
            );
          },
        },
        sound,
      ],
      "comparison stopped at its cap": [
        {
          tail: ({ compare }) =>
            compare("g-cap", [harnessOf(1), harnessOf(8)], spelled("cap", "FP PP", "PF PP"), "not-scored"),
        },
        sound,
      ],
      "starter read stopped on check defects, then read again": [
        {
          confirmed: 0,
          tail: ({ compare, promote }) => {
            compare("g-1a", [harnessOf(0), harnessOf(1)], spelled("p-1", "PF PP"));
            promote(harnessOf(1), harnessOf(0));
            const early = { "c-1-0": "PP FF", "c-1-1": "PP FF" };
            compare("g-1s", [harnessOf(1), STARTER], early, "check-defects");
            compare("g-2s", [harnessOf(1), STARTER], spelled("c-2", "PP FF"));
          },
        },
        sound,
      ],
    };
    for (const [name, [run, said]] of Object.entries(cases)) {
      const read = check("v0.15.1", [writeProofRun(name.replaceAll(/\W+/gu, "-"), run), codex]);
      expect(read.lines.join("\n"), name).toContain(said);
      expect(read.met, name).toBe(said === sound);
    }
  });

  it("needs a promotion of its own step for each starter read of a harness promoted twice", () => {
    const codex = writeProofRun("codex-twice", { family: "openai-codex", confirmed: 2 });
    for (const step of ["own", "earlier", "none"]) {
      const again = writeProofRun(`promoted-again-${step}`, {
        tail: ({ compare, promote }) => {
          const [kept, between] = [harnessOf(1), harnessOf(2)];
          promote(between, kept);
          if (step === "earlier") {
            compare("g-earlier", [between, kept], spelled("e", "PF PP"));
            promote(kept, between);
            promote(between, kept);
          }
          compare("g-again", [between, kept], spelled("again", step === "own" ? "PF PP" : "PP PP"));
          promote(kept, between);
          compare("g-2s", [kept, STARTER], spelled("c-2", "PP FF"));
        },
      });
      expect(check("v0.16.0", [again, codex]).met, step).toBe(step === "own");
    }
  });

  it("rejects observed responseModel degradation and unaudited or tampered checker extensions in release proofs", () => {
    const codex = writeProofRun("codex-ext-ok", { family: "openai-codex", confirmed: 1 });
    const degraded = writeProofRun("claude-degraded-model", {
      family: "claude",
      confirmed: 1,
      tail: ({ emit }) => {
        emit("solve.turn", { solve: "s-deg", turn: 1, stopReason: "stop", responseModel: "claude-opus-5-5" });
        emit("solve.finished", {
          solve: "s-deg",
          ending: { outcome: "pass" },
          responseModels: ["claude-opus-5-5", "claude-sonnet-5-5"],
        });
      },
    });
    expect(check("v0.16.1", [degraded, codex]).notes.join("\n")).toContain(
      "observed responseModel claude-sonnet-5-5",
    );
    const errorTurn = writeProofRun("claude-error-turn-model", {
      family: "claude",
      confirmed: 1,
      tail: ({ emit }) => {
        emit("solve.turn", {
          solve: "s-err",
          turn: 1,
          stopReason: "error",
          responseModel: "claude-sonnet-5-5",
        });
        emit("solve.finished", {
          solve: "s-err",
          ending: { outcome: "pass" },
          responseModels: ["claude-sonnet-5-5"],
        });
      },
    });
    expect(check("v0.16.1", [errorTurn, codex]).met).toBe(true);

    const unadmittedTask = writeProofRun("claude-unadmitted-ext", {
      family: "claude",
      confirmed: 1,
      tail: ({ emit }) => {
        emit("task.proposed", { version: "v-ext", taskId: "x-1-001", checker: "e".repeat(64) });
      },
    });
    const badExt = check("v0.16.1", [unadmittedTask, codex]);
    expect(badExt.met).toBe(false);
    expect(badExt.notes.join("\n")).toContain("unadmitted task checker");

    const tornProof = writeProofRun("claude-torn-tail", { family: "claude", confirmed: 1 });
    writeFileSync(
      join(tornProof, "log.jsonl"),
      `${readFileSync(join(tornProof, "log.jsonl"), "utf8")}{"at":"`,
    );
    const tornRead = check("v0.16.1", [tornProof, codex]);
    expect(tornRead.met).toBe(false);
    expect(tornRead.notes.join("\n")).toContain("torn trailing line");

    const swapped = [
      writeProofRun("claude-dom-a", {
        family: "claude",
        confirmed: 2,
        edits: { "campaign.opened": (d) => ({ ...d, project: "buffer-a", prompt: "prompt alpha" }) },
      }),
      writeProofRun("claude-dom-b", {
        family: "claude",
        confirmed: 2,
        edits: { "campaign.opened": (d) => ({ ...d, project: "truss-b", prompt: "prompt beta" }) },
      }),
      writeProofRun("codex-dom-a", {
        family: "openai-codex",
        confirmed: 2,
        edits: { "campaign.opened": (d) => ({ ...d, project: "truss-b", prompt: "prompt alpha" }) },
      }),
      writeProofRun("codex-dom-b", {
        family: "openai-codex",
        confirmed: 2,
        edits: { "campaign.opened": (d) => ({ ...d, project: "buffer-a", prompt: "prompt beta" }) },
      }),
    ];
    const swapRead = check("v1.0.0", swapped);
    expect(swapRead.met).toBe(false);
    expect(swapRead.blocking).toBe(true);
    expect(swapRead.notes.join("\n")).toContain("share 0 domains");
  });
});
