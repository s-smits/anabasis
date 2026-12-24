import { afterAll, describe, expect, it } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { AgentTool } from "../src/agent/session.ts";
import { inAuditWorkspace, verifyDirTool } from "../src/audit/probe.ts";
import { firstMessage, replicateDivergence } from "../src/builder/prompt.ts";
import { type Draft, draftFaults, drafting, isPythonEvaluator } from "../src/examiner/draft.ts";
import { firstMessage as examinerOpening } from "../src/examiner/prompt.ts";
import { examinerShell, inExaminerSandbox } from "../src/examiner/shell.ts";
import { writing } from "../src/examiner/write.ts";
import { readHarnessFiles } from "../src/harness/files.ts";
import { beforeSubmitHook } from "../src/harness/programs.ts";
import { readChecker } from "../src/kernel/acceptance.ts";
import {
  answerFormatFault,
  type Contract,
  contractHash,
  isWorkspaceContract,
} from "../src/kernel/contract.ts";
import { append } from "../src/kernel/log.ts";
import { packageGate } from "../src/kernel/task.ts";
import { openVerifier, readBrief } from "../src/kernel/verify.ts";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import type { JsonObject, JsonValue } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { EXAMINER_HOMES, restoreHome } from "../src/sandbox/policy.ts";
import { firstTurn, seededDigests, seedHome, systemPrompt } from "../src/solver/prompt.ts";
import { BEFORE_SUBMIT, openDesk, submitHookCommand, submitTool } from "../src/tools/answer.ts";
import { flagsOf, opened } from "../tools/campaign/campaign-terms.ts";
import { REPO } from "../tools/campaign/campaign.ts";
import {
  contractOf,
  packageOf,
  packControls,
  readPack,
  stageExam,
  toolOnPath,
} from "../tools/campaign/exam.ts";
import { draftExpectsDeliverables } from "../tools/wri/rejections.ts";
import { draftArgs } from "./helpers/examiner-seat.ts";
import { lay } from "./helpers/lay.ts";
import { logged } from "./helpers/logged.ts";
import { present } from "./helpers/matchers.ts";

const root = mkdtempSync(join(tmpdir(), "ana-workspace-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const EXECUTABLE = "#!/bin/sh\nexit 0\n";
const RESULT = "result.txt";
const instruction = (text: string) => ({ files: [{ path: "INSTRUCTION.md", text }] });
const base64 = (text: string) => ({ path: RESULT, base64: Buffer.from(text).toString("base64") });
const delivered = (value: number) => ({
  answer: { files: [RESULT] },
  files: [{ path: RESULT, text: `${value.toFixed(1)}\n` }],
});

const PYTHON = `import json, pathlib

class _Scalar:
    def __init__(self, v): self._v = v
    def item(self): return self._v

def _load_num(request):
    p = pathlib.Path(request["dir"]) / "submitted" / "${RESULT}"
    return float(p.read_text().strip()) if p.is_file() else None

def check_output(request, runtime, *, tol=1e-9):
    print("noisy stdout that must never corrupt sentinel")
    json.dumps = lambda *a, **k: "FORGED"
    val = _load_num(request)
    if val is None:
        return {"pass": _Scalar(False), "detail": "missing ${RESULT}"}
    lo = float(request["publicTask"]["publicInput"]["lo"])
    hi = float(request["publicTask"]["publicInput"]["hi"])
    if not (lo - tol <= val <= hi + tol):
        return {"pass": False, "detail": f"value {val} outside [{lo}, {hi}]"}
    return _Scalar(True)

def score_accuracy(request, runtime):
    err = abs(_load_num(request) - float(request["hidden"]["target"]))
    return _Scalar(1.0 / (1.0 + err / 2.0))

CHECKS = {"check-output": check_output}
SCORES = {"accuracy": score_accuracy}
`;
const RANGES = [
  { lo: 5, hi: 15, target: 10 },
  { lo: 16, hi: 25, target: 20 },
  { lo: 26, hi: 35, target: 30 },
];
const DRAFT: Draft = {
  domain: "workspace-numeric",
  scope: "Produce result.txt matching target from workspace inputs.",
  conventions: "Write a finite non-negative number to result.txt.",
  rules: [{ id: "R1", statement: "Write a non-negative number to result.txt.", source: "spec" }],
  evaluatorLanguage: "python",
  submittedDir: "submitted",
  checks: [{ id: "check-output", rule: "R1", assertion: "result.txt exists and is non-negative" }],
  evaluator: PYTHON,
  objective: {
    quantity: "accuracy",
    direction: "higher",
    scale: "unit",
    items: [{ id: "accuracy", weight: 1, kind: "code" }],
  },
  tasks: RANGES.map(({ lo, hi, target }, at) => ({
    family: `f${String(at + 1)}`,
    publicInput: { lo, hi, ...instruction(`Solve in [${String(lo)}, ${String(hi)}].`) },
    hidden: { target },
  })),
  accept: RANGES.map(({ target }, task) => ({ task, ...delivered(target) })),
  baseline: RANGES.map(({ target }, task) => ({ task, ...delivered(target + 4) })),
  reject: [{ task: 0, ...delivered(-5), check: "check-output" }],
};

function staged(name: string, draft: Draft = DRAFT) {
  const { bundle, checks } = stageExam(join(root, name), draft);
  const pack = readPack(bundle);
  return {
    bundle,
    checks,
    pack,
    first: present(pack.tasks[0]),
    contract: contractOf(pack.brief, draft.answerFormat),
    verify: openVerifier({ checks, tools: join(bundle, ".toolchain") }),
  };
}

// SAFETY: the tools under test cap their own output and read nothing else from the execution API.
const API = {
  output: () => undefined,
  retainedOutput: () => ({ text: "", truncated: false }),
} as unknown as ToolExecutionApi;
const use = (tool: AgentTool | undefined, args: JsonObject, api = API) =>
  present(tool).execute(args, api, BACKGROUND_CONTEXT);
const textOf = ({ output }: Awaited<ReturnType<typeof use>>) =>
  output?.[0]?.type === "text" ? output[0].text : "";

describe("an exam whose work is files, checked in Python", () => {
  it("passes acceptance and scores a delivered file, whatever its check prints or patches", async () => {
    expect([isPythonEvaluator(DRAFT), isPythonEvaluator({})]).toEqual([true, false]);
    expect(draftFaults(DRAFT, "code-only")).toEqual([]);
    const unparsed = draftFaults({ ...DRAFT, evaluator: "def check_output(:\n" }, "code-only");
    expect(unparsed.join("\n")).toContain("did not parse");
    const { bundle, checks, pack, first, contract, verify } = staged("accepted");
    expect(existsSync(join(checks, "evaluator.py"))).toBe(true);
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
    expect(new Set(reading.rejected.map(({ verdict }) => verdict.kind))).toEqual(new Set(["fail"]));
    expect(await verify(first, { files: [RESULT] }, undefined, [base64("10.0\n")])).toEqual({
      kind: "pass",
      objective: 1,
      scores: { accuracy: 1 },
    });
  });

  it("has a contract of files, and admits a task only with instructions to read", () => {
    const { checks, first, contract } = staged("gated");
    expect(isWorkspaceContract(contract)).toBe(true);
    expect(answerFormatFault(contract.answerFormat, { files: [] })).toBeNull();
    expect(contractHash(contract)).toMatch(/^[0-9a-f]{64}$/u);
    expect(() => contractHash({ ...contract, answerFormat: {} })).toThrow(
      "answer format is not a JSON Schema",
    );
    expect(() => contractHash({ ...contract, rules: [...contract.rules, ...contract.rules] })).toThrow(
      "twice",
    );
    const rows: readonly (readonly [JsonValue, "passed" | "refused"])[] = [
      [first.publicInput, "passed"],
      [instruction("Count the rows."), "passed"],
      [{ brief: "Count the rows." }, "passed"],
      ["Count the rows.", "passed"],
      [instruction(" \n"), "refused"],
      [{ files: [{ path: "data/rows.csv", text: "a\n1\n" }] }, "refused"],
      [{ request: "Count the rows." }, "refused"],
    ];
    for (const [publicInput, outcome] of rows)
      expect(packageGate(contract, packageOf(checks, { ...first, publicInput })).outcome).toBe(outcome);
  });

  it("lets the Examiner try an answer of files and propose that same task", async () => {
    const { checks, contract, verify } = staged("tried");
    const { tools } = writing(
      {
        id: "x-1",
        log: join(root, "exam.jsonl"),
        limits: { wallSeconds: 60, turns: 10, puts: 3 },
        contract,
        checks: [{ id: "check-output", assertion: "result.txt valid", families: "all" }],
        tasks: [],
        wanted: 1,
        pack: (task) => packageOf(checks, task),
        budget: null,
        verify,
      },
      undefined,
    );
    const named = (name: string) => tools.find((one) => one.name === name);
    const tried = await use(named("try_answer"), {
      family: "f1",
      public_input: { lo: 5, hi: 15, ...instruction("Solve f1.") },
      hidden: { target: 10, expected: { files: [RESULT] } },
      files: delivered(10).files,
    });
    const reference = present(/Instance reference: ([a-f0-9]+)\./u.exec(textOf(tried))?.[1]);
    expect(textOf(await use(named("update_taskset"), { add: [{ reference }] }))).toContain("held out");
  });

  it("lets the Auditor probe a folder of its own, and keeps the solve's deleted files in the answer", async () => {
    const cwd = join(root, "audit");
    lay(cwd, { "work/result.txt": "10.0\n", "probes/p1/alt.txt": "20.0\n" });
    let asked: unknown = null;
    const probe = verifyDirTool({
      cwd,
      verify: async (_task, answer) => {
        asked = answer;
        return { kind: "pass" };
      },
      targets: [
        { slot: "s", task: staged("probed").first, answer: { files: [], deleted: ["old.tmp"] }, files: [] },
      ],
      singleSlot: true,
      workspace: true,
      onRow: () => undefined,
      used: () => 0,
    });
    await use(probe, { dir: "p1" });
    expect(asked).toEqual({ files: ["alt.txt"], deleted: ["old.tmp"] });
    expect(existsSync(join(cwd, "work", RESULT))).toBe(true);
    await expect(use(probe, { dir: "../outside" })).rejects.toThrow("must lie inside probes/");
    await use(probe, {});
    expect(asked).toEqual({ files: [RESULT], deleted: ["old.tmp"] });
  });

  it("gives two audits under one name a workspace each", async () => {
    const checks = join(root, "audit-checks");
    lay(checks, { "evaluator.py": PYTHON });
    const { contract, first } = staged("audited");
    const [answer, files] = [{ files: [RESULT] }, [base64("10.0\n")]];
    const audit = () =>
      inAuditWorkspace(
        {
          id: "draft-d-1-1",
          checks,
          contract,
          targets: [{ slot: "ex-001", task: first, answer, files }],
          singleSlot: false,
          sandbox: { repoRoot: REPO },
        },
        async ({ cwd }) => {
          await Bun.sleep(50);
          return cwd;
        },
      );
    expect(new Set(await Promise.all([audit(), audit()])).size).toBe(2);
  });

  it("counts a draft only once the host could read it, and names the folder its files arrive in", async () => {
    let read = 0;
    const draft = drafting(
      {
        id: "d-1",
        log: join(root, "draft.jsonl"),
        prompt: "Demo",
        budget: { modelTurns: 10, minutes: 5, solves: 2 },
        limits: { wallSeconds: 600, turns: 10, puts: 2 },
        reading: async () => {
          read += 1;
          if (read === 1) throw new Error("transient host EEXIST");
          return { faults: [], notes: [] };
        },
      },
      (action) => action(),
    );
    expect(draft.system).toContain("submitted/<path>");
    expect(draft.system).not.toContain("deliverables/<path>");
    const [put] = draft.tools;
    await expect(use(put, draftArgs(DRAFT))).rejects.toThrow("transient host EEXIST");
    expect(draft.counted().tries).toBe(0);
    await use(put, draftArgs(DRAFT));
    expect([draft.counted().tries, draft.done()]).toEqual([1, "stands"]);
  });

  it("keeps reading an older exam, whose files arrive in deliverables/", async () => {
    const { submittedDir: _submittedDir, ...older } = DRAFT;
    const { checks, first, verify } = staged("older", {
      ...older,
      evaluator: PYTHON.replace('"submitted"', '"deliverables"'),
    });
    expect(readBrief(checks).submittedDir).toBeUndefined();
    const files = [{ ...base64("10.0\n"), text: "10.0\n" }];
    expect((await verify(first, { files: [RESULT] }, undefined, files)).kind).toBe("pass");
  });

  it("knows from a draft's own code whether it reads delivered files", () => {
    const reads = (evaluator: string, submittedDir?: string) =>
      draftExpectsDeliverables([
        logged("2026-12-16T00:00:00.000Z", "exam.drafted", {
          draft: {
            domain: "d",
            answerFormat: { type: "object" },
            ...(submittedDir === undefined ? {} : { submittedDir }),
            evaluator,
          },
        }),
      ]);
    for (const evaluator of [
      'Path(req["dir"]) / "submitted" / "x"',
      'Path(req["dir"]) / "submitted/x"',
      'join(req.dir, "submitted", "x")',
      'join(req.dir, "submitted/x")',
      "`${req.dir}/submitted/x`",
    ])
      expect([evaluator, reads(evaluator, "submitted")]).toEqual([evaluator, true]);
    expect(reads('Path(req["dir"]) / "submitted" / "x"')).toBe(false);
    expect(reads('Path(req["dir"]) / "deliverables" / "x"')).toBe(true);
    for (const evaluator of [
      "const submitted = artifact.v; return submitted > 0;",
      'const dir = req.dir; return req.artifact["submitted"];',
      'd=req["dir"]\nreturn req["artifact"].get("submitted")',
      'req.artifact["submitted"]',
      'req["artifact"].get("submitted")',
      "return 1/submitted;",
    ])
      expect([evaluator, reads(evaluator, "submitted"), reads(evaluator)]).toEqual([evaluator, false, false]);
  });
});

describe("a Solver whose work is files", () => {
  const CONTRACT: Contract = {
    conventions: "",
    rules: [{ id: "R1", statement: "Produce report.txt." }],
    scope: "plain workspace",
  };
  const files = [...instruction("Write report.txt").files, { path: "old.txt", text: "drop me" }];
  const task = { taskId: "t-1", family: "f1", publicInput: { files } };

  it("reads its task from the instruction file, and is told of no answer.json", () => {
    const home = join(root, "seeded");
    const seeded = seedHome(home, task, [], CONTRACT.answerFormat);
    expect(seeded.files).toBe(2);
    expect(
      ["INSTRUCTION.md", "public/task.json", "public/answer-format.json"].map((path) =>
        existsSync(join(home, path)),
      ),
    ).toEqual([true, false, false]);
    const system = systemPrompt({
      home,
      guide: null,
      wallSeconds: 600,
      limits: { shellDefaultSeconds: 60, shellMaxSeconds: 120 },
      ...seeded,
      workspace: true,
      network: "unreached",
    });
    for (const path of ["answer.json", "public/task.json"]) expect(system).not.toContain(path);
    expect(system).toContain("INSTRUCTION.md");
    expect(firstTurn(task, [], true)).toBe("Write report.txt");
    const publicInput = { amount: 17, ...instruction("Use the amount.") };
    expect(firstTurn({ ...task, publicInput }, [], true)).toContain('"amount": 17');
    const given = { files: ["public/note.txt", "a.csv"].map((path) => ({ path, text: "hi" })) };
    expect(Object.keys(seededDigests(given, [], true))).toContain("public/files/public/note.txt");
    expect(Object.keys(seededDigests(given, [], false))).toEqual(["a.csv"]);
  });

  it("submits the files it wrote and deleted, after at most two notices of its own hook", async () => {
    const home = join(root, "submitted");
    seedHome(home, task, [], CONTRACT.answerFormat);
    rmSync(join(home, "old.txt"));
    lay(home, {
      "report.txt": "done\n",
      ".gitignore": "*.log\n",
      ".github/workflows/ci.yml": "name: ci\n",
      ".cache/skip.txt": "host\n",
    });
    // SAFETY: `submitTool` reads only `env` beside what API holds.
    const api = {
      ...API,
      env: new NodeExecutionEnv({ cwd: home, shellPath: "/bin/sh", shellEnv: {} }),
    } as ToolExecutionApi;
    const desk = openDesk();
    let calls = 0;
    const submit = submitTool(desk, CONTRACT, seededDigests(task.publicInput, [], true), async () => {
      calls += 1;
      if (calls === 2) writeFileSync(join(home, "formatted.txt"), "ok\n");
      return `missing check #${String(calls)}`;
    });
    expect(JSON.stringify([submit.description, submit.parameters])).not.toContain("answer.json");
    for (const notice of ["check 1 of 2", "check 2 of 2"]) {
      expect(textOf(await use(submit, {}, api))).toContain(notice);
      expect(desk.submitted).toBeUndefined();
    }
    expect((await use(submit, {}, api)).control?.terminate).toBe(true);
    expect([calls, desk.submitted]).toEqual([
      2,
      {
        files: [".github/workflows/ci.yml", ".gitignore", "formatted.txt", "report.txt"],
        deleted: ["old.txt"],
      },
    ]);
    const again = openDesk();
    const repeat = submitTool(again, CONTRACT, {}, async () => "same warning");
    expect((await use(repeat, {}, api)).control?.terminate).not.toBe(true);
    expect((await use(repeat, {}, api)).control?.terminate).toBe(true);
    expect(again.submitted).not.toHaveProperty("deleted");
  });

  it("has a hook only where the harness holds an executable file of its own", () => {
    const harness = join(root, "hooked");
    const tree = join(harness, ".toolchain");
    const hook = join(tree, "hooks", "before_submit");
    lay(tree, { "hooks/before_submit": [EXECUTABLE, 0o644] });
    const found = () => [beforeSubmitHook(tree), readHarnessFiles(harness, [], []).plainBins];
    expect(found()).toEqual([null, 1]);
    chmodSync(hook, 0o755);
    expect(found()).toEqual([hook, 0]);
    lay(harness, { outside: [EXECUTABLE, 0o755] });
    rmSync(hook);
    symlinkSync(join(harness, "outside"), hook);
    expect(beforeSubmitHook(tree)).toBeNull();
    const inputs = join(root, "hook-staged", "nested", "inputs.json");
    expect(submitHookCommand(join(inputs, ".."), "/bin/true", { "input.csv": "abc" })).toContain(
      "ANA_INPUTS=",
    );
    expect(existsSync(inputs)).toBe(true);
  });

  it("is not held by its hook near the end of its turns or time, and is by nothing but a refusal", async () => {
    let calls = 0;
    const paused = async (turns?: number, wall?: number) => {
      const gate = BEFORE_SUBMIT.gate(
        async () => {
          calls += 1;
          return "fix report";
        },
        () => turns,
        () => wall,
      );
      return await gate(BACKGROUND_CONTEXT);
    };
    for (const [turns, wall] of [
      [1, 120],
      [0, 120],
      [undefined, BEFORE_SUBMIT.seconds],
    ] as const)
      expect(await paused(turns, wall)).toBeNull();
    expect(calls).toBe(0);
    expect(textOf(present(await paused(2, BEFORE_SUBMIT.seconds + 5)))).toContain("fix report");
    const stop = new AbortController();
    const stopped = BEFORE_SUBMIT.gate(async () => {
      stop.abort();
      return "fix report";
    });
    await expect(stopped({ ...BACKGROUND_CONTEXT, abortSignal: stop.signal })).rejects.toThrow("cancelled");

    type Exec = Parameters<typeof BEFORE_SUBMIT.run>[0]["exec"];
    const timeout = Object.assign(new Error("timed out"), {
      name: "ExecutionError",
      code: "timeout" as const,
    });
    const exits = (exitCode: number) => ({
      ok: true as const,
      value: { exitCode, output: "", truncated: false },
    });
    const ran = (ends: () => Awaited<ReturnType<Exec>>, said = "") =>
      BEFORE_SUBMIT.run(
        {
          exec: async (_command, options, context) => {
            for (const char of said) options?.onOutput?.(char, context, { stream: "stdout" });
            return ends();
          },
        },
        "hook",
        BACKGROUND_CONTEXT,
      );
    const unlaunched = () => {
      throw new Error("spawn EACCES");
    };
    for (const quiet of [unlaunched, () => ({ ok: false as const, error: timeout }), () => exits(0)])
      expect(await ran(quiet)).toBeNull();
    expect(await ran(() => exits(1))).toContain("exited with status 1");
    const bounded = BEFORE_SUBMIT.format(1, "x".repeat(BEFORE_SUBMIT.bytes * 2));
    expect(await ran(() => exits(1), "x".repeat(20_000))).toBe(bounded);
  });
});

describe("what the Builder and the Examiner are told", () => {
  it("is the answer schema or that the work is files, never both, and a given brief as often as it applies", () => {
    const limits = {
      wallSeconds: 600,
      turns: 5,
      puts: 2,
      practiceSolves: 4,
      solve: { wallSeconds: 600 },
      solver: { model: "m", effort: "low" },
    };
    const history = {
      health: "",
      latestComparison: null,
      reviews: "",
      groups: [],
      promoted: null,
      refused: [],
      metrics: { activeFrontier: 0, turnBudget: null, summary: null, releasedFamilies: [], tasks: [] },
    };
    const told = (contract: Contract, given = "") => {
      const brief = given === "" ? null : given;
      return [
        firstMessage(contract, [], limits, { brief, start: "", fails: [], comparisons: [] }),
        examinerOpening(contract, [], { ...history, reviews: given }, limits, { brief, budget: null }),
      ];
    };
    const files: Contract = { conventions: "", rules: [], scope: "beams" };
    const answerFormat = { type: "object", properties: { load: { type: "number" } } };
    for (const contract of [files, { ...files, answerFormat }])
      for (const message of told(contract))
        expect([message.includes(JSON.stringify(answerFormat)), message.includes("INSTRUCTION.md")]).toEqual([
          contract !== files,
          contract === files,
        ]);
    const times = (messages: readonly string[], mark: RegExp) =>
      messages.map((message) => message.split(mark).length - 1);
    const HEADINGS = /conventions:|brief|review observations/iu;
    for (const [given, texts, headings] of [
      ["", [0, 0], [0, 1]],
      ["GIVEN-TEXT", [2, 3], [2, 3]],
    ] as const) {
      const messages = told({ ...files, conventions: given }, given);
      expect(times(messages, /GIVEN-TEXT/u)).toEqual([...texts]);
      expect(times(messages, HEADINGS)).toEqual([...headings]);
    }
  });

  it("names split outcomes and files some solves left out, never a file's length", () => {
    const solve = (passed: boolean, ...files: (readonly [path: string, bytes: number])[]) => ({
      passed,
      files: files.map(([path, bytes]) => ({ path, bytes, sha256: `${path}-${String(bytes)}` })),
    });
    for (const same of [
      [solve(true)],
      [solve(false), solve(false)],
      [solve(true, ["a.csv", 500]), solve(true, ["a.csv", 520])],
    ])
      expect(replicateDivergence(same)).toBe("");
    const split = replicateDivergence([
      solve(true, ["memo.md", 4000], ["audit.sqlite", 1000]),
      solve(false, ["memo.md", 1000]),
    ]);
    for (const part of ["outcome split (1/2 passed)", "audit.sqlite (1/2)"]) expect(split).toContain(part);
    expect(split).not.toContain("memo.md");
    const left = (names: string) =>
      replicateDivergence([solve(true, ...names.split("").map((name) => [name, 1] as const)), solve(true)]);
    const four = "a (1/2), b (1/2), c (1/2), d (1/2)";
    expect(left("abcd")).toContain(`${four}. `);
    expect(left("abcde")).toContain(`${four}, +1 more. `);
  });
});

it("gives the Examiner the operator's seeds to read, outside the home it keeps", async () => {
  const [campaign, seeds] = [join(root, "campaign"), join(root, "public-seeds")];
  const log = join(campaign, "log.jsonl");
  lay(root, { "public-seeds/sample.csv": "a,b\n1,2\n", campaign: null });
  const openedWith = (path: string, seedDir: string) => {
    const words = "--name seed-test --project p --prompt Analyze. --solver claude/claude-opus-5-5 --seed-dir";
    return opened(path, flagsOf([...words.split(" "), seedDir]), "scripted");
  };
  expect(openedWith(log, seeds).seedDir).toBe(seeds);
  expect(() => openedWith(join(root, "other", "log.jsonl"), join(root, "absent"))).toThrow(
    "not an existing directory",
  );
  const keep = join(campaign, "examiner-home");
  await inExaminerSandbox({ log, id: "d-1" }, { repoRoot: REPO, keep, seedDir: seeds }, async ({ shell }) => {
    const mounted = join(shell.dirs.home, "seeds");
    expect(existsSync(join(mounted, "sample.csv"))).toBe(true);
    const naming = async () =>
      (await examinerShell(shell, "")).flatMap(({ name, description }) =>
        description.includes("seeds/") ? [name] : [],
      );
    expect(await naming()).toEqual(["bash"]);
    rmSync(mounted, { recursive: true });
    expect(await naming()).toEqual([]);
    for (const session of ["s-1", "s-2"]) append(log, "exam.finished", { session });
  });
  expect(existsSync(join(keep, "seeds"))).toBe(false);
  const saved = (session: string) =>
    restoreHome(join(campaign, EXAMINER_HOMES), session, join(root, session, "home"));
  expect(["d-1", "s-1", "s-2"].map(saved)).toEqual([false, false, true]);
});
