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
  idsOf,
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
import { capturedExecPath, capturedSpawn } from "../src/meta/process.ts";
import { join } from "../src/meta/path.ts";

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

  it("opens on an ablation pause or 2 comparisons with 0 promotions", () => {
    const now = OPENED + 5 * HOUR;
    const twoNoStep = [opening(), reported(1, 2, 1, 5), reported(2, 3, 2, 3)];
    expect(triggerOf(rowOf(live, twoNoStep, now))).toBe("2 comparisons with 0 promotions");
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

function seedIteration(root: string, options: { readonly overview: string; readonly plan?: string }): string {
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

describe("WRI2P2 gate hygiene: isolated auto-skip, zero-PR plans, and opposed carry pruning", () => {
  it("asks for the debrief beside the lanes and before the synthesis, unless a reason to skip it is recorded", () => {
    const root = scratch();
    const quiet = seedIteration(join(root, "quiet"), { overview: "REFUSALS BY CHECK (lane 2): 0\n" });
    const next = () => nextOf(quiet, { root: join(root, "quiet") });
    const report = join(quiet, "lanes", "01-report.md");
    const besideLanes = () => {
      rmSync(report);
      const lines = next();
      writeFileSync(report, "Lane 1 report\nno finding\n");
      expect(lines[0]).toStartWith("step: reports");
      return lines.some((line) => line.includes(" debrief --out "));
    };
    expect(besideLanes()).toBe(true);
    expect(next()[0]).toStartWith("step: debrief");
    writeFileSync(
      join(quiet, "deviations.md"),
      "| step | reason |\n| --- | --- |\n| debrief | not approved |\n",
    );
    expect(next()[0]).toStartWith("step: synthesise");
    expect(next()).toContain("deviated: debrief · not approved");
    expect(besideLanes()).toBe(false);
    rmSync(join(quiet, "deviations.md"));
    mkdirSync(join(quiet, "debriefs"));
    for (const [status, step] of [
      ["skipped", "debrief"],
      ["failed", "debrief"],
      ["completed", "synthesise"],
    ] as const) {
      writeFileSync(join(quiet, "debriefs", "INDEX.md"), `| r1 | builder | ${status} | b-1 |\n`);
      expect(next()[0]).toStartWith(`step: ${step}`);
    }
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
    const pending = nextOf(dir, { root, campaigns: [], lengthOf: () => 42, promotionsOf: () => 0 });
    expect(pending[0]).toStartWith("step: launch");
    expect(pending.join(" ")).toContain("forkedPR102");
    expect(pending.join(" ")).not.toMatch(/--yes|--ablation/u);

    const fork = "jobstat-fresh-opus-forkedPR102-x";
    writeFileSync(
      join(root, "predictions", `${fork}.md`),
      "| id | PR | group | claim | refuted if | outcome |\n| --- | --- | --- | --- | --- | --- |\n| P2 | #102 | first | ok | fails | pending |\n",
    );

    expect(nextOf(dir, { root, campaigns: [fork], lengthOf: () => 42, promotionsOf: () => 0 })[0]).toBe(
      `step: done · #101, #102 measured by ${fork}`,
    );
    expect(nextOf(dir, { root, campaigns: [fork], lengthOf: () => 42, promotionsOf: () => 1 })[0]).toBe(
      `step: done · #101, #102 measured by ${fork}`,
    );
    expect(
      nextOf(dir, { root, campaigns: [fork], lengthOf: () => 42, promotionsOf: () => 2 })[0],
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

describe("prediction forms", () => {
  type Form = (id: string, outcome: string, outside: boolean) => string;
  const table: Form = (id, outcome, outside) =>
    `| id | group | claim | outcome |\n| --- | --- | --- | --- |\n| ${id} | ${outside ? "outside" : "first"} | holds | ${outcome} |\n`;
  const written =
    (mark: string): Form =>
    (id, outcome, outside) =>
      `${mark}**${id}.** The work gets better.\nWrong if: it does not.\n\nOutcome${outside ? " (outside)" : ""}: ${outcome}\n`;
  const forms = [table, written(""), written("- "), written("2. "), written("### ")];

  it("reads the same forecasts from a table, a paragraph, a list or headings, alone or mixed", () => {
    for (const form of forms) {
      for (const other of forms) {
        const text = [
          form("f1", "confirmed, 5 of 8 at 14:02 UTC", false),
          other("f2", "pending", true),
          form("f3", "not observed", false),
        ].join("\n");
        const left = (events: number, read?: string) =>
          unresolvedOf({ predictions: text, outcomes: text, events }, read, "p.md").join("\n");
        expect(idsOf(text).toSorted()).toEqual(["f1", "f2", "f3"]);
        expect(Object.fromEntries(outcomesOf(text))).toEqual({
          f1: "confirmed",
          f2: "pending",
          f3: "not-observed",
        });
        expect(left(0)).toBe("");
        expect(left(0, "scored")).toContain("f2 remain pending");
        expect(left(9)).toContain("f3 were resolved as not-observed or pending");
      }
    }
  });

  it("leaves a bold id without its own outcome as prose", () => {
    expect(idsOf("- **B7** (an earlier repair) is unread\n\n**f1.** No outcome follows.\n")).toEqual([]);
    expect(idsOf("**f1.** Claim.\n\n## Notes\nOutcome: pending\n")).toEqual([]);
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

  it("reports exact stage, concurrent sessions, comparison progress, armed pauses, troubles, and harness footprint", () => {
    const root = scratch();
    const runDir = join(root, "camp-stage");
    const log = join(runDir, "log.jsonl");
    const digest = "abcdef0123456789";
    mkdirSync(join(runDir, "states", digest, ".toolchain", "bin"), { recursive: true });
    mkdirSync(join(runDir, "states", digest, ".toolchain", "hooks"), { recursive: true });
    mkdirSync(join(runDir, "states", digest, ".toolchain", "docs"), { recursive: true });
    writeFileSync(join(runDir, "states", digest, ".toolchain", "bin", "calc"), "#!/bin/sh\necho ok\n", {
      mode: 0o755,
    });
    writeFileSync(
      join(runDir, "states", digest, ".toolchain", "hooks", "before_submit"),
      "#!/bin/sh\nexit 0\n",
      { mode: 0o755 },
    );
    writeFileSync(join(runDir, "states", digest, ".toolchain", "docs", "guide.md"), "# guide\n");
    const run: Run = { name: "camp-stage", path: log, tree: root, end: "comparison.reported" };
    const liveLife = { writing: true, kept: false };

    const draftEvents = [
      opening(),
      event(0.1, "draft.started", { session: "d-1", model: "claude/opus" }),
      event(0.2, "draft.turn", { session: "d-1" }),
      event(0.3, "draft.turn", { session: "d-1" }),
    ];
    expect(pulse(run, draftEvents, liveLife, undefined, { now: OPENED + HOUR }).status).toContain(
      "camp-stage  draft d-1 turn 2",
    );

    const calibratingEvents = [
      ...draftEvents,
      event(0.32, "solve.started", { solve: "cal-1", comparison: "d-1", task: "ex-1", condition: "c0" }),
      event(0.33, "solve.finished", { solve: "cal-1", ending: { outcome: "pass" } }),
      event(0.34, "solve.started", { solve: "cal-2", comparison: "d-1", task: "ex-2", condition: "c0" }),
    ];
    const calLook = pulse(run, calibratingEvents, liveLife, undefined, { now: OPENED + HOUR });
    expect(calLook.status).toContain("draft d-1 turn 2 (calibrating 1) · cal 1 pass, 1 running");

    const auditingEvents = [
      ...calibratingEvents,
      event(0.35, "solve.finished", { solve: "cal-2", ending: { outcome: "pass" } }),
      event(0.36, "draft.call", {
        session: "d-1",
        tool: "draft_exam",
        text: "The draft does not stand. 1 fault:\n- [headroom] Unaided baseStarter already matched or saturated accept controls on 2/3 calibrated draft tasks",
      }),
      event(0.37, "referee.turn", { reader: "draft-d-1-1", turn: 1 }),
    ];
    const auditLook = pulse(run, auditingEvents, liveLife, calLook.seen, { now: OPENED + HOUR });
    expect(auditLook.status).toContain("draft d-1 turn 2 (auditing) · cal 2 pass");
    expect(auditLook.said).toContain("⚠ draft d-1 headroom blocked (2/3 saturated)");

    const buildAndExam = [
      ...draftEvents,
      event(0.4, "draft.finished", { session: "d-1", ended: "stands", seconds: 60, billed: 0.5 }),
      event(0.5, "build.started", { session: "b-1", model: "claude/opus" }),
      event(0.6, "build.turn", { session: "b-1" }),
      event(0.7, "exam.started", { session: "x-1", model: "claude/opus" }),
      event(0.8, "exam.turn", { session: "x-1" }),
      event(0.9, "build.turn", { session: "b-1" }),
    ];
    expect(pulse(run, buildAndExam, liveLife, undefined, { now: OPENED + HOUR }).status).toContain(
      "camp-stage  build b-1 turn 2 + exam x-1 turn 1",
    );

    const afterExamAndCompare = [
      ...buildAndExam,
      event(1, "exam.finished", { session: "x-1", proposed: 2, held: ["t1"], refused: ["t2"] }),
      event(1.1, "comparison.started", {
        session: "g-1",
        old: "starter",
        fresh: digest,
        starter: "starter",
        tasks: ["t1", "t2"],
        solves: 1,
        level: 0.02,
      }),
      event(1.2, "solve.started", { solve: "s-1", comparison: "g-1", task: "t1", condition: "c1" }),
      event(1.3, "solve.finished", { solve: "s-1", ending: { outcome: "pass", kind: "valid" } }),
      event(1.4, "solve.started", { solve: "s-2", comparison: "g-1", task: "t1", condition: "c2" }),
      event(1.5, "solve.finished", {
        solve: "s-2",
        ending: { outcome: "non-result", kind: "provider", reason: "529" },
      }),
      event(1.6, "campaign.word", { word: "pause", after: "reported", base: 0 }),
    ];
    const beforePause = afterExamAndCompare.slice(0, -1);
    const prevLook = pulse(run, beforePause, liveLife, undefined, { now: OPENED + 2 * HOUR });
    expect(prevLook.status).toContain("camp-stage  compare g-1 1/4");
    expect(prevLook.status).not.toContain("pause armed");

    const duringCompare = pulse(run, afterExamAndCompare, liveLife, prevLook.seen, {
      now: OPENED + 2 * HOUR,
    });
    expect(duringCompare.status).toContain("camp-stage  compare g-1 1/4");
    expect(duringCompare.status).toContain("pause armed (reported)");
    expect(duringCompare.said).toContain("· pause armed (reported)");

    const nextPauseEvents = [
      ...beforePause,
      event(1.55, "campaign.setting", { minutes: 8, turns: 60 }),
      event(1.6, "campaign.word", { word: "pause", why: "runs pause --after next" }),
    ];
    const nextPauseActive = pulse(run, nextPauseEvents, liveLife, prevLook.seen, {
      now: OPENED + 1.65 * HOUR,
    });
    expect(nextPauseActive.status).toContain("pause armed (next)");
    expect(nextPauseActive.said).toContain("· pause armed (next)");
    const nextPauseExpired = pulse(run, nextPauseEvents, liveLife, nextPauseActive.seen, {
      now: OPENED + 1.9 * HOUR,
    });
    expect(nextPauseExpired.status).not.toContain("pause armed");
    expect(nextPauseExpired.seen.pause).toBeUndefined();

    const laterReportedPause = [
      ...nextPauseEvents,
      event(1.95, "campaign.word", { word: "pause", after: "reported", base: 0 }),
      event(2, "comparison.reported", {
        session: "g-1",
        reading: "no-step",
        scored: { wins: 1, losses: 0, ties: 1 },
      }),
    ];
    const afterLaterReport = pulse(run, laterReportedPause, liveLife, nextPauseExpired.seen, {
      now: OPENED + 2.01 * HOUR,
    });
    expect(afterLaterReport.status).not.toContain("pause armed");
    expect(afterLaterReport.seen.pause).toBeUndefined();

    const waitingEvents = [
      ...afterExamAndCompare,
      event(1.7, "campaign.waited", { for: "provider", ms: 3.3 * HOUR, build: "b-1" }),
    ];
    expect(pulse(run, waitingEvents, liveLife, undefined, { now: OPENED + 2 * HOUR }).status).toContain(
      "camp-stage  waiting for provider until 2026-11-04T05:00Z",
    );

    const resumedBuild = [
      ...afterExamAndCompare,
      event(1.8, "comparison.reported", {
        session: "g-1",
        reading: "no-step",
        scored: { wins: 1, losses: 0, ties: 1 },
      }),
      event(1.85, "comparison.reported", {
        session: "g-1",
        reading: "no-step",
        settled: { labelled: 1, defects: 0 },
        scored: { wins: 1, losses: 0, ties: 1 },
      }),
      event(1.9, "build.turn", { session: "b-1" }),
    ];
    const afterReport = pulse(run, resumedBuild, liveLife, undefined, { now: OPENED + 2 * HOUR });
    expect(afterReport.status).toContain("camp-stage  build b-1 turn 3");
    expect(afterReport.status).toContain("1 compared");
    expect(afterReport.status).not.toContain("2 compared");
    expect(afterReport.status).not.toContain("pause armed (reported)");

    const badDigest = "deadbeef12345678";
    mkdirSync(join(runDir, "states", badDigest, ".toolchain"), { recursive: true });
    writeFileSync(join(runDir, "states", badDigest, ".toolchain", "bin"), "not-a-directory\n");

    const troubleEvents = [
      ...resumedBuild,
      event(2, "build.compacted", { session: "b-1" }),
      event(2.1, "exam.compacted", { session: "x-1", error: "prompt too long" }),
      event(2.2, "referee.finding", { task: "t1", ruling: "check-defect", reason: "bad assert" }),
      event(2.3, "referee.finding", { task: "t2", ruling: "solver-fail", reason: "wrong output" }),
      event(2.4, "referee.draft", { session: "d-1", verdict: "defects", summary: "broken check" }),
      event(2.42, "referee.refused", { task: "t3", why: "missing probe" }),
      event(2.44, "referee.draft.refused", {
        session: "d-1",
        why: "missing evidence",
        reason: "proposed verdict",
      }),
      event(2.45, "referee.draft.refused", { session: "d-2", reason: "timeout" }),
      event(2.46, "harness.reverted", { harness: "starter", from: digest }),
      event(2.5, "task.gate", { version: "v1", outcome: "refused" }),
      event(2.6, "task.gate", { version: "v2", outcome: "refused" }),
      event(2.7, "task.gate", { version: "v3", outcome: "refused" }),
      event(2.75, "build.finished", { session: "b-0", ended: "finished", changed: true, harness: badDigest }),
      event(2.8, "build.finished", {
        session: "b-1",
        ended: "finished",
        changed: true,
        harness: digest,
        environmentNotes: ["uv cache missing"],
      }),
    ];
    const troublePulse = pulse(run, troubleEvents, liveLife, afterReport.seen, { now: OPENED + 3 * HOUR });
    const joined = troublePulse.said.join("\n");
    expect(joined).toContain("⚠ compacted: build ×1, exam ×1");
    expect(joined).toContain("⚠ environment note (build: uv cache missing)");
    expect(joined).toContain("⚠ 3 tasks refused at gate");
    expect(joined).toContain("⚠ Referee ruled check-defect on t1: bad assert");
    expect(joined).toContain("· Referee on t2: wrong output");
    expect(joined).toContain("⚠ Referee audited draft d-1 (defects): broken check");
    expect(joined).toContain("⚠ Referee refused on t3: missing probe");
    expect(joined).toContain("⚠ Referee draft audit refused on d-1: missing evidence");
    expect(joined).toContain("⚠ Referee draft audit refused on d-2: timeout");
    expect(joined).toContain("⚠ harness reverted to starter (from abcdef01)");
    expect(joined).toContain("◆ harness abcdef01 footprint: 1 program, before_submit, 1 doc");
    expect(joined).not.toContain("deadbeef");

    const reportedWithTally = pulse(
      run,
      [
        ...afterExamAndCompare,
        event(1.8, "comparison.reported", {
          session: "g-1",
          reading: "step",
          scored: { wins: 8, losses: 1, ties: 11 },
        }),
      ],
      liveLife,
      duringCompare.seen,
      { now: OPENED + 2 * HOUR },
    );
    expect(reportedWithTally.said.join("\n")).toContain("◆ reported step 8-1-11");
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
