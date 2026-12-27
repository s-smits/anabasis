import { afterAll, describe, expect, it } from "bun:test";
import { append, type EventKind, LOG_FILE, type LogEvent, read as readLog } from "../src/kernel/log.ts";
import { mkdirSync, rmSync } from "../src/meta/filesystem.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { dirname, join } from "../src/meta/path.ts";
import { capturedExecPath, capturedSpawn } from "../src/meta/process.ts";
import { heldBy, loginEnv, overInWait } from "../tools/runs/manage.ts";
import { fakeHosts, fakeNice, reapKeepers, startsOf } from "./helpers/fake-hosts.ts";
import { lay } from "./helpers/lay.ts";

type Meanwhile = (log: string, set: (name: string, text: string) => string) => string;

const KEY = "CLAUDE_CODE_OAUTH_TOKEN";
const fixtures: string[] = [];
const sleepers: { kill: () => void }[] = [];
afterAll(() => {
  for (const root of fixtures) rmSync(root, { recursive: true, force: true });
  for (const each of sleepers) each.kill();
});
function sleeper(cwd = ".") {
  const child = capturedSpawn(["sleep", "60"], {
    detached: true,
    cwd,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  sleepers.push(child);
  return child;
}

const restsAfter = (events: readonly LogEvent[], after: string, base: number) =>
  heldBy(events, after, base).length === 0;

const event = (kind: EventKind, data: JsonObject): LogEvent => ({
  at: "2026-10-15T12:00:00.000Z",
  kind,
  data,
});

function pointed(flags: readonly string[], meanwhile: Meanwhile = () => "", verb = "continueRun") {
  const made = fakeHosts();
  fixtures.push(made.root);
  const folder = join(made.main, ".ana", "d2", "pointed");
  mkdirSync(folder, { recursive: true });
  const log = join(folder, LOG_FILE);
  append(log, "build.started", { session: "b-1" });
  lay(made.main, { "tools/campaign/harness-builder.ts": "process.exit(0);\n" });
  const keeper = sleeper();
  const set = (name: string, text: string) =>
    `writeFileSync(${JSON.stringify(join(made.root, "now", name))}, ${JSON.stringify(text)});`;
  const driver = [
    'import { existsSync, writeFileSync } from "node:fs";',
    'import { append } from "REPOSITORY/src/kernel/log.ts";',
    "const sleep = Bun.sleep; Bun.sleep = (ms) => sleep(Math.min(Number(ms), 100));",
    `const { ${verb} } = await import("REPOSITORY/tools/runs/manage.ts");`,
    `const report = () => { ${meanwhile(log, set)} append(${JSON.stringify(log)}, "comparison.reported", { session: "g-1", reading: "no-step" }); };`,
    'const say = console.log; console.log = (line) => { say(line); if (String(line).includes("waiting for")) report(); };',
    `await ${verb}(${JSON.stringify(["pointed", "--after", "reported", ...flags, "--yes", "--", "--target", "8"])});`,
  ].join("\n");
  const row = `${String(keeper.pid)} ${capturedExecPath} tools/runs/cli.ts keep pointed --here`;
  return {
    made,
    log,
    row,
    go: (extra: Record<string, string> = {}) => made.runAsync(driver, { FAKE_PS: row, ...extra }),
    ended: () => Promise.race([keeper.exited.then(() => true), Bun.sleep(200).then(() => false)]),
  };
}

describe("going on with a campaign", () => {
  it("isolates the chosen login and never chooses a numbered key implicitly", () => {
    const env = { PATH: "/bin", [KEY]: "a", [`${KEY}3`]: "c", [`${KEY}4`]: "d" };
    expect(loginEnv(env, "4")).toEqual({ PATH: "/bin", [KEY]: "d", ANA_LOGIN: "4" });
    for (const input of [env, { ...env, [`${KEY}2`]: "" }]) {
      expect(() => loginEnv(input, "2")).toThrow(`${KEY}2`);
    }
    for (const [input, expected] of [
      [
        { PATH: "/bin", [KEY]: "a", [`${KEY}3`]: "c" },
        { PATH: "/bin", [KEY]: "a" },
      ],
      [{ PATH: "/bin", [`${KEY}3`]: "c" }, { PATH: "/bin" }],
      [{ PATH: "/bin", [`${KEY}3`]: "c", [`${KEY}4`]: "d" }, { PATH: "/bin" }],
    ] as const) {
      expect(loginEnv(input, undefined)).toEqual(expected);
    }
  });

  it("pauses past one more of the event, once no comparison, Examiner session or draft is open", () => {
    const reported = [
      event("build.started", { session: "b-1" }),
      event("comparison.started", { session: "g-2" }),
      event("comparison.reported", { session: "g-2", reading: "no-step" }),
    ];
    expect(restsAfter(reported, "reported", 0)).toBe(true);
    expect(restsAfter(reported, "reported", 1)).toBe(false);
    expect(restsAfter(reported, "reported|promoted", 0)).toBe(true);
    expect(() => restsAfter(reported, "next|reported", 0)).toThrow("--after takes");
    const read = [...reported, event("comparison.started", { session: "l-1", ladder: true })];
    expect(restsAfter(read, "reported", 0)).toBe(true);
    for (const open of [
      event("comparison.started", { session: "g-3" }),
      event("exam.started", { session: "x-1" }),
      event("draft.started", { session: "d-1" }),
    ]) {
      expect(restsAfter([...read, open], "reported", 0)).toBe(false);
    }
  });

  it("holds a pause after a report until the step it read is promoted", () => {
    const report = (session: string, fresh: string, data: JsonObject) => [
      event("comparison.started", { session, starter: "s" }),
      event("comparison.reported", { session, old: "h", fresh, ...data }),
    ];
    const promoted = [
      event("build.started", { session: "b-1" }),
      event("comparison.started", { session: "g-1", starter: "s" }),
      event("comparison.reported", { session: "g-1", old: "s", fresh: "h", reading: "step" }),
      event("harness.promoted", { harness: "h" }),
    ];
    const own = report("g-2", "c", { reading: "no-step", scored: { differences: [1] } });
    const newer = [...report("g-4", "c", { reading: "step" }), event("harness.promoted", { harness: "c" })];
    for (const [events, after, base, rests] of [
      [promoted.slice(0, -1), "reported", 0, false],
      [promoted, "reported", 0, true],
      [promoted, "promoted", 0, true],
      [promoted, "reported|promoted", 0, true],
      [[...promoted, ...own], "reported", 0, true],
      [[...promoted, ...own], "reported", 2, false],
      [[...promoted, ...newer.slice(0, -1)], "reported", 0, false],
      [[...promoted, ...newer], "reported", 0, true],
    ] satisfies [LogEvent[], string, number, boolean][]) {
      expect(restsAfter(events, after, base)).toBe(rests);
    }
    expect(heldBy(promoted, "promoted", 1)).toEqual(["one more harness.promoted, past 1"]);
    expect(heldBy(promoted.slice(0, -1), "reported|examined", 0)).toEqual([
      "the promotion of a reported step",
    ]);
    const rests = [...promoted.slice(1), event("campaign.word", { word: "pause", after: "ablation" })];
    expect([
      overInWait(promoted, "environment"),
      overInWait(promoted, "budget"),
      overInWait(rests, "environment"),
    ]).toEqual([null, "ended on budget during the wait", "reached its --ablation pause"]);
    expect(heldBy(promoted.slice(0, -1), "reported", 1)).toEqual([
      "one more comparison.reported, past 1",
      "the promotion of a reported step",
    ]);
    const open = [...promoted, event("comparison.started", { session: "g-2", starter: "s" })];
    expect(heldBy(open, "reported", 1)).toHaveLength(2);
  });

  it("arms pre-solves only on a run whose own source knows it, and never beside another word or a continue", async () => {
    const made = fakeHosts();
    fixtures.push(made.root);
    const log = join(made.main, ".ana", "d2", "solving", LOG_FILE);
    mkdirSync(dirname(log), { recursive: true });
    append(log, "campaign.opened", { name: "solving" });
    const runs = (verb: string, args: readonly string[], shown = 'const PRE_SOLVES = "pre-solves";') =>
      made.runAsync(
        `import { ${verb} } from "REPOSITORY/tools/runs/manage.ts"; await ${verb}(${JSON.stringify(["solving", ...args])});`,
        { FAKE_SHOWN: shown },
      );
    const older = await runs("pause", ["--pre-solves", "--yes"], "const PAUSE_AFTER = {};");
    expect(older.code).not.toBe(0);
    expect(older.err).toContain("name --after examined");
    const [previewed, both, continued] = await Promise.all([
      runs("pause", ["--pre-solves"]),
      runs("pause", ["--pre-solves", "--after", "reported"]),
      runs("continueRun", ["--after", "reported|pre-solves", "--yes"]),
    ]);
    expect(previewed.out).toContain(
      "would be stopped after its next pre-solves; it waits for one more comparison about to solve, past 0",
    );
    expect(both.code).not.toBe(0);
    expect(continued.err).toContain("runs pause --pre-solves, then continue");
    expect(readLog(log).map(({ kind }) => kind)).toEqual(["campaign.opened"]);
  });

  it("refuses a word it does not know, alone or among joined ones", async () => {
    const made = fakeHosts();
    fixtures.push(made.root);
    const name = "words";
    const folder = join(made.main, ".ana", "d2", name);
    mkdirSync(folder, { recursive: true });
    append(join(folder, "log.jsonl"), "campaign.opened", { name });
    const results = await Promise.all(
      ["promotion", "reported|toString", "reported|"].map((after) =>
        made.runAsync(
          `import { pause } from "REPOSITORY/tools/runs/manage.ts"; await pause(["${name}", "--after", "${after}", "--yes"]);`,
        ),
      ),
    );
    for (const refused of results) {
      expect(refused.code).not.toBe(0);
      expect(refused.err).toContain("--after takes");
    }
    expect(readLog(join(folder, "log.jsonl")).map(({ kind }) => kind)).toEqual(["campaign.opened"]);
  });

  const words = (log: string) =>
    readLog(log).flatMap(({ kind, data }, at) =>
      kind === "campaign.word" ? [{ at, word: data.word, why: data.why }] : [],
    );
  const filled = JSON.stringify([{ name: "other", login: "2", host: "runner" }]);
  const capped = { ANA_LOGIN_RUNS: "1", [`${KEY}2`]: "a" };

  it("asks at the point, before the stop, what the start would refuse, and leaves a refused run running with no word", async () => {
    const cases: [string[], Meanwhile, Record<string, string>, string][] = [
      [[], () => "", { FAKE_FETCH_FAIL: "1" }, "git exited 1"],
      [["--login", "2"], (_log, set) => set("FAKE_ACTIVE", filled), capped, "login 2 is at its live-run cap"],
      [[], (_log, set) => set("FAKE_DIRTY", " M src/kernel/log.ts"), {}, "holds a change no commit names"],
    ];
    await Promise.all(
      cases.map(async ([flags, meanwhile, extra, refusal]) => {
        const { log, go, ended } = pointed(flags, meanwhile);
        const refused = await go(extra);
        expect(refused.code).not.toBe(0);
        expect(refused.out).toContain("waiting for comparison.reported past 0");
        expect(refused.err).toContain(refusal);
        expect(await ended()).toBe(false);
        expect(words(log)).toEqual([]);
      }),
    );
    const passed = pointed([], () => "");
    await passed.go();
    expect(await passed.ended()).toBe(true);
    expect(words(passed.log).map(({ word }) => word)).toEqual(["pause"]);
  });

  it("refuses a second waiter on one run, which could start again a run the first had stopped", async () => {
    const made = fakeHosts();
    fixtures.push(made.root);
    const folder = join(made.main, ".ana", "d2", "waited");
    mkdirSync(folder, { recursive: true });
    append(join(folder, "log.jsonl"), "campaign.ended", { ending: "environment" });
    const pauseOf = (row: string) =>
      made.runAsync(
        'import { pause } from "REPOSITORY/tools/runs/manage.ts"; await pause(["waited", "--after", "compacted", "--yes"]);',
        { FAKE_PS: row },
      );
    const waiting = `99999 ${capturedExecPath} tools/runs/cli.ts pause waited --after reported --yes`;
    const [refused, flagFirst, contWait] = await Promise.all([
      pauseOf(waiting),
      pauseOf(`99999 ${capturedExecPath} tools/runs/cli.ts pause --after reported waited --yes`),
      pauseOf(`99999 ${capturedExecPath} tools/runs/cli.ts continue waited --after compacted --yes`),
    ]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("already waits to stop in process 99999");
    expect(flagFirst.err).toContain("already waits to stop in process 99999");
    expect(contWait.code).toBe(1);
    expect(readLog(join(folder, "log.jsonl")).map(({ kind }) => kind)).toEqual(["campaign.ended"]);
    for (const row of [
      waiting.replace("waited", "other"),
      `99999 ${capturedExecPath} tools/runs/cli.ts continue waited --login 1 --yes`,
    ]) {
      expect(await pauseOf(row)).toMatchObject({ code: 0, err: "" });
    }
  });
});

describe.concurrent("starting a campaign", () => {
  it("shows the dry run's own refusal, and starts nothing after it", async () => {
    const made = fakeHosts();
    fixtures.push(made.root);
    fakeNice(made.root);
    const result = await made.runAsync(
      'import { launch } from "REPOSITORY/tools/runs/manage.ts"; await launch(["refused", "--yes"]);',
    );
    expect(result.code).toBe(1);
    expect(result.err).toContain("tools/campaign/harness-builder.ts");
    expect(startsOf(made.recorded())).toBe(0);
  });
});

describe("going on with a run that may already be written or kept", () => {
  interface Given {
    readonly login?: boolean;
    readonly writer?: boolean;
    readonly kept?: boolean;
    readonly lives?: boolean;
    readonly moves?: boolean;
  }
  async function goOn({ login = true, writer = false, kept = false, lives = true, moves = false }: Given) {
    const made = fakeHosts();
    fixtures.push(made.root);
    const folder = join(made.main, ".ana", "d2", "held");
    mkdirSync(folder, { recursive: true });
    append(join(folder, LOG_FILE), "campaign.ended", { ending: "finished" });
    lay(made.main, { "tools/campaign/harness-builder.ts": "process.exit(0);\n" });
    fakeNice(made.root);
    const rows = [
      ...(writer ? [`99998 ${capturedExecPath} tools/campaign/harness-builder.ts --name held`] : []),
      ...(kept ? [`99999 ${capturedExecPath} tools/runs/cli.ts keep held --here`] : []),
    ];
    const words = [
      "held",
      ...(login ? ["--login", "2"] : []),
      "--yes",
      "--",
      "--target",
      "8",
      ...(moves ? ["--moves", "2"] : []),
    ];
    const result = await made.runAsync(
      [
        "const sleep = Bun.sleep; Bun.sleep = (ms) => sleep(Math.min(Number(ms), 500));",
        'const { continueRun } = await import("REPOSITORY/tools/runs/manage.ts");',
        `await continueRun(${JSON.stringify(words)});`,
      ].join("\n"),
      {
        FAKE_PS: rows.join("\n"),
        FAKE_CWDS: `p99998\nn${made.main}`,
        FAKE_LIVES: lives ? "1" : "0",
        ANA_LOGINS: "2,3",
        [`${KEY}2`]: "b",
        [`${KEY}3`]: "c",
      },
    );
    return { code: result.code, starts: startsOf(made.recorded()), keepers: reapKeepers(result.out) };
  }

  it("starts no second writer, and leaves one keeper only on a live run without a last move that names a login with another to move to", async () => {
    const cases: [Given, { code: number; starts: number; keepers: number }][] = [
      [{ writer: true }, { code: 1, starts: 0, keepers: 0 }],
      [{}, { code: 0, starts: 1, keepers: 1 }],
      [{ kept: true }, { code: 0, starts: 1, keepers: 0 }],
      [{ lives: false }, { code: 1, starts: 1, keepers: 0 }],
      [{ login: false }, { code: 0, starts: 1, keepers: 0 }],
      [{ moves: true }, { code: 0, starts: 1, keepers: 0 }],
    ];
    const results = await Promise.all(cases.map(([given]) => goOn(given)));
    expect(results).toEqual(cases.map(([, outcome]) => outcome));
  }, 60_000);
});

describe("a pause that reads benchmarks", () => {
  it("reads --eval on the machine it is typed on, before the pause is routed", async () => {
    const child = capturedSpawn([capturedExecPath, "tools/runs/cli.ts", "pause", "--eval"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [said, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    expect(code).toBe(1);
    expect(said).toContain("pause --eval names no run");
  });
});
