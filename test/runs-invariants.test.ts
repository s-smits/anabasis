import { describe, expect, it } from "bun:test";
import { foreignTreeFiles, placeOf, UNAME_PLACES } from "#src/harness/setup.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "#src/meta/filesystem.ts";
import { type JsonObject, keyIfDefined } from "#src/meta/json-shape.ts";
import { tmpdir } from "#src/meta/os.ts";
import { join } from "#src/meta/path.ts";
import { append } from "#src/kernel/log.ts";
import { GOES_ON, type Live, liveHere, liveOf, payerOf, seatsIn } from "../tools/runs/receipt.ts";
import { allowedLogins, asGathered, capOf, startRefusal } from "../tools/runs/logins.ts";
import type { Host } from "../tools/runs/host-config.ts";
import { leastOccupied } from "../tools/runs/fresh.ts";
import { packOf, processes, type Run, runNamed } from "../tools/runs/registry.ts";
import { seed } from "../tools/runs/manage.ts";
import { decidedOn, firstComparisonDelay, planOn } from "../tools/runs/view.ts";
import { EVENT_FORMATTERS } from "../tools/runs/summary.ts";
import { logged } from "./helpers/logged.ts";

describe("each login's live runs, on every host", () => {
  it("counts a kept run between two starts as live and unwritten, and not once its log has ended on its own terms", () => {
    const tree = mkdtempSync(join(tmpdir(), "live-kept-"));
    try {
      const run: Run = { name: "kept", tree, path: join(tree, "log.jsonl") };
      const keeper = { pid: 101.5, cwd: tree, args: ["bun", "tools/runs/cli.ts", "keep", "kept", "--here"] };
      const held: Live[] = [{ name: "kept", login: null, host: "here", unwritten: true }];
      for (const [ending, live] of [
        [null, held],
        [GOES_ON, held],
        ["finished", []],
        ["revise", []],
        ["budget", []],
      ] satisfies [string | null, Live[]][]) {
        writeFileSync(run.path, "");
        if (ending !== null) append(run.path, "campaign.ended", { ending, why: "fixture" });
        expect(liveHere("here", [keeper], [run])).toEqual(live);
      }
    } finally {
      rmSync(tree, { recursive: true, force: true });
    }
  });

  it("leaves a host uncounted whose answer is no list of records with logins", () => {
    for (const lines of [[], null, ["usage: bun run runs pulse|zip ..."]]) {
      expect(liveOf("m1", lines)).toBeNull();
    }
    for (const said of ['[{"name":"a"}]', '[{"name":"a","login":2}]', '["a"]']) {
      expect(liveOf("m1", [said])).toBeNull();
    }
    expect(liveOf("m1", ["[]"])).toEqual([]);
    expect(
      liveOf("m1", ['[{"name":"a","login":"2","host":"here"},{"name":"b","login":null,"unwritten":true}]']),
    ).toEqual([
      { name: "a", login: "2", host: "m1" },
      { name: "b", login: null, host: "m1", unwritten: true },
    ]);
  });

  it("counts a simulation seat by its own flags, once a seat", () => {
    const seat =
      "bun .claude/skills/try-before-launch/scripts/live-seat.ts start --tree /t --name sim-a --login 3 -- tools/eval/examine.ts --login 9";
    const table = [
      seat,
      `zsh -c ${seat}`,
      "bun .claude/skills/try-before-launch/scripts/live-seat.ts read --seat x",
      "bun tools/eval/examine.ts --name sim-b",
    ].map((row) => ({ args: row.split(" ") }));
    expect(seatsIn(table, "here")).toEqual([{ name: "sim-a", login: "3", host: "here" }]);
    const olderTree = seat.replace("try-before-launch", "system-path-simulation").split(" ");
    expect(seatsIn([{ args: olderTree }], "here")).toHaveLength(1);
    const [apart, elsewhere] = [
      seat.replace("bun ", "bun --env-file /p/.env "),
      `ssh runner cd ~/tree && ${seat}`,
    ];
    const found = processes([`1 ${seat}`, `2 ${apart}`, `3 ${elsewhere}`]);
    expect(found.map(({ pid }) => pid)).toEqual([1, 2]);
    expect(seatsIn(found.slice(1), "here")).toEqual([{ name: "sim-a", login: "3", host: "here" }]);
    expect(seatsIn([{ args: elsewhere.split(" ") }], "here")).toEqual([]);
  });

  it("takes a login's cap from its subscription, below its own entry and above the bare number", () => {
    const env = {
      ANA_LOGIN_SUBS: "1:ultra,2:max,3:ultra,4:pro200,codex:pro200,antigravity:ultra",
      ANA_LOGIN_RUNS: "5,3:4",
    };
    expect(["1", "2", "3", "4", "5", "codex", "antigravity"].map((login) => capOf(env, login))).toEqual([
      "3",
      "1",
      "4",
      "5",
      "5",
      "4",
      "2",
    ]);
    expect(capOf({ ANA_LOGIN_SUBS: "codex:ultra" }, "codex")).toBe("1");
    expect(capOf({ ANA_LOGIN_SUBS: "antigravity:pro" }, "antigravity")).toBe("1");
    expect(capOf({}, "antigravity")).toBe("1");
  });

  it("refuses a start over a login's cap or a machine's Codex run, counting every run but its own", () => {
    const env = { ANA_LOGIN_RUNS: "2" };
    const live = [
      { name: "a", login: "2", host: "here" },
      { name: "b", login: "2", host: "m1" },
      { name: "g", login: "codex", host: "m1" },
      { name: "k", login: "antigravity", host: "m1" },
    ];
    const counted = { live, unasked: [] };
    const gpt = payerOf(undefined, ["--solver", "openai-codex/gpt-6.1-sol"]);
    const agy = payerOf(undefined, ["--solver", "antigravity/gemini-4-neon"]);
    const rows: [string | undefined, string, string, string | null][] = [
      [payerOf("2", []), "here", "c", "login 2 is at its live-run cap"],
      [payerOf("2", []), "here", "a", null],
      [gpt, "m1", "h", "m1 carries 1 live codex run(s)"],
      [gpt, "here", "h", null],
      [gpt, "m1", "g", null],
      [agy, "m1", "h", "m1 carries 1 live antigravity run(s)"],
      [agy, "here", "h", null],
      [agy, "m1", "k", null],
      [payerOf(undefined, ["--solver", "google/gemini-4-neon"]), "m1", "h", null],
      [payerOf(undefined, ["--solver", "openrouter/x"]), "m1", "h", null],
      [payerOf(undefined, ["--model=openai-codex/z", "--prompt", "openai-codex/z"]), "m1", "h", null],
      [payerOf(undefined, ["--examiner=openai-codex/z"]), "m1", "h", "m1 carries 1 live codex run(s)"],
    ];
    for (const [payer, host, name, refusal] of rows) {
      const said = startRefusal(env, payer, host, counted, name);
      if (refusal === null) expect(said).toBeNull();
      else expect(said).toContain(refusal);
    }
    const asleep = { live, unasked: ["linux"] };
    expect(startRefusal(env, "3", "here", asleep, "c")).toContain("not counted on linux");
    expect(startRefusal(env, gpt, "linux", asleep, "c")).toContain("not counted on linux");
    expect(startRefusal(env, gpt, "here", asleep, "c")).toBeNull();
  });

  it("starts the first kept runs by name where more wait on a login than its cap, and none over its writers", () => {
    const env = { ANA_LOGIN_RUNS: "2" };
    const kept = ["a", "b", "c"].map((name) => ({
      name,
      login: "2",
      host: "here",
      unwritten: true as const,
    }));
    const writing = ["x", "y"].map((name) => ({ name, login: "2", host: "m1" }));
    const cap = "login 2 is at its live-run cap";
    const rows: [typeof kept | (typeof writing)[number][], string, string | null][] = [
      [kept, "a", null],
      [kept, "b", null],
      [kept, "c", cap],
      [kept.slice(1), "a", cap],
      [[...kept, ...writing], "a", cap],
    ];
    for (const [live, name, refusal] of rows) {
      const said = startRefusal(env, "2", "here", { live, unasked: [] }, name);
      if (refusal === null) expect([name, said]).toEqual([name, null]);
      else expect(said).toContain(refusal);
    }
  });

  it("counts a host that does not answer as the archive last gathered it, and refuses one never gathered", () => {
    const dir = mkdtempSync(join(tmpdir(), "ana-gathered-"));
    try {
      const copy = (name: string, from: string, observation: JsonObject, login: string) => {
        mkdirSync(join(dir, from, name), { recursive: true });
        writeFileSync(join(dir, from, name, "log.jsonl"), "");
        writeFileSync(join(dir, from, name, "observation.json"), JSON.stringify(observation));
        const receipt = { at: "2026-11-13T00:00:00.000Z", pid: 1, flags: [], envFile: null, login };
        writeFileSync(join(dir, from, name, "launch-run-1.json"), JSON.stringify(receipt));
        const path = join(dir, from, name, "log.jsonl");
        return { name, tree: dir, path, archived: from };
      };
      const copies = [
        copy("open", "peer", { open: true, stderr: null }, "2"),
        copy("waiting", "peer", { open: false, kept: true, stderr: null }, "2"),
        copy("closed", "peer", { open: false, stderr: null }, "4"),
        copy("elsewhere", "other", { open: true, stderr: null }, "4"),
      ];
      const env = { ANA_LOGIN_RUNS: "2,4:1" };
      const counted = asGathered({ live: [], unasked: ["peer"] }, copies);
      expect(counted).toEqual({
        live: [
          { name: "open", login: "2", host: "peer" },
          { name: "waiting", login: "2", host: "peer", unwritten: true },
        ],
        unasked: [],
      });
      expect(startRefusal(env, "4", "here", counted, "moved")).toBeNull();
      expect(startRefusal(env, "2", "here", counted, "moved")).toContain("login 2 is at its live-run cap");
      const blind = asGathered({ live: [], unasked: ["peer", "linux"] }, copies);
      expect(startRefusal(env, "4", "here", blind, "moved")).toBe(
        "not counted on linux: no answer to `active`",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the machine a fresh campaign is placed on", () => {
  const host = (name: string): Host => ({ name, ssh: name, tree: "~/t", bun: "~/b" });
  const [a, b, c] = [host("a"), host("b"), host("c")];
  type Row = Parameters<typeof leastOccupied>[0][number];

  it("ranks available machines by load per core, then active runs, with missing samples last", () => {
    const busy = { host: a, live: 1, capacity: 2, load: 0.5 };
    const idle = { host: b, live: 0, capacity: 2, load: 0.9 };
    const unknown = { host: c, live: 0, capacity: 2 };
    const rows: [Row[], Host][] = [
      [[idle, busy], a],
      [[unknown, idle, busy], a],
      [[{ ...busy, live: 2 }, idle], b],
      [[busy, { ...idle, load: busy.load }], b],
      [[{ host: a, live: 1, capacity: 2 }, unknown], c],
      [[{ ...busy, load: 0 }, unknown], a],
    ];
    for (const [given, chosen] of rows) {
      expect(leastOccupied(given)).toBe(chosen);
      expect(leastOccupied(given.toReversed())).toBe(chosen);
    }
    expect(() => leastOccupied([{ host: a, live: 2, capacity: 2, load: 0 }])).toThrow("no host has room");
  });
});

describe("a run's name", () => {
  const campaign = (name: string, tree: string): Run => ({
    name,
    tree,
    path: join(tree, ".ana", "d2", name, "log.jsonl"),
  });

  it("names one campaign, whole, and refuses none or two", () => {
    const round = campaign("r1", "/wt");
    const listed = [round, campaign("r2", "/wt"), campaign("r2", "/other")];
    expect(runNamed("r1", listed)).toBe(round);
    expect(() => runNamed("r", listed)).toThrow("no campaign log is named r in");
    expect(() => runNamed("r2", listed)).toThrow("r2 names a campaign in /wt and in /other");
  });

  it("reads its pack whole before the first `-fresh-`, and a name without one by its first word", () => {
    const rows: [string, string][] = [
      ["jobstat-anabasis-v5-fresh-opus-host", "jobstat-anabasis-v5"],
      ["jobstat-fresh-opus-host", "jobstat"],
      ["kernel-cyber2-fresh-opus-re-fresh-x-host", "kernel-cyber2"],
      ["buffer-control-r2", "buffer"],
      ["seating", "seating"],
    ];
    for (const [name, pack] of rows) expect(packOf(name)).toBe(pack);
  });
});

describe("the machines a kept harness's programs run on", () => {
  const MACH_O = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0, 0, 0x01]);
  const elf = (machine: number) => {
    const head = Buffer.alloc(20);
    head.writeUInt32BE(0x7f_45_4c_46, 0);
    head.writeUInt16LE(machine, 18);
    return head;
  };
  const SCRIPT = Buffer.from("#!/Users/me/venv/bin/python3\n");

  it("reads every system and processor a move asks of, and passes each program on its own", () => {
    const places = [...new Set(UNAME_PLACES.values())].toSorted();
    expect(places).toEqual(["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"]);
    const rows: [string, Buffer, string | null][] = [
      ["darwin-arm64", MACH_O, null],
      ["darwin-x64", MACH_O, "a Mach-O binary for another architecture"],
      ["linux-x64", MACH_O, "a Mach-O binary"],
      ["linux-arm64", MACH_O, "a Mach-O binary"],
      ["linux-x64", elf(62), null],
      ["linux-arm64", elf(62), "an ELF binary for machine 62"],
      ["linux-arm64", elf(183), null],
      ["darwin-arm64", elf(183), "an ELF binary for machine 183"],
      ["linux-x64", SCRIPT, null],
    ];
    const dir = mkdtempSync(join(tmpdir(), "foreign-head-"));
    try {
      for (const [place, head, why] of rows) {
        writeFileSync(join(dir, "probe"), head);
        expect([place, foreignTreeFiles(dir, placeOf(place))[0]?.why ?? null]).toEqual([place, why]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(() => placeOf("windows-x64")).toThrow("names no machine");
  });

  it("treats explicit empty ANA_LOGINS as an empty pool rather than widening to every login in env", () => {
    const env = { CLAUDE_CODE_OAUTH_TOKEN2: "tok-2", CLAUDE_CODE_OAUTH_TOKEN3: "tok-3" };
    expect(allowedLogins(env)).toEqual(["2", "3"]);
    expect(allowedLogins({ ...env, ANA_LOGINS: "" })).toEqual([]);
    expect(allowedLogins({ ...env, ANA_LOGINS: "  " })).toEqual([]);
    expect(allowedLogins({ ...env, ANA_LOGINS: "3" })).toEqual(["3"]);
  });

  it("parses structured active/inactive ANA_LOGINS JSON, excludes inactive logins from the pool, and rejects malformed configs", () => {
    const structured = JSON.stringify({
      inactive: {
        claude1: { sub: "ultra", runs: 2, account: "a@example.com" },
        claude3: { sub: "ultra", account: "c@example.com" },
        claude4: { account: "d@example.com" },
      },
      active: { claude2: { sub: "ultra", runs: 2, account: "b@example.com" }, codex: { runs: 1 } },
    });
    const env = { ANA_LOGINS: structured, CLAUDE_CODE_OAUTH_TOKEN1: "t1", CLAUDE_CODE_OAUTH_TOKEN2: "t2" };
    expect(allowedLogins(env)).toEqual(["2"]);
    expect(["1", "2", "3", "4", "codex"].map((id) => capOf(env, id))).toEqual(["2", "2", "3", null, "1"]);
    for (const bad of [
      "{broken",
      JSON.stringify({ inactive: { claude1: {} } }),
      JSON.stringify({ active: { unknown: {} } }),
      JSON.stringify({ active: { claude2: {} }, inactive: { "2": {} } }),
      JSON.stringify({ active: { claude2: { runs: -1 } } }),
      JSON.stringify({ active: {}, extra: {} }),
    ]) {
      expect(() => allowedLogins({ ANA_LOGINS: bad })).toThrow();
    }
  });

  it("reads a prompt-opened campaign with a frozen exam and zero tasks as examine, not prepare", () => {
    const at = "2026-11-22T00:00:00.000Z";
    const events = [
      logged(at, "campaign.opened", { prompt: "statistical diagnostics", freshIncumbent: true }),
      logged(at, "exam.drafted", { session: "d-1", draft: { tasks: [] } }),
      logged(at, "checker.read", { contract: "c1", checks: "k1", faults: [] }),
      logged(at, "contract.frozen", { contract: "c1", checks: "k1" }),
    ] as const;
    expect(planOn(events).unprepared).toBe(false);
    expect(decidedOn(events)?.move).toBe("examine");
    const older = logged(at, "campaign.opened", { prompt: "statistical diagnostics" });
    expect(decidedOn([older, ...events.slice(1)])).toBeNull();
    const packEvents = events.slice(1);
    expect(planOn(packEvents).unprepared).toBe(true);
    expect(decidedOn(packEvents)?.move).toBe("prepare");
  });
});

describe("the line of an event", () => {
  it("is some text or none for every kind, also where a record holds nothing", () => {
    const lines = Object.values(EVENT_FORMATTERS).map((format) => format({}));
    expect(lines.filter((line) => line !== null && !/^[·◆⚠] \S/u.test(line))).toEqual([]);
  });
});

describe("a reported step that rests on set-aside tasks", () => {
  it("says the step fails with their rejections counted exactly when it does", () => {
    const report = EVENT_FORMATTERS["comparison.reported"];
    if (report === undefined) throw new Error("no comparison.reported formatter");
    const cases = ["step", "no-step"].flatMap((reading) =>
      [[], ["task"]].flatMap((aside) =>
        [0.01, 0.02, undefined].flatMap((level) =>
          [5, 6, 7, null].map((n) => ({ reading, aside, level, n })),
        ),
      ),
    );
    for (const { reading, aside, level, n } of cases) {
      const counted =
        n === null ? null : { wins: n, losses: 0, ties: 0, differences: Array.from({ length: n }, () => 1) };
      const line = report({ reading, aside, ...keyIfDefined("level", level), counted }) ?? "";
      const flips = reading === "step" && aside.length > 0 && n !== null && 2 ** -n > (level ?? 0.02);
      expect(line.includes(`with their rejections counted it reads ${String(n)}-0-0, no step`)).toBe(flips);
    }
    const admit = EVENT_FORMATTERS["checker.admitted"];
    expect(
      admit?.({
        session: "checker-1",
        digest: "abcdef1234567890",
        source: { tasks: [{}, {}], accept_controls: [{}], reject_controls: [{}, {}] },
      }),
    ).toBe("◆ checker admitted abcdef12 (2 tasks, 3 controls)");
    expect(admit?.({ digest: "abcdef1234567890" })).toBe("◆ checker admitted abcdef12");
  });
});

describe("runs seed --points", () => {
  it("lists build.checkpoint and both candidate and starter comparison.started cuts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ana-seed-points-"));
    const originalLog = console.log;
    const printed: string[] = [];
    console.log = (...args: unknown[]) => {
      printed.push(args.map(String).join(" "));
    };
    try {
      const at = "2026-11-26T00:00:00.000Z";
      const rows = [
        logged(at, "build.started", { session: "b-1" }),
        logged(at, "build.checkpoint", { session: "b-1", harness: "h1" }),
        logged(at, "comparison.started", { session: "g-1", old: "starter", fresh: "h1", starter: "starter" }),
        logged(at, "harness.promoted", { from: "starter", harness: "h1" }),
        logged(at, "comparison.started", { session: "g-2", old: "h1", fresh: "starter", starter: "starter" }),
        logged(at, "comparison.reported", {
          session: "g-2",
          old: "h1",
          fresh: "starter",
          starter: "starter",
          reading: "no-step",
          level: 0.02,
          scored: { wins: 0, losses: 5, ties: 0, differences: [-1, -1, -1, -1, -1] },
        }),
      ];
      writeFileSync(join(dir, "log.jsonl"), `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
      await seed(["--from", dir, "--points"]);
      expect(printed.join("\n").split("\n")).toEqual([
        "0 build.started b-1",
        "1 build.checkpoint b-1 h1",
        "2 comparison.started g-1",
        "3 harness.promoted h1",
        "4 comparison.started g-2 starter read",
        "5 comparison.reported g-2 no-step",
      ]);
    } finally {
      console.log = originalLog;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("firstComparisonDelay", () => {
  it("measures delay from the powered floor rather than comparisonFloor across targets and pool sizes", () => {
    const at = (minutes: number) =>
      new Date(Date.parse("2026-12-10T00:00:00.000Z") + minutes * 60_000).toISOString();
    const build = (target: number | undefined, gatesAt: readonly number[], comparedAt: number) => [
      logged(at(0), "campaign.opened" as const, { terms: { level: "0.02" } }),
      ...(target === undefined ? [] : [logged(at(0), "campaign.setting" as const, { target })]),
      logged(at(1), "checker.read" as const, { faults: [] }),
      logged(at(2), "contract.frozen" as const, { contract: "c", checks: "k" }),
      ...gatesAt.flatMap((minute, index) => {
        const version = `v-${String(index)}`;
        return [
          logged(at(minute), "task.proposed" as const, { version }),
          logged(at(minute), "task.gate" as const, { version, gate: 1, outcome: "passed" }),
        ];
      }),
      logged(at(comparedAt), "comparison.started" as const, { session: "g-1" }),
    ];

    const subPowered = build(
      undefined,
      Array.from({ length: 12 }, (_, i) => 5 + i),
      150,
    );
    expect(firstComparisonDelay(subPowered)).toBeNull();

    const fifteen = Array.from({ length: 15 }, (_, i) => 5 + i);
    expect(firstComparisonDelay(build(24, fifteen, 150))).toEqual(
      firstComparisonDelay(build(20, fifteen, 150)),
    );
    expect(firstComparisonDelay(build(24, fifteen, 150))).not.toBeNull();

    const latePowered = build(
      undefined,
      [...Array.from({ length: 10 }, (_, i) => 5 + i), ...Array.from({ length: 5 }, (_, i) => 120 + i)],
      150,
    );
    const late = firstComparisonDelay(latePowered);
    expect(late?.long).toBe(false);
    expect(late?.hours).toBeCloseTo(26 / 60, 2);

    const trueHoldOff = build(
      undefined,
      Array.from({ length: 15 }, (_, i) => 5 + i),
      150,
    );
    const heldOff = firstComparisonDelay(trueHoldOff);
    expect(heldOff?.long).toBe(true);
    expect(heldOff?.hours).toBeCloseTo(131 / 60, 2);

    const smallerTarget = build(
      10,
      Array.from({ length: 10 }, (_, i) => 5 + i),
      150,
    );
    const small = firstComparisonDelay(smallerTarget);
    expect(small?.long).toBe(true);
    expect(small?.hours).toBeCloseTo(136 / 60, 2);

    const releasedBelowFloor = [
      logged(at(0), "campaign.opened" as const, { terms: { level: "0.02" } }),
      logged(at(1), "checker.read" as const, { faults: [] }),
      logged(at(2), "contract.frozen" as const, { contract: "c", checks: "k" }),
      ...Array.from({ length: 15 }, (_, index) => {
        const version = `r-${String(index)}`;
        return [
          logged(at(5 + index), "task.proposed" as const, { version }),
          logged(at(5 + index), "task.gate" as const, { version, gate: 1, outcome: "passed" }),
          ...(index < 2
            ? [logged(at(5 + index), "task.state" as const, { version, state: "released" })]
            : []),
        ];
      }).flat(),
      logged(at(150), "comparison.started" as const, { session: "g-1" }),
    ];
    expect(firstComparisonDelay(releasedBelowFloor)).toBeNull();

    const returned = (back: number) => [
      ...trueHoldOff.slice(0, -1),
      logged(at(30), "task.state" as const, { version: "v-3", state: "refused" }),
      ...(back === 0
        ? []
        : [
            logged(at(back), "task.proposed" as const, { version: "v-new" }),
            logged(at(back), "task.gate" as const, { version: "v-new", gate: 1, outcome: "passed" }),
          ]),
      logged(at(150), "comparison.started" as const, { session: "g-1" }),
    ];
    expect(firstComparisonDelay(returned(0))).toBeNull();
    const again = firstComparisonDelay(returned(140));
    expect(again?.long).toBe(false);
    expect(again?.hours).toBeCloseTo(10 / 60, 2);

    const raised = (more: number) => [
      ...build(
        10,
        Array.from({ length: 10 }, (_, i) => 5 + i),
        150,
      ).slice(0, -1),
      logged(at(60), "campaign.setting" as const, { target: 20 }),
      ...build(
        undefined,
        Array.from({ length: more }, () => 140),
        150,
      )
        .slice(3)
        .map((event, row) => ({
          ...event,
          data: "version" in event.data ? { ...event.data, version: `w-${String(row >> 1)}` } : event.data,
        })),
    ];
    expect(firstComparisonDelay(raised(4))).toBeNull();
    expect(firstComparisonDelay(raised(5))?.hours).toBeCloseTo(10 / 60, 2);

    const capped = (dollars: number) => [
      logged(at(0), "campaign.opened" as const, {
        terms: { level: "0.02" },
        budget: { dollars, reserve: 3 },
      }),
      logged(at(1), "solve.started" as const, { solve: "s-1", task: "ex-1", condition: "c" }),
      logged(at(1), "solve.finished" as const, { solve: "s-1", ending: { outcome: "pass" }, billed: 2 }),
      ...trueHoldOff.slice(1),
    ];
    expect(firstComparisonDelay(capped(40))).toBeNull();
    expect(firstComparisonDelay(capped(400))?.long).toBe(true);

    const lateSetting = [
      ...build(
        undefined,
        Array.from({ length: 10 }, (_, i) => 5 + i),
        150,
      ).slice(0, -1),
      logged(at(100), "campaign.setting" as const, { target: 10 }),
      logged(at(150), "comparison.started" as const, { session: "g-1" }),
    ];
    const fromSetting = firstComparisonDelay(lateSetting);
    expect(fromSetting?.long).toBe(false);
    expect(fromSetting?.hours).toBeCloseTo(50 / 60, 2);

    const lateChecker = [
      logged(at(0), "campaign.opened" as const, { terms: { level: "-0.02" } }),
      ...Array.from({ length: 15 }, (_, index) => {
        const version = `c-${String(index)}`;
        return [
          logged(at(5 + index), "task.proposed" as const, { version }),
          logged(at(5 + index), "task.gate" as const, { version, gate: 1, outcome: "passed" }),
        ];
      }).flat(),
      logged(at(90), "contract.frozen" as const, { contract: "c", checks: "k" }),
      logged(at(90), "checker.read" as const, { faults: [] }),
      logged(at(150), "comparison.started" as const, { session: "g-1" }),
    ];
    const fromChecker = firstComparisonDelay(lateChecker);
    expect(fromChecker?.long).toBe(false);
    expect(fromChecker?.hours).toBeCloseTo(60 / 60, 2);

    const duringOpenExam = [
      logged(at(0), "campaign.opened" as const, { terms: { level: "0.02" } }),
      logged(at(1), "checker.read" as const, { faults: [] }),
      logged(at(2), "contract.frozen" as const, { contract: "c", checks: "k" }),
      logged(at(3), "exam.started" as const, { session: "x-1" }),
      ...Array.from({ length: 15 }, (_, index) => {
        const version = `x-${String(index)}`;
        return [
          logged(at(5 + index), "task.proposed" as const, { version }),
          logged(at(5 + index), "task.gate" as const, { version, gate: 1, outcome: "passed" }),
        ];
      }).flat(),
      logged(at(90), "exam.finished" as const, { session: "x-1" }),
      logged(at(175), "build.call" as const, { tool: "compare", ms: 40 * 60_000 }),
      logged(at(180), "comparison.started" as const, { session: "g-1" }),
    ];
    const examWait = firstComparisonDelay(duringOpenExam);
    expect(examWait?.long).toBe(false);
    expect(examWait?.hours).toBeCloseTo(90 / 60, 2);
    expect(examWait?.summary).toContain("0.67 h inside Builder waits");

    const stillExamining = duringOpenExam.slice(0, -3);
    expect(firstComparisonDelay(stillExamining)).toBeNull();

    const crashedExam = [
      ...stillExamining,
      logged(at(200), "comparison.started" as const, { session: "g-1" }),
    ];
    const crashedDelay = firstComparisonDelay(crashedExam);
    expect(crashedDelay?.long).toBe(true);
    expect(crashedDelay?.hours).toBeGreaterThan(2.5);
  });
});
