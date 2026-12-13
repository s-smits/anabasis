import { afterAll, describe, expect, it } from "bun:test";
import {
  bufferCanaryStatus,
  jobBenchOverview,
  matchedActiveComparison,
  provenanceFaults,
  recentSyntheses,
  resolveLocalLog,
  wilsonPct,
  zeroAaBound,
} from "#skills/anti-regression/scripts/checks.ts";
import { canonicalPath, rawLocalLogs } from "#skills/main/logs.ts";
import { loadRuns, runFromEvents } from "#skills/main/runs.ts";
import { domainAlerts } from "#skills/run-improvement-campaign/scripts/wri2p2.ts";
import { compared, fixedIn, NO_LABELS, UNSETTLED } from "#src/campaign/comparison.ts";
import { ablationPause } from "#src/campaign/signal.ts";
import { checkerDigest } from "#src/kernel/acceptance.ts";
import { type Condition, conditionId, settingId } from "#src/kernel/condition.ts";
import type { EventKind, LogEvent } from "#src/kernel/log.ts";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { capturedJsonStringify, parseJsonAs } from "#src/meta/json-runtime.ts";
import { BARE_HARNESS_DIGEST, qualifiedPairsInStore } from "#tools/runs/bench-store.ts";
import { hashJsonValue } from "#src/meta/stable-json.ts";
import { asRecord, isString, type JsonObject } from "#src/meta/json-shape.ts";
import { tmpdir } from "#src/meta/os.ts";
import { dirname, join, relative } from "#src/meta/path.ts";
import { capturedExecPath, runtimeProcess } from "#src/meta/process.ts";
import { decodeOutput, runSync } from "#src/meta/subprocess.ts";
import { receipts } from "#tools/runs/receipt.ts";
import { inspectRunIntegrity } from "#tools/runtime/release-proof.ts";
import { SEED_FILE } from "#tools/runs/registry.ts";
import { baselineBand } from "#tools/wri/regressions.ts";
import { roundSolves } from "./helpers/logged-round.ts";

const root = mkdtempSync(join(tmpdir(), "ana-anti-regression-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const hex = (c: string, n = 40) => c.repeat(n);
const [HEAD_SHA, OLD_SHA, THIRD_SHA, STARTER] = [hex("a"), hex("b"), hex("c"), hex("1", 64)] as const;
const SNAPSHOT_CLI = join(import.meta.dir, "../.claude/skills/anti-regression/scripts/snapshot.ts");
const REAL_CANONICAL_TASKS = [
  { task: "biostatisticians/task2", total: 58 },
  { task: "statisticians/task2", total: 66 },
  { task: "statisticians/task3", total: 54 },
  { task: "social_science_research_assistants/task2", total: 68 },
  { task: "social_science_research_assistants/task3", total: 50 },
  { task: "statisticians/task1", total: 116 },
  { task: "supply_chain_managers/task2", total: 40 },
  { task: "sociology_teachers_postsecondary/task2", total: 66 },
] as const;

const isoAt = (baseMs: number, offsetMinutes: number): string =>
  new Date(baseMs + offsetMinutes * 60_000).toISOString();

const runSnap = (args: readonly string[]) => runSync([capturedExecPath, SNAPSHOT_CLI, ...args]);
const putFile = (file: string, content: string): string => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
};

function writeReceipt(
  dir: string,
  commit: string,
  dirty: boolean | "omit" = false,
  run = 1,
  at = `2026-12-10T00:00:0${String(Math.min(run, 9))}.000Z`,
): void {
  const dirtyPart = dirty === "omit" ? "" : `,"dirty":${String(dirty)}`;
  putFile(
    join(dir, `launch-run-${String(run)}.json`),
    `{"at":"${at}","pid":${String(120 + run)},"flags":[],"commit":"${commit}","load":1,"cores":8${dirtyPart}}`,
  );
}

interface FixtureOpts {
  readonly commit: string;
  readonly secondCommit?: string;
  readonly noReceipt?: boolean;
  readonly project?: string;
  readonly family?: "claude" | "openai-codex" | "antigravity";
  readonly modelOverride?: string;
  readonly efforts?: readonly [string, string, string, string];
  readonly baseIso?: string;
  readonly dirty?: boolean | "omit";
  readonly seed?: boolean;
  readonly seedDir?: string;
  readonly nullSettingSolver?: boolean;
  readonly zeroPromo?: boolean;
  readonly extraZeroComps?: number;
  readonly reverted?: boolean;
  readonly saturatedCount?: number;
  readonly withShortProviderWaitAndLatePromo?: boolean;
  readonly withCallGapMinutes?: boolean;
  readonly unsettled?: boolean;
  readonly stoppedObservation?: boolean;
  readonly ablationPaused?: boolean;
  readonly noPoweredAA?: boolean;
  readonly aaFalseStep?: boolean;
}

let uniqueOffset = 0;

function makeCampaignLog(dir: string, opts: FixtureOpts): string {
  mkdirSync(dir, { recursive: true });
  if (opts.noReceipt !== true) {
    const firstAt = opts.baseIso ?? "2026-12-10T00:00:00.000Z";
    writeReceipt(dir, opts.commit, opts.dirty ?? false, 1, firstAt);
    if (opts.secondCommit !== undefined) writeReceipt(dir, opts.secondCommit, false, 2, firstAt);
  }
  if (opts.seed === true) writeFileSync(join(dir, SEED_FILE), "{}");
  if (opts.stoppedObservation === true) {
    writeFileSync(join(dir, "observation.json"), '{"open":false,"kept":false,"stderr":null}');
  }
  uniqueOffset += 1;
  const t0 =
    opts.baseIso !== undefined
      ? Date.parse(opts.baseIso)
      : Date.parse("2026-12-10T00:00:00.000Z") + uniqueOffset * 1000;
  const family = opts.family ?? "claude";
  const defaultModel =
    family === "claude"
      ? "claude/claude-opus-5-5"
      : family === "openai-codex"
        ? "openai-codex/gpt-6.3-astra"
        : "antigravity/gemini-4-neon";
  const model = opts.modelOverride ?? defaultModel;
  const eff = opts.efforts ?? ["high", "high", "medium", "medium"];
  const events: LogEvent[] = [];
  const emit = (minutes: number, kind: EventKind, data: JsonObject) =>
    events.push({ at: isoAt(t0, minutes), kind, data });
  const writeOut = () => {
    const logPath = join(dir, "log.jsonl");
    writeFileSync(logPath, `${events.map((e) => capturedJsonStringify(e)).join("\n")}\n`);
    return canonicalPath(logPath);
  };
  const seat = (effort: string) => ({ model, effort });
  emit(0, "campaign.opened", {
    project: opts.project ?? "buffer-fresh",
    prompt: "buffer test prompt",
    ...(opts.seedDir !== undefined ? { seedDir: opts.seedDir } : {}),
    solver: seat(eff[3]),
    seats: { builder: seat(eff[0]), examiner: seat(eff[1]), reviewer: seat(eff[2]) },
  });
  emit(1, "campaign.setting", {
    solver: opts.nullSettingSolver === true ? null : seat(eff[3]),
    minutes: 30,
    modelTurns: 50,
    target: 20,
    solves: 2,
  });
  const digest = checkerDigest({ contract: "c-hash", checks: "k-hash", tools: "t-hash" });
  emit(2, "referee.draft", {
    session: "d-1",
    verdict: "sound",
    instrumentDigest: digest,
    model,
    effort: eff[2],
  });
  emit(3, "exam.drafted", { session: "d-1", draft: { checks: [{ id: "c0" }] } });
  const hashes = { contract: "c-hash", checks: "k-hash", tools: "t-hash" };
  emit(4, "checker.read", {
    ...hashes,
    faults: [],
    rows: [{ id: "c0", instrument: "author" }],
    admitted: ["c0"],
    admittedJudge: [],
  });
  emit(5, "contract.frozen", { ...hashes, admitted: ["c0"] });
  emit(6, "harness.version", { version: STARTER, starter: true });
  if (opts.withCallGapMinutes === true) {
    emit(26, "solve.call", { session: "s-gap", tool: "bash" });
    emit(46, "build.checkpoint", { session: "b-1", harness: "2".repeat(64) });
    emit(50, "campaign.ended", { ending: "stop", why: "call-gap-test" });
    return writeOut();
  }
  const sat = opts.saturatedCount ?? 0;
  const tasks = Array.from({ length: 6 }, (_, i) => `v${String(i + 1)}`);
  for (const [i, version] of tasks.entries()) {
    emit(15 + i * 5, "task.proposed", {
      version,
      taskId: version,
      task: { taskId: version, family: "f", publicInput: {} },
    });
    emit(16 + i * 5, "task.gate", { version, gate: 1, outcome: "passed" });
  }
  emit(50, "exam.finished", { session: "x-1", held: tasks, billed: 2 });
  const h1 = "2".repeat(64);
  emit(60, "build.checkpoint", { session: "b-1", harness: h1 });
  const emitComp = (
    minuteStart: number,
    session: string,
    pair: readonly [string, string],
    outcomes: Readonly<Record<string, string>>,
    billed: number,
  ) => {
    const built = roundSolves(session, pair, outcomes);
    const idMap = new Map<string, string>();
    let setting = built.terms.setting;
    for (const ev of built.events) {
      if (ev.kind !== "condition.recorded") continue;
      const cond = asRecord(ev.data.condition);
      if (cond === null || !isString(ev.data.id)) continue;
      const next = {
        ...cond,
        ...hashes,
        model,
        effort: eff[3],
        verifierTools: "t-hash",
        prices: { [model]: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
      };
      const typed = parseJsonAs<Condition>(next);
      const nextId = conditionId(typed);
      setting = settingId(typed);
      idMap.set(ev.data.id, nextId);
      emit(minuteStart, "condition.recorded", { id: nextId, condition: next });
    }
    const common = {
      session,
      old: pair[0],
      fresh: pair[1],
      starter: STARTER,
      level: 0.02,
      setting,
      solves: 2,
    };
    emit(minuteStart + 2, "comparison.started", { ...common, tasks: Object.keys(outcomes) });
    for (const ev of built.events) {
      if (ev.kind === "condition.recorded") continue;
      if (ev.kind === "solve.started" && isString(ev.data.condition)) {
        emit(minuteStart + 10, ev.kind, {
          ...ev.data,
          condition: idMap.get(ev.data.condition) ?? ev.data.condition,
          model,
          effort: eff[3],
        });
      } else {
        emit(minuteStart + 15, ev.kind, ev.data);
        if (
          ev.kind === "solve.finished" &&
          isString(ev.data.solve) &&
          asRecord(ev.data.ending)?.kind === "rejected"
        ) {
          emit(minuteStart + 16, "referee.finding", {
            solve: ev.data.solve,
            ruling: "solver-fail",
            model,
            effort: eff[2],
          });
        }
      }
    }
    const fixed = fixedIn(events, session);
    if (fixed === null) throw new Error(`missing fixed terms for ${session}`);
    const res = compared(events, fixed, NO_LABELS);
    emit(minuteStart + 20, "comparison.reported", {
      ...built.terms,
      ...common,
      settled: UNSETTLED,
      reading: res.reading,
      versions: res.versions,
      short: res.short,
      aside: res.aside,
      scored: { differences: res.scored.differences },
      noise: res.noise === null ? null : { differences: res.noise.differences, judging: res.noise.judging },
      billed,
    });
  };
  const g1Outcomes = Object.fromEntries(
    tasks.map((v, i) => {
      if (opts.aaFalseStep === true) return [v, i % 2 === 0 ? "FP PP" : "PF PP"];
      if (opts.noPoweredAA === true) return [v, opts.zeroPromo === true ? "PP PP" : "FF PP"];
      if (i < sat) return [v, "PP PP"];
      if (opts.zeroPromo === true || opts.ablationPaused === true) return [v, "PF PF"];
      return [v, "PF PP"];
    }),
  );
  emitComp(75, "g-1", [STARTER, h1], g1Outcomes, 20);
  const extraCount = opts.ablationPaused === true ? 3 : (opts.extraZeroComps ?? 0);
  const allTie = Object.fromEntries(tasks.map((v) => [v, "PF PF"]));
  for (let k = 0; k < extraCount; k += 1) {
    const hk = String(k + 4).repeat(64);
    emit(100 + k * 25, "build.checkpoint", { session: `b-${String(k + 2)}`, harness: hk });
    emitComp(102 + k * 25, `g-${String(k + 2)}`, [STARTER, hk], allTie, 20);
  }
  if (opts.zeroPromo !== true && opts.ablationPaused !== true) {
    emit(100, "harness.promoted", { harness: h1, from: STARTER, rests: [{ comparison: "g-1" }] });
    if (opts.reverted === true) emit(105, "harness.reverted", { harness: STARTER });
  }
  if (opts.withShortProviderWaitAndLatePromo === true) {
    emit(115, "campaign.waited", { for: "provider", ms: 15 * 60_000 });
    emit(130, "build.started", { session: "b-2", parent: h1, model, effort: "high" });
    const h2 = "3".repeat(64);
    emit(140, "build.checkpoint", { session: "b-2", harness: h2 });
    emitComp(145, "g-2", [h1, h2], Object.fromEntries(tasks.map((v) => [v, "PF PP"])), 30);
    emit(170, "harness.promoted", { harness: h2, from: h1, rests: [{ comparison: "g-2" }] });
    emit(175, "campaign.ended", { ending: "stop", why: "test" });
  } else if (opts.ablationPaused === true) {
    const why = ablationPause(events);
    if (why === null) throw new Error("ablationPaused fixture did not satisfy production ablationPause");
    emit(195, "campaign.word", { word: "pause", after: "ablation", why });
  } else if (opts.unsettled !== true) {
    emit(120 + extraCount * 25, "campaign.ended", { ending: "stop", why: "test" });
  }
  return writeOut();
}

function treeDigest(dir: string): string[] {
  return readdirSync(dir, { recursive: true })
    .map(String)
    .toSorted()
    .map((rel) => {
      try {
        return `${rel}:${readFileSync(join(dir, rel), "utf8")}`;
      } catch {
        return `${rel}:dir`;
      }
    });
}

describe("last-5 WRI syntheses wrapper", () => {
  it("validates real reports.md lane coverage, catches uncovered lanes/empty reports/partial-bad receipts, and isolates offline", () => {
    const wriRoot = join(root, "wri");
    const runsDir = join(root, "wri-runs");
    const movedLog = makeCampaignLog(join(runsDir, "buffer-moved-run"), { commit: HEAD_SHA });
    const peerLog = makeCampaignLog(join(runsDir, "jobstat-peer-run"), { commit: OLD_SHA });
    const partialBad = makeCampaignLog(join(runsDir, "buffer-partial-bad"), { commit: HEAD_SHA });
    writeReceipt(dirname(partialBad), "not-a-sha", false, 2);
    expect(recentSyntheses(join(root, "empty-wri"), [], 5)).toEqual([]);

    const validVetting = `| id | finding | lanes | standing | owner | importance | verdict | fate |
| --- | --- | --- | --- | --- | --- | --- | --- |
| vet-1 | Critical supply drop | 1.1 | new | src/campaign | I1 | confirmed | carry |
| vet-2 | Operator cap review | 2.1 | new | operator | I0 | confirmed | operator |
| vet-3 | Minor docs nit | 3.1 | new | docs | I3 | confirmed | carry |
| vet-4 | Fixed in PR | 4.1 | new | src/kernel | I1 | confirmed | repair |`;
    const realReports = `- lane 1: ok, finding, 1 finding, at \`l1\`
- lane 2: ok, finding, 1 finding, at \`l2\`
- lane 3: ok, finding, 1 finding, at \`l3\`
- lane 4: ok, finding, 1 finding, at \`l4\`

| id | owner | observation | cause | title | seen | decision |
| --- | --- | --- | --- | --- | --- | --- |
| 1.1 | src/campaign | confirmed | confirmed | Supply | r | d |
| 2.1 | operator | confirmed | confirmed | Cap | r | d |
| 3.1 | docs | confirmed | confirmed | Docs | r | d |
| 4.1 | src/kernel | confirmed | confirmed | Fixed | r | d |`;
    const droppedRowReports = `${realReports
      .split("\n")
      .slice(0, -1)
      .join("\n")
      .replace(
        "- lane 1: ok, finding, 1 finding",
        "- lane 1: ok, no finding, 0 findings",
      )}\n| 2.1 | operator | confirmed | confirmed | Dup | r | d |`;
    const badLaneReports = `${realReports.replace("- lane 4: ok, finding, 1 finding, at `l4`\n", "").replace("1 finding, at `l1`", "garbage, at `l1`")}\n- lane 5: missing, no report file, at \`l5\`\n`;

    const repByDay = new Map<number, string>([
      [6, realReports],
      [5, droppedRowReports],
      [4, badLaneReports],
      [3, "# empty reports without lane rows\n"],
    ]);
    for (let day = 1; day <= 6; day += 1) {
      const folder = join(wriRoot, `2026-11-0${String(day)}-run-${String(day)}`);
      const inv =
        day === 6
          ? { logs: ["/missing/old/buffer-moved-run/log.jsonl", partialBad], peers: [peerLog] }
          : day === 5
            ? {}
            : { log: `/missing/gone-${String(day)}/log.jsonl` };
      putFile(join(folder, "investigation.json"), capturedJsonStringify(inv));
      const syn =
        day === 2
          ? "# No binding\n\nBody.\n"
          : `# Syn ${String(day)}\n\n## Binding constraint\n\nConstraint ${String(day)}.\n`;
      putFile(join(folder, "synthesis.md"), syn);
      const rep = repByDay.get(day);
      if (rep !== undefined) {
        putFile(join(folder, "vetting.md"), validVetting);
        putFile(join(folder, "reports.md"), rep);
      }
    }
    putFile(join(wriRoot, "2026-11-07-review-only", "review-notes.md"), "# Review\n");

    const top5 = recentSyntheses(
      wriRoot,
      [
        { name: "buffer-moved-run", path: movedLog },
        { name: "jobstat-peer-run", path: peerLog },
        { name: "buffer-partial-bad", path: partialBad },
      ],
      5,
    );
    expect([top5[0]?.vettingState, top5[0]?.unresolved, top5[0]?.commits]).toEqual([
      "valid",
      1,
      [HEAD_SHA.slice(0, 9), OLD_SHA.slice(0, 9)],
    ]);
    expect(top5[0]?.urgent.map(({ id }) => id)).toEqual(["vet-1", "vet-2"]);
    expect([top5[1]?.noLogs, top5[1]?.vettingState]).toEqual([true, "invalid"]);
    expect(top5[1]?.vetFaults.join(";")).toContain("lane 4 declares 1 findings");
    expect(top5[1]?.vetFaults.join(";")).toContain("lane 1 declares 0 findings");
    expect(top5[1]?.vetFaults.join(";")).toContain("duplicate finding ids: 2.1");
    expect([top5[2]?.vettingState, top5[3]?.vettingState, top5[4]?.vettingState]).toEqual([
      "invalid",
      "invalid",
      "unvetted",
    ]);
    expect(top5[2]?.vetFaults.join(";")).toContain("incomplete lanes: lane 5 (missing)");
    expect(top5[2]?.vetFaults.join(";")).toContain("malformed finding count on lane(s) 1");
    expect(top5[2]?.vetFaults.join(";")).toContain("without an ok lane summary: 1.1, 4.1");
    expect(top5[3]?.vetFaults[0]).toContain("no recognisable lane summary rows");
    expect(top5[4]?.constraint).toBe("no binding constraint section");
    const offlineOnly = recentSyntheses(wriRoot, [], 5, true);
    expect([offlineOnly[0]?.commits, offlineOnly[0]?.unresolved]).toEqual([[], 3]);
  });
});

describe("resolution, active exposure, symlink containment, provenance, and population isolation", () => {
  it("enforces receipt/log symlink containment, equal active exposure, provenance transfer filtering, same-origin dedup, and offline breakers", async () => {
    const runsDir = join(root, "active-runs");
    mkdirSync(runsDir, { recursive: true });
    writeFileSync(join(runsDir, "README.txt"), "ordinary file must not cause ENOTDIR\n");
    const log = (name: string, opts: FixtureOpts) => makeCampaignLog(join(runsDir, name), opts);

    log("buffer-v1-older", { commit: OLD_SHA, baseIso: "2026-11-01T00:00:00.000Z" });
    const exactMatch = log("buffer-v1", { commit: HEAD_SHA, saturatedCount: 3, zeroPromo: true });
    const baseLog = log("buffer-baseline", {
      commit: OLD_SHA,
      saturatedCount: 0,
      withShortProviderWaitAndLatePromo: true,
    });
    log("buffer-reverted", { commit: HEAD_SHA, reverted: true });
    const codexLog = log("buffer-codex", { commit: HEAD_SHA, family: "openai-codex", zeroPromo: true });
    const callGapLog = log("buffer-callgap", { commit: HEAD_SHA, withCallGapMinutes: true });
    const seededLog = log("buffer-seeded-pinned", { commit: HEAD_SHA, seed: true });
    const multiCommitLog = log("buffer-multicommit", { commit: HEAD_SHA, secondCommit: THIRD_SHA });
    const dirtyLog = log("buffer-dirty-match", { commit: HEAD_SHA, dirty: true });
    const noReceiptLog = log("buffer-noreceipt", { commit: HEAD_SHA, noReceipt: true });
    const conflictA = log("buffer-conflict-a", { commit: HEAD_SHA, project: "truss-fresh" });
    const conflictB = log("buffer-conflict-b", { commit: OLD_SHA, project: "truss-fresh" });
    const nullOpus = log("buffer-null-opus", {
      commit: HEAD_SHA,
      nullSettingSolver: true,
      modelOverride: "claude/claude-opus-5-5",
      zeroPromo: true,
    });
    const nullSonnet = log("buffer-null-sonnet", {
      commit: HEAD_SHA,
      nullSettingSolver: true,
      modelOverride: "claude/claude-sonnet-5",
      zeroPromo: true,
    });
    const copyLog = putFile(join(runsDir, "buffer-v1-copy", "log.jsonl"), readFileSync(exactMatch, "utf8"));
    writeReceipt(dirname(copyLog), HEAD_SHA);
    putFile(join(runsDir, "buffer-discovered-empty", "log.jsonl"), "");
    putFile(join(runsDir, "buffer-corrupt", "log.jsonl"), "{broken json\n");

    const outsideRcpt = putFile(
      join(root, "outside-receipt.json"),
      `{"at":"2026-12-10T00:00:00.000Z","commit":"${HEAD_SHA}","dirty":false,"load":1,"cores":8}`,
    );
    const escRcptDir = join(root, "esc-receipt-run");
    const escRcptLog = makeCampaignLog(escRcptDir, { commit: HEAD_SHA, noReceipt: true });
    symlinkSync(outsideRcpt, join(escRcptDir, "launch-run-1.json"));
    expect(() => receipts(escRcptLog)).toThrow("escapes");

    const dupDir = join(root, "dup-offline");
    makeCampaignLog(join(dupDir, "host-a", "dup-run"), { commit: HEAD_SHA, zeroPromo: true });
    makeCampaignLog(join(dupDir, "host-b", "dup-run"), { commit: OLD_SHA, zeroPromo: true });
    symlinkSync(dirname(exactMatch), join(dupDir, "sym-escape"));
    mkdirSync(join(dupDir, "sym-file-run"), { recursive: true });
    symlinkSync(exactMatch, join(dupDir, "sym-file-run", "log.jsonl"));
    mkdirSync(join(dupDir, "sym-ana", ".ana"), { recursive: true });
    symlinkSync(runsDir, join(dupDir, "sym-ana", ".ana", "d2"));
    const rawDups = rawLocalLogs(dupDir, root);
    expect(rawDups.map((r) => r.name)).toEqual(["dup-run", "dup-run"]);
    expect(
      (await loadRuns({ home: dupDir, since: "", repo: root, localOnly: true }, "unpriced")).runs,
    ).toHaveLength(2);
    expect(() => resolveLocalLog("dup-run", rawDups, dupDir)).toThrow("matched 2 exact logs");
    expect(() => resolveLocalLog(exactMatch, rawDups, dupDir)).toThrow("lies outside --runs root");

    const cutViaFold = runFromEvents(
      { name: "buffer-cut", path: exactMatch },
      [
        { at: "2026-12-10T00:00:00.000Z", kind: "campaign.opened", data: { project: "buffer-fresh" } },
        { at: "2026-12-10T00:20:00.000Z", kind: "solve.call", data: {} },
        {
          at: "2026-12-10T00:40:00.000Z",
          kind: "campaign.waited",
          data: { for: "provider", ms: 15 * 60_000 },
        },
        { at: "2026-12-10T00:55:00.000Z", kind: "build.started", data: {} },
        { at: "2026-12-10T01:15:00.000Z", kind: "harness.promoted", data: { harness: "2".repeat(64) } },
        { at: "2026-12-10T01:40:00.000Z", kind: "comparison.started", data: {} },
        { at: "2026-12-10T01:10:00.000Z", kind: "harness.promoted", data: { harness: "3".repeat(64) } },
      ],
      root,
      { activeAge: 1.1 },
    );
    expect(cutViaFold?.promotions).toHaveLength(1);
    expect(cutViaFold?.active).toBeCloseTo(1.1, 4);

    const full = await loadRuns({ home: runsDir, since: "", repo: root, localOnly: true }, "unpriced");
    expect(full.skipped.some((s) => s.includes("buffer-corrupt"))).toBe(true);
    expect(full.skipped.some((s) => s.includes("buffer-discovered-empty"))).toBe(true);

    const matched = matchedActiveComparison(exactMatch, baseLog, root);
    expect(matched.comparable).toBe(true);
    expect(matched.horizonHours).toBeCloseTo(2, 2);
    expect(matched.target.active).toBeCloseTo(matched.horizonHours, 5);
    expect(matched.baseline.active).toBeCloseTo(matched.horizonHours, 5);
    expect(matched.saturationDeltaPp).toBeCloseTo(50, 5);
    const gapMatch = matchedActiveComparison(callGapLog, baseLog, root);
    expect(gapMatch.target.active).toBeCloseTo(50 / 60, 2);
    expect(gapMatch.baseline.active).toBeCloseTo(50 / 60, 2);

    expect(() => matchedActiveComparison(exactMatch, copyLog, root)).toThrow("two independent campaigns");
    for (const [a, b, want] of [
      [multiCommitLog, baseLog, "spans 2 commits"],
      [dirtyLog, baseLog, "dirty or unverified"],
      [noReceiptLog, baseLog, "no launch receipts"],
      [conflictA, conflictB, 'name domain "buffer" differs from opening project "truss-fresh"'],
      [nullOpus, nullSonnet, "setting differs"],
      [codexLog, baseLog, "solver family differs"],
    ] as const) {
      expect(matchedActiveComparison(a, b, root).ineligibleReasons.join(";")).toContain(want);
    }

    const noAtDir = join(root, "no-at-receipt");
    const noAtLog = makeCampaignLog(noAtDir, { commit: HEAD_SHA, noReceipt: true });
    for (const badJson of [
      `{"commit":"${HEAD_SHA}","dirty":false}`,
      `{"at":"2026-02-30T01:00:00.000Z","commit":"${HEAD_SHA}","dirty":false}`,
      `{"at":"0","commit":"${HEAD_SHA}","dirty":false}`,
    ]) {
      writeFileSync(join(noAtDir, "launch-run-1.json"), badJson);
      expect(provenanceFaults("run", noAtLog)).toEqual(["run has invalid receipt timestamp"]);
      expect(
        bufferCanaryStatus(HEAD_SHA, [{ name: "buffer-bad-at", path: noAtLog }]).lines.find(
          (l) => l.family === "claude",
        )?.ok,
      ).toBe(false);
    }
    expect(
      Number.isFinite(
        runFromEvents(
          { name: "no-at", path: noAtLog },
          [{ at: "2026-12-10T00:00:00.000Z", kind: "campaign.opened", data: { project: "buffer-fresh" } }],
          root,
        )?.launched,
      ),
    ).toBe(true);

    const staleCopyLog = putFile(
      join(runsDir, "buffer-baseline-stale", "log.jsonl"),
      `${readFileSync(baseLog, "utf8").split("\n").slice(0, 15).join("\n")}\n`,
    );
    writeReceipt(dirname(staleCopyLog), OLD_SHA);
    const relTarget = relative(runtimeProcess.cwd(), exactMatch);
    const commonSnap = ["--runs", runsDir, "--since", "2026-12-01", "--baseline", baseLog];
    const plain = runSnap([...commonSnap, "--log", "buffer-v1", "--log", relTarget, "--log", copyLog]);
    const withSeed = runSnap([...commonSnap, "--log", relTarget, "--log", seededLog]);
    const withStale = runSnap(["--runs", runsDir, "--since", "2026-12-01", "--log", staleCopyLog]);
    expect(plain.exitCode, decodeOutput(plain.stderr)).toBe(0);
    expect(withSeed.exitCode, decodeOutput(withSeed.stderr)).toBe(0);
    expect(withStale.exitCode, decodeOutput(withStale.stderr)).toBe(0);
    const outPlain = decodeOutput(plain.stdout);
    const secA = outPlain.split("## A. Campaign")[1]?.split("## B. Last")[0] ?? "";
    expect(secA.split("### Matched active-hour comparison").length - 1).toBe(1);
    const secCPlain = outPlain.split("## C. Transfer")[1]?.split("## D. Decisions")[0] ?? "";
    const secCSeed = decodeOutput(withSeed.stdout).split("## C. Transfer")[1]?.split("## D. Decisions")[0];
    const secCStale = decodeOutput(withStale.stdout).split("## C. Transfer")[1]?.split("## D. Decisions")[0];
    expect([secCSeed, secCStale]).toEqual([secCPlain, secCPlain]);
    for (const want of [
      "Deduplicated 2 physical copy(ies)",
      "Excluded from measured transfer aggregates",
      "buffer-multicommit",
      "buffer-conflict-a",
      "incomplete — 2 skipped",
      `| ${String(full.runs.length - 1)} | 0/`,
    ]) {
      expect(secCPlain).toContain(want);
    }
    expect([wilsonPct(8, 10), zeroAaBound(700), zeroAaBound(4000)]).toEqual([
      "80.0% [49–94%]",
      "0/700 (<= 0.5%)",
      "0/4000 (< 0.1%)",
    ]);

    const liveDir = join(root, "offline-unfinished");
    const lv = (name: string, o: Partial<FixtureOpts>) => ({
      name,
      tree: liveDir,
      path: makeCampaignLog(join(liveDir, name), {
        commit: HEAD_SHA,
        project: "jobstat-fresh",
        zeroPromo: true,
        ...o,
      }),
      end: "comparison.reported" as const,
    });
    const doneOne = lv("jobstat-done-1", { extraZeroComps: 3 });
    writeFileSync(doneOne.path, readFileSync(doneOne.path, "utf8").replace('"project":"jobstat-fresh",', ""));
    const doneCopy = putFile(
      join(liveDir, "jobstat-done-copy", "log.jsonl"),
      readFileSync(doneOne.path, "utf8"),
    );
    const promoted = lv("jobstat-z-promoted", { zeroPromo: false, baseIso: "2026-12-09T00:00:00.000Z" });
    const stalePre = putFile(
      join(liveDir, "jobstat-a-stale", "log.jsonl"),
      `${readFileSync(promoted.path, "utf8").split("\n").slice(0, 8).join("\n")}\n`,
    );
    const drifted = lv("jobstat-z-drifted", { baseIso: "2026-12-10T12:00:00.000Z" });
    writeFileSync(
      drifted.path,
      readFileSync(drifted.path, "utf8").replace("buffer test prompt", "drifted prompt"),
    );
    const revertedDone = lv("jobstat-rev-done", { zeroPromo: false, reverted: true, extraZeroComps: 3 });
    const preRevLines = readFileSync(revertedDone.path, "utf8").trim().split("\n");
    const preRevCopy = putFile(
      join(liveDir, "jobstat-a-prerev", "log.jsonl"),
      `${preRevLines.slice(0, -2).join("\n")}\n`,
    );
    const revBreaker = domainAlerts(
      [
        doneOne,
        revertedDone,
        { name: "jobstat-a-prerev", tree: liveDir, path: preRevCopy, end: "comparison.reported" },
      ],
      new Set(["jobstat"]),
      Date.parse("2026-12-11T00:00:00.000Z"),
      null,
      true,
    );
    expect(revBreaker.some((a) => a.startsWith("breaker · jobstat"))).toBe(true);
    const breakerRows = [
      lv("jobstat-live-1", { extraZeroComps: 2, unsettled: true, stoppedObservation: true }),
      lv("jobstat-live-2", { extraZeroComps: 2, unsettled: true, stoppedObservation: true }),
      doneOne,
      { name: "jobstat-done-copy", tree: liveDir, path: doneCopy, end: "comparison.reported" as const },
      lv("jobstat-conflict", { project: "truss-fresh", extraZeroComps: 3 }),
    ];
    expect(
      domainAlerts(
        breakerRows,
        new Set(["jobstat", "truss"]),
        Date.parse("2026-12-11T00:00:00.000Z"),
        null,
        true,
      ).filter((a) => a.startsWith("breaker ·")),
    ).toEqual([]);
    const driftAlerts = domainAlerts(
      [
        promoted,
        { name: "jobstat-a-stale", tree: liveDir, path: stalePre, end: "comparison.reported" },
        drifted,
      ],
      new Set(["jobstat"]),
      Date.parse("2026-12-11T00:00:00.000Z"),
      null,
      true,
    );
    expect(driftAlerts.some((a) => a.startsWith("prompt-drift · jobstat"))).toBe(true);
  });
});

describe("JobBench canonical 8-task completeness, bounds, and Student-t band", () => {
  it("rejects out-of-range scores, duplicates, undelivered, peeked, missing cut, bad/mixed digests, and verifies exact + large-k bounds", () => {
    const store = join(root, "bench-store");
    const writeArm = (
      arm: string,
      tasks: readonly { readonly task: string; readonly total: number }[],
      pointsByTask: Readonly<Record<string, number>>,
      mutate?: (task: string, rec: JsonObject) => void,
    ) => {
      const dir = join(store, "judged", arm);
      mkdirSync(dir, { recursive: true });
      const seenTasks = new Set<string>();
      let firstRec: JsonObject | null = null;
      for (const [idx, { task, total }] of tasks.entries()) {
        const rec: JsonObject = {
          arm,
          task,
          label: `${arm}__${task.replace("/", "__")}`,
          harness: arm.startsWith("base-") ? BARE_HARNESS_DIGEST : "1".repeat(64),
          runtime: "pi-durable",
          points: pointsByTask[task] ?? Math.floor(total / 2),
          total,
          solveUsd: 1.5,
          judgeUsd: 10,
          seconds: 100,
          cut: [],
          peeked: [],
          delivered: true,
          build: { of: arm.startsWith("base-") ? "base" : "jobstat-r1" },
        };
        mutate?.(task, rec);
        firstRec ??= rec;
        const fileName = seenTasks.has(task)
          ? `${task.replace("/", "__")}_${String(idx)}.json`
          : `${task.replace("/", "__")}.json`;
        seenTasks.add(task);
        writeFileSync(join(dir, fileName), capturedJsonStringify(rec));
      }
      const treeDir = join(store, "trees", arm);
      mkdirSync(treeDir, { recursive: true });
      const firstHarness = firstRec !== null && isString(firstRec.harness) ? firstRec.harness : "";
      const firstBuild = firstRec === null ? null : asRecord(firstRec.build);
      const firstOf = firstBuild !== null && isString(firstBuild.of) ? firstBuild.of : null;
      writeFileSync(
        join(treeDir, "export.json"),
        capturedJsonStringify({
          harness: firstHarness,
          mode: "pi",
          campaign: firstOf === "base" || firstOf === "starter" ? null : firstOf,
        }),
      );
      if (firstOf !== null) {
        writeFileSync(
          join(store, "trees", `${arm}.build.json`),
          capturedJsonStringify({ of: firstOf, usd: 0 }),
        );
      }
    };
    const bareScores = [282, 286, 290, 294, 296, 298, 300, 302, 304, 306, 308, 290];
    const scaled = (targetSum: number): Record<string, number> => {
      const base = Object.fromEntries(REAL_CANONICAL_TASKS.map(({ task }) => [task, 35]));
      base["statisticians/task1"] = targetSum - 7 * 35;
      return base;
    };
    writeArm("pi-arm1", REAL_CANONICAL_TASKS, scaled(312), (task, rec) => {
      rec.harness = "a".repeat(64);
      if (task === "biostatisticians/task2") rec.cut = ["report.md"];
    });
    writeArm("base-pi-arm1", REAL_CANONICAL_TASKS, scaled(bareScores[0] ?? 282));
    for (let i = 1; i < bareScores.length; i += 1) {
      writeArm(`base-extra-${String(i)}`, REAL_CANONICAL_TASKS, scaled(bareScores[i] ?? 290));
    }
    writeArm("base-oob-score", REAL_CANONICAL_TASKS, { ...scaled(290), "biostatisticians/task2": 900 });
    writeArm("base-dup-bare", [...REAL_CANONICAL_TASKS.slice(0, 7), REAL_CANONICAL_TASKS[0]], scaled(290));
    writeArm(
      "base-bad-max",
      [{ task: "biostatisticians/task2", total: 99 }, ...REAL_CANONICAL_TASKS.slice(1)],
      scaled(290),
    );
    writeArm("base-extra-task", [...REAL_CANONICAL_TASKS, { task: "extra/task9", total: 10 }], scaled(290));
    const t2 = "statisticians/task2";
    const armCases: readonly [string, string | null, JsonObject, (string | null)?, boolean?][] = [
      ["pi-undeliv", t2, { delivered: false }],
      ["pi-peek", t2, { peeked: ["leak"] }],
      ["pi-nocut", t2, {}, "cut"],
      ["pi-baddigest", null, { harness: "not-a-hex" }],
      ["pi-shortdigest", null, { harness: BARE_HARNESS_DIGEST.slice(0, 8) }],
      ["pi-upperbare", null, { harness: BARE_HARNESS_DIGEST.toUpperCase() }],
      ["pi-mixeddigest", t2, { harness: "b".repeat(64) }],
      ["pi-mixed-rt", "statisticians/task1", { judgeEffort: "low" }],
      ["pi-omit-deliv", t2, {}, "delivered"],
      ["pi-omit-peek", t2, {}, "peeked"],
      ["pi-null-spend", t2, { judgeUsd: null }, null, true],
      ["pi-fakert", null, { runtime: "pi-durable-fake" }, null, true],
      ["pi-colliding-rt", null, { runtime: "pi-durable (test/other@high)" }, null, false],
    ];
    for (const [arm, onlyTask, patch, dropKey, sameBase] of armCases) {
      const fn = (t: string, r: JsonObject) => {
        if (onlyTask !== null && t !== onlyTask) return;
        Object.assign(r, patch);
        if (dropKey === "cut") delete r.cut;
        else if (dropKey === "delivered") delete r.delivered;
        else if (dropKey === "peeked") delete r.peeked;
      };
      writeArm(arm, REAL_CANONICAL_TASKS, scaled(300), fn);
      writeArm(`base-${arm}`, REAL_CANONICAL_TASKS, scaled(290), sameBase === true ? fn : undefined);
    }
    writeArm("pi-mixed-base-digest", REAL_CANONICAL_TASKS, scaled(300), (_t, r) => {
      r.harness = "c".repeat(64);
    });
    writeArm("base-pi-mixed-base-digest", REAL_CANONICAL_TASKS, scaled(290), (t, r) => {
      if (t === t2) r.harness = "d".repeat(64);
    });
    writeArm("pi-self-base", REAL_CANONICAL_TASKS, scaled(300), (_t, r) => {
      r.harness = "e".repeat(64);
    });
    writeArm("base-pi-self-base", REAL_CANONICAL_TASKS, scaled(290), (_t, r) => {
      r.harness = "e".repeat(64);
      delete r.build;
    });
    writeArm("pi-corrupt-file", REAL_CANONICAL_TASKS, scaled(300), (_t, r) => {
      r.harness = "f".repeat(64);
    });
    writeArm("base-pi-corrupt-file", REAL_CANONICAL_TASKS, scaled(290));
    writeFileSync(join(store, "judged", "base-pi-corrupt-file", "bad.json"), "{corrupt\n");
    writeArm("pi-diff-rubric", REAL_CANONICAL_TASKS, scaled(300), (_t, r) => {
      r.harness = "9".repeat(64);
    });
    writeArm("base-pi-diff-rubric", REAL_CANONICAL_TASKS, scaled(290));
    mkdirSync(join(store, "judged-meta"), { recursive: true });
    writeFileSync(
      join(store, "judged-meta", "pi-diff-rubric.condition.json"),
      capturedJsonStringify({
        arm: "pi-diff-rubric",
        harness: "9".repeat(64),
        condition: "pi-durable",
        cap: 200_000,
        rubrics: Object.fromEntries(REAL_CANONICAL_TASKS.map(({ task }) => [task, "1".repeat(64)])),
      }),
    );
    writeFileSync(
      join(store, "judged-meta", "base-pi-diff-rubric.condition.json"),
      capturedJsonStringify({
        arm: "base-pi-diff-rubric",
        harness: BARE_HARNESS_DIGEST,
        condition: "pi-durable",
        cap: 200_000,
        rubrics: Object.fromEntries(REAL_CANONICAL_TASKS.map(({ task }) => [task, "2".repeat(64)])),
      }),
    );

    writeArm("base-bad-details", REAL_CANONICAL_TASKS, scaled(290));
    const badDetDir = join(
      store,
      "dataset",
      "biostatisticians",
      "task2",
      "eval_result",
      "eval_base-bad-details__biostatisticians__task2",
    );
    mkdirSync(badDetDir, { recursive: true });
    writeFileSync(
      join(badDetDir, "claude-opus-5-5_judge.json"),
      capturedJsonStringify({
        total_score: 0,
        max_score: 58,
        total_count: 1,
        rubrics: [{ index: 0, weight: 58, result: { score: 0, criteria_passed: 0, criteria_count: 1 } }],
      }),
    );

    const overview = jobBenchOverview(store);
    const [stratum] = overview.strata;
    expect(stratum?.rows).toHaveLength(1);
    expect(stratum?.rows[0]?.all).toEqual({ built: 312, base: 282, max: 518 });
    expect(stratum?.rows[0]?.fair).toEqual({ built: 175, base: 175, max: 296 });
    expect(stratum?.rows[0]?.uncut).toEqual({ built: 140, base: 140, max: 238 });
    expect(stratum?.rows[0]?.first).toEqual({ built: 67, base: 37, max: 116 });
    expect(stratum?.rows[0]?.outside).toEqual({ built: 70, base: 70, max: 106 });
    const fullPool = [...bareScores, ...Array.from({ length: 11 }, () => 290)];
    expect(stratum?.bareCount).toBe(fullPool.length);
    expect(stratum?.bareLowerBound).toBeCloseTo(baselineBand(fullPool).lower ?? 0, 4);
    const [mean12, big] = [
      bareScores.reduce((s, v) => s + v, 0) / 12,
      Array.from({ length: 35 }, (_, i) => 280 + i),
    ];
    const sd12 = Math.sqrt(bareScores.reduce((s, v) => s + (v - mean12) ** 2, 0) / 11);
    const bigSd = Math.sqrt(big.reduce((s, v) => s + (v - 297) ** 2, 0) / 34);
    expect(baselineBand(bareScores).lower).toBeCloseTo(mean12 - 1.3634 * sd12 * Math.sqrt(1 + 1 / 12), 4);
    expect(baselineBand(big).lower).toBeCloseTo(297 - 1.307 * bigSd * Math.sqrt(1 + 1 / 35), 1);
    const ex = stratum?.excluded.join("\n") ?? "";
    const badTags =
      "base-oob-score base-dup-bare base-bad-max base-extra-task base-bad-details pi-undeliv pi-peek pi-nocut pi-baddigest pi-mixeddigest pi-omit-deliv pi-omit-peek pi-null-spend base-pi-null-spend pi-mixed-base-digest pi-self-base pi-corrupt-file base-pi-corrupt-file";
    for (const tag of badTags.split(" ")) expect(ex).toContain(tag);
    expect(overview.excluded).toContain("pi-mixed-rt (mixed runtime/judge)");
    expect(overview.excluded).toContain("pi-fakert (non-native pi-durable-fake)");

    const blindStore = join(root, "bench-blind-complete");
    const blindBuilt = "x111111r1";
    const blindBase = "x222222r1";
    const builtH = "8".repeat(64);
    const termsObj = {
      id: "blind-done-1",
      salt: "r22",
      tasks: REAL_CANONICAL_TASKS.map(({ task }) => task),
      sides: [blindBuilt, blindBase],
      burned: [],
      primary: "points",
      level: 0.02,
      prediction: "completed blinded confirmation",
      confirm: true,
    };
    putFile(
      join(blindStore, "comparisons", "blind-done-1", "terms.json"),
      capturedJsonStringify(termsObj) ?? "",
    );
    putFile(join(blindStore, "comparisons", "blind-done-1", "terms.sha256"), `${hashJsonValue(termsObj)}\n`);
    for (const [side, ofName, digest] of [
      [blindBuilt, "jobstat-blind-camp", builtH],
      [blindBase, "base", BARE_HARNESS_DIGEST],
    ] as const) {
      for (const { task, total } of REAL_CANONICAL_TASKS) {
        putFile(
          join(blindStore, "judged", side, `${task.replace("/", "__")}.json`),
          capturedJsonStringify({
            arm: side,
            task,
            label: `${side}__${task.replace("/", "__")}`,
            harness: digest,
            runtime: "pi-durable",
            points: 35,
            total,
            delivered: true,
            cut: [],
            peeked: [],
            build: { of: ofName, usd: ofName === "base" ? 0 : 12 },
          }) ?? "",
        );
      }
    }
    const blindOv = jobBenchOverview(blindStore);
    expect(blindOv.strata).toEqual([]);
    expect(blindOv.excluded.join("\n")).not.toContain(blindBuilt);
    expect(blindOv.excluded.join("\n")).not.toContain(blindBase);
    expect(qualifiedPairsInStore(blindStore)).toEqual([]);
  });
});

describe("per-family Buffer canary, local-only CLI, and fail-closed validation", () => {
  it("enforces provenance, clean receipts, seedDir freshness, malformed-receipt resilience, local-only CLI, and empty-arg refusals", () => {
    const dir = join(root, "canary-runs");
    const c = (name: string, opts: FixtureOpts) => ({ name, path: makeCampaignLog(join(dir, name), opts) });
    const [
      stale,
      badReceipt,
      missingCommit,
      corruptProof,
      withPublicSeedDir,
      cleanClaude,
      cleanCodex,
      nonRunReceipt,
    ] = [
      c("buffer-stale", { commit: OLD_SHA }),
      c("buffer-bad-receipt", { commit: HEAD_SHA }),
      c("buffer-missing-commit", { commit: HEAD_SHA }),
      c("buffer-corrupt-proof", { commit: HEAD_SHA }),
      c("buffer-public-seeddir", { commit: HEAD_SHA, seedDir: "/public/examiner" }),
      c("buffer-claude-clean", { commit: HEAD_SHA, ablationPaused: true }),
      c("buffer-codex-clean", { commit: HEAD_SHA, family: "openai-codex" }),
      c("buffer-non-run-receipt", { commit: HEAD_SHA }),
    ];
    writeFileSync(join(dirname(badReceipt.path), "launch-run-1.json"), "{not json\n");
    writeFileSync(join(dirname(missingCommit.path), "launch-run-1.json"), '{"dirty":false}\n');
    writeFileSync(corruptProof.path, "{corrupt jsonl\n");
    rmSync(join(dirname(nonRunReceipt.path), "launch-run-1.json"), { force: true });
    writeFileSync(
      join(dirname(nonRunReceipt.path), "launch-other.json"),
      JSON.stringify({ at: "2026-12-10T00:00:00.000Z", commit: HEAD_SHA, dirty: false }),
    );
    const symlinkLogDir = join(dir, "a-symlink-log");
    mkdirSync(symlinkLogDir, { recursive: true });
    writeFileSync(
      join(symlinkLogDir, "launch-run-1.json"),
      JSON.stringify({ at: "2026-12-10T00:00:00.000Z", commit: HEAD_SHA, dirty: false }),
    );
    symlinkSync(stale.path, join(symlinkLogDir, "log.jsonl"));
    const symlinkLog = { name: "a-symlink-log", path: join(symlinkLogDir, "log.jsonl") };
    expect(rawLocalLogs(dir, root).some((r) => r.name === "a-symlink-log")).toBe(false);
    expect(rawLocalLogs(dir, root).some((r) => r.name === "buffer-stale")).toBe(true);
    const symlinkCheck = inspectRunIntegrity(symlinkLog.path, HEAD_SHA);
    expect("reason" in symlinkCheck && symlinkCheck.reason).toContain("resolves outside its run directory");
    const nonRunCheck = inspectRunIntegrity(nonRunReceipt.path, HEAD_SHA);
    expect("reason" in nonRunCheck && nonRunCheck.reason).toContain(
      "launch-run receipts must form a complete sequence starting at run-1",
    );
    const runZeroReceipt = c("buffer-run-zero", { commit: HEAD_SHA, noReceipt: true });
    writeReceipt(dirname(runZeroReceipt.path), HEAD_SHA, false, 0, "2026-12-10T00:00:00.000Z");
    const runTwoOnlyReceipt = c("buffer-run-two-only", { commit: HEAD_SHA, noReceipt: true });
    writeReceipt(dirname(runTwoOnlyReceipt.path), HEAD_SHA, false, 2, "2026-12-10T00:00:00.000Z");
    const postDatedReceipt = c("buffer-post-dated", { commit: HEAD_SHA, noReceipt: true });
    writeReceipt(dirname(postDatedReceipt.path), HEAD_SHA, false, 1, "2026-12-11T00:00:00.000Z");
    const runZeroCheck = inspectRunIntegrity(runZeroReceipt.path, HEAD_SHA);
    expect("reason" in runZeroCheck && runZeroCheck.reason).toContain("complete sequence starting at run-1");
    const runTwoCheck = inspectRunIntegrity(runTwoOnlyReceipt.path, HEAD_SHA);
    expect("reason" in runTwoCheck && runTwoCheck.reason).toContain("complete sequence starting at run-1");
    const postDatedCheck = inspectRunIntegrity(postDatedReceipt.path, HEAD_SHA);
    expect("reason" in postDatedCheck && postDatedCheck.reason).toContain(
      "launch-run-1.json post-dates or cannot verify the first measured event",
    );
    const invalids = [
      stale,
      c("buffer-dirty", { commit: HEAD_SHA, dirty: true }),
      c("buffer-omit-dirty", { commit: HEAD_SHA, dirty: "omit" }),
      c("buffer-seeded", { commit: HEAD_SHA, seed: true }),
      c("buffer-spoof", { commit: HEAD_SHA, project: "truss-fresh" }),
      c("buffer-unsettled", { commit: HEAD_SHA, unsettled: true }),
      c("buffer-no-aa", { commit: HEAD_SHA, noPoweredAA: true }),
      c("buffer-aa-bad", { commit: HEAD_SHA, aaFalseStep: true }),
      c("buffer-reverted", { commit: HEAD_SHA, reverted: true }),
      badReceipt,
      missingCommit,
      corruptProof,
      nonRunReceipt,
      runZeroReceipt,
      runTwoOnlyReceipt,
      postDatedReceipt,
      symlinkLog,
    ];
    const claudeOk = (list: readonly { name: string; path: string }[]) =>
      bufferCanaryStatus(HEAD_SHA, list).lines.find((l) => l.family === "claude")?.ok;
    for (const bad of invalids) expect(claudeOk([bad]), bad.name).toBe(false);
    expect(claudeOk([withPublicSeedDir])).toBe(true);

    const claudeOnly = bufferCanaryStatus(
      HEAD_SHA,
      [...invalids, cleanClaude],
      [stale.path, badReceipt.path],
    );
    expect(claudeOnly.lines.find((l) => l.family === "claude")?.ok).toBe(true);
    expect(claudeOnly.lines.find((l) => l.family === "openai-codex")?.ok).toBe(false);
    expect(claudeOnly.selectedLines[0]).toContain("selected-canary-rejected · buffer-stale");
    expect(claudeOnly.selectedLines[1]).toContain("selected-canary-rejected · buffer-bad-receipt");
    const cleanAgy = c("buffer-agy-clean", {
      commit: HEAD_SHA,
      family: "antigravity",
      efforts: ["medium", "medium", "medium", "medium"],
    });
    const multiFamily = bufferCanaryStatus(HEAD_SHA, [cleanClaude, cleanCodex, cleanAgy]);
    expect(multiFamily.lines.every((l) => l.ok)).toBe(true);
    expect(multiFamily.lines.map((l) => l.family)).toEqual(["claude", "openai-codex", "antigravity"]);

    const symlinkToCleanDir = join(dir, "a-symlink-clean");
    mkdirSync(symlinkToCleanDir, { recursive: true });
    writeFileSync(
      join(symlinkToCleanDir, "launch-run-1.json"),
      JSON.stringify({ at: "2026-12-10T00:00:00.000Z", commit: HEAD_SHA, dirty: false }),
    );
    symlinkSync(cleanClaude.path, join(symlinkToCleanDir, "log.jsonl"));
    const beforeDir = treeDigest(dir);
    const proofs = [
      "buffer-bad-receipt",
      "buffer-missing-commit",
      "buffer-corrupt-proof",
      "buffer-non-run-receipt",
      symlinkLog.path,
      join(symlinkToCleanDir, "log.jsonl"),
      "buffer-codex-clean",
    ].flatMap((p) => ["--proof", p]);
    const baseCli = [
      "--runs",
      dir,
      "--since",
      "2026-12-01",
      "--log",
      "buffer-claude-clean",
      "--log",
      join(symlinkToCleanDir, "log.jsonl"),
    ];
    const ran = runSnap([
      ...baseCli,
      "--baseline",
      "buffer-stale",
      "--head",
      HEAD_SHA.toUpperCase(),
      "--tag",
      "v0.16.1",
      ...proofs,
    ]);
    const stdout = decodeOutput(ran.stdout);
    expect(ran.exitCode, decodeOutput(ran.stderr)).toBe(0);
    for (const want of [
      "ok · release-proof · openai-codex (openai-codex/gpt-6.3-astra",
      "release-proof ·",
      "selected-canary-rejected · a-symlink-clean: log.jsonl resolves outside its run directory",
      "resolves outside its run directory",
      "unreadable launch receipt",
      "missing valid 40-char commit SHA",
      "unreadable log",
      "launch-run receipts must form a complete sequence starting at run-1",
      "ok · selected Buffer canary (claude)",
    ]) {
      expect(stdout).toContain(want);
    }
    expect(treeDigest(dir)).toEqual(beforeDir);

    const help = runSnap(["--help"]);
    expect(help.exitCode).toBe(0);
    expect(decodeOutput(help.stdout)).not.toContain("--host");
    const hostRefusal = runSnap(["--host", "remote-box"]);
    expect(hostRefusal.exitCode).toBe(2);
    expect(decodeOutput(hostRefusal.stderr)).toContain("--host is refused on local-only commands");

    const emptyLog = putFile(join(dir, "buffer-empty-disc", "log.jsonl"), "");
    const badClis: readonly (readonly string[])[] = [
      ["--head", "", "--tag", ""],
      ["--log", ""],
      ["--domain", ""],
      ["--waive-proof", "reason", "--head", HEAD_SHA, "--tag", "v0.16.1"],
      ["--since", ""],
      ["--tag", "v0.16.1"],
      ["--head", "nonexistent-ref-xyz"],
      ["--since", "2026-02-30"],
      ["--baseline", stale.path],
      ["--head", HEAD_SHA, "--proof", cleanClaude.path],
      ["--runs", dir, "--log", "buffer-empty-disc", "--baseline", "buffer-stale"],
      ["--last", "0"],
    ];
    expect(emptyLog).toContain("buffer-empty-disc");
    for (const badArgs of badClis) expect(runSnap(badArgs).exitCode, badArgs.join(" ")).not.toBe(0);
  });
});
