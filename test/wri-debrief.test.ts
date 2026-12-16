import { afterAll, describe, expect, it } from "bun:test";
import { snapshotHome } from "../src/examiner/shell.ts";
import { append, read } from "../src/kernel/log.ts";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { capturedExecPath } from "../src/meta/process.ts";
import { runSync } from "../src/meta/subprocess.ts";
import { debriefsSummaryOf, parseDebriefRoles, runWriDebrief } from "../tools/wri/debrief.ts";

const root = mkdtempSync(join(tmpdir(), "wri-debrief-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const dryRunCli = (log: string, out: string) =>
  runSync([capturedExecPath, "tools/wri/wri.ts", "debrief", "--log", log, "--out", out, "--dry-run"]);

function makeTurn0Log(dir: string): string {
  mkdirSync(join(dir, "examiner-home"), { recursive: true });
  writeFileSync(join(dir, "examiner-home", "opening.md"), "# Turn-0 Opening\n");
  writeFileSync(join(dir, "examiner-home", "evaluator.py"), "CHECKS = {}\n");
  const log = join(dir, "log.jsonl");
  append(log, "campaign.opened", {
    seats: {
      builder: { model: "openai-codex/gpt-6.3-astra", effort: "medium" },
      examiner: { model: "openai-codex/gpt-6.3-astra", effort: "medium" },
      reviewer: { model: "openai-codex/gpt-6.3-astra", effort: "low" },
    },
  });
  append(log, "draft.started", { session: "d-1", model: "openai-codex/gpt-6.3-astra" });
  append(log, "draft.turn", { session: "d-1", turn: 1, text: "PRE_COMPACTION_DRAFT_TEXT" });
  append(log, "draft.compacted", { session: "d-1", tokensBefore: 120_000 });
  append(log, "draft.turn", { session: "d-1", turn: 12, text: "POST_COMPACTION_DRAFT_TEXT" });
  append(log, "draft.compacted", { session: "d-1", error: "timeout" });
  append(log, "draft.call", {
    session: "d-1",
    turn: 12,
    tool: "draft_exam",
    args: { checks: ["c1"] },
    isError: true,
    text: "[headroom] saturated",
  });
  append(log, "referee.draft", { session: "d-0", reader: "earlier-draft" });
  append(log, "referee.draft.refused", { session: "d-1", why: "missing probe" });
  append(log, "referee.turn", { reader: "draft-d-1-1", turn: 1, text: "Auditing draft pass 1" });
  append(log, "referee.call", {
    reader: "draft-d-1-1",
    turn: 1,
    tool: "record_draft_review",
    args: { verdict: "defects" },
    isError: false,
    text: "recorded defects",
  });
  append(log, "referee.draft", {
    session: "d-1",
    pass: 1,
    reader: "draft-d-1-1",
    model: "openai-codex/gpt-6.3-astra",
    verdict: "defects",
  });
  append(log, "campaign.ended", { ending: "exam" });
  return log;
}

function makeFullLog(dir: string): string {
  const log = makeTurn0Log(dir);
  const draftStage = join(dir, ".draft-stage");
  mkdirSync(draftStage, { recursive: true });
  writeFileSync(join(draftStage, "evaluator.py"), "DRAFT_ARCHIVED_EVAL = True\n");
  snapshotHome(draftStage, join(dir, "examiner-homes"), "d-1");
  rmSync(draftStage, { recursive: true, force: true });
  writeFileSync(join(dir, "examiner-home", "evaluator.py"), "POST_FREEZE_LIVE_EVAL = True\n");
  mkdirSync(join(dir, "memory", "b-1"), { recursive: true });
  writeFileSync(join(dir, "memory", "b-1", "MEMORY.md"), "Builder notes on solver variance.\n");
  const digest1 = "abcdef1234567890";
  const digest2 = "fedcba0987654321";
  mkdirSync(join(dir, "states", digest1, "agent"), { recursive: true });
  writeFileSync(join(dir, "states", digest1, "agent", "BUILT_AGENTS.md"), "# Old Guide\n");
  mkdirSync(join(dir, "states", digest2, "agent"), { recursive: true });
  writeFileSync(join(dir, "states", digest2, "agent", "BUILT_AGENTS.md"), "# Final Frozen Guide\n");

  const wake = { conversation: "exam-conv-1", model: "claude/claude-opus-5-5" };
  append(log, "exam.started", { ...wake, session: "x-1" });
  append(log, "exam.turn", { session: "x-1", turn: 1, text: "EXAM_WAKE_1_PRE_COMPACT" });
  append(log, "exam.started", { ...wake, session: "x-2" });
  append(log, "exam.compacted", { session: "x-2", tokensBefore: 90_000 });
  append(log, "exam.turn", { session: "x-2", turn: 2, text: "EXAM_WAKE_2_POST_COMPACT" });

  append(log, "build.started", { session: "b-1", model: "claude/claude-opus-5-5" });
  append(log, "build.turn", { session: "b-1", turn: 1, text: "PRE_COMPACTION_BUILD" });
  append(log, "build.compacted", { session: "b-1", tokensBefore: 140_000 });
  append(log, "build.checkpoint", { session: "b-1", harness: digest1 });
  append(log, "build.turn", { session: "b-1", turn: 40, text: "POST_COMPACTION_BUILD" });
  append(log, "build.finished", {
    session: "b-1",
    ending: "finished",
    harness: digest2,
    reviewFaults: ["SECRET_REVIEW_FAULT_LEAK"],
  });
  append(log, "campaign.ended", { ending: "finished", why: "SECRET_CAMPAIGN_END_WHY" });
  append(log, "comparison.reported", {
    session: "g-1",
    reading: "step",
    screened: false,
    scored: { wins: 9, losses: 1, ties: 3, p: 0.01 },
    versions: ["SECRET_HELDOUT_TASK_999"],
    differences: [{ task: "SECRET_HELDOUT_TASK_999", detail: "SECRET_DIFF" }],
    review: { faults: ["SECRET_FAULT"] },
  });

  const pair = { comparison: "g-1", model: "claude/claude-opus-5-5" };
  append(log, "referee.pair", { ...pair, task: "x-1-000", reader: "", readers: [], judge: 0 });
  append(log, "referee.turn", { reader: "judge-1:ab", turn: 1, text: "JUDGE_1_PRE_COMPACT" });
  append(log, "referee.turn", { reader: "judge-2:ab", turn: 1, text: "JUDGE_2_PRE_COMPACT" });
  append(log, "referee.compacted", { reader: "judge-2:ab", tokensBefore: 80_000 });
  append(log, "referee.turn", { reader: "judge-2:ab", turn: 2, text: "JUDGE_2_POST_COMPACT" });
  for (const [reader, task, judge] of [
    ["judge-1", "x-1-001", 1],
    ["judge-2", "x-1-002", -1],
  ] as const) {
    append(log, "referee.pair", { ...pair, task, reader, readers: [`${reader}:ab`], judge });
  }

  append(log, "referee.finding", { solve: "s-host", ruling: "solver-fail" });
  append(log, "referee.refused", { solve: "s-llm", why: "probe-required" });
  append(log, "referee.turn", { reader: "reader-1", turn: 1, text: "Probing rejection." });
  append(log, "referee.finding", {
    solve: "s-llm",
    reader: "reader-1",
    model: "claude/claude-opus-5-5",
    ruling: "check-defect",
  });
  return log;
}

describe("WRI agent self-debrief", () => {
  it("parses role lists and aliases, and rejects unknown roles", () => {
    expect(parseDebriefRoles(undefined)).toEqual([
      "examiner-draft",
      "examiner",
      "builder",
      "draft-judge",
      "pairwise-judge",
      "rejection-judge",
    ]);
    expect(parseDebriefRoles("examiners,builder,examiner")).toEqual([
      "examiner-draft",
      "examiner",
      "builder",
    ]);
    expect(parseDebriefRoles("judges")).toEqual(["draft-judge", "pairwise-judge", "rejection-judge"]);
    expect(() => parseDebriefRoles("solver")).toThrow(/unknown role solver/u);
  });

  it("reconstructs post-compaction active windows, ignores failed compactions, and skips symlinks and inactive roles", async () => {
    const dir = join(root, "turn0");
    const log = makeTurn0Log(dir);
    const outside = join(root, "outside-secret.txt");
    writeFileSync(outside, "TOP_SECRET_OUTSIDE_FILE\n");
    symlinkSync(outside, join(dir, "examiner-home", "contract.json"));
    const out = join(root, "wri-turn0");

    const { entries, indexPath } = await runWriDebrief({
      campaigns: [{ name: "jobstat-turn0", log }],
      out,
      roles: parseDebriefRoles("all"),
      dryRun: true,
    });
    expect(indexPath).toBeNull();
    const byRole = new Map(entries.map((entry) => [entry.role, entry]));
    const draft = byRole.get("examiner-draft");
    expect(draft?.status).toBe("dry-run");
    expect(draft?.compactedAt).toBe(3);
    expect(draft?.prompt?.system).toContain("WRI output wall:");
    expect(draft?.prompt?.opening).toContain("POST_COMPACTION_DRAFT_TEXT");
    expect(draft?.prompt?.opening).not.toContain("PRE_COMPACTION_DRAFT_TEXT");
    expect(draft?.prompt?.opening).toContain("examiner-home/evaluator.py");
    expect(draft?.prompt?.opening).not.toContain("TOP_SECRET_OUTSIDE_FILE");
    expect(draft?.prompt?.opening).toContain("referee.draft.refused");
    expect(byRole.get("draft-judge")?.status).toBe("dry-run");
    expect(byRole.get("draft-judge")?.prompt?.opening).not.toContain("earlier-draft");
    expect(byRole.get("draft-judge")?.prompt?.opening).toContain("referee.draft.refused");
    expect(byRole.get("draft-judge")?.prompt?.opening).toContain("what is lacking about judging");
    for (const inactive of ["examiner", "builder", "pairwise-judge", "rejection-judge"] as const) {
      expect(byRole.get(inactive)?.status).toBe("skipped");
      expect(byRole.get(inactive)?.reason).toBe("not active in log");
    }
  });

  it("reads production homes, enforces the Builder wall projection, groups persistent Examiner wakes, and isolates judge compactions", async () => {
    const dir = join(root, "full-dry");
    const log = makeFullLog(dir);
    const { entries } = await runWriDebrief({
      campaigns: [{ name: "jobstat-full", log }],
      out: join(root, "wri-full-dry"),
      roles: parseDebriefRoles("all"),
      dryRun: true,
    });
    const byRole = new Map(entries.map((entry) => [entry.role, entry]));

    const draftOpening = byRole.get("examiner-draft")?.prompt?.opening ?? "";
    expect(draftOpening).toContain("DRAFT_ARCHIVED_EVAL");
    expect(draftOpening).not.toContain("POST_FREEZE_LIVE_EVAL");

    const exam = byRole.get("examiner");
    expect(exam?.session).toBe("x-1..x-2");
    expect(exam?.prompt?.opening).not.toContain("EXAM_WAKE_1_PRE_COMPACT");
    expect(exam?.prompt?.opening).toContain("EXAM_WAKE_2_POST_COMPACT");

    const builderOpening = byRole.get("builder")?.prompt?.opening ?? "";
    expect(builderOpening).toContain("memory/b-1/MEMORY.md");
    expect(builderOpening).toContain("states/fedcba0987654321/agent/BUILT_AGENTS.md");
    expect(builderOpening).toContain("Final Frozen Guide");
    expect(builderOpening).toContain("POST_COMPACTION_BUILD");
    expect(builderOpening).not.toContain("PRE_COMPACTION_BUILD");
    expect(builderOpening).toContain('"wins":9');
    expect(builderOpening).not.toContain("SECRET_HELDOUT_TASK_999");
    expect(builderOpening).not.toContain("SECRET_DIFF");
    expect(builderOpening).not.toContain("SECRET_FAULT");
    expect(builderOpening).not.toContain("SECRET_REVIEW_FAULT_LEAK");
    expect(builderOpening).not.toContain("SECRET_CAMPAIGN_END_WHY");

    const pairwise = byRole.get("pairwise-judge");
    expect(pairwise?.session).toBe("2/2 pairs");
    expect(pairwise?.prompt?.opening).toContain("JUDGE_1_PRE_COMPACT");
    expect(pairwise?.prompt?.opening).toContain("JUDGE_2_POST_COMPACT");
    expect(pairwise?.prompt?.opening).not.toContain("JUDGE_2_PRE_COMPACT");

    const rejection = byRole.get("rejection-judge");
    expect(rejection?.session).toBe("1/1 audits");
    expect(rejection?.prompt?.opening).toContain("referee.refused");
  });

  it("keeps the selected judge attempts and their newest turns inside the trace budget", async () => {
    const log = join(root, "judges.jsonl");
    for (const [i, judge] of [1, -1, 1, 0, null, null].entries()) {
      const reader = `p${String(i)}`;
      append(log, "referee.turn", { reader, text: `vote-${reader}`, responseModel: "provider/model" });
      append(log, "referee.pair", { reader, judge, disagreed: [] });
    }
    for (const [i, solve] of ["s", "s", "t", "u"].entries()) {
      const reader = `r${String(i)}`;
      append(log, "referee.refused", { solve, why: `reason-${reader}` });
      append(log, "referee.turn", { reader, text: `audit-${reader}` });
      if (i === 3) {
        for (let turn = 1; turn <= 25; turn += 1)
          append(log, "referee.turn", { reader, turn, text: "ø".repeat(1200) });
        append(log, "referee.turn", { reader, error: `timeout ${"λ".repeat(40000)}` });
      }
      append(log, "referee.finding", { reader, solve, model: "provider/model" });
    }
    const input = {
      campaigns: [{ name: "judges", log }],
      out: root,
      roles: parseDebriefRoles("pairwise-judge,rejection-judge"),
      dryRun: true,
    };
    const [pair, audit] = (await runWriDebrief(input)).entries;
    expect(pair).toMatchObject({ session: "3/6 pairs", model: "provider/model" });
    expect(pair?.prompt?.opening.match(/vote-p\d/gu)).toEqual(["vote-p1", "vote-p2", "vote-p3"]);
    const opening = audit?.prompt?.opening ?? "";
    expect(audit?.session).toBe("3/4 audits");
    expect(opening.match(/reason-r\d/gu)).toEqual(["reason-r1", "reason-r2", "reason-r3"]);
    expect(opening).toContain("audit-r1");
    expect(opening).toContain("audit-r2");
    expect(opening).toContain("timeout");
    expect(Buffer.byteLength(opening.slice(opening.indexOf("### [")))).toBeLessThanOrEqual(60_000);
    append(log, "referee.pair", { reader: "p6", judge: 1, disagreed: ["quality"] });
    const override = await runWriDebrief({ ...input, modelOverride: " sol " });
    expect(override.entries[0]?.prompt?.opening.match(/vote-p\d/gu)).toEqual(["vote-p1", "vote-p5"]);
    expect(new Set(override.entries.map(({ model }) => model))).toEqual(
      new Set(["openai-codex/gpt-6.2-sol"]),
    );
  });

  it("fills the trace byte budget exactly including paragraph breaks", async () => {
    const log = join(root, "budget.jsonl");
    const reader = "r";
    const input = {
      campaigns: [{ name: "budget", log }],
      roles: parseDebriefRoles("pairwise-judge"),
      out: root,
      dryRun: true,
    };
    const trace = async () => {
      const opening = (await runWriDebrief(input)).entries[0]?.prompt?.opening ?? "";
      return opening.slice(opening.indexOf("### ["));
    };
    append(log, "referee.pair", { reader, judge: 1, model: "provider/model" });
    append(log, "referee.turn", { reader, text: "x" });
    const overhead = Buffer.byteLength(await trace()) - 1;
    const blockBytes = 60_000 / 25;
    for (let i = 0; i < 25; i += 1)
      append(log, "referee.turn", { reader, text: "x".repeat(blockBytes - overhead - (i === 0 ? 0 : 2)) });
    expect(Buffer.byteLength(await trace())).toBe(60_000);
  });

  it("writes debrief markdown and index without mutating logs, handles failed/empty replies, and feeds wri synthesis", async () => {
    const dir = join(root, "full");
    const log = makeFullLog(dir);
    const out = join(root, "wri-full");
    const beforeCount = read(log).length;
    const campaigns = [{ name: "jobstat-full", log }];
    expect(debriefsSummaryOf(out)).toContain("No agent self-debriefs recorded");

    const { entries, indexPath } = await runWriDebrief({
      campaigns,
      out,
      roles: parseDebriefRoles("all"),
      question: "What was most blocking to you during this session?",
      runModel: async (call) =>
        call.opening.includes("Role: `rejection-judge`")
          ? { text: "", billed: 0.01, crash: null }
          : { text: "Mock self-debrief response.", billed: 0.12, crash: null },
    });
    expect(read(log).length).toBe(beforeCount);
    const byRole = new Map(entries.map((entry) => [entry.role, entry]));
    expect(byRole.get("builder")?.status).toBe("completed");
    expect(byRole.get("rejection-judge")?.status).toBe("failed");
    expect(byRole.get("rejection-judge")?.crash).toBe("empty reply");
    expect(indexPath).not.toBeNull();
    expect(existsSync(indexPath ?? "")).toBe(true);
    const summary = debriefsSummaryOf(out);
    expect(summary).toContain("| jobstat-full | builder | completed | b-1 |");
    expect(summary).toContain("| jobstat-full | rejection-judge | failed | 1/1 audits |");
    expect(readFileSync(join(out, "debriefs", "builder.md"), "utf8")).toContain(
      "What was most blocking to you during this session?",
    );

    const priorBuilder = readFileSync(join(out, "debriefs", "builder.md"), "utf8");
    await expect(
      runWriDebrief({
        campaigns,
        out,
        roles: parseDebriefRoles("builder,examiner"),
        runModel: async (call) => {
          if (call.opening.includes("Role: `examiner`")) throw new Error("provider aborted");
          return { text: "SHOULD_NOT_OVERWRITE_PARTIAL_RERUN", billed: 0.05, crash: null };
        },
      }),
    ).rejects.toThrow(/provider aborted/u);
    expect(readFileSync(join(out, "debriefs", "builder.md"), "utf8")).toBe(priorBuilder);

    const mergedOut = join(root, "wri-concurrent");
    await Promise.all(
      ["builder", "examiner"].map((role) =>
        runWriDebrief({
          campaigns,
          out: mergedOut,
          roles: parseDebriefRoles(role),
          runModel: async () => ({ text: `${role} lead.`, billed: 0.05, crash: null }),
        }),
      ),
    );
    const mergedIndex = debriefsSummaryOf(mergedOut);
    expect(mergedIndex).toContain("| jobstat-full | builder | completed |");
    expect(mergedIndex).toContain("| jobstat-full | examiner | completed |");

    const wriOut = join(root, "wri-synth");
    const started = runSync([capturedExecPath, "tools/wri/wri.ts", "start", "--log", log, "--out", wriOut]);
    expect(started.exitCode).toBe(0);
    const foreignLog = makeTurn0Log(join(root, "foreign"));
    const rejectedForeign = dryRunCli(foreignLog, wriOut);
    expect(rejectedForeign.exitCode).not.toBe(0);
    await runWriDebrief({
      campaigns: [{ name: "full", log }],
      out: wriOut,
      roles: parseDebriefRoles("builder"),
      runModel: async () => ({ text: "Synth debrief lead.", billed: 0.08, crash: null }),
    });
    const synth = runSync([capturedExecPath, "tools/wri/wri.ts", "synthesis", "--out", wriOut]);
    expect(synth.exitCode).toBe(0);
    const prompt = readFileSync(join(wriOut, "synthesis-prompt.md"), "utf8");
    expect(prompt).toContain("| full | builder | completed | b-1 |");
    expect(prompt).not.toContain("{debriefs}");
  });

  it("fails closed on same-length log mutation or symlinked debriefs dir", async () => {
    const dir = join(root, "mutate");
    const log = makeTurn0Log(dir);
    await expect(
      runWriDebrief({
        campaigns: [{ name: "mut", log }],
        out: join(root, "wri-mut"),
        roles: parseDebriefRoles("examiner-draft"),
        runModel: async () => {
          const original = readFileSync(log, "utf8");
          writeFileSync(log, original.replace("POST_COMPACTION_DRAFT_TEXT", "POST_COMPACTION_MUTATED_TX"));
          return { text: "oops", billed: 0, crash: null };
        },
      }),
    ).rejects.toThrow(/mutated campaign log/u);

    const badOut = join(root, "wri-symlink-out");
    const escapeTarget = join(root, "escape-target");
    mkdirSync(badOut, { recursive: true });
    mkdirSync(escapeTarget, { recursive: true });
    symlinkSync(escapeTarget, join(badOut, "debriefs"));
    await expect(
      runWriDebrief({
        campaigns: [{ name: "mut", log }],
        out: badOut,
        roles: parseDebriefRoles("examiner-draft"),
        runModel: async () => ({ text: "ok", billed: 0, crash: null }),
      }),
    ).rejects.toThrow(/symbolic link/u);
  });

  it("runs `wri.ts debrief --dry-run` via CLI cleanly", () => {
    const dir = join(root, "cli");
    const log = makeTurn0Log(dir);
    const out = join(root, "wri-cli");
    const ran = dryRunCli(log, out);
    expect(ran.exitCode).toBe(0);
    const stdout = new TextDecoder().decode(ran.stdout);
    expect(stdout).toContain("examiner-draft: dry-run d-1");
    expect(stdout).toContain("draft-judge: dry-run d-1 (1 pass)");
    expect(stdout).toContain("builder: skipped (not active in log)");
  });
});
