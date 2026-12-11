import { describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { inAuditWorkspace, verifyDirTool } from "../src/audit/probe.ts";
import { formatComparisonHistory, replicateDivergence } from "../src/builder/prompt.ts";
import { checkpoint, SCREEN_TASKS } from "../src/campaign/round.ts";
import { campaignOf } from "../src/campaign/summary.ts";
import { type Draft, draftFaults, drafting, isPythonEvaluator } from "../src/examiner/draft.ts";
import { inExaminerSandbox } from "../src/examiner/shell.ts";
import { writing } from "../src/examiner/write.ts";
import { readHarnessFiles } from "../src/harness/files.ts";
import { beforeSubmitHook } from "../src/harness/programs.ts";
import { readChecker } from "../src/kernel/acceptance.ts";
import { isSignificant, signTestP, testOf } from "../src/kernel/compare.ts";
import { lastReports, pairsReported } from "../src/kernel/reports.ts";
import { recordCondition, settingId } from "../src/kernel/condition.ts";
import { answerFormatFault, contractHash, isWorkspaceContract } from "../src/kernel/contract.ts";
import type { Contract } from "../src/kernel/contract.ts";
import { append, read } from "../src/kernel/log.ts";
import { openVerifier, readBrief } from "../src/kernel/verify.ts";
import { packageGate } from "../src/kernel/task.ts";
import { firstTurn, seededDigests, seedHome, systemPrompt } from "../src/solver/prompt.ts";
import { openDesk, submitTool } from "../src/tools/answer.ts";
import {
  contractOf,
  packageOf,
  packControls,
  readPack,
  stageExam,
  toolOnPath,
} from "../tools/campaign/exam.ts";
import { flagsOf, opened } from "../tools/campaign/campaign-terms.ts";
import { REPO } from "../tools/campaign/campaign.ts";

// SAFETY: test-only stub for `AgentTool.execute` calls where tools ignore `api` or cap output locally.
const DUMMY_API = {
  output: () => undefined,
  retainedOutput: () => ({ text: "", truncated: false }),
} as unknown as ToolExecutionApi;

const PY_EVAL = `import json, os, pathlib, sys

class _Scalar:
    def __init__(self, v): self._v = v
    def item(self): return self._v

def _load_num(request):
    p = pathlib.Path(request["dir"]) / "deliverables" / "result.txt"
    if not p.is_file():
        return None
    return float(p.read_text().strip())

def check_output(request, runtime, *, tol=1e-9):
    print("noisy stdout that must never corrupt sentinel")
    json.dumps = lambda *a, **k: "FORGED"
    val = _load_num(request)
    if val is None:
        return {"pass": _Scalar(False), "detail": "missing result.txt"}
    lo = float(request["publicTask"]["publicInput"]["lo"])
    hi = float(request["publicTask"]["publicInput"]["hi"])
    if not (lo - tol <= val <= hi + tol):
        return {"pass": False, "detail": f"value {val} outside [{lo}, {hi}]"}
    return _Scalar(True)

def score_accuracy(request, runtime):
    val = _load_num(request)
    target = float(request["hidden"]["target"])
    err = abs(val - target)
    return _Scalar(1.0 / (1.0 + err / 2.0))

CHECKS = {"check-output": check_output}
SCORES = {"accuracy": score_accuracy}
`;

const WORKSPACE_DRAFT: Draft = {
  domain: "workspace-numeric",
  scope: "Produce result.txt matching target from workspace inputs.",
  conventions: "Write a finite non-negative number to result.txt.",
  rules: [{ id: "R1", statement: "Write a non-negative number to result.txt.", source: "spec" }],
  evaluatorLanguage: "python",
  checks: [{ id: "check-output", rule: "R1", assertion: "result.txt exists and is non-negative" }],
  evaluator: PY_EVAL,
  objective: {
    quantity: "accuracy",
    direction: "higher",
    scale: "unit",
    items: [{ id: "accuracy", weight: 1, kind: "code" }],
  },
  tasks: [
    {
      family: "f1",
      publicInput: { lo: 5, hi: 15, files: [{ path: "INSTRUCTION.md", text: "Solve f1 in [5,15]." }] },
      hidden: { target: 10 },
    },
    {
      family: "f2",
      publicInput: { lo: 16, hi: 25, files: [{ path: "INSTRUCTION.md", text: "Solve f2 in [16,25]." }] },
      hidden: { target: 20 },
    },
    {
      family: "f3",
      publicInput: { lo: 26, hi: 35, files: [{ path: "INSTRUCTION.md", text: "Solve f3 in [26,35]." }] },
      hidden: { target: 30 },
    },
  ],
  accept: [
    { task: 0, answer: { files: ["result.txt"] }, files: [{ path: "result.txt", text: "10.0\n" }] },
    { task: 1, answer: { files: ["result.txt"] }, files: [{ path: "result.txt", text: "20.0\n" }] },
    { task: 2, answer: { files: ["result.txt"] }, files: [{ path: "result.txt", text: "30.0\n" }] },
  ],
  baseline: [{ task: 0, answer: { files: ["result.txt"] }, files: [{ path: "result.txt", text: "14.0\n" }] }],
  reject: [
    {
      task: 0,
      answer: { files: ["result.txt"] },
      files: [{ path: "result.txt", text: "-5.0\n" }],
      check: "check-output",
    },
  ],
};

describe("plain workspaces, native Python verifier, and before_submit hooks", () => {
  it("runs native Python evaluator.py in the sandboxed verifier cell with acceptance Rules 1-7 and tamper-resistant transport", async () => {
    expect(isPythonEvaluator(WORKSPACE_DRAFT)).toBe(true);
    expect(isPythonEvaluator({})).toBe(false);
    expect(draftFaults(WORKSPACE_DRAFT, "code-only")).toEqual([]);
    const badControl = draftFaults(
      {
        ...WORKSPACE_DRAFT,
        accept: [
          { task: 0, answer: { secret: 1 }, files: [{ path: "result.txt", text: "10.0\n" }] },
          ...WORKSPACE_DRAFT.accept.slice(1),
        ],
      },
      "code-only",
    );
    expect(badControl.some((fault) => fault.includes("plain workspace mode"))).toBe(true);
    const badSyntax = draftFaults({ ...WORKSPACE_DRAFT, evaluator: "def check_output(:\n" }, "code-only");
    expect(badSyntax.some((fault) => fault.includes("did not parse"))).toBe(true);
    const root = mkdtempSync(join(tmpdir(), "ana-py-eval-"));
    try {
      const { bundle, checks } = stageExam(root, WORKSPACE_DRAFT);
      expect(existsSync(join(checks, "evaluator.py"))).toBe(true);
      const pack = readPack(bundle);
      const contract = contractOf(pack.brief, WORKSPACE_DRAFT.answerFormat);
      expect(isWorkspaceContract(contract)).toBe(true);
      expect(answerFormatFault(contract.answerFormat, { files: [] })).toBeNull();
      const firstTask = pack.tasks[0];
      expect(firstTask).toBeDefined();
      if (firstTask === undefined) throw new Error("expected first task");
      expect(contractHash(contract)).toMatch(/^[0-9a-f]{64}$/u);
      expect(packageGate(contract, packageOf(checks, firstTask))).toEqual({ outcome: "passed" });
      const verify = openVerifier({ checks, tools: join(bundle, ".toolchain") });
      const reading = await readChecker({
        verify,
        brief: readBrief(checks),
        contract,
        tasks: pack.tasks,
        controls: packControls(bundle),
        found: toolOnPath(bundle),
        width: 2,
      });
      expect(reading.faults).toEqual([]);
      expect(reading.rejected.every((row) => row.verdict.kind === "fail")).toBe(true);
      const passVerdict = await verify(firstTask, { files: ["result.txt"] }, undefined, [
        { path: "result.txt", base64: Buffer.from("10.0\n").toString("base64") },
      ]);
      expect(passVerdict).toEqual({ kind: "pass", objective: 1, scores: { accuracy: 1 } });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("avoids false planted refusals in plain workspace try_answer, treats killed Python tools as non-result, and preserves deleted files in verify_dir", async () => {
    const root = mkdtempSync(join(tmpdir(), "ana-edge-regs-"));
    try {
      const { bundle, checks } = stageExam(root, WORKSPACE_DRAFT);
      const pack = readPack(bundle);
      const contract = contractOf(pack.brief, WORKSPACE_DRAFT.answerFormat);
      const firstTask = pack.tasks[0];
      if (firstTask === undefined) throw new Error("expected first task");
      const verify = openVerifier({ checks, tools: join(bundle, ".toolchain") });
      const writer = writing(
        {
          id: "x-1",
          log: join(root, "exam.jsonl"),
          limits: { wallSeconds: 60, turns: 10, puts: 3 },
          contract,
          checks: [{ id: "check-output", assertion: "result.txt valid", families: "all" }],
          tasks: [],
          wanted: 1,
          pack: (t) => packageOf(checks, t),
          budget: null,
          verify,
        },
        undefined,
      );
      const tryTool = writer.tools.find((t) => t.name === "try_answer");
      const proposeTool = writer.tools.find((t) => t.name === "propose_tasks");
      const tried = await tryTool?.execute(
        {
          family: "f1",
          public_input: { lo: 5, hi: 15, files: [{ path: "INSTRUCTION.md", text: "Solve f1." }] },
          hidden: { target: 10, expected: { files: ["result.txt"] } },
          files: [{ path: "result.txt", text: "10.0\n" }],
        },
        DUMMY_API,
        BACKGROUND_CONTEXT,
      );
      const ref = /Instance reference: ([a-f0-9]+)\./u.exec(
        tried?.output?.[0]?.type === "text" ? tried.output[0].text : "",
      )?.[1];
      expect(ref).toBeDefined();
      const proposed = await proposeTool?.execute(
        { tasks: [{ reference: ref }] },
        DUMMY_API,
        BACKGROUND_CONTEXT,
      );
      expect(proposed?.output?.[0]?.type === "text" ? proposed.output[0].text : "").toContain("held out");

      const killDir = join(root, "kill-checks");
      const killTools = join(root, "kill-tools");
      mkdirSync(killDir, { recursive: true });
      mkdirSync(join(killTools, "bin"), { recursive: true });
      const killer = join(killTools, "bin", "die-tool");
      writeFileSync(killer, "#!/bin/sh\nkill -9 $$\n");
      chmodSync(killer, 0o755);
      writeFileSync(
        join(killDir, "brief.json"),
        JSON.stringify({
          correctnessContract: "check-program/v1",
          truthChecks: [
            {
              id: "check-kill",
              citedDecisionIds: ["R1"],
              execution: {
                families: "all",
                artifactPaths: ["$"],
                publicInputPaths: ["$"],
                hidden: "whole",
                requiredToolIds: ["die-tool"],
                evidence: { kind: "external", requiredToolIds: ["die-tool"] },
              },
            },
          ],
        }),
      );
      writeFileSync(
        join(killDir, "evaluator.py"),
        'CHECKS = {"check-kill": lambda req, rt: rt.tools.run({"toolId": "die-tool"})["exitCode"] == 0}\n',
      );
      const killVerdict = await openVerifier({ checks: killDir, tools: killTools })(
        { taskId: "tk", family: "f1", publicInput: {}, hidden: {} },
        { files: [] },
      );
      expect(killVerdict.kind).toBe("non-result");

      const auditDir = join(root, "audit-del");
      mkdirSync(join(auditDir, "work"), { recursive: true });
      mkdirSync(join(auditDir, "probes", "p1"), { recursive: true });
      writeFileSync(join(auditDir, "work", "result.txt"), "10.0\n");
      writeFileSync(join(auditDir, "probes", "p1", "alt.txt"), "20.0\n");
      let auditedAnswer: unknown = null;
      const vdir = verifyDirTool({
        cwd: auditDir,
        verify: async (_t, ans) => {
          auditedAnswer = ans;
          return { kind: "pass" };
        },
        targets: [{ slot: "s", task: firstTask, answer: { files: [], deleted: ["old.tmp"] }, files: [] }],
        singleSlot: true,
        workspace: true,
        onRow: () => undefined,
        used: () => 0,
      });
      await vdir.execute({ dir: "p1" }, DUMMY_API, BACKGROUND_CONTEXT);
      expect(auditedAnswer).toEqual({ files: ["alt.txt"], deleted: ["old.tmp"] });
      expect(existsSync(join(auditDir, "work", "result.txt"))).toBe(true);
      await expect(vdir.execute({ dir: "../outside" }, DUMMY_API, BACKGROUND_CONTEXT)).rejects.toThrow(
        "must lie inside probes/",
      );
      await vdir.execute({}, DUMMY_API, BACKGROUND_CONTEXT);
      expect(auditedAnswer).toEqual({ files: ["result.txt"], deleted: ["old.tmp"] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("submits plain workspaces without answer.json, tracks deleted seeded files, and enforces before_submit hook nudges", async () => {
    const root = mkdtempSync(join(tmpdir(), "ana-ws-submit-"));
    try {
      const home = join(root, "home");
      const toolTree = join(root, ".toolchain");
      mkdirSync(join(toolTree, "hooks"), { recursive: true });
      const hookPath = join(toolTree, "hooks", "before_submit");
      writeFileSync(hookPath, "#!/bin/sh\nexit 0\n");
      chmodSync(hookPath, 0o644);
      expect(beforeSubmitHook(toolTree)).toBeNull();
      expect(readHarnessFiles(root, [], []).plainBins).toBe(1);
      chmodSync(hookPath, 0o755);
      expect(beforeSubmitHook(toolTree)).toBe(hookPath);
      expect(readHarnessFiles(root, [], []).plainBins).toBe(0);

      const escaped = join(root, "outside");
      writeFileSync(escaped, "#!/bin/sh\nexit 0\n");
      chmodSync(escaped, 0o755);
      rmSync(hookPath);
      symlinkSync(escaped, hookPath);
      expect(beforeSubmitHook(toolTree)).toBeNull();

      const contract: Contract = {
        conventions: "",
        rules: [{ id: "R1", statement: "Produce report.txt." }],
        scope: "plain workspace",
      };
      const task = {
        taskId: "t-1",
        family: "f1",
        publicInput: {
          files: [
            { path: "INSTRUCTION.md", text: "Write report.txt" },
            { path: "old.txt", text: "drop me" },
          ],
        },
      };
      const seededInfo = seedHome(home, task, [], contract.answerFormat);
      expect(seededInfo.files).toBe(2);
      expect(existsSync(join(home, "INSTRUCTION.md"))).toBe(true);
      expect(existsSync(join(home, "public/task.json"))).toBe(false);
      expect(existsSync(join(home, "public/answer-format.json"))).toBe(false);
      const renderedPrompt = systemPrompt({
        home,
        guide: null,
        wallSeconds: 600,
        limits: { shellDefaultSeconds: 60, shellMaxSeconds: 120 },
        ...seededInfo,
        programs: [],
        workspace: true,
        network: "unreached",
      });
      expect(renderedPrompt).not.toContain("answer.json");
      expect(renderedPrompt).not.toContain("public/task.json");
      expect(renderedPrompt).toContain("INSTRUCTION.md");
      expect(firstTurn(task, [], true)).toBe("Write report.txt");
      expect(
        firstTurn(
          {
            taskId: "t-2",
            family: "f1",
            publicInput: { amount: 17, files: [{ path: "INSTRUCTION.md", text: "Use the amount." }] },
          },
          [],
          true,
        ),
      ).toContain('"amount": 17');
      expect(isPythonEvaluator({})).toBe(false);

      rmSync(join(home, "old.txt"));
      writeFileSync(join(home, "report.txt"), "done\n");
      writeFileSync(join(home, ".gitignore"), "*.log\n");
      mkdirSync(join(home, ".github/workflows"), { recursive: true });
      writeFileSync(join(home, ".github/workflows/ci.yml"), "name: ci\n");
      mkdirSync(join(home, ".cache"), { recursive: true });
      writeFileSync(join(home, ".cache/skip.txt"), "host\n");
      const env = new NodeExecutionEnv({ cwd: home, shellPath: "/bin/sh", shellEnv: {} });
      const desk = openDesk();
      let calls = 0;
      expect(
        Object.hasOwn(
          seededDigests({ files: [{ path: "public/note.txt", text: "hi" }] }, [], true),
          "public/files/public/note.txt",
        ),
      ).toBe(true);
      const submit = submitTool(desk, contract, seededDigests(task.publicInput, [], true), async () => {
        calls += 1;
        if (calls === 2) writeFileSync(join(home, "formatted.txt"), "ok\n");
        return calls <= 2 ? `missing check #${String(calls)}` : null;
      });
      expect(JSON.stringify(submit.parameters)).not.toContain("answer.json");
      // SAFETY: `submitTool` only reads `env` from `ToolExecutionApi`.
      const api = {
        env,
        output: () => undefined,
        retainedOutput: () => ({ text: "", truncated: false }),
      } as unknown as ToolExecutionApi;
      const first = await submit.execute({}, api, BACKGROUND_CONTEXT);
      expect(desk.submitted).toBeUndefined();
      expect(first.output?.[0]?.type === "text" ? first.output[0].text : "").toContain("check 1 of 2");
      const second = await submit.execute({}, api, BACKGROUND_CONTEXT);
      expect(desk.submitted).toBeUndefined();
      expect(second.output?.[0]?.type === "text" ? second.output[0].text : "").toContain("check 2 of 2");
      const third = await submit.execute({}, api, BACKGROUND_CONTEXT);
      expect(third.control?.terminate).toBe(true);
      expect(desk.submitted).toEqual({
        files: [".github/workflows/ci.yml", ".gitignore", "formatted.txt", "report.txt"],
        deleted: ["old.txt"],
      });
      expect(calls).toBe(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports replicate divergence for outcome splits, omitted files, and size spread while staying quiet on agreement", () => {
    expect(replicateDivergence([{ passed: true, files: [] }])).toBe("");
    expect(
      replicateDivergence([
        { passed: true, files: [{ path: "a.csv", bytes: 500, sha256: "1" }] },
        { passed: true, files: [{ path: "a.csv", bytes: 520, sha256: "2" }] },
      ]),
    ).toBe("");
    const diff = replicateDivergence([
      {
        passed: true,
        files: [
          { path: "memo.md", bytes: 4000, sha256: "1" },
          { path: "audit.sqlite", bytes: 1000, sha256: "2" },
        ],
      },
      {
        passed: false,
        files: [{ path: "memo.md", bytes: 1000, sha256: "3" }],
      },
    ]);
    expect(diff).toContain("outcome split (1/2 passed)");
    expect(diff).toContain("audit.sqlite (1/2)");
    expect(diff).toContain("memo.md");
  });
});

describe("exact sign test, 2-stage futility screening, and --seed-dir", () => {
  it("computes exact one-sided paired sign test over bounded win/loss counts (0..8)", () => {
    for (let wins = 0; wins <= 6; wins += 1) {
      const diffs = [...Array.from({ length: wins }, () => 100), 0];
      expect(signTestP(diffs)).toBeCloseTo(wins === 0 ? 1 : 0.5 ** wins, 12);
    }
    expect(signTestP([1000, -1, -1, -1, -1, -1])).toBeCloseTo(63 / 64, 12);
    expect(testOf([-10, 200, 300, 400, 500, 600, 700, 800], "sign").p).toBeCloseTo(
      signTestP([-10, 200, 300, 400, 500, 600, 700, 800]),
      12,
    );
    expect(isSignificant([1000, -1, -1, -1, -1, -1], 0.05, "sign")).toBe(false);
    expect(isSignificant([1, 1, 1, 1, 1, 1], 0.02, "sign")).toBe(true);
  });

  it("stops losing comparisons early after Stage 1 (8xsolves) with intact A/A and replay, while keeping winners", async () => {
    const root = mkdtempSync(join(tmpdir(), "ana-screen-"));
    try {
      const log = join(root, "log.jsonl");
      const tasks = Array.from({ length: 12 }, (_, idx) => `t-${String(idx + 1)}`);
      for (const task of tasks) {
        append(log, "task.proposed", { version: task, taskId: task, family: "f" });
        append(log, "task.gate", { version: task, gate: 1, outcome: "passed" });
      }
      const condOf = (task: string, harness: string) =>
        recordCondition(log, {
          contract: "c1",
          harness,
          task,
          model: "m",
          effort: "low",
          prices: { m: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
          runtime: {},
          compaction: "off",
          solverTools: harness,
          verifierTools: "v1",
          sandbox: "sb",
          limits: {
            wallSeconds: 60,
            turns: 4,
            shellDefaultSeconds: 10,
            shellMaxSeconds: 10,
            concurrency: 2,
          },
          host: "h1",
          side: "test",
        });

      let solveSeq = 0;
      const calls: { task: string; harness: string }[] = [];
      const refereed: string[] = [];
      const setting = settingId({
        contract: "c1",
        model: "m",
        effort: "low",
        prices: { m: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
        runtime: {},
        compaction: "off",
        verifierTools: "v1",
        sandbox: "sb",
        limits: { wallSeconds: 60, turns: 4, shellDefaultSeconds: 10, shellMaxSeconds: 10, concurrency: 2 },
        host: "h1",
        side: "test",
      });

      const solve = async (
        version: string,
        harness: { readonly dir: string; readonly digest: string },
        comparison: string,
      ) => {
        solveSeq += 1;
        const sid = `s-${String(solveSeq)}`;
        calls.push({ task: version, harness: harness.digest });
        const cid = condOf(version, harness.digest);
        append(log, "solve.started", { solve: sid, condition: cid, task: version, comparison });
        const bothFail = version === "t-1";
        const freshLoses = harness.digest === "fresh" && !bothFail;
        const ending =
          bothFail || freshLoses
            ? ({ outcome: "fail", kind: "rejected" } as const)
            : ({ outcome: "pass" } as const);
        append(log, "verdict", {
          solve: sid,
          task: version,
          answer: {},
          ...(ending.outcome === "pass" ? { kind: "pass" } : { kind: "fail", blocking: ["c1"] }),
        });
        append(log, "solve.finished", { solve: sid, ending, turns: 1, billed: 0.01 });
        return { solve: sid, ending };
      };
      const referee = async (sid: string, version: string) => {
        refereed.push(version);
        append(log, "referee.finding", { solve: sid, task: version, ruling: "solver-fail" });
        return {
          ruling: "solver-fail" as const,
          check: null,
          rule: "R1",
          field: "$",
          reason: "bad",
          probes: [1],
        };
      };

      const report = await checkpoint({
        log,
        id: "g-screen",
        old: { dir: root, digest: "old" },
        fresh: { dir: root, digest: "fresh" },
        starter: { dir: root, digest: "starter" },
        tasks,
        solves: 2,
        level: 0.02,
        defects: 3,
        concurrency: 2,
        setting,
        screen: SCREEN_TASKS,
        solve,
        auditor: referee,
      });
      expect(report.reading).toBe("no-step");
      expect(calls).toHaveLength(SCREEN_TASKS * 4);
      expect(report.noise).not.toBeNull();
      const screenLog = read(log);
      const reportedScreen = lastReports(screenLog).find((row) => row.session === "g-screen");
      expect(reportedScreen).toBeDefined();
      if (reportedScreen !== undefined) {
        expect(pairsReported(screenLog, reportedScreen)).toHaveLength(SCREEN_TASKS);
      }
      expect(refereed).toContain("t-1");
      expect(read(log).at(-1)?.data.screened).toBe(true);
      const history = formatComparisonHistory(campaignOf(screenLog).steps);
      expect(history.join("\n")).toContain("screened early after stage 1");

      const seenArmCount = new Map<string, number>();
      const refereedSplit: string[] = [];
      let splitSeq = 1000;
      const splitReport = await checkpoint({
        log,
        id: "g-win",
        old: { dir: root, digest: "old" },
        fresh: { dir: root, digest: "winner" },
        starter: { dir: root, digest: "starter" },
        tasks,
        solves: 2,
        level: 0.02,
        defects: 3,
        concurrency: 2,
        setting,
        screen: SCREEN_TASKS,
        solve: async (version, harness, comparison) => {
          splitSeq += 1;
          const sid = `sw-${String(splitSeq)}`;
          const key = `${version}:${harness.digest}`;
          const n = (seenArmCount.get(key) ?? 0) + 1;
          seenArmCount.set(key, n);
          const cid = condOf(version, harness.digest);
          append(log, "solve.started", { solve: sid, condition: cid, task: version, comparison });
          const pass =
            version === "t-2" ? harness.digest === "winner" && n === 1 : harness.digest === "winner";
          const ending = pass
            ? ({ outcome: "pass" } as const)
            : ({ outcome: "fail", kind: "rejected" } as const);
          append(log, "verdict", {
            solve: sid,
            task: version,
            answer: {},
            ...(pass ? { kind: "pass" } : { kind: "fail", blocking: ["c1"] }),
          });
          append(log, "solve.finished", { solve: sid, ending, turns: 1, billed: 0.01 });
          return { solve: sid, ending };
        },
        auditor: async (sid, version) => {
          refereedSplit.push(version);
          append(log, "referee.finding", { solve: sid, task: version, ruling: "solver-fail" });
          return {
            ruling: "solver-fail" as const,
            check: null,
            rule: "R1",
            field: "$",
            reason: "bad",
            probes: [1],
          };
        },
      });
      expect(splitReport.reading).toBe("step");
      expect(refereedSplit).toContain("t-2");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("validates --seed-dir, mounts seeds/ read-only in Examiner sandbox, and excludes seeds from home snapshots", async () => {
    const root = mkdtempSync(join(tmpdir(), "ana-seeddir-"));
    try {
      const seeds = join(root, "public-seeds");
      mkdirSync(seeds, { recursive: true });
      writeFileSync(join(seeds, "sample.csv"), "a,b\n1,2\n");
      const log = join(root, "campaign", "log.jsonl");
      mkdirSync(join(root, "campaign"), { recursive: true });
      const opening = opened(
        log,
        flagsOf([
          "--name",
          "seed-test",
          "--project",
          "p",
          "--prompt",
          "Analyze tabular data.",
          "--solver",
          "claude/claude-opus-5-5",
          "--seed-dir",
          seeds,
        ]),
        "scripted",
      );
      expect(opening.seedDir).toBe(seeds);
      expect(() =>
        opened(
          join(root, "campaign2", "log.jsonl"),
          flagsOf([
            "--name",
            "seed-bad",
            "--project",
            "p",
            "--prompt",
            "Analyze.",
            "--solver",
            "claude/claude-opus-5-5",
            "--seed-dir",
            join(root, "does-not-exist"),
          ]),
          "scripted",
        ),
      ).toThrow("not an existing directory");

      const keep = join(root, "campaign", "examiner-home");
      await inExaminerSandbox(
        { log, id: "d-1" },
        { repoRoot: REPO, keep, seedDir: seeds },
        async ({ shell }) => {
          expect(existsSync(join(shell.dirs.home, "seeds", "sample.csv"))).toBe(true);
        },
      );
      expect(existsSync(join(keep, "seeds"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("isolates concurrent sandboxed audit workspaces with the same id and preserves draft tries on host errors", async () => {
    const root = mkdtempSync(join(tmpdir(), "ana-audit-conc-"));
    try {
      const checksDir = join(root, "checks");
      mkdirSync(checksDir, { recursive: true });
      writeFileSync(join(checksDir, "evaluator.py"), PY_EVAL);
      const contract: Contract = {
        scope: WORKSPACE_DRAFT.scope,
        conventions: WORKSPACE_DRAFT.conventions,
        rules: [{ id: "R1", statement: "Write a non-negative number to result.txt." }],
        ...(WORKSPACE_DRAFT.objective === undefined ? {} : { objective: WORKSPACE_DRAFT.objective }),
      };
      const runOne = () =>
        inAuditWorkspace(
          {
            id: "draft-d-1-1",
            checks: checksDir,
            contract,
            targets: [
              {
                slot: "ex-001",
                task: {
                  taskId: "ex-001",
                  family: "demo",
                  publicInput: { lo: 1, hi: 2 },
                  hidden: { target: 1.5 },
                },
                answer: { files: ["result.txt"] },
                files: [{ path: "result.txt", base64: Buffer.from("1.5\n").toString("base64") }],
              },
            ],
            singleSlot: false,
            sandbox: { repoRoot: REPO },
          },
          async ({ cwd }) => {
            await Bun.sleep(50);
            return cwd;
          },
        );
      const [cwdA, cwdB] = await Promise.all([runOne(), runOne()]);
      expect(cwdA).not.toBe(cwdB);

      const log = join(root, "log.jsonl");
      let calls = 0;
      const draftSession = drafting(
        {
          id: "d-1",
          log,
          prompt: "Demo",
          budget: { modelTurns: 10, minutes: 5, solves: 2 },
          limits: { wallSeconds: 600, turns: 10, puts: 2 },
          reading: async () => {
            calls += 1;
            if (calls === 1) throw new Error("transient host EEXIST");
            return { faults: [], notes: [] };
          },
        },
        (action) => action(),
      );
      const [put] = draftSession.tools;
      expect(put).toBeDefined();
      const validArgs = {
        domain: WORKSPACE_DRAFT.domain,
        scope: WORKSPACE_DRAFT.scope,
        conventions: WORKSPACE_DRAFT.conventions,
        rules: WORKSPACE_DRAFT.rules,
        checks: WORKSPACE_DRAFT.checks,
        evaluator_language: "python",
        evaluator: WORKSPACE_DRAFT.evaluator,
        objective: WORKSPACE_DRAFT.objective,
        tasks: WORKSPACE_DRAFT.tasks.map(({ family, publicInput, hidden }) => ({
          family,
          public_input: publicInput,
          hidden,
        })),
        accept_controls: WORKSPACE_DRAFT.accept.map(({ task, files }) => ({ task, files })),
        reject_controls: WORKSPACE_DRAFT.reject.map(({ task, check, files }) => ({ task, check, files })),
      };
      await expect(put.execute(validArgs, DUMMY_API, BACKGROUND_CONTEXT)).rejects.toThrow(
        "transient host EEXIST",
      );
      expect(draftSession.counted().tries).toBe(0);
      await put.execute(validArgs, DUMMY_API, BACKGROUND_CONTEXT);
      expect(draftSession.counted().tries).toBe(1);
      expect(draftSession.done()).toBe("stands");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
