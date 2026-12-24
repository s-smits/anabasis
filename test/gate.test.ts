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
import { hostname, tmpdir } from "../src/meta/os.ts";
import { capturedExecPath, runtimeProcess } from "../src/meta/process.ts";
import { join } from "../src/meta/path.ts";
import { runCaptured } from "../src/meta/subprocess.ts";
import { holdAlone, sayingPulls } from "../tools/runtime/landing.ts";
import { testsNear } from "../tools/runtime/gate.ts";
import { afterAll, describe, expect, it } from "bun:test";
import { execTextSync } from "./helpers/bun-spawn-sync.ts";
import { fakeBun, gatesRun, logLines, wherePassesRan } from "./helpers/fake-bun.ts";
import { gatedRepo, gitAt, grown, short } from "./helpers/gated-repo.ts";
import { lay } from "./helpers/lay.ts";

const REPO = join(import.meta.dir, "..");
const fixture = mkdtempSync(join(tmpdir(), "ana-gate-"));
const template = join(fixture, "template-work");
const bin = join(fixture, "bin");
mkdirSync(bin);
const fake = fakeBun(bin, join(fixture, "unused.log"));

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
const ownDriver = driverOf(join(REPO, "tools", "runtime", "gate.ts"));
const { source, second } = gatedRepo(template);

afterAll(() => rmSync(fixture, { recursive: true, force: true }));

const landing = [`${source}:static`, `${second}:whole`];

function sandbox() {
  const dir = mkdtempSync(join(fixture, "case-"));
  const [work, log] = [join(dir, "work"), join(dir, "gates.log")];
  cpSync(template, work, { recursive: true });
  const proves = async (
    status: number,
    pairs: readonly string[],
    env: Record<string, string> = {},
    driver = ownDriver,
  ) => {
    const result = await runCaptured([capturedExecPath, driver, ...pairs], {
      cwd: work,
      env: { ...Bun.env, ANA_GATE_FRESH: "", ...fake, ANA_FAKE_LOG: log, ...env },
    });
    expect(result.exitCode, result.stderr).toBe(status);
    return { said: result.stderr, last: result.stderr.trimEnd().split("\n").at(-1) ?? "" };
  };
  return {
    proves,
    git: gitAt(work),
    grown: (from: string, files: Readonly<Record<string, string>>) => grown(work, from, files),
    gates: () => gatesRun(log),
    places: () => wherePassesRan(log),
    stepsOver: (sha: string): string[] =>
      logLines(log).flatMap((row) => (row.startsWith(`${sha}\t`) ? [row.split("\t")[1] ?? ""] : [])),
    clear: () => rmSync(log, { force: true }),
    passes: join(work, ".git", "ana-gate-passed"),
  };
}

describe.concurrent("proveCommits", () => {
  it("gives a static pass its steps and nearby tests, and a whole pass the suite", async () => {
    const { proves, gates, stepsOver } = sandbox();
    await proves(0, landing);
    expect(gates()).toEqual([`${source} test/owner.test.ts`, `${second} suite`]);
    const ran = stepsOver(source);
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
    const box = sandbox();
    const said = "/** The owner, said once. */\n";
    const comment = box.grown(source, { "src/owner.ts": `${said}export const owner = 2;\n` });
    const code = box.grown(comment, { "src/owner.ts": `${said}export const owner = 3;\n` });
    await box.proves(0, [`${comment}:static`, `${code}:static`]);
    expect(box.gates()).toEqual([`${comment} -`, `${code} test/owner.test.ts`]);
  });

  it("runs the UI's whole gate over the UI, its tests within three imports over what it imports, and nothing over the rest", async () => {
    const { proves, git, grown: grow, stepsOver, clear, passes } = sandbox();
    const reads = (path: string) => `import "${path}";\n`;
    const [ui, b] = ["packages/ui/test", reads("../../../src/b.ts")];
    const held = grow(second, {
      "packages/ui/package.json": "{}\n",
      [`${ui}/browser-page.test.ts`]: b,
      [`${ui}/deep.test.ts`]: reads("./h1.ts"),
      [`${ui}/h1.ts`]: reads("./h2.ts"),
      [`${ui}/h2.ts`]: b,
      [`${ui}/far.test.ts`]: reads("./f1.ts"),
      [`${ui}/f1.ts`]: reads("./f2.ts"),
      [`${ui}/f2.ts`]: reads("./f3.ts"),
      [`${ui}/f3.ts`]: b,
    });
    const away = grow(held, { "c.ts": "c" });
    const imported = grow(away, { "src/b.ts": "export const b = 3;\n" });
    const head = grow(imported, { "d.ts": "d" });
    const config = grow(away, { "tsconfig.json": "{}" });
    const lock = grow(config, { "bun.lock": "{}" });
    const ran = (sha: string): string[] =>
      stepsOver(sha).filter((args) => /^run (?:ui:|test -- packages\/ui\/)/u.test(args));
    const near = (...names: string[]): string[] => [
      "run ui:deps",
      "run ui:build",
      `run test -- ${names.map((name) => `${ui}/${name}`).join(" ")}`,
    ];
    const whole = ["run ui:deps", "run ui:gate"];
    await proves(0, [`${held}:static`, `${away}:static`, `${imported}:static`, `${head}:whole`]);
    expect([held, away, imported, head].map(ran)).toEqual([
      whole,
      ["run ui:deps"],
      near("deep.test.ts"),
      whole,
    ]);
    await proves(0, [`${config}:static`, `${lock}:static`]);
    expect([config, lock].map(ran)).toEqual([["run ui:deps"], whole]);
    for (const [trunk, proofs, steps] of [
      [away, [`${imported}:static`, `${head}:whole`], near("browser-page.test.ts", "deep.test.ts")],
      [imported, [`${head}:whole`], ["run ui:deps"]],
    ] as const) {
      git("update-ref", "refs/remotes/origin/main", trunk);
      clear();
      rmSync(passes);
      await proves(0, proofs);
      expect(ran(head)).toEqual([...steps]);
    }
  });

  it("runs a tree again once code the gate runs changed, and not for a neighbour it never imports or a comment", async () => {
    const { proves, gates, clear } = sandbox();
    const checker = join(fixture, "checker");
    for (const part of ["package.json", "tools/runtime", "tools/runs/host-config.ts", "src/meta"])
      cpSync(join(REPO, part), join(checker, part), { recursive: true });
    const driver = driverOf(join(checker, "tools", "runtime", "gate.ts"));
    await proves(0, landing, {}, driver);
    const all = gates();
    const imported = "src/meta/subprocess.ts";
    for (const [file, added, runs] of [
      ["tools/runtime/lint.ts", "// a step the target runs as its own", false],
      [imported, "// the gate's import, its comment changed", false],
      [imported, 'process.env.ANA_GATE_IMPORT_CHANGED ??= "1";', true],
    ] as const) {
      clear();
      appendFileSync(join(checker, file), `\n${added}\n`);
      await proves(0, landing, {}, driver);
      expect(gates(), added).toEqual(runs ? all : []);
    }
  });

  it("keys a pass by the Bun its commit pins, which the router runs it under, not the landing's own", async () => {
    const { proves, grown: grow, gates, clear, passes } = sandbox();
    const head = grow(second, { "package.json": '{ "packageManager": "bun@0.0.1+sha" }\n' });
    await proves(0, [`${second}:static`, `${head}:static`]);
    expect(logLines(passes).map((key) => key.split(" bun-")[1])).toEqual([Bun.version, "0.0.1"]);
    clear();
    await proves(0, [`${head}:static`]);
    expect(gates()).toEqual([]);
  });

  it("lets a running proof finish and keep its pass before a rejected mark removes the checkouts", async () => {
    const { proves } = sandbox();
    await proves(3, [`${second}:static`, `${source}:static`], {
      DRIVER_JOBS: "2",
      DRIVER_MOVED_AT: second,
      ANA_FAKE_TOGETHER: "2",
      ANA_FAKE_SUITE: "(pass) one",
    });
    expect((await proves(0, [`${source}:static`])).said).toContain("passed earlier on these exact bytes");
  });

  it("spreads static passes over the places by their room, and gives the whole pass the first once nothing runs", async () => {
    const { proves, places, clear, passes } = sandbox();
    const PLACES = { DRIVER_PLACES: "alpha:1,beta:2" };
    await proves(0, [`${second}:static`, `${source}:static`], { ...PLACES, ANA_FAKE_TOGETHER: "2" });
    expect(new Set(places())).toEqual(new Set([`${second} beta`, `${source} alpha`]));
    rmSync(passes);
    clear();
    await proves(0, landing, PLACES);
    expect(new Set(places())).toEqual(new Set([`${source} beta`, `${second} alpha`]));
  });

  it("proves a pass again elsewhere where its place gave no verdict, and sends that place no more", async () => {
    const { proves, places, gates, clear } = sandbox();
    const pairs = [`${source}:static`, `${second}:static`];
    const down = { DRIVER_PLACES: "alpha:2,beta:1", ANA_FAKE_DOWN: "alpha" };
    expect((await proves(0, pairs, down)).said).toContain("alpha gave no verdict, so takes no more");
    const ran = places();
    expect(new Set(ran.slice(0, 2))).toEqual(new Set([`${source} alpha`, `${second} alpha`]));
    expect(new Set(ran.slice(2))).toEqual(new Set([`${source} beta`, `${second} beta`]));
    clear();
    await proves(0, pairs);
    expect(gates()).toEqual([]);
  });

  it.each(["255", "75"])("gives no verdict where its one place exited %s twice", async (code) => {
    const { proves, places } = sandbox();
    const { said, last } = await proves(1, [`${source}:static`], {
      DRIVER_PLACES: "alpha:2",
      ANA_FAKE_DOWN: "alpha",
      ANA_FAKE_DROP_CODE: code,
    });
    expect(said).not.toContain("takes no more");
    expect(last).toStartWith("FAILS secrets Log: ");
    expect(places()).toEqual([`${source} alpha`]);
  });

  it("stops at the commit that fails, names the failing step and its log, and keeps no pass of it", async () => {
    const { proves, gates } = sandbox();
    const { last } = await proves(1, landing, { ANA_FAKE_FAIL: `${source} lint` });
    expect(gates()).toEqual([`${source} test/owner.test.ts`]);
    const [says, log = ""] = last.split(" Log: ");
    expect(says).toBe("FAILS lint");
    expect(readFileSync(log, "utf8")).toContain("gate: step lint failed (exit 1)");
    expect((await proves(0, landing)).said).not.toContain("passed earlier");
  });

  it("prints each failed test's assertion once, however far above the log's end it stands", async () => {
    const { proves } = sandbox();
    const after = Array.from({ length: 40 }, (_, line) => `later output ${String(line)}`).join("\n");
    const failure = "error: expect(received).toBe(expected)\nReceived: 31.5\n(fail) two [5.00ms]";
    const { said } = await proves(1, [`${source}:whole`], {
      ANA_FAKE_FAIL: `${source} test`,
      ANA_FAKE_SUITE: `(pass) one\n${failure}\n1 tests failed:\n(fail) two [5.00ms]\n${after}`,
    });
    expect(said).toContain(failure);
    expect(said.match(/\(fail\) two/gu)).toHaveLength(1);
    expect(said).not.toContain("(pass) one");
    expect(said).toContain("later output 39");
  });

  it("ends a pass under way when stopped, records nothing of it and starts no other", async () => {
    const { proves, gates } = sandbox();
    const stopping = { ANA_FAKE_SUITE: "(pass) one", DRIVER_STOP_AT: `workers\t${source}` };
    expect((await proves(0, landing, stopping)).said).toContain(`${short(source)}: stopped.`);
    const proved = () => gates().map((gate) => gate.split(" ")[0]);
    expect(proved()).toEqual([source]);
    await proves(0, landing);
    expect(proved(), "the stopped pass is proved again").toEqual([source, source, second]);
  });

  it.each([
    ["retrying 1 unfinished file(s) one at a time in one fresh process: test/two.test.ts", true],
    ["error: the suite was ended by the idle wall", false],
  ] as const)(
    "reports counts and whether files run again after the idle wall said: %s",
    async (wall, rerunning) => {
      const { proves } = sandbox();
      const { said } = await proves(0, [`${source}:whole`], {
        ANA_FAKE_SUITE: `(pass) one\n(fail) two [5.00ms]\n1 tests failed:\n(fail) two [5.00ms]\n\u001B[0m\u001B[31midle-wall: ${wall}\n(pass) two`,
        ANA_GATE_PULSE_SECONDS: "1",
      });
      const log = /Log: (\/\S+\.log)/u.exec(said)?.[1] ?? "";
      expect(readFileSync(log, "utf8")).toContain("(pass) two");
      expect(said).toContain(`${short(source)} still running after 0 min: 2 tests passed, 1 failed`);
      expect(said.includes("are running again one at a time")).toBe(rerunning);
    },
    20_000,
  );
});

describe.concurrent("one landing of a clone at a time", () => {
  const recordOf = (pid: number): string =>
    `${String(pid)} ${hostname()} ${execTextSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
      env: { ...runtimeProcess.env, TZ: "UTC", LC_ALL: "C" },
    }).trim()}`;
  const OWN = recordOf(runtimeProcess.pid);
  const heldBy = (record: string) => {
    const clone = mkdtempSync(join(fixture, "alone-"));
    gitAt(clone)("init", "-q");
    const lock = join(clone, ".git", "ana-land.lock");
    symlinkSync(record, lock);
    const said: string[] = [];
    return {
      clone,
      lock,
      said,
      hold: (claim?: Parameters<typeof holdAlone>[3]) =>
        holdAlone(
          clone,
          (line) => {
            said.push(line);
          },
          20,
          claim,
        ),
    };
  };
  const waits = async (held: Promise<unknown>, ms = 200): Promise<boolean> =>
    await Promise.race([held.then(() => false), Bun.sleep(ms).then(() => true)]);
  const claims = (note: string, covers: boolean) => ({ note, over: () => covers });

  it("waits while a live process holds the clone, and takes the lock over once its holder is gone", async () => {
    const { lock, said, hold } = heldBy(OWN);
    const held = hold();
    expect(await waits(held)).toBe(true);
    expect(said).toEqual([
      `another land (pid ${String(runtimeProcess.pid)}) is running in this clone; waiting for it to end`,
    ]);
    rmSync(lock);
    symlinkSync("4194399", lock);
    (await held)();
    const again = await hold();
    expect(readlinkSync(lock)).toBe(OWN);
    again();
  });

  it("ends a live holder whose note it covers, and waits out one it does not", async () => {
    const holders = [Bun.spawn(["sleep", "30"]), Bun.spawn(["sleep", "30"])] as const;
    const [apart, covered] = holders.map(({ pid }) => heldBy(`${recordOf(pid)} #5 sanitizing`));
    if (apart === undefined || covered === undefined) throw new Error("no clones");
    const waiting = apart.hold(claims("#4 sanitizing", false));
    expect(await waits(waiting), "a holder outside its claim is waited for").toBe(true);
    expect(holders[0].killed).toBe(false);
    holders[0].kill();
    (await waiting)();
    const release = await covered.hold({ note: "#6 sanitizing", over: (note) => note === "#5 sanitizing" });
    await holders[1].exited;
    expect(holders[1].signalCode).toBe("SIGTERM");
    expect(covered.said.join("\n")).toContain(`pid ${String(holders[1].pid)}, #5 sanitizing`);
    expect(readlinkSync(covered.lock)).toBe(`${OWN} #6 sanitizing`);
    release();
  });

  it("lets one of many landings take a dead holder's lock, and the others wait for it", async () => {
    const { clone } = heldBy("4194399");
    lay(clone, {
      "taker.ts": `import { holdAlone } from ${JSON.stringify(join(REPO, "tools/runtime/landing.ts"))};
await Bun.sleep(Math.max(0, ${String(Date.now() + 1000)} - Date.now()));
await holdAlone(${JSON.stringify(clone)}, () => console.log("waiting"), 20);
console.log("held");
await Bun.sleep(30000);
`,
    });
    const takers = Array.from({ length: 8 }, () =>
      Bun.spawn([capturedExecPath, join(clone, "taker.ts")], { stdout: "pipe" }),
    );
    const firstLine = async ({ stdout }: (typeof takers)[number]): Promise<string> => {
      let text = "";
      for await (const chunk of stdout) {
        text += new TextDecoder().decode(chunk);
        if (text.includes("\n")) break;
      }
      return text.split("\n")[0] ?? "";
    };
    const said = await Promise.all(takers.map(firstLine));
    for (const one of takers) one.kill();
    expect(["held", "waiting"].map((word) => said.filter((one) => one === word).length)).toEqual([1, 7]);
  }, 30_000);

  it("reads a holder whose live pid started at another time as gone, and ends nothing", async () => {
    const stranger = Bun.spawn(["sleep", "30"]);
    const { hold } = heldBy(`${String(stranger.pid)} ${hostname()} Thu Jan  1 00:00:00 1970 #5 sanitizing`);
    const held = hold(claims("#6 sanitizing", true));
    expect(await waits(held, 500)).toBe(false);
    expect(stranger.killed || stranger.signalCode !== null).toBe(false);
    stranger.kill();
    (await held)();
  });
});

it("names a test one import from the change, and not one two imports away", () => {
  const root = realpathSync(mkdtempSync(join(fixture, "near-")));
  lay(root, {
    "test/a.test.ts": '#!/usr/bin/env bun\nexport { b } from "../src/b";\n',
    "src/b.ts": 'export { c as b } from "./c";\n',
    "src/c.ts": "export const c = 1;\n",
  });
  gitAt(root)("init", "-q");
  expect(testsNear(root, new Set(["src/b.ts"]))).toEqual(["test/a.test.ts"]);
  expect(testsNear(root, new Set(["src/c.ts"]))).toEqual([]);
});

it("names each commit's pull request on the lines that open with the commit", () => {
  const said: string[] = [];
  const [a, b, c, d] = ["a".repeat(40), "b".repeat(40), "c".repeat(40), "d".repeat(40)];
  const proofs = [a, b, c, d].map((commit) => ({ commit, pass: null }));
  const pulls = [b, b, d].map((headRefOid, at) => ({ number: at + 1, headRefOid }));
  const say = sayingPulls(proofs, pulls, (line) => {
    said.push(line);
  });
  for (const line of [
    "1 of 4, aaaaaaaaa: passed.",
    "ccccccccc still running",
    "4 of 4, ddddddddd: passed.",
    "#1, #2",
  ])
    say(line);
  expect(said).toEqual([
    "1 of 4, pr1 aaaaaaaaa: passed.",
    "pr3 ccccccccc still running",
    "4 of 4, pr3 ddddddddd: passed.",
    "#1, #2",
  ]);
});
