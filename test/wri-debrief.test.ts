import { afterAll, describe, expect, it } from "bun:test";
import { snapshotHome } from "../src/sandbox/policy.ts";
import { append } from "../src/kernel/log.ts";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { parseJsonAs } from "../src/meta/json-runtime.ts";
import { tmpdir } from "../src/meta/os.ts";
import { capturedExecPath, runtimeProcess } from "../src/meta/process.ts";
import { join } from "../src/meta/path.ts";
import { runCaptured, runSync } from "../src/meta/subprocess.ts";
import { containing } from "./helpers/matchers.ts";
import { derivedOf, folderOf } from "../tools/wri/derive.ts";
import { debriefsSummaryOf, parseDebriefRoles, planDebriefs } from "../tools/wri/debrief.ts";
import { recordWith } from "../tools/wri/findings.ts";

const root = mkdtempSync(join(tmpdir(), "wri-debrief-"));
const investigated: string[] = [];
afterAll(() => {
  const folders = investigated.map((log) => folderOf(derivedOf(import.meta.dir), log));
  for (const path of [root, ...folders]) rmSync(path, { recursive: true, force: true });
});

const AGY = join(root, "agy");
writeFileSync(
  AGY,
  `#!${capturedExecPath}
import { appendFileSync } from "node:fs";
for await (const line of console) {
  const opening = JSON.parse(line).message.content;
  const role = /Role: .([a-z-]+)/.exec(opening)[1];
  const tokens = Object.keys(process.env).filter((key) => key.startsWith("CLAUDE_CODE_OAUTH_TOKEN"));
  appendFileSync(process.env.AGY_SEEN, JSON.stringify({ role, opening, tokens, args: process.argv }) + "\\n");
  if (process.env.AGY_EDITS) appendFileSync(process.env.AGY_EDITS, "\\n");
  const usage = { input_tokens: 1_000_000, output_tokens: 1000 };
  const result = { "rejection-judge": { status: "SUCCESS", response: "", usage }, "draft-judge": { status: "ERROR", error: "provider overloaded" } };
  console.log(JSON.stringify({ event: "result", result: result[role] ?? { status: "SUCCESS", response: "Lead from " + role, usage } }));
  break;
}
`,
);
chmodSync(AGY, 0o755);

async function debrief(args: readonly string[], env: Record<string, string> = {}) {
  const seen = join(mkdtempSync(join(root, "seen-")), "calls.jsonl");
  const ran = await runCaptured([capturedExecPath, "tools/wri/wri.ts", "debrief", ...args], {
    env: {
      PATH: runtimeProcess.env.PATH,
      HOME: root,
      TMPDIR: root,
      CODEX_HOME: root,
      ANA_ANTIGRAVITY_CLI: AGY,
      AGY_SEEN: seen,
      ...env,
    },
  });
  const calls = existsSync(seen)
    ? readFileSync(seen, "utf8")
        .trim()
        .split("\n")
        .map((line) => parseJsonAs<{ role: string; opening: string; tokens: string[]; args: string[] }>(line))
    : [];
  return { code: ran.exitCode, out: ran.stdout, err: ran.stderr, calls };
}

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
  append(log, "draft.turn", { session: "d-1", turn: 11, text: " " });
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
  writeFileSync(join(draftStage, "opening.md"), "# Archived Opening\n");
  snapshotHome(draftStage, join(dir, "examiner-homes"), "d-1");
  rmSync(draftStage, { recursive: true, force: true });
  writeFileSync(join(dir, "examiner-home", "evaluator.py"), "POST_FREEZE_LIVE_EVAL = True\n");
  const digest1 = "abcdef1234567890";
  const digest2 = "fedcba0987654321";
  mkdirSync(join(dir, "states", digest1, "agent"), { recursive: true });
  writeFileSync(join(dir, "states", digest1, "agent", "BUILT_AGENTS.md"), "# Old Guide\n");
  mkdirSync(join(dir, "states", digest2, "agent"), { recursive: true });
  writeFileSync(join(dir, "states", digest2, "agent", "BUILT_AGENTS.md"), "# Final Frozen Guide\n");

  const wake = { conversation: "exam-conv-1", model: "antigravity/gemini-4-neon" };
  append(log, "exam.started", { ...wake, session: "x-0", conversation: "exam-conv-0" });
  append(log, "exam.started", { ...wake, session: "x-1" });
  append(log, "exam.turn", { session: "x-1", turn: 1, text: "EXAM_WAKE_1_PRE_COMPACT" });
  append(log, "exam.started", { ...wake, session: "x-2" });
  append(log, "exam.compacted", { session: "x-2", tokensBefore: 90_000 });
  append(log, "exam.turn", { session: "x-2", turn: 2, text: "EXAM_WAKE_2_POST_COMPACT" });

  append(log, "build.started", { session: "b-1", model: "antigravity/gemini-4-neon" });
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
  append(log, "campaign.ended", {
    ending: "finished",
    why: "SECRET_CAMPAIGN_END_WHY",
    reading: { task: "SECRET_HELDOUT_TASK_999" },
  });
  append(log, "comparison.reported", {
    session: "g-1",
    reading: "step",
    screened: false,
    scored: { wins: 9, losses: 1, ties: 3, p: 0.01 },
    versions: ["SECRET_HELDOUT_TASK_999"],
    differences: [{ task: "SECRET_HELDOUT_TASK_999", detail: "SECRET_DIFF" }],
    review: { faults: ["SECRET_FAULT"] },
  });

  const pair = { comparison: "g-1", model: "antigravity/gemini-4-neon" };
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
    model: "antigravity/gemini-4-neon",
    ruling: "check-defect",
  });
  return log;
}

type Entry = ReturnType<typeof planDebriefs>[number];
const activeOf = (entries: readonly Entry[]) => entries.filter((entry) => entry.status !== "skipped");
const byRoleOf = (entries: readonly Entry[]) =>
  new Map(activeOf(entries).map((entry) => [entry.role, entry] as const));

describe("WRI agent self-debrief", () => {
  it("refuses unusable roles, models, efforts and logins before any provider call", async () => {
    const log = makeFullLog(join(root, "refused"));
    const out = join(root, "wri-refused");
    const refusals = [
      [["--roles", "solver"], "unknown role solver"],
      [["--model", "nope"], "--model takes opus"],
      [["--model", "nowhere/x"], "no backend serves nowhere/x"],
      [["--effort", "max"], "--effort max: expected low"],
      [["--model", "opus", "--login", "9"], "CLAUDE_CODE_OAUTH_TOKEN9 is not set"],
    ] as const;
    const ran = await Promise.all(
      refusals.map(async ([args]) => await debrief(["--log", log, "--out", out, ...args])),
    );
    for (const [i, [, why]] of refusals.entries()) {
      expect(ran[i]).toMatchObject({ code: 2, calls: [], err: containing(why) });
    }
    expect(existsSync(out)).toBe(false);
  });

  it("reconstructs post-compaction active windows, ignores failed compactions, and skips symlinks and inactive roles", async () => {
    const dir = join(root, "turn0");
    const log = makeTurn0Log(dir);
    const outside = join(root, "outside-secret.txt");
    writeFileSync(outside, "TOP_SECRET_OUTSIDE_FILE\n");
    symlinkSync(outside, join(dir, "examiner-home", "contract.json"));
    const out = join(root, "wri-turn0");

    const entries = planDebriefs({
      campaigns: [{ name: "jobstat-turn0", log }],
      out,
      roles: parseDebriefRoles("all"),
    });
    const byRole = byRoleOf(entries);
    const draft = byRole.get("examiner-draft");
    expect(draft?.status).toBe("dry-run");
    expect(draft).toMatchObject({ compactedAt: 3, totalBlocks: 2 });
    expect(draft?.prompt.opening).toContain("compaction at event 3");
    expect(draft?.prompt.opening).toContain("`draft_exam` [ERROR]");
    expect(draft?.prompt?.system).toContain("WRI output wall:");
    expect(draft?.prompt.opening).toContain("POST_COMPACTION_DRAFT_TEXT");
    expect(draft?.prompt.opening).not.toContain("PRE_COMPACTION_DRAFT_TEXT");
    expect(draft?.prompt.opening).toContain("examiner-home/evaluator.py");
    expect(draft?.prompt.opening).not.toContain("TOP_SECRET_OUTSIDE_FILE");
    expect(draft?.prompt.opening).toContain("referee.draft.refused");
    expect(byRole.get("draft-judge")?.status).toBe("dry-run");
    expect(byRole.get("draft-judge")?.prompt.opening).not.toContain("earlier-draft");
    expect(byRole.get("draft-judge")?.prompt.opening).toContain("referee.draft.refused");
    expect(byRole.get("draft-judge")?.prompt.opening).toContain("what is lacking about judging");
    expect(entries.filter(({ status }) => status === "skipped").map(({ role }) => role)).toEqual([
      "examiner",
      "builder",
      "pairwise-judge",
      "rejection-judge",
    ]);
  });

  it("reads production homes, enforces the Builder wall projection, groups persistent Examiner wakes, and isolates judge compactions", async () => {
    const dir = join(root, "full-dry");
    const log = makeFullLog(dir);
    for (const [file, bytes] of [
      ["opening.md", 7000],
      ["metrics.json", 7000],
      ["reviews.json", 5865],
    ] as const) {
      writeFileSync(join(dir, "examiner-home", file), "x".repeat(bytes));
    }
    const input = {
      campaigns: [{ name: "jobstat-full", log }],
      out: join(root, "wri-full-dry"),
      roles: parseDebriefRoles("all"),
    };
    const byRole = byRoleOf(planDebriefs(input));
    rmSync(join(dir, "examiner-homes"), { recursive: true });
    expect(byRoleOf(planDebriefs(input)).get("examiner-draft")?.prompt.opening).not.toContain("_EVAL");

    const draftOpening = byRole.get("examiner-draft")?.prompt.opening ?? "";
    expect(draftOpening).toMatch(/evaluator\.py`\n```\nDRAFT_ARCHIVED_EVAL/u);
    expect(draftOpening).not.toContain("POST_FREEZE_LIVE_EVAL");

    const exam = byRole.get("examiner");
    expect(exam?.session).toBe("x-1..x-2");
    const home = exam?.prompt.opening.split("## Session Milestones")[0] ?? "";
    expect(home).toContain("examiner-home/metrics.json");
    expect(
      Buffer.byteLength(home.slice(home.indexOf("## Active Home Files Snapshot")).trimEnd()),
    ).toBeLessThanOrEqual(20_000);
    expect(exam?.prompt.opening).not.toContain("EXAM_WAKE_1_PRE_COMPACT");
    expect(exam?.prompt.opening).toContain("EXAM_WAKE_2_POST_COMPACT");

    const builderOpening = byRole.get("builder")?.prompt.opening ?? "";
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
    expect(pairwise?.prompt.opening).toContain("JUDGE_1_PRE_COMPACT");
    expect(pairwise?.prompt.opening).toContain("JUDGE_2_POST_COMPACT");
    expect(pairwise?.prompt.opening).not.toContain("JUDGE_2_PRE_COMPACT");

    const rejection = byRole.get("rejection-judge");
    expect(rejection?.session).toBe("1/1 audits");
    expect(rejection?.prompt.opening).toContain("referee.refused");
  });

  it("keeps the selected judge attempts and their newest trace blocks inside the trace budget", async () => {
    const log = join(root, "judges.jsonl");
    for (const [i, judge] of [1, -1, 1, 0, null, null].entries()) {
      const reader = `p${String(i)}`;
      append(log, "referee.turn", { reader, text: `vote-${reader}` });
      append(log, "referee.pair", { reader, judge, disagreed: [], model: "provider/model" });
    }
    for (const [i, solve] of ["s", "s", "t", "u"].entries()) {
      const reader = `r${String(i)}`;
      if (i === 1) append(log, "referee.refused", { solve, reader: "interrupted", why: "unrelated refusal" });
      append(log, "referee.refused", { solve, ...(i === 1 ? { reader } : {}), why: `reason-${reader}` });
      append(log, "referee.turn", { reader, text: `audit-${reader}` });
      if (i === 2) append(log, "referee.call", { reader, tool: "verify_dir", text: "latest-r2" });
      if (i === 3) {
        for (let turn = 1; turn <= 15; turn += 1) {
          append(log, "referee.turn", { reader, turn, text: "ø".repeat(1200) });
          append(log, "referee.call", { reader, turn, tool: "verify_dir", text: "z".repeat(2200) });
        }
        append(log, "referee.turn", { reader, error: `timeout ${"λ".repeat(40000)}` });
      }
      append(log, "referee.finding", { reader, solve, model: "provider/model" });
    }
    const input = {
      campaigns: [{ name: "judges", log }],
      out: root,
      roles: parseDebriefRoles("examiner-draft,pairwise-judge,rejection-judge"),
    };
    const [pair, audit] = activeOf(planDebriefs(input));
    expect(pair).toMatchObject({ session: "3/6 pairs", model: "provider/model" });
    expect(pair?.prompt.opening.match(/vote-p\d/gu)).toEqual(["vote-p1", "vote-p2", "vote-p3"]);
    const opening = audit?.prompt.opening ?? "";
    expect(audit?.session).toBe("3/4 audits");
    expect(opening.match(/reason-r\d/gu)).toEqual(["reason-r1", "reason-r2", "reason-r3"]);
    expect(opening).not.toContain("unrelated refusal");
    expect(opening).toContain("audit-r1");
    expect(opening).toContain("latest-r2");
    expect(opening).toContain("timeout");
    expect(Buffer.byteLength(opening.slice(opening.indexOf("### [")))).toBeLessThanOrEqual(60_000);
    append(log, "referee.turn", { reader: "p6:ab", text: "vote-p6" });
    append(log, "referee.pair", {
      reader: "p6",
      readers: ["p6:ab", "p6:ba"],
      judge: 0.5,
      disagreed: ["quality"],
    });
    const overridden = activeOf(planDebriefs({ ...input, modelOverride: "gpt" }));
    expect(overridden[0]?.prompt.opening.match(/vote-p\d/gu)).toEqual(["vote-p1", "vote-p2", "vote-p6"]);
    expect(new Set(overridden.map(({ model }) => model))).toEqual(new Set(["openai-codex/gpt-6.2-sol"]));
    append(log, "build.started", { session: "b-1" });
    expect(() => planDebriefs({ ...input, roles: ["builder"] })).toThrow("pass --model");
  });

  it("fills the trace byte budget exactly including paragraph breaks", async () => {
    const traceBytes = async (sizes: readonly number[]) => {
      const log = join(root, `budget-${String(sizes.length)}.jsonl`);
      const readers = new Set<string>();
      for (const [i, length] of sizes.entries()) {
        const reader = i < 13 ? "r:ab" : "r:ba";
        readers.add(reader);
        append(log, "referee.turn", { reader, text: "x".repeat(length) });
      }
      append(log, "referee.pair", { readers: [...readers], judge: 1, model: "provider/model" });
      const entries = planDebriefs({
        campaigns: [{ name: "budget", log }],
        roles: ["pairwise-judge"],
        out: root,
      });
      const opening = activeOf(entries)[0]?.prompt.opening ?? "";
      return Buffer.byteLength(opening.slice(opening.indexOf("### [")));
    };
    const overhead = (await traceBytes([1])) - 1;
    const size = 60_000 / 25 - overhead;
    expect(await traceBytes([1, size, ...Array<number>(24).fill(size - 2)])).toBe(60_000);
  });

  it("interviews each active role through the command, keeps earlier leads when a rerun fails, and feeds synthesis", async () => {
    const log = makeFullLog(join(root, "full"));
    investigated.push(log);
    const recorded = readFileSync(log, "utf8");
    const out = join(root, "wri-full");
    const started = runSync([capturedExecPath, "tools/wri/wri.ts", "start", "--log", log, "--out", out]);
    expect(started.exitCode).toBe(0);
    expect(debriefsSummaryOf(out)).toBe("No agent was asked. Name that as a gap.");

    const first = await debrief(
      [
        "--out",
        out,
        "--model",
        "agy",
        "--effort",
        "high",
        "--login",
        "9",
        "--question",
        " What blocked you? ",
      ],
      { CLAUDE_CODE_OAUTH_TOKEN: "plain", CLAUDE_CODE_OAUTH_TOKEN3: "numbered" },
    );
    expect(first.code).toBe(1);
    expect(first.calls.map(({ role }) => role).toSorted()).toEqual([...parseDebriefRoles()].toSorted());
    for (const { tokens, args, opening } of first.calls) {
      expect(tokens).toEqual([]);
      expect(args).toContain("gemini-4-neon-high");
      expect(args.join(" ")).toContain("read_url(*)");
      expect(opening).toContain("Operator question: What blocked you?\n");
    }
    expect(first.out).toContain("draft-judge: failed d-1 (1 pass) [antigravity/gemini-4-neon]");
    expect(readFileSync(log, "utf8")).toBe(recorded);
    const index = debriefsSummaryOf(out);
    expect(index).toMatch(/\| full \| builder \| completed \| b-1 \| \S+ \| ev \d+ \| \d\/\d \| \$[1-9]/u);
    expect(index).toContain("| full | rejection-judge | failed | 1/1 audits |");
    const lead = join(out, "debriefs", "builder.md");
    const builder = readFileSync(lead, "utf8");
    expect(builder).toContain("- **Model:** antigravity/gemini-4-neon (high)");
    expect(builder).toContain("- **Operator question:** What blocked you?\n");
    expect(builder).toContain("\nLead from builder\n");
    expect(readFileSync(join(out, "debriefs", "draft-judge.md"), "utf8")).toContain("provider overloaded");
    expect(readFileSync(join(out, "debriefs", "rejection-judge.md"), "utf8")).toContain("empty reply");

    const signedOut = await debrief(["--out", out, "--roles", "builder,examiner-draft"]);
    expect(signedOut).toMatchObject({ code: 2, calls: [], err: containing("codex auth is missing") });
    expect(readFileSync(lead, "utf8")).toBe(builder);
    expect(debriefsSummaryOf(out)).toBe(index);

    rmSync(join(out, "debriefs", "INDEX.md"));
    const reruns = await Promise.all(
      ["builder", "examiner"].map(async (roles) => await debrief(["--out", out, "--roles", roles])),
    );
    expect(reruns.map(({ code }) => code)).toEqual([0, 0]);
    expect(readFileSync(lead, "utf8")).toContain("- **Model:** antigravity/gemini-4-neon (medium)");
    expect(
      debriefsSummaryOf(out)
        .match(/^\| full \| [a-z-]+/gmu)
        ?.toSorted(),
    ).toEqual(["| full | builder", "| full | examiner"]);

    const foreign = await debrief(["--out", out, "--log", makeTurn0Log(join(root, "foreign")), "--dry-run"]);
    expect(foreign).toMatchObject({ code: 2, err: containing("is not part of the investigation") });
    const synthesise = () => runSync([capturedExecPath, "tools/wri/wri.ts", "synthesis", "--out", out]);
    const synth = synthesise();
    expect(synth.exitCode).toBe(0);
    expect(String(synth.stdout)).not.toContain("without a debrief");
    const prompt = readFileSync(join(out, "synthesis-prompt.md"), "utf8");
    expect(prompt).toContain("| full | builder | completed | b-1 |");
    expect(prompt).not.toContain("{debriefs}");
    rmSync(join(out, "debriefs"), { recursive: true });
    expect(String(synthesise().stdout)).toContain("without a debrief");
  });

  it("walks an investigation from its blank sections through its lanes to every report", () => {
    const [log, out] = [makeFullLog(join(root, "walk")), join(root, "wri-walk")];
    investigated.push(log);
    const env = { PATH: runtimeProcess.env.PATH, HOME: root, TMPDIR: root };
    const step = (verb: string, ...args: readonly string[]) => {
      const ran = runSync([capturedExecPath, "tools/wri/wri.ts", verb, "--out", out, ...args], { env });
      return { code: ran.exitCode, said: String(ran.stdout) + String(ran.stderr) };
    };
    expect(step("start", "--log", log).code).toBe(0);
    expect(step("start", "--log", log)).toMatchObject({ code: 2, said: containing("already holds") });
    for (const [said, verb, ...args] of [
      ["name --log", "start"],
      ["name one --log", "read"],
      ["name one --log", "read", "--log", `${log},${makeTurn0Log(join(root, "walk-turn0"))}`],
      ["names a log twice", "start", "--log", `${log},${log}`],
      ["name a reader", "reader", "no-such-reader"],
      ["name --log or --all", "derive"],
      ["usage: bun run wri", "no-such-step"],
    ] as const) {
      expect(step(verb, "--out", join(root, "wri-refused"), ...args)).toMatchObject({
        code: 2,
        said: containing(said),
      });
    }
    const shared = join(out, "shared-instructions.md");
    const text = readFileSync(shared, "utf8").replaceAll(/<!--[\s\S]*?-->/gu, "none");
    writeFileSync(shared, text.replace("## Orientation\n\nnone", "## Orientation\n"));
    expect(step("lanes")).toMatchObject({ code: 2, said: containing("Orientation") });
    writeFileSync(shared, text);
    expect(step("lanes", "--agents", "0").code).toBe(2);
    expect(step("lanes", "--agents", "2", "--high", "1").code).toBe(0);
    const { sessions } = parseJsonAs<{ sessions: { ownedPaths: string[]; effort: string }[] }>(
      readFileSync(join(out, "launch.json"), "utf8"),
    );
    expect(sessions.map(({ effort }) => effort).toSorted()).toEqual(["high", "medium"]);
    expect(step("lanes", "--agents", "1")).toMatchObject({ code: 0, said: containing("nothing to launch") });
    expect(step("collect")).toMatchObject({ code: 1, said: containing("missing or invalid") });
    const paths = sessions.flatMap(({ ownedPaths }) => ownedPaths);
    const write = (path: string, verdict: string) => {
      const lane = Number(/(\d+)-report\.md$/u.exec(path)?.[1]);
      writeFileSync(path, `# Lane ${String(lane)}: walk\nVerdict: ${verdict}\n`);
      return String(lane);
    };
    const [first = "", ...others] = paths.map((path) => write(path, "could not read, a made-up log"));
    expect(step("collect")).toMatchObject({ code: 0, said: containing("every report is in") });
    expect(step("synthesis").said).not.toContain("over gaps");
    write(paths[0] ?? "", "pending");
    expect(step("synthesis")).toMatchObject({ code: 0, said: containing(`over gaps: lane ${first}\n`) });
    expect(
      ["", first, others.join(",")].map(
        (some) => step("report", ...(some === "" ? [] : ["--lanes", some])).code,
      ),
    ).toEqual([1, 1, 0]);
    expect(step("climb", "--log", log)).toMatchObject({ code: 0, said: containing("walk") });
    expect(step("check", "--log", log).said).toContain("walk");
    expect(step("regressions", "--log", log).said).toContain("walk");
    expect(step("grade", "--log", log).code).not.toBe(0);
    expect(step("findings", "--root", root).said).toContain("investigations with a vetting: 0");
    const steps: (readonly string[])[] = [];
    recordWith(
      "",
      ["walk"],
      () => "noon",
      (words) => {
        steps.push(words);
        return { exitCode: 0, text: "" };
      },
    );
    const last = steps.find((words) => words.includes("--totals")) ?? [];
    const done = steps.filter((words) => words !== last);
    const record = join(out, "record.md");
    writeFileSync(
      record,
      done.map((words) => `## \`bun ${words.join(" ")}\`\n\nread at noon, exit 0\n`).join("\n"),
    );
    expect(step("record").code).toBe(0);
    expect(readFileSync(record, "utf8")).toContain(`## \`bun ${last.join(" ")}\`\n\nread at 2`);
  });

  it("separates campaigns, reports inactive roles, and publishes nothing over an edited log or a symlinked folder", async () => {
    const [full, turn0] = [makeFullLog(join(root, "both-full")), makeTurn0Log(join(root, "both-turn0"))];
    const out = join(root, "wri-both");
    const badOut = join(root, "wri-symlink-out");
    const escapeTarget = join(root, "escape-target");
    mkdirSync(badOut);
    mkdirSync(escapeTarget);
    symlinkSync(escapeTarget, join(badOut, "debriefs"));
    const edited = makeFullLog(join(root, "edited"));
    const [both, dry, mutated, escaped] = await Promise.all([
      debrief(["--log", `${full},${turn0}`, "--out", out, "--roles", "builder"]),
      debrief(["--log", turn0, "--out", join(root, "wri-dry"), "--dry-run"]),
      debrief(["--log", edited, "--out", join(root, "wri-edited"), "--roles", "builder"], {
        AGY_EDITS: edited,
      }),
      debrief(["--log", full, "--out", badOut, "--roles", "builder"]),
    ]);
    expect(both).toMatchObject({ code: 0, out: containing("builder: skipped (not active in log)") });
    expect(readdirSync(join(out, "debriefs")).filter((name) => name.endsWith("builder.md"))).toEqual([
      "both-full-builder.md",
    ]);
    expect(debriefsSummaryOf(out)).toContain("| both-turn0 | builder | skipped | - |");
    expect(dry).toMatchObject({ code: 0, calls: [], out: containing("examiner-draft: dry-run d-1") });
    expect(existsSync(join(root, "wri-dry"))).toBe(false);
    expect(mutated).toMatchObject({ code: 2, err: containing("debrief mutated a campaign log") });
    expect(existsSync(join(root, "wri-edited"))).toBe(false);
    expect(escaped).toMatchObject({ code: 2, err: containing("symbolic link") });
    expect(readdirSync(escapeTarget)).toEqual([]);
  });
});
