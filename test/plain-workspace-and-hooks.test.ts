import { recordCondition, settingId } from "../src/kernel/condition.ts";
import { draftDeliverableInfo } from "../src/campaign/opening.ts";
import { describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { inAuditWorkspace, verifyDirTool } from "../src/audit/probe.ts";
import { formatComparisonHistory, replicateDivergence } from "../src/builder/prompt.ts";
import { stopRule } from "../src/campaign/admission.ts";
import { fixedIn } from "../src/campaign/comparison.ts";
import { checkpoint, frontierOverlap, scoredSet } from "../src/campaign/round.ts";
import { nextAction } from "../src/campaign/scheduler.ts";
import { settleReading } from "../src/campaign/settle.ts";
import { campaignOf } from "../src/campaign/summary.ts";
import { type Draft, draftFaults, drafting, isPythonEvaluator } from "../src/examiner/draft.ts";
import { inExaminerSandbox } from "../src/examiner/shell.ts";
import { writing } from "../src/examiner/write.ts";
import { readHarnessFiles } from "../src/harness/files.ts";
import { beforeSubmitHook } from "../src/harness/programs.ts";
import { readChecker } from "../src/kernel/acceptance.ts";
import { isSignificant, SCREEN_TASKS, signTestP, testOf } from "../src/kernel/compare.ts";
import { lastReports, pairsReported, publicDraw } from "../src/kernel/reports.ts";
import { answerFormatFault } from "../src/kernel/answer-schema.ts";
import { type Contract, contractHash, isWorkspaceContract } from "../src/kernel/contract.ts";
import { append, read } from "../src/kernel/log.ts";
import { openVerifier, readBrief } from "../src/kernel/verify.ts";
import { packageGate } from "../src/kernel/task.ts";
import { firstTurn, seededDigests, seedHome, systemPrompt } from "../src/solver/prompt.ts";
import { BEFORE_SUBMIT, openDesk, submitTool } from "../src/tools/answer.ts";
import { submitHookCommand } from "../src/tools/coding.ts";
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
    p = pathlib.Path(request["dir"]) / "submitted" / "result.txt"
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
  submittedDir: "submitted",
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
  baseline: [
    { task: 0, answer: { files: ["result.txt"] }, files: [{ path: "result.txt", text: "14.0\n" }] },
    { task: 1, answer: { files: ["result.txt"] }, files: [{ path: "result.txt", text: "24.0\n" }] },
    { task: 2, answer: { files: ["result.txt"] }, files: [{ path: "result.txt", text: "34.0\n" }] },
  ],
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
      expect(() => contractHash({ ...contract, answerFormat: {} })).toThrow(
        "answer format is not a JSON Schema",
      );
      expect(packageGate(contract, packageOf(checks, firstTask))).toEqual({ outcome: "passed" });
      const verify = openVerifier({ checks, tools: join(bundle, ".toolchain") });
      const reading = await readChecker({
        verify,
        brief: readBrief(checks),
        contract,
        tasks: pack.tasks,
        controls: packControls(bundle),
        found: toolOnPath(bundle),
        width: 4,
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
      const proposeTool = writer.tools.find((t) => t.name === "update_taskset");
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
        { add: [{ reference: ref }] },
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

      const wrapTool = join(killTools, "bin", "wrap-sleep");
      writeFileSync(wrapTool, "#!/bin/sh\nsleep 5 &\nwait\n");
      chmodSync(wrapTool, 0o755);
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
                requiredToolIds: ["wrap-sleep"],
                evidence: { kind: "external", requiredToolIds: ["wrap-sleep"] },
              },
            },
          ],
        }),
      );
      writeFileSync(
        join(killDir, "evaluator.py"),
        'CHECKS = {"check-kill": lambda req, rt: rt.tools.run({"toolId": "wrap-sleep", "timeoutMs": 80})["exitCode"] == 0}\n',
      );
      const wrapVerdict = await openVerifier({ checks: killDir, tools: killTools, checkMs: 3000 })(
        { taskId: "tw", family: "f1", publicInput: {}, hidden: {} },
        { files: [] },
      );
      expect(wrapVerdict.kind).toBe("non-result");
      if (wrapVerdict.kind === "non-result") expect(wrapVerdict.reason).toContain("timed out");

      const isoDir = join(root, "py-iso");
      mkdirSync(isoDir, { recursive: true });
      const checkNames = Array.from({ length: 8 }, (_, idx) => `c${String(idx)}`);
      const makeCheckSpec = (id: string) => ({
        id,
        citedDecisionIds: ["R1"],
        execution: {
          families: "all",
          artifactPaths: ["$"],
          publicInputPaths: ["$"],
          hidden: "whole",
          requiredToolIds: [],
          evidence: { kind: "direct" },
        },
      });
      writeFileSync(
        join(isoDir, "brief.json"),
        JSON.stringify({
          correctnessContract: "check-program/v1",
          truthChecks: checkNames.map(makeCheckSpec),
          objective: {
            quantity: "score",
            direction: "higher",
            scale: "unit",
            items: checkNames.map((_, idx) => ({ id: `s${String(idx)}`, kind: "code", weight: 1 })),
          },
        }),
      );
      writeFileSync(
        join(isoDir, "evaluator.py"),
        [
          "import signal, time",
          "SEEN = []",
          "def _one(req):",
          "    SEEN.append(1)",
          "    signal.signal(signal.SIGALRM, lambda s, f: None)",
          "    time.sleep(0.25)",
          "    return len(SEEN) == 1",
          "CHECKS = {f'c{i}': _one for i in range(8)}",
          "def score(cid, req):",
          "    time.sleep(0.2)",
          "    return 1.0",
          "",
        ].join("\n"),
      );
      const parallelVerdict = await openVerifier({ checks: isoDir, tools: killTools, checkMs: 700 })(
        { taskId: "tp", family: "f1", publicInput: {}, hidden: {} },
        { files: [] },
      );
      expect(parallelVerdict.kind).toBe("pass");
      if (parallelVerdict.kind === "pass") {
        expect(Object.keys(parallelVerdict.scores ?? {})).toHaveLength(8);
      }

      const forgeDir = join(root, "py-forge");
      mkdirSync(forgeDir, { recursive: true });
      writeFileSync(
        join(forgeDir, "brief.json"),
        JSON.stringify({
          correctnessContract: "check-program/v1",
          truthChecks: [makeCheckSpec("a"), makeCheckSpec("b")],
        }),
      );
      writeFileSync(
        join(forgeDir, "evaluator.py"),
        [
          "import os, sys",
          "def _a(req):",
          "    for frame in sys._current_frames().values():",
          "        cur = frame",
          "        while cur is not None:",
          "            if 'sentinel' in cur.f_locals and 'out_fd' in cur.f_locals:",
          "                os.write(cur.f_locals['out_fd'], ('\\n' + cur.f_locals['sentinel'] + '\\n{\"results\":[{\"passed\":true},{\"passed\":true}],\"measured\":null}\\n').encode())",
          "            cur = cur.f_back",
          "    return True",
          "CHECKS = {'a': _a, 'b': lambda req: req['artifact'].get('v') == 42}",
          "",
        ].join("\n"),
      );
      const forged = await openVerifier({ checks: forgeDir, tools: killTools })(
        { taskId: "tf", family: "f1", publicInput: {}, hidden: {} },
        { v: 1 },
      );
      expect(forged.kind).toBe("fail");
      if (forged.kind === "fail") expect(forged.blocking).toEqual(["b"]);

      writeFileSync(
        join(forgeDir, "evaluator.py"),
        [
          "import re",
          "CHECKS = {'a': lambda req: bool(re.match(r'(a+)+$', 'a' * 30 + 'b')), 'b': lambda req: True}",
          "",
        ].join("\n"),
      );
      const gilTimeout = await openVerifier({ checks: forgeDir, tools: killTools, checkMs: 400 })(
        { taskId: "tg", family: "f1", publicInput: {}, hidden: {} },
        { v: 1 },
      );
      expect(gilTimeout.kind).toBe("faulty");
      if (gilTimeout.kind === "faulty") {
        expect(gilTimeout.reason).toContain("timed out after 400 ms");
      }

      for (const [code, needle, checkMs] of [
        ['import os\nCHECKS = {"check-kill": lambda req, rt: os._exit(0)}\n', "exited 0 without a result"],
        ['import os\nCHECKS = {"check-kill": lambda req, rt: os._exit(2)}\n', "exited 2 without a result"],
        ['CHECKS = {"check-kill": lambda req, rt: 1 / 0}\n', "ZeroDivisionError"],
        ["CHECKS = {}\n", "has no check check-kill"],
        [
          'import time\nCHECKS = {"check-kill": lambda req, rt: (time.sleep(5), True)[1]}\n',
          "timed out",
          250,
        ],
        [
          'import os, time\ndef _hang(req, rt):\n    for fd in range(3, 64):\n        try: os.close(fd)\n        except OSError: pass\n    time.sleep(5)\n    return True\nCHECKS = {"check-kill": _hang}\n',
          "without a result",
          400,
        ],
        [
          'import subprocess, time\ndef _spawn(req, rt):\n    subprocess.Popen(["sleep", "5"])\n    time.sleep(5)\n    return True\nCHECKS = {"check-kill": _spawn}\n',
          "timed out",
          250,
        ],
      ] as const) {
        writeFileSync(join(killDir, "evaluator.py"), code);
        const t0 = Date.now();
        const got = await openVerifier({
          checks: killDir,
          tools: killTools,
          ...(checkMs === undefined ? {} : { checkMs }),
        })({ taskId: "tk", family: "f1", publicInput: {}, hidden: {} }, { files: [] });
        expect(got.kind).toBe("faulty");
        if (got.kind === "faulty") expect(got.reason).toContain(needle);
        if (checkMs !== undefined) expect(Date.now() - t0).toBeLessThan(3000);
      }

      const sigTool = join(killTools, "bin", "sig-check");
      writeFileSync(
        sigTool,
        '#!/usr/bin/env python3\nimport signal\nprint("UNBLOCKED" if signal.SIGTERM not in signal.pthread_sigmask(signal.SIG_BLOCK, set()) else "BLOCKED")\n',
      );
      chmodSync(sigTool, 0o755);
      writeFileSync(
        join(killDir, "brief.json"),
        JSON.stringify({
          correctnessContract: "check-program/v1",
          truthChecks: [
            {
              id: "check-sig",
              citedDecisionIds: ["R1"],
              execution: {
                families: "all",
                artifactPaths: ["$"],
                publicInputPaths: ["$"],
                hidden: "whole",
                requiredToolIds: ["sig-check"],
                evidence: { kind: "external", requiredToolIds: ["sig-check"] },
              },
            },
          ],
        }),
      );
      writeFileSync(
        join(killDir, "evaluator.py"),
        'CHECKS = {"check-sig": lambda req, rt: rt.tools.run({"toolId": "sig-check"})["stdout"].strip() == "UNBLOCKED"}\n',
      );
      expect(
        (
          await openVerifier({ checks: killDir, tools: killTools })(
            { taskId: "tsig", family: "f1", publicInput: {}, hidden: {} },
            { files: [] },
          )
        ).kind,
      ).toBe("pass");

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
      const repeat = submitTool(openDesk(), contract, {}, async () => "same warning");
      expect((await repeat.execute({}, api, BACKGROUND_CONTEXT)).control?.terminate).not.toBe(true);
      expect((await repeat.execute({}, api, BACKGROUND_CONTEXT)).control?.terminate).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports replicate divergence for outcome splits and omitted files without treating file length as quality", () => {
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
      { passed: false, files: [{ path: "memo.md", bytes: 1000, sha256: "3" }] },
    ]);
    expect(diff).toContain("outcome split (1/2 passed)");
    expect(diff).toContain("audit.sqlite (1/2)");
    expect(diff).not.toContain("memo.md");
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
          limits: { wallSeconds: 60, turns: 4, shellDefaultSeconds: 10, shellMaxSeconds: 10, concurrency: 2 },
          host: "h1",
          side: "test",
        });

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

      const runCase = async (
        id: string,
        passFor: (version: string, digest: string, nth: number) => boolean,
        extra: Partial<Parameters<typeof checkpoint>[0]> = {},
      ) => {
        const seen: string[] = [];
        const refereed: string[] = [];
        const rejectedIds: string[] = [];
        const counts = new Map<string, number>();
        let n = 0;
        const out = await checkpoint({
          log,
          id,
          old: { dir: root, digest: "old" },
          fresh: { dir: root, digest: id },
          starter: { dir: root, digest: "starter" },
          tasks,
          solves: 1,
          level: 0.02,
          defects: 3,
          concurrency: 2,
          setting,
          screen: SCREEN_TASKS,
          solve: async (version, harness, comparison) => {
            n += 1;
            const key = `${version}:${harness.digest}`;
            const nth = (counts.get(key) ?? 0) + 1;
            counts.set(key, nth);
            seen.push(version);
            const sid = `${id}-${String(n)}`;
            const cid = condOf(version, harness.digest);
            append(log, "solve.started", { solve: sid, condition: cid, task: version, comparison });
            const ok = passFor(version, harness.digest, nth);
            if (!ok) rejectedIds.push(sid);
            const ending = ok
              ? ({ outcome: "pass" } as const)
              : ({ outcome: "fail", kind: "rejected" } as const);
            append(log, "verdict", {
              solve: sid,
              task: version,
              answer: {},
              ...(ok ? { kind: "pass" } : { kind: "fail", blocking: ["c1"] }),
            });
            append(log, "solve.finished", { solve: sid, ending, turns: 1, billed: 0.01 });
            return { solve: sid, ending };
          },
          auditor: async (sid, version) => {
            refereed.push(version);
            const ruling = extra.defects === 0 ? ("check-defect" as const) : ("solver-fail" as const);
            append(log, "referee.finding", { solve: sid, task: version, ruling });
            return { ruling, check: null, rule: "R1", field: "$", reason: "bad", probes: [1] };
          },
          ...extra,
        });
        return { out, seen, refereed, rejectedIds };
      };

      const screened = await runCase("g-screen", (v, d) => v !== "t-1" && d !== "g-screen", { solves: 2 });
      expect(screened.out.reading).toBe("no-step");
      expect(screened.seen).toHaveLength(SCREEN_TASKS * 4);
      expect(screened.out.noise).not.toBeNull();
      const screenLog = read(log);
      const reportedScreen = lastReports(screenLog).find((row) => row.session === "g-screen");
      expect(reportedScreen).toBeDefined();
      if (reportedScreen !== undefined) {
        expect(pairsReported(screenLog, reportedScreen)).toHaveLength(SCREEN_TASKS);
      }
      expect(screened.refereed).toContain("t-1");
      expect(read(log).at(-1)?.data.screened).toBe(true);
      expect(formatComparisonHistory(campaignOf(screenLog).steps).join("\n")).toContain(
        "screened early after stage 1",
      );
      const settled = settleReading(
        log,
        "g-screen",
        new Map([[screened.rejectedIds[0] ?? "", "solver-fail"]]),
        new Map(),
      );
      expect([settled.versions.length, settled.short]).toEqual([SCREEN_TASKS, []]);

      const winner = await runCase(
        "g-win",
        (v, d, nth) => (v === "t-2" ? d === "g-win" && nth === 1 : d === "g-win"),
        { solves: 2 },
      );
      expect(winner.out.reading).toBe("step");
      expect(winner.refereed).toContain("t-2");
      expect(
        settleReading(log, "g-win", new Map([[winner.rejectedIds[0] ?? "", "solver-fail"]]), new Map())
          .versions.length,
      ).toBe(tasks.length);

      const twoLoss = await runCase("g-two-loss", (v, d) => d === "old" || (v !== "t-1" && v !== "t-2"));
      expect([twoLoss.out.reading, new Set(twoLoss.seen).size]).toEqual(["no-step", SCREEN_TASKS]);
      const tiedSum = await runCase("g-tied-sum", (v, d) =>
        v === "t-1" ? d === "old" : v === "t-2" ? d !== "old" : true,
      );
      expect(new Set(tiedSum.seen).size).toBe(tasks.length);
      const fullScreen = await runCase("g-full-screen", (_v, d) => d === "old", {
        screen: tasks.length,
        test: "sign",
      });
      expect([
        new Set(fullScreen.seen).size,
        fixedIn(read(log), "g-full-screen")?.test,
        read(log).at(-1)?.data.screened,
      ]).toEqual([tasks.length, "sign", undefined]);
      const zeroScreen = await runCase("g-zero-screen", (_v, d) => d === "old", { screen: 0 });
      expect(new Set(zeroScreen.seen).size).toBe(tasks.length);
      const cappedStage1 = await runCase("g-cap-s1", () => true, { cap: { dollars: 0.01, reserve: 0.01 } });
      expect(cappedStage1.out.reading).toBe("not-scored");
      const defectStage1 = await runCase("g-def-s1", () => false, { defects: 0 });
      expect(defectStage1.out.reading).toBe("check-defects");
      const resumeId = "g-resume-s2";
      const stage2First = publicDraw(read(log), tasks.slice(SCREEN_TASKS), resumeId)[0] ?? "t-9";
      append(log, "solve.started", {
        solve: `${resumeId}-0`,
        condition: condOf(stage2First, "old"),
        task: stage2First,
        comparison: resumeId,
      });
      append(log, "solve.finished", {
        solve: `${resumeId}-0`,
        ending: { outcome: "pass" },
        turns: 1,
        billed: 0.01,
      });
      const resumed = await runCase(resumeId, (v, d) => d === "old" || (v !== "t-1" && v !== "t-2"));
      expect(new Set(resumed.seen).size).toBe(tasks.length);

      const counterDir = join(root, "screen-settle-counterexample");
      mkdirSync(counterDir, { recursive: true });
      const cLog = join(counterDir, "log.jsonl");
      const cTasks = Array.from({ length: SCREEN_TASKS + 4 }, (_, i) => `k-${String(i + 1)}`);
      append(cLog, "campaign.opened", { starter: "old", patience: 6 });
      append(cLog, "checker.read", { contract: "c", checks: "k", faults: [] });
      for (const version of cTasks) {
        append(cLog, "task.proposed", { version, taskId: version, family: `fam-${version}` });
        append(cLog, "task.gate", { version, gate: 1, outcome: "passed" });
      }
      const cCond = (version: string, digest: string) =>
        recordCondition(cLog, {
          task: version,
          harness: digest,
          contract: "c1",
          model: "m",
          effort: "low",
          prices: { m: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
          runtime: {},
          compaction: "off",
          solverTools: "s1",
          verifierTools: "v1",
          sandbox: "sb",
          limits: { wallSeconds: 60, turns: 4, shellDefaultSeconds: 10, shellMaxSeconds: 10, concurrency: 2 },
          host: "h1",
          side: "test",
        });
      let seq = 0;
      const lossRejIds: string[] = [];
      const counter = await checkpoint({
        log: cLog,
        id: "g-counter",
        old: { dir: counterDir, digest: "old" },
        fresh: { dir: counterDir, digest: "cand" },
        starter: { dir: counterDir, digest: "old" },
        tasks: cTasks,
        solves: 2,
        level: 0.05,
        defects: 4,
        concurrency: 2,
        setting,
        screen: SCREEN_TASKS,
        objective: { direction: "higher", scale: "unit" },
        solve: async (version, harness, comparison) => {
          seq += 1;
          const isLossTask = version === "k-6" || version === "k-7" || version === "k-8" || version === "k-9";
          const isLossFresh =
            isLossTask && harness.digest === "cand" && !lossRejIds.some((id) => id.endsWith(`-${version}`));
          const sid = isLossFresh ? `cs-${String(seq)}-${version}` : `cs-${String(seq)}`;
          if (isLossFresh) lossRejIds.push(sid);
          const cid = cCond(version, harness.digest);
          append(cLog, "solve.started", { solve: sid, condition: cid, task: version, comparison });
          const ending = isLossFresh
            ? ({ outcome: "fail", kind: "rejected" } as const)
            : ({ outcome: "pass" } as const);
          const measure = isLossTask ? 0.5 : harness.digest === "cand" ? 0.51 : 0.5;
          append(cLog, "verdict", {
            solve: sid,
            task: version,
            answer: {},
            ...(isLossFresh ? { kind: "fail", blocking: ["c1"] } : { kind: "pass", objective: measure }),
          });
          append(cLog, "solve.finished", { solve: sid, ending, turns: 1, billed: 0.01 });
          return { solve: sid, ending };
        },
        auditor: async (sid, version) => {
          append(cLog, "referee.finding", { solve: sid, task: version, ruling: "solver-fail" });
          return { ruling: "solver-fail", check: null, rule: "R1", field: "$", reason: "bad", probes: [1] };
        },
      });
      expect(counter.reading).toBe("no-step");
      const beforeSettle = read(cLog);
      expect(campaignOf(beforeSettle).steps.find((s) => s.step === "comparison")?.tasks).toBe(SCREEN_TASKS);
      const nextDraw = scoredSet(beforeSettle, 4, "h").tasks;
      expect(nextDraw.every((t) => cTasks.slice(SCREEN_TASKS).includes(t))).toBe(true);
      const overlap = frontierOverlap(beforeSettle, cTasks.length, "h", "old");
      expect(overlap?.overlap).toBe(SCREEN_TASKS);
      const settledCounter = settleReading(
        cLog,
        "g-counter",
        new Map(lossRejIds.map((id) => [id, "check-defect" as const])),
        new Map(),
      );
      expect(settledCounter.reading).toBe("not-scored");
      expect(settledCounter.scored?.p).toBeLessThanOrEqual(0.05);
      const afterSettle = read(cLog);
      expect(stopRule(afterSettle).sinceStep).toBe(0);
      append(cLog, "build.finished", { session: "b-1", harness: "cand", changed: true, ended: "finished" });
      const plan = {
        patience: 6,
        unprepared: false,
        practice: null,
        starter: "old",
        wanted: { target: 12, solves: 2, level: 0.05, builds: false, cap: { dollars: 100, reserve: 1 } },
        pastStop: null,
        prompted: false,
        admits: [],
        left: null,
        promotions: null,
      };
      expect(nextAction(read(cLog), plan).move).not.toBe("promote");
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
        baseline_controls: (WORKSPACE_DRAFT.baseline ?? []).map(({ task, files }) => ({ task, files })),
        reject_controls: WORKSPACE_DRAFT.reject.map(({ task, check, files }) => ({ task, check, files })),
      };
      await expect(put.execute(validArgs, DUMMY_API, BACKGROUND_CONTEXT)).rejects.toThrow(
        "transient host EEXIST",
      );
      expect(draftSession.counted().tries).toBe(0);
      await put.execute(validArgs, DUMMY_API, BACKGROUND_CONTEXT);
      expect(draftSession.counted().tries).toBe(1);
      expect(draftSession.done()).toBe("stands");

      const toolTree = join(root, "tool-tree");
      const binDir = join(toolTree, "bin");
      mkdirSync(binDir, { recursive: true });
      const badLaunch = join(binDir, "bad-launch");
      writeFileSync(
        badLaunch,
        "#!/bin/sh\necho 'env: missing-bin: No such file or directory' >&2\nexit 127\n",
      );
      chmodSync(badLaunch, 0o755);
      const crlfTool = join(binDir, "emit-crlf");
      writeFileSync(crlfTool, "#!/bin/sh\nprintf 'a\\r\\nb\\r\\n'\n");
      chmodSync(crlfTool, 0o755);
      const bomTool = join(binDir, "emit-bom");
      writeFileSync(bomTool, "#!/bin/sh\nprintf '\\357\\273\\277A\\r\\n'\n");
      chmodSync(bomTool, 0o755);
      const longName = "a".repeat(129);
      const parityCases: readonly (readonly [
        string,
        string,
        string,
        "faulty" | "non-result" | "pass",
        RegExp,
      ])[] = [
        [
          "non-string-file",
          `export const checks = { "check-ok": async (_req, rt) => { await rt.tools.run({ toolId: "bad-launch", files: { "a.txt": 123 } }); return true; } };\n`,
          `def _c(req, rt):\n    rt.tools.run({"toolId": "bad-launch", "files": {"a.txt": 123}})\n    return True\nCHECKS = {"check-ok": _c}\n`,
          "faulty",
          /non-string content for tool file/u,
        ],
        [
          "unsafe-file",
          `export const checks = { "check-ok": async (_req, rt) => { await rt.tools.run({ toolId: "bad-launch", files: { "../x": "hi" } }); return true; } };\n`,
          `def _c(req, rt):\n    rt.tools.run({"toolId": "bad-launch", "files": {"../x": "hi"}})\n    return True\nCHECKS = {"check-ok": _c}\n`,
          "faulty",
          /tool file/u,
        ],
        ...[".config", "a..b", "x y.txt", longName].map(
          (name, idx) =>
            [
              `unsafe-seg-${String(idx)}`,
              `export const checks = { "check-ok": async (_req, rt) => { await rt.tools.run({ toolId: "bad-launch", files: { ${JSON.stringify(name)}: "hi" } }); return true; } };\n`,
              `def _c(req, rt):\n    rt.tools.run({"toolId": "bad-launch", "files": {${JSON.stringify(name)}: "hi"}})\n    return True\nCHECKS = {"check-ok": _c}\n`,
              "faulty",
              /tool file/u,
            ] as const,
        ),
        [
          "timeout-bool",
          `export const checks = { "check-ok": async (_req, rt) => { await rt.tools.run({ toolId: "bad-launch", timeoutMs: true }); return true; } };\n`,
          `def _c(req, rt):\n    rt.tools.run({"toolId": "bad-launch", "timeoutMs": True})\n    return True\nCHECKS = {"check-ok": _c}\n`,
          "faulty",
          /non-finite tool timeoutMs/u,
        ],
        [
          "timeout-string",
          `export const checks = { "check-ok": async (_req, rt) => { await rt.tools.run({ toolId: "bad-launch", timeoutMs: "10" }); return true; } };\n`,
          `def _c(req, rt):\n    rt.tools.run({"toolId": "bad-launch", "timeoutMs": "10"})\n    return True\nCHECKS = {"check-ok": _c}\n`,
          "faulty",
          /non-finite tool timeoutMs/u,
        ],
        [
          "files-null",
          `export const checks = { "check-ok": async (_req, rt) => { await rt.tools.run({ toolId: "bad-launch", files: null }); return true; } };\n`,
          `def _c(req, rt):\n    rt.tools.run({"toolId": "bad-launch", "files": None})\n    return True\nCHECKS = {"check-ok": _c}\n`,
          "faulty",
          /passed tool files as/u,
        ],
        [
          "launch-127",
          `export const checks = { "check-ok": async (_req, rt) => { const r = await rt.tools.run({ toolId: "bad-launch" }); return r.exitCode === 0; } };\n`,
          `def _c(req, rt):\n    r = rt.tools.run({"toolId": "bad-launch"})\n    return r["exitCode"] == 0\nCHECKS = {"check-ok": _c}\n`,
          "non-result",
          /before its program ran/u,
        ],
        [
          "crlf-raw",
          `export const checks = { "check-ok": async (_req, rt) => { const r = await rt.tools.run({ toolId: "emit-crlf" }); return r.stdout === "a\\r\\nb\\r\\n"; } };\n`,
          `def _c(req, rt):\n    r = rt.tools.run({"toolId": "emit-crlf"})\n    return r["stdout"] == "a\\r\\nb\\r\\n"\nCHECKS = {"check-ok": _c}\n`,
          "pass",
          /^$/u,
        ],
        [
          "utf8-bom",
          `export const checks = { "check-ok": async (_req, rt) => { const r = await rt.tools.run({ toolId: "emit-bom" }); return r.stdout === "A\\r\\n"; } };\n`,
          `def _c(req, rt):\n    r = rt.tools.run({"toolId": "emit-bom"})\n    return r["stdout"] == "A\\r\\n"\nCHECKS = {"check-ok": _c}\n`,
          "pass",
          /^$/u,
        ],
        [
          "wrapped-1arg",
          `export const checks = { "check-ok": (_req) => true };\n`,
          `import functools\ndef _one(req):\n    return True\n@functools.wraps(_one)\ndef _wrapped(*args, **kwargs):\n    return _one(*args, **kwargs)\nCHECKS = {"check-ok": _wrapped}\n`,
          "pass",
          /^$/u,
        ],
      ];
      for (const [slug, tsSrc, pySrc, wantKind, pattern] of parityCases) {
        for (const [lang, file, src] of [
          ["ts", "evaluator.ts", tsSrc],
          ["py", "evaluator.py", pySrc],
        ] as const) {
          const dir = join(root, `parity-${slug}-${lang}`);
          mkdirSync(dir, { recursive: true });
          writeFileSync(
            join(dir, "brief.json"),
            JSON.stringify({
              correctnessContract: "check-program/v1",
              truthChecks: [
                {
                  id: "check-ok",
                  citedDecisionIds: ["R1"],
                  execution: {
                    families: "all",
                    publicInputPaths: [],
                    artifactPaths: [],
                    hidden: "none",
                    requiredToolIds: ["bad-launch", "emit-crlf", "emit-bom"],
                    evidence: { kind: "authored" },
                  },
                },
              ],
            }),
          );
          writeFileSync(join(dir, file), src);
          const verifyFn = openVerifier({ checks: dir, tools: toolTree });
          const res = await verifyFn({ taskId: "t-1", family: "f", publicInput: {}, hidden: null }, {});
          expect([slug, lang, res.kind]).toEqual([slug, lang, wantKind]);
          expect("reason" in res ? res.reason : "").toMatch(pattern);
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("stages workspace submissions under request.dir/submitted/<path> verbatim across Python and TypeScript verifiers", async () => {
    const root = mkdtempSync(join(tmpdir(), "ana-ws-paths-"));
    try {
      const wsContract: Contract = {
        conventions: "Write requested outputs at the stated paths.",
        rules: [{ id: "R1", statement: "Match required workspace paths and contents." }],
        scope: "Path round-trip.",
      };
      const tsEval = `import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
export const checks = {
  "check-paths": (req) => {
    if (existsSync(join(req.dir, "deliverables"))) return { pass: false, detail: "unexpected deliverables mount" };
    const expected = req.hidden.expected;
    for (const [rel, want] of Object.entries(expected)) {
      const got = readFileSync(join(req.dir, "submitted", rel), "utf8");
      if (got !== want) return { pass: false, detail: rel + " mismatch" };
    }
    return true;
  },
};
`;
      const pyEval = `import pathlib
def check_paths(req, runtime):
    if (pathlib.Path(req["dir"]) / "deliverables").exists():
        return {"pass": False, "detail": "unexpected deliverables mount"}
    for rel, want in req["hidden"]["expected"].items():
        p = pathlib.Path(req["dir"]) / "submitted" / rel
        if not p.is_file() or p.read_text(encoding="utf-8") != want:
            return {"pass": False, "detail": f"missing or mismatch: {rel}"}
    return True
CHECKS = {"check-paths": check_paths}
`;
      const brief = JSON.stringify({
        correctnessContract: "check-program/v1",
        submittedDir: "submitted",
        truthChecks: [
          {
            id: "check-paths",
            citedDecisionIds: ["R1"],
            execution: {
              families: "all",
              publicInputPaths: [],
              artifactPaths: ["$"],
              filePaths: ["X.txt", "reports/X.txt", "deliverables/X.txt", "deliverables/deliverables/X.txt"],
              hidden: "whole",
              evidence: { kind: "authored" },
            },
          },
        ],
      });
      const layouts: readonly (readonly [string, Record<string, string>])[] = [
        ["flat", { "X.txt": "flat-only\n" }],
        ["reports", { "reports/X.txt": "nested-report\n" }],
        ["deliverables", { "deliverables/X.txt": "nested-deliverables\n" }],
        ["double-deliverables", { "deliverables/deliverables/X.txt": "double-nested\n" }],
        ["simultaneous", { "X.txt": "flat-bytes\n", "deliverables/X.txt": "nested-bytes\n" }],
      ];
      const emptyTools = join(root, "tools");
      mkdirSync(emptyTools, { recursive: true });
      for (const [lang, file, src] of [
        ["ts", "evaluator.ts", tsEval],
        ["py", "evaluator.py", pyEval],
      ] as const) {
        const checksDir = join(root, `checks-${lang}`);
        mkdirSync(checksDir, { recursive: true });
        writeFileSync(join(checksDir, "brief.json"), brief);
        writeFileSync(join(checksDir, file), src);
        const verifyFn = openVerifier({ checks: checksDir, tools: emptyTools });
        for (const [label, expected] of layouts) {
          const home = join(root, `solve-${lang}-${label}`);
          mkdirSync(home, { recursive: true });
          for (const [rel, body] of Object.entries(expected)) {
            const full = join(home, rel);
            mkdirSync(join(full, ".."), { recursive: true });
            writeFileSync(full, body);
          }
          const desk = openDesk();
          const env = new NodeExecutionEnv({ cwd: home });
          const api: Pick<ToolExecutionApi, "callId" | "env"> = { callId: `c-${label}`, env };
          // SAFETY: submit reads only `api.env` from the execution API.
          const sub = await submitTool(desk, wsContract).execute(
            {},
            api as ToolExecutionApi,
            BACKGROUND_CONTEXT,
          );
          expect(sub.control?.terminate).toBe(true);
          expect(desk.files?.map(({ path }) => path)).toEqual(Object.keys(expected).toSorted());
          const res = await verifyFn(
            { taskId: `t-${label}`, family: "f", publicInput: {}, hidden: { expected } },
            desk.submitted ?? {},
            undefined,
            desk.files,
          );
          expect([lang, label, res]).toEqual([lang, label, { kind: "pass" }]);
        }
      }

      const log = join(root, "examiner.jsonl");
      const drafted = drafting(
        {
          id: "d-1",
          log,
          prompt: "Test prompt",
          limits: { wallSeconds: 60, turns: 4, puts: 1 },
          budget: { modelTurns: 10, minutes: 5, solves: 1 },
          lane: "judged",
          reading: async () => ({ faults: [], notes: [] }),
        },
        (work) => work(),
      );
      expect(drafted.system).toContain("submitted/<path>");
      expect(drafted.system).not.toContain("deliverables/<path>");

      for (const [evaluator, submittedDir, expected] of [
        ['Path(req["dir"]) / "submitted" / "x"', "submitted", true],
        ['Path(req["dir"]) / "submitted/x"', "submitted", true],
        ['join(req.dir, "submitted", "x")', "submitted", true],
        ['join(req.dir, "submitted/x")', "submitted", true],
        ["`${req.dir}/submitted/x`", "submitted", true],
        ['Path(req["dir"]) / "submitted" / "x"', undefined, false],
        ['Path(req["dir"]) / "deliverables" / "x"', undefined, true],
        ["const submitted = artifact.v; return submitted > 0;", "submitted", false],
        ['const dir = req.dir; return req.artifact["submitted"];', "submitted", false],
        ['d=req["dir"]\nreturn req["artifact"].get("submitted")', "submitted", false],
        ['req.artifact["submitted"]', "submitted", false],
        ['req["artifact"].get("submitted")', "submitted", false],
        ["return 1/submitted;", "submitted", false],
        ['req.artifact["submitted"]', undefined, false],
        ['req["artifact"].get("submitted")', undefined, false],
        ["return 1/submitted;", undefined, false],
      ] as const) {
        expect(
          draftDeliverableInfo([
            {
              at: "2026-12-16T00:00:00.000Z",
              kind: "exam.drafted",
              data: {
                draft: {
                  domain: "d",
                  answerFormat: { type: "object" },
                  ...(submittedDir === undefined ? {} : { submittedDir }),
                  evaluator,
                },
              },
            },
          ]).evaluatorUsesFiles,
        ).toBe(expected);
      }

      const archivedDraft: Draft = {
        ...WORKSPACE_DRAFT,
        evaluator: WORKSPACE_DRAFT.evaluator.replace('"submitted"', '"deliverables"'),
      };
      const { submittedDir: _omit, ...legacyDraft } = archivedDraft;
      const archived = stageExam(join(root, "archived"), legacyDraft);
      expect(readBrief(archived.checks).submittedDir).toBeUndefined();
      const archivedVerify = openVerifier({
        checks: archived.checks,
        tools: join(archived.bundle, ".toolchain"),
      });
      const archivedRes = await archivedVerify(
        { taskId: "ex-001", family: "f1", publicInput: { lo: 5, hi: 15 }, hidden: { target: 10 } },
        { files: ["result.txt"] },
        undefined,
        [{ path: "result.txt", base64: Buffer.from("10.0\n").toString("base64"), text: "10.0\n" }],
      );
      expect(archivedRes.kind).toBe("pass");

      for (const [slug, badValue, wantMsg] of [
        ["str", "other", 'unsupported submittedDir: "other"'],
        ["arr", ["submitted"], 'unsupported submittedDir: ["submitted"]'],
        ["obj", { toString: "x" }, 'unsupported submittedDir: {"toString":"x"}'],
        ["num", 123, "unsupported submittedDir: 123"],
      ] as const) {
        const badDir = join(root, `bad-submitted-dir-${slug}`);
        mkdirSync(badDir, { recursive: true });
        writeFileSync(
          join(badDir, "brief.json"),
          JSON.stringify({
            correctnessContract: "check-program/v1",
            submittedDir: badValue,
            truthChecks: [],
          }),
        );
        expect(() => openVerifier({ checks: badDir, tools: emptyTools })).toThrow(wantMsg);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("skips BEFORE_SUBMIT.gate when turns or wall time run short and fails open on hook timeout or exec errors", async () => {
    let calls = 0;
    let remaining: number | undefined = 1;
    let wall: number | undefined = 120;
    const pause = BEFORE_SUBMIT.gate(
      async () => {
        calls += 1;
        return "fix report";
      },
      () => remaining,
      () => wall,
    );
    expect(await pause(BACKGROUND_CONTEXT)).toBeNull();
    remaining = 0;
    expect(await pause(BACKGROUND_CONTEXT)).toBeNull();
    remaining = undefined;
    wall = BEFORE_SUBMIT.seconds;
    expect(await pause(BACKGROUND_CONTEXT)).toBeNull();
    expect(calls).toBe(0);
    wall = BEFORE_SUBMIT.seconds + 5;
    const nudged = await pause(BACKGROUND_CONTEXT);
    expect(calls).toBe(1);
    expect(nudged?.output?.[0]).toMatchObject({ type: "text" });
    const fakeEnv = (mode: "timeout" | "throw" | "fail"): Parameters<typeof BEFORE_SUBMIT.run>[0] => ({
      exec: async () => {
        if (mode === "throw") throw new Error("spawn EACCES");
        if (mode === "timeout") {
          return {
            ok: false,
            error: Object.assign(new Error("timed out"), {
              name: "ExecutionError",
              code: "timeout" as const,
            }),
          };
        }
        return { ok: true, value: { exitCode: 1, output: "", truncated: false } };
      },
    });
    expect(await BEFORE_SUBMIT.run(fakeEnv("timeout"), "hook", BACKGROUND_CONTEXT)).toBeNull();
    expect(await BEFORE_SUBMIT.run(fakeEnv("throw"), "hook", BACKGROUND_CONTEXT)).toBeNull();
    expect(await BEFORE_SUBMIT.run(fakeEnv("fail"), "hook", BACKGROUND_CONTEXT)).toContain(
      "exited with status 1",
    );
    const freshStaged = join(mkdtempSync(join(tmpdir(), "ana-hook-staged-")), "nested", "staged");
    const hookCmd = submitHookCommand(freshStaged, "/bin/true", { "input.csv": "abc" });
    expect(hookCmd).toContain("ANA_INPUTS=");
    expect(existsSync(join(freshStaged, "inputs.json"))).toBe(true);
    rmSync(join(freshStaged, "..", ".."), { recursive: true, force: true });
  });
});
