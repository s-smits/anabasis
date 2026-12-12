import { afterAll, describe, expect, it } from "bun:test";
import {
  deferredBy,
  domainBreakers,
  dueLines,
  nextOf,
  openingOf,
  promptDriftWarnings,
} from "#skills/run-improvement-campaign/scripts/wri2p2.ts";
import { pulse } from "#tools/runs/pulse.ts";
import { promptOpeningOf, type Run } from "#tools/runs/registry.ts";
import { clockTurns, progressOf as rowOf, triggerOf } from "#tools/runs/summary.ts";
import {
  carriedIn,
  carryOf,
  checkedStepsOf,
  madeBy,
  noPullOf,
  outcomesOf,
  pullsOf,
  unresolvedOf,
} from "#tools/wri/findings.ts";
import type { LogEvent } from "../src/kernel/log.ts";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { capturedExecPath, capturedSpawn } from "../src/meta/process.ts";

const folders: string[] = [];
const live = { name: "r", host: "here", live: true };
const HOUR = 3_600_000;
const OPENED = Date.parse("2026-11-04T00:00:00.000Z");

afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

function scratch(): string {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-wri2p2-")));
  folders.push(folder);
  return folder;
}

const at = (hours: number) => new Date(OPENED + hours * HOUR).toISOString();
const event = (hours: number, kind: LogEvent["kind"], data: JsonObject = {}): LogEvent => ({
  at: at(hours),
  kind,
  data,
});
const opening = (hours = 0) => event(hours, "campaign.opened");
const reported = (hours: number, wins: number, losses: number, ties: number, reading = "no-step") =>
  event(hours, "comparison.reported", {
    session: `g-${String(hours)}`,
    reading,
    scored: { wins, losses, ties },
  });
const promotedEvents = (count: number) => [
  opening(),
  ...Array.from({ length: count }, (_, idx) =>
    event(idx + 1, "harness.promoted", { harness: String(idx + 1).repeat(8) }),
  ),
];

describe("the trigger across promotions 0..5 and non-promotion bounds", () => {
  it("opens at every promotion 1..5, at an all-tied comparison, or at 12 hours, and never before", () => {
    const now = OPENED + 3 * HOUR;
    const short = [opening(), reported(2, 3, 1, 4)];
    expect(triggerOf(rowOf(live, short, now))).toBeNull();
    expect(triggerOf(rowOf(live, promotedEvents(1), now))).toBe("1 promotion");
    for (const count of [2, 3, 4, 5]) {
      expect(triggerOf(rowOf(live, promotedEvents(count), now))).toBe(`${String(count)} promotions`);
    }
    const tied = rowOf(live, [opening(), reported(2, 0, 0, 8)], now);
    expect(triggerOf(tied)).toBe("all tasks tied in comparison");
    expect(triggerOf(rowOf(live, short, OPENED + 13 * HOUR))).toBe("13.0 h since opening");
  });

  it("reads a comparison that scored nothing as no tie, since it tested nothing", () => {
    const unscored = [opening(), reported(2, 0, 0, 0, "not-scored")];
    expect(triggerOf(rowOf(live, unscored, OPENED + 3 * HOUR))).toBeNull();
  });

  it("opens on an ablation pause or 4 comparisons with 0 promotions", () => {
    const now = OPENED + 5 * HOUR;
    const fourNoStep = [
      opening(),
      reported(1, 2, 1, 5),
      reported(2, 3, 2, 3),
      reported(3, 1, 2, 5),
      reported(4, 2, 2, 4),
    ];
    expect(triggerOf(rowOf(live, fourNoStep, now))).toBe("4 comparisons with 0 promotions");
    const settledAndReverted = [
      opening(),
      event(1, "comparison.reported", {
        session: "g-1",
        reading: "no-step",
        scored: { wins: 2, losses: 1, ties: 5 },
      }),
      event(2, "comparison.reported", {
        session: "g-1",
        reading: "no-step",
        scored: { wins: 2, losses: 1, ties: 5 },
      }),
      event(2, "harness.promoted", { harness: "1".repeat(8) }),
      event(3, "harness.reverted", { harness: "0".repeat(8), from: "1".repeat(8) }),
    ];
    expect(rowOf(live, settledAndReverted, now)).toMatchObject({ compared: 1, promotions: 0 });

    const pausedLog = [
      opening(),
      event(1, "build.started", { session: "b-1" }),
      event(2, "campaign.word", {
        word: "pause",
        why: "--ablation (4 comparisons, 0 promotions)",
        after: "ablation",
      }),
      event(3, "build.finished", { session: "b-1", ended: "stopped" }),
    ];
    const pausedRow = rowOf(live, pausedLog, now);
    expect(pausedRow.ablationPaused).toBe(true);
    expect(triggerOf(pausedRow)).toBe("ablation pause");
    expect(openingOf({ ...live, ablationPaused: true }, "ablation pause", [])[0]).toBe(
      "step: open · ablation pause",
    );

    const endedAfterPause = [...pausedLog, event(4, "campaign.ended", { ending: "stop" })];
    expect(rowOf({ ...live, live: false }, endedAfterPause, now).ablationPaused).toBe(false);
    expect(triggerOf(rowOf({ ...live, live: false }, endedAfterPause, now))).toBeNull();
    const draftedAfterPause = [...pausedLog, event(4, "draft.started", { session: "d-2" })];
    expect(rowOf(live, draftedAfterPause, now).ablationPaused).toBe(false);
  });

  it("opens on a run that closed after a comparison, and not on one that never compared", () => {
    const closed = [opening(), reported(1, 1, 1, 0), event(2, "campaign.ended", { ending: "stop" })];
    expect(triggerOf(rowOf({ ...live, live: false }, closed, OPENED))).toBe("closed (stop)");
    const empty = [opening(), event(1, "campaign.ended", { ending: "exam" })];
    expect(triggerOf(rowOf({ ...live, live: false }, empty, OPENED))).toBeNull();
  });
});

describe("a run's step at promotions 1..5 and exact-count deferredBy", () => {
  const row = { name: "r1", host: "here", live: true };
  const pausing = (args: string[]) => [{ pid: 1, cwd: "/w", args }];

  it("emits decide at promotions 1..4 and ceiling pause at 5+", () => {
    for (const promos of [1, 2, 3, 4]) {
      const trigger = promos === 1 ? "1 promotion" : `${String(promos)} promotions`;
      const lines = openingOf({ ...row, promotions: promos }, trigger, []);
      expect(lines[0]).toStartWith(`step: decide · ${trigger};`);
      expect(lines[1]).toBe("  bun run runs pause r1 --after reported --yes");
    }
    const atCeiling = openingOf({ ...row, promotions: 5 }, "5 promotions", []);
    expect(atCeiling[0]).toStartWith("step: pause · 5 promotions; ceiling reached (5 promotions)");
    expect(atCeiling[1]).toBe("  bun run runs pause r1 --after reported --yes");

    const clockPause = openingOf({ ...row, promotions: 0 }, "12.0 h since opening", []);
    expect(clockPause[0]).toBe(
      "step: pause · 12.0 h since opening; the investigation opens once the run stops after its next comparison",
    );
  });

  it("keeps past a promotion only when the deviation names that exact promotion trigger", () => {
    const clockDev = ["| step | reason |\n| --- | --- |\n| pause:r1 | still climbing |"];
    expect(deferredBy(clockDev, "r1", "12.0 h since opening", 0)).toBe("still climbing");
    expect(deferredBy(clockDev, "r1", "1 promotion", 1)).toBeNull();

    const p1Dev = ["| step | reason |\n| --- | --- |\n| pause:r1 | past 1 promotion: waiting for P2 |"];
    expect(deferredBy(p1Dev, "r1", "1 promotion", 1)).toBe("past 1 promotion: waiting for P2");
    expect(deferredBy(p1Dev, "r1", "2 promotions", 2)).toBeNull();

    const p2Dev = ["| step | reason |\n| --- | --- |\n| pause:r1 | past 2 promotions: waiting for P3 |"];
    expect(deferredBy(p2Dev, "r1", "2 promotions", 2)).toBe("past 2 promotions: waiting for P3");
    expect(deferredBy(p2Dev, "r1", "3 promotions", 3)).toBeNull();
  });

  it("waits while a pause of the run is armed, and opens once the run has stopped", () => {
    const armed = pausing(["bun", "tools/runs/cli.ts", "pause", "r1", "--after", "reported", "--yes"]);
    expect(openingOf({ ...row, promotions: 2 }, "2 promotions", armed)[0]).toStartWith("step: waits");
    expect(
      openingOf(
        { ...row, promotions: 2 },
        "2 promotions",
        pausing(["bun", "tools/runs/cli.ts", "continue", "r1", "--after", "reported"]),
      )[0],
    ).toStartWith("step: pause");
    expect(
      openingOf(
        { ...row, promotions: 2 },
        "2 promotions",
        pausing(["bun", "tools/runs/cli.ts", "continue", "r1"]),
      )[0],
    ).toStartWith("step: decide");
    expect(
      openingOf({ ...row, promotions: 2 }, "2 promotions", pausing(["bun", "cli.ts", "pause", "r2"]))[0],
    ).toStartWith("step: decide");
    expect(openingOf({ ...row, live: false, promotions: 1 }, "1 promotion", armed)[0]).toBe(
      "step: open · 1 promotion",
    );
    expect(openingOf(row, null, [])).toEqual(["step: run"]);
  });
});

describe("the clock trigger", () => {
  it("says the second a live run's clock trigger turns, which a timer set to the minute would miss", () => {
    const opened = [event(46.5 / 3600, "campaign.opened")];
    const minute = OPENED + 12 * HOUR;
    const early = rowOf({ name: "r1", host: "here", live: true }, opened, minute);
    expect(triggerOf(early)).toBeNull();
    const turns = clockTurns(early, minute);
    expect(turns).toBe("2026-11-04T12:00:47Z");
    const read = (when: number) => triggerOf(rowOf({ name: "r1", host: "here", live: true }, opened, when));
    expect(read(Date.parse(turns))).toBe("12.0 h since opening");
    expect(read(Date.parse(turns) - 1000)).toBeNull();
    const step = openingOf(early, null, [], null, turns);
    expect(step).toEqual([`step: run · its clock trigger turns at ${turns}`]);
    const lines = dueLines([{ row: early, last: minute, dir: null, step }], () => minute, minute);
    expect(lines).toEqual([
      "due at 2026-11-04T12:00Z · nothing owed · 1 run(s) live",
      `run · r1 · its clock trigger turns at ${turns}`,
    ]);
    expect(openingOf({ ...early, live: false }, null, [], null, turns)).toEqual(["step: run"]);
  });
});

describe("WRI2P2 gate hygiene: isolated auto-skip, zero-PR plans, and opposed carry pruning", () => {
  function seedIteration(
    root: string,
    options: { readonly overview: string; readonly plan?: string },
  ): string {
    const cycle = join(root, "2026-11-23-cycle-v0131");
    const dir = join(root, "2026-11-23-demo");
    mkdirSync(join(dir, "lanes"), { recursive: true });
    mkdirSync(cycle, { recursive: true });
    writeFileSync(join(dir, "iteration.json"), JSON.stringify({ opened: at(0), runs: ["r1"], protocol: 2 }));
    writeFileSync(join(dir, "investigation.json"), JSON.stringify({ logs: ["/tmp/r1/log.jsonl"] }));
    writeFileSync(
      join(dir, "shared-instructions.md"),
      "## Prior state\nfilled\n## Campaigns under review\nfilled\n## Notes\nfilled\n",
    );
    writeFileSync(join(dir, "overview.md"), options.overview);
    writeFileSync(
      join(dir, "record.md"),
      checkedStepsOf(["r1"])
        .map((words) => `## ${words.join(" ")}\nread at 2026-11-23T00:00Z, exit 0\n`)
        .join("\n"),
    );
    writeFileSync(join(dir, "lanes", "01-report.md"), "Lane 1 report\nno finding\n");
    writeFileSync(
      join(dir, "launch.json"),
      JSON.stringify({
        sessions: [{ name: "s1", task: "t", ownedPaths: [join(dir, "lanes", "01-report.md")] }],
      }),
    );
    if (options.plan !== undefined) {
      writeFileSync(join(dir, "synthesis.md"), "# Synthesis\n");
      writeFileSync(join(dir, "reports.md"), "# Reports\n");
      writeFileSync(join(cycle, "predictions-r1.md"), "| id | claim |\n| --- | --- |\n| P1 | holds |\n");
      writeFileSync(
        join(cycle, "outcomes-r1.md"),
        "Log events at resolution: 10\n\n| id | outcome |\n| --- | --- |\n| P1 | held |\n",
      );
      writeFileSync(
        join(dir, "vetting.md"),
        [
          "| id | finding | lanes | standing | owner | importance | verdict | fate |",
          "| --- | --- | --- | --- | --- | --- | --- | --- |",
          "| vet-1 | P1 clean | 1 | new | `src/kernel/verify.ts` | I3 | refuted | no action |",
        ].join("\n"),
      );
      writeFileSync(join(dir, "cross-domain.md"), "# Cross-domain\n");
      writeFileSync(join(dir, "plan.md"), options.plan);
    }
    return dir;
  }

  it("advances directly to synthesis when no isolated lane exists in the active catalogue", () => {
    const root = scratch();
    const quiet = seedIteration(join(root, "quiet"), { overview: "REFUSALS BY CHECK (lane 2): 0\n" });
    expect(nextOf(quiet, { root: join(root, "quiet") })[0]).toStartWith("step: synthesise");
  });

  it("closes cleanly with Pull request: none without levers.md or cross-domain.md", () => {
    const root = scratch();
    const dir = seedIteration(root, {
      overview: "REFUSALS BY CHECK (lane 1): 0\n",
      plan: [
        "# Plan",
        "- Pull request: none — all findings refuted",
        "## Intentionally opposed",
        "- none",
      ].join("\n"),
    });
    expect(nextOf(dir, { root, campaigns: [], lengthOf: () => 10 })[0]).toBe(
      "step: done · no code change (see plan.md)",
    );
  });

  it("supports bulleted 1-2 compartment PRs, canonical predictions/<run>.md inline outcomes, and 0-promo jobstat outside skip", () => {
    const planText = "# Plan\n- **Pull requests**: #101, #102\n## Intentionally opposed\n- none\n";
    expect(pullsOf(planText)).toEqual([101, 102]);
    expect(pullsOf("Pull request: none — superseded by #199\n")).toEqual([]);
    expect(noPullOf("Pull request: none — superseded by #199\n")).toBe(true);
    expect(noPullOf("```\nPull request: none — template\n```\n")).toBe(false);
    expect(pullsOf("Pull request: #101 (reverts #88)\n")).toEqual([101]);
    expect(madeBy(planText, "", "buffer-fresh-opus-forkedPR101-x")).toBe(false);
    expect(madeBy(planText, "", "buffer-fresh-opus-forkedPR102-x")).toBe(true);

    const root = scratch();
    const dir = join(root, "2026-12-07-jobstat-demo");
    const run = "jobstat-fresh-opus-forkedPR100-x";
    mkdirSync(join(dir, "lanes"), { recursive: true });
    mkdirSync(join(root, "predictions"), { recursive: true });
    writeFileSync(join(dir, "iteration.json"), JSON.stringify({ opened: at(0), runs: [run], protocol: 2 }));
    writeFileSync(join(dir, "investigation.json"), JSON.stringify({ logs: [`/tmp/${run}/log.jsonl`] }));
    writeFileSync(
      join(dir, "shared-instructions.md"),
      "## Prior state\nfilled\n## Campaigns under review\nfilled\n## Notes\nfilled\n",
    );
    writeFileSync(
      join(dir, "record.md"),
      checkedStepsOf([run])
        .map((words) => `## ${words.join(" ")}\nread at 2026-12-07T00:00Z, exit 0\n`)
        .join("\n"),
    );
    writeFileSync(join(dir, "lanes", "01-report.md"), "Lane 1 report\nno finding\n");
    writeFileSync(
      join(dir, "launch.json"),
      JSON.stringify({
        sessions: [{ name: "s1", task: "t", ownedPaths: [join(dir, "lanes", "01-report.md")] }],
      }),
    );
    writeFileSync(join(dir, "synthesis.md"), "# Synthesis\n");
    writeFileSync(join(dir, "reports.md"), "# Reports\n");
    writeFileSync(
      join(root, "predictions", `${run}.md`),
      [
        "| id | PR | group | claim | refuted if | outcome |",
        "| --- | --- | --- | --- | --- | --- |",
        "| P1 | #100 | first | holds | fails | confirmed |",
        "",
        "Log events at resolution: 42",
      ].join("\n"),
    );
    writeFileSync(join(root, "predictions", "outcomes-other.md"), "## Carried\n- other:P9\n");
    expect(carriedIn(root, dir).some((entry) => entry.run.startsWith("outcomes-"))).toBe(false);
    writeFileSync(
      join(dir, "vetting.md"),
      [
        "| id | finding | lanes | standing | owner | importance | verdict | fate |",
        "| --- | --- | --- | --- | --- | --- | --- | --- |",
        "| vet-1 | P1 clean | 1 | new | `src/kernel/verify.ts` | I3 | refuted | none |",
      ].join("\n"),
    );
    writeFileSync(join(dir, "plan.md"), planText);
    const fork = "jobstat-fresh-opus-forkedPR102-x";
    writeFileSync(
      join(root, "predictions", `${fork}.md`),
      "| id | PR | group | claim | refuted if | outcome |\n| --- | --- | --- | --- | --- | --- |\n| P2 | #102 | first | ok | fails | pending |\n",
    );

    expect(nextOf(dir, { root, campaigns: [fork], lengthOf: () => 42, promotionsOf: () => 0 })[0]).toBe(
      `step: done · #101, #102 measured by ${fork}`,
    );
    expect(
      nextOf(dir, { root, campaigns: [fork], lengthOf: () => 42, promotionsOf: () => 1 })[0],
    ).toStartWith("step: outside ·");
  });

  it("raises domain circuit breaker only on >= 2 consecutive newest finished/ablation-paused 0-promo runs with >= 6 comparisons", () => {
    const mk = (
      name: string,
      opened: number,
      promotions: number,
      compared: number,
      opts: { live?: boolean; ending?: string | null; ablationPaused?: boolean } = {},
    ) => ({
      row: {
        name,
        host: "here",
        live: opts.live ?? false,
        promotions,
        compared,
        allTied: false,
        ending: opts.ending ?? "stop",
        hours: 8,
        ablationPaused: opts.ablationPaused ?? false,
      },
      opened,
    });
    expect(
      domainBreakers([
        mk("jobstat-fresh-opus-r1-x", 1000, 1, 3),
        mk("jobstat-fresh-opus-r2-x", 2000, 0, 3),
        mk("jobstat-fresh-opus-r3-x", 3000, 0, 3, { live: true, ablationPaused: true }),
        mk("buffer-fresh-opus-b1-x", 3000, 1, 2),
      ]),
    ).toEqual([
      "breaker · jobstat · 0 promotions across newest 2 finished runs (6 comparisons): halt launches until structural overhaul or §3 decision",
    ]);
    expect(
      domainBreakers([
        mk("jobstat-fresh-opus-r2-x", 2000, 0, 3),
        mk("jobstat-fresh-opus-r3-x", 3000, 0, 3, { live: true }),
      ]),
    ).toEqual([]);
    expect(
      domainBreakers([
        mk("jobstat-fresh-opus-r2-x", 2000, 0, 3, { ending: "environment" }),
        mk("jobstat-fresh-opus-r3-x", 3000, 0, 3),
      ]),
    ).toEqual([]);
    expect(
      domainBreakers([mk("jobstat-fresh-opus-r2-x", 2000, 0, 3), mk("jobstat-fresh-opus-r3-x", 3000, 1, 3)]),
    ).toEqual([]);
    expect(
      domainBreakers([mk("jobstat-fresh-opus-r2-x", 2000, 0, 2), mk("jobstat-fresh-opus-r3-x", 3000, 0, 3)]),
    ).toEqual([]);

    expect(
      promptDriftWarnings([
        { name: "jobstat-fresh-opus-v12-x", opened: 1000, promotions: 2, promptHash: "a6d0e5a62d1111" },
        { name: "jobstat-fresh-opus-r2-x", opened: 2000, promotions: 0, promptHash: "f0654d4a532222" },
        { name: "buffer-fresh-opus-r1-x", opened: 1000, promotions: 2, promptHash: "0f37ae3f5c0000" },
        { name: "buffer-fresh-opus-r2-x", opened: 2000, promotions: 0, promptHash: "0f37ae3f5c0000" },
        { name: "truss-fresh-opus-r1-x", opened: 1000, promotions: 0, promptHash: "bdb05c1cb00000" },
      ]),
    ).toEqual([
      "prompt-drift · jobstat · jobstat-fresh-opus-r2-x prompt f0654d4a53 differs from newest promoted run jobstat-fresh-opus-v12-x (a6d0e5a62d): verify intended change before launching",
    ]);
    expect(
      promptDriftWarnings([
        { name: "jobstat-fresh-opus-v12-x", opened: 1000, promotions: 2, promptHash: "a6d0e5a62d1111" },
        { name: "jobstat-fresh-opus-v13-x", opened: 2000, promotions: 1, promptHash: "f0654d4a532222" },
      ]),
    ).toEqual([]);

    const bigLog = join(scratch(), "big.jsonl");
    const bigPrompt = "x".repeat(70_000);
    writeFileSync(bigLog, `${JSON.stringify(event(0, "campaign.opened", { prompt: bigPrompt }))}\n`);
    const parsed = promptOpeningOf(bigLog);
    expect(parsed?.opened).toBe(OPENED);
    expect(parsed?.promptHash).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("excludes parent predictions retired under ## Intentionally opposed from carryOf and normalizes legacy outcomes", () => {
    const parent = {
      name: "parent-run",
      predictions: "| id | claim |\n| --- | --- |\n| P1 | keeps |\n| P2 | retires |\n| P3 | ok |\n",
      outcomes: "| id | outcome |\n| --- | --- |\n| P1 | not-observed |\n| P2 | unreached |\n| P3 | held |\n",
      plan: "## Intentionally opposed\n- P2: superseded by prompt rewrite\n",
    };
    expect(outcomesOf(parent.outcomes)).toEqual(
      new Map([
        ["P1", "not-observed"],
        ["P2", "not-observed"],
        ["P3", "confirmed"],
      ]),
    );
    const child = "## Carried\n- parent-run:P1\n";
    expect(carryOf(child, [parent])).toEqual({ owed: ["parent-run:P1"], missing: [] });
    expect(carryOf("## Carried\n", [parent])).toEqual({
      owed: ["parent-run:P1"],
      missing: ["parent-run:P1"],
    });
    expect(
      unresolvedOf(
        {
          predictions: "| id | group | claim |\n| --- | --- | --- |\n| P1 | first | spend <= $55 |\n",
          outcomes: "| id | outcome |\n| --- | --- |\n| P1 | inconclusive ($66 between $55 and $75) |\n",
          events: 10,
        },
        undefined,
        "predictions.md",
      ),
    ).toEqual([]);
  });
});

describe("pulse per-promotion surfacing and until.ts :next chaining", () => {
  it("surfaces every promotion 1..4 as a decision point and 5 as investigation due without re-firing", () => {
    const root = scratch();
    const log = join(root, "camp", "log.jsonl");
    const run: Run = { name: "camp", path: log, tree: root, end: "comparison.reported" };
    const life = { writing: true, kept: false };

    const e0 = [opening()];
    const l0 = pulse(run, e0, life, undefined, { now: OPENED + HOUR });
    expect(l0.seen.due).toBe(false);

    const e1 = promotedEvents(1);
    const l1 = pulse(run, e1, life, l0.seen, { now: OPENED + 2 * HOUR });
    expect(l1.said.join("\n")).toContain("⚠ decision point, 1 promotion:");
    expect(l1.seen.due).toBe("1 promotion");

    const l1Repeat = pulse(run, e1, life, l1.seen, { now: OPENED + 3 * HOUR });
    expect(l1Repeat.said.join("\n")).not.toContain("decision point");

    const e4 = promotedEvents(4);
    const l4 = pulse(run, e4, life, l1Repeat.seen, { now: OPENED + 4 * HOUR });
    expect(l4.said.join("\n")).toContain("⚠ decision point, 4 promotions:");

    const e5 = promotedEvents(5);
    const l5 = pulse(run, e5, life, l4.seen, { now: OPENED + 5 * HOUR });
    expect(l5.said.join("\n")).toContain("⚠ investigation due, 5 promotions:");

    const eReverted = [...e1, event(2, "harness.reverted", { harness: "0".repeat(8), from: "1".repeat(8) })];
    expect(pulse(run, eReverted, life, undefined, { now: OPENED + 6 * HOUR }).status).not.toContain(
      "1 promoted",
    );
  });

  it("until.ts --at harness.promoted:next wakes immediately when count already exceeds start + 1 on explicit count and rejects invalid targets", async () => {
    const root = scratch();
    const dir = join(root, "demo-run");
    mkdirSync(dir, { recursive: true });
    const log = join(dir, "log.jsonl");
    writeFileSync(
      log,
      `${promotedEvents(2)
        .map((each) => JSON.stringify(each))
        .join("\n")}\n`,
    );
    const script = join(
      import.meta.dir,
      "..",
      ".claude",
      "skills",
      "run-improvement-campaign",
      "scripts",
      "until.ts",
    );
    const hit = capturedSpawn([capturedExecPath, script, log, "--at", "harness.promoted:2"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = await new Response(hit.stdout).text();
    expect(await hit.exited).toBe(0);
    expect(out).toContain(
      "demo-run reached 2 harness.promoted; 2 harness.promoted (2 promoted in 0 compared, 3 events)",
    );
    expect(out).toContain(
      "Backtrack predictions-demo-run.md against the log and decide pause (--after reported) vs continue (up to 5).",
    );

    const endedLog = join(dir, "ended.jsonl");
    writeFileSync(
      endedLog,
      `${[...promotedEvents(1), event(2, "campaign.ended", { ending: "stop" })]
        .map((each) => JSON.stringify(each))
        .join("\n")}\n`,
    );
    const nextHit = capturedSpawn([capturedExecPath, script, endedLog, "--at", "harness.promoted:next"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const nextOut = await new Response(nextHit.stdout).text();
    expect(await nextHit.exited).toBe(0);
    expect(nextOut).toContain("reached an ending before any bound; 1 harness.promoted");

    const ablatedLog = join(dir, "ablated.jsonl");
    writeFileSync(
      ablatedLog,
      `${[
        ...promotedEvents(0),
        event(1, "build.started", { session: "b-1" }),
        event(2, "campaign.word", {
          word: "pause",
          why: "--ablation (4 comparisons, 0 promotions)",
          after: "ablation",
        }),
        event(3, "build.finished", { session: "b-1", ended: "stopped" }),
      ]
        .map((each) => JSON.stringify(each))
        .join("\n")}\n`,
    );
    const ablatedHit = capturedSpawn(
      [capturedExecPath, script, ablatedLog, "--at", "harness.promoted:next"],
      { stdout: "pipe", stderr: "pipe" },
    );
    const ablatedOut = await new Response(ablatedHit.stdout).text();
    expect(await ablatedHit.exited).toBe(0);
    expect(ablatedOut).toContain("reached an ablation pause before any bound; 0 harness.promoted");
    expect(ablatedOut).toContain("open WRI2P2");

    const resumedLog = join(dir, "resumed.jsonl");
    writeFileSync(
      resumedLog,
      `${[
        ...promotedEvents(0),
        event(1, "campaign.word", {
          word: "pause",
          why: "--ablation (4 comparisons, 0 promotions)",
          after: "ablation",
        }),
        event(2, "campaign.opened", {}),
        event(3, "campaign.ended", { ending: "stop" }),
      ]
        .map((each) => JSON.stringify(each))
        .join("\n")}\n`,
    );
    const resumedHit = capturedSpawn(
      [capturedExecPath, script, resumedLog, "--at", "harness.promoted:next"],
      { stdout: "pipe", stderr: "pipe" },
    );
    const resumedOut = await new Response(resumedHit.stdout).text();
    expect(await resumedHit.exited).toBe(0);
    expect(resumedOut).toContain("reached an ending before any bound; 0 harness.promoted");
    expect(resumedOut).not.toContain("ablation pause");

    const bad = capturedSpawn([capturedExecPath, script, log, "--at", "harness.promoted:zero"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await bad.exited).not.toBe(0);
  });
});
