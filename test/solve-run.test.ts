import { osIsolationSupport } from "./helpers/wall.ts";
import { afterAll, describe, expect, it } from "bun:test";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  type FauxResponseStep,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { type AgentTool, runAgent } from "../src/agent/session.ts";
import { examine } from "../src/examiner/session.ts";
import type { Contract } from "../src/kernel/contract.ts";
import { read } from "../src/kernel/log.ts";
import { Cancellation, type Ending, SILENT_SECONDS } from "../src/kernel/solve.ts";
import { openVerifier, type VerifyResult } from "../src/kernel/verify.ts";
import { manifestOf, readAnswerFiles } from "../src/kernel/answer-files.ts";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { asString, isString, type JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { runtimeProcess } from "../src/meta/process.ts";
import { solveDirs } from "../src/sandbox/policy.ts";
import { join } from "../src/meta/path.ts";
import { NUDGE } from "../src/solver/prompt.ts";
import {
  type DeadlineClock,
  judge,
  solve,
  type SolveRequest,
  type SolveRun,
  startDeadline,
  timed,
} from "../src/solver/run.ts";
import { tool as seatTool, text as toolText } from "../src/tools/answer.ts";
import { writeHarness } from "./helpers/write-harness.ts";
import { openHarness } from "../src/harness/programs.ts";
import { practised } from "../src/builder/session.ts";
import { materializeToolchain } from "../src/harness/setup.ts";
import { writeStarter } from "../src/harness/starter.ts";
import { lay } from "./helpers/lay.ts";

const FIXTURE = new URL("./fixtures/harness-min", import.meta.url).pathname;
const CANARY = "hidden-canary-7f3a";
const CONTRACT: Contract = {
  answerFormat: {
    type: "object",
    additionalProperties: false,
    properties: { answer: { type: "string" } },
    required: ["answer"],
  },
  conventions: "",
  rules: [],
  scope: "Fixture.",
};
const LIMITS = { wallSeconds: 600, turns: 20, shellDefaultSeconds: 30, shellMaxSeconds: 60, concurrency: 1 };
const walled = osIsolationSupport().ok;
const toolUse = { stopReason: "toolUse" } as const;
const scratches: string[] = [];

function linkLauncher(harness: string, names: string[]): void {
  const tree = join(harness, ".toolchain");
  lay(tree, {
    "bin": null,
    "lib/dispatch": [
      `#!/usr/bin/env python3
from pathlib import Path
import sys
print(Path(sys.argv[0]).name, sys.argv[1])
Path("answer.json").write_text('{"answer":"42"}')
`,
      0o755,
    ],
  });
  for (const name of names) symlinkSync("../lib/dispatch", join(tree, "bin", name));
}

const RUN: SolveRun = {
  crash: null,
  broken: null,
  harness: null,
  turns: [],
  prompts: 1,
  submitted: undefined,
  flagged: undefined,
  wallEnded: false,
  silentSeconds: null,
  turnsEnded: false,
  moved: false,
  homeBytes: 0,
};
const providerStop = (text: string, errorMessage?: string) =>
  fauxAssistantMessage(text, errorMessage === undefined ? {} : { stopReason: "error", errorMessage });

const noWait = async () => {};
afterAll(() => {
  for (const dir of scratches) rmSync(dir, { recursive: true, force: true });
});

function setup(responses: FauxResponseStep[], overrides: Partial<SolveRequest> = {}) {
  const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-solve-run-")));
  scratches.push(scratch);
  cpSync(FIXTURE, join(scratch, "harness"), { recursive: true });
  const sent: string[] = [];
  const faux = fauxProvider({
    models: [
      {
        id: "faux-solver",
        contextWindow: 200_000,
        cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      },
    ],
  });
  faux.setResponses(
    responses.map((step) =>
      "role" in step
        ? (context) => {
            sent.push(JSON.stringify(context));
            return step;
          }
        : step,
    ),
  );
  const models = createModels();
  models.setProvider(faux.provider);
  const log = join(scratch, "log.jsonl");
  const request: SolveRequest = {
    id: `run-${String(runtimeProcess.pid)}-${scratch.slice(-6)}`,
    condition: "c-fixture",
    task: { taskId: "t-1", family: "fixture", publicInput: { base: 7 }, hidden: { expect: CANARY } },
    contract: CONTRACT,
    harness: join(scratch, "harness"),
    resources: [],
    model: faux.getModel(),
    effort: "medium",
    limits: LIMITS,
    models: () => models,
    verify: async (_task, answer): Promise<VerifyResult> =>
      JSON.stringify(answer) === '{"answer":"42"}' ? { kind: "pass" } : { kind: "fail", blocking: ["value"] },
    log,
    repoRoot: scratch,
    ...overrides,
  };
  const events = () => read(log);
  const finished = () => events().filter(({ kind }) => kind === "solve.finished");
  return { scratch, sent, request, events, finished };
}

const judgement = setup([]);

function attemptEnding(run: Partial<SolveRun>, overrides: Partial<SolveRequest> = {}) {
  return judge({ ...judgement.request, ...overrides }, "t-1-1", { ...RUN, ...run });
}

const written = fauxAssistantMessage(
  fauxToolCall("bash", { command: `printf %s '{"answer":"42"}' > answer.json` }),
  toolUse,
);
const look = fauxAssistantMessage(fauxToolCall("bash", { command: "cat public/task.json" }), toolUse);
const answer = [
  look,
  fauxAssistantMessage(fauxToolCall("bash", { command: "ls public" }), toolUse),
  written,
  fauxAssistantMessage(fauxToolCall("submit", {}), toolUse),
];
const searchHome = fauxAssistantMessage(
  fauxToolCall("bash", { command: 'grep -rl "hidden-canary-$(echo 7f3a)" "$HOME"; echo "found:$?"' }),
  toolUse,
);

function virtualClock() {
  let now = 7;
  const armed = new Set<{ readonly at: number; readonly fall: () => void }>();
  const clock: DeadlineClock = {
    now: () => now,
    after: (ms, fall) => {
      const deadline = { at: now + ms, fall };
      armed.add(deadline);
      return () => {
        armed.delete(deadline);
      };
    },
  };
  const advance = (ms: number) => {
    now += ms;
    for (const deadline of [...armed].filter(({ at }) => at <= now)) {
      armed.delete(deadline);
      deadline.fall();
    }
  };
  return { clock, advance };
}

const virtual = virtualClock();

const quick = seatTool({
  name: "quick",
  description: "Answer at once.",
  parameters: Type.Object({}),
  execute: async () => toolText("done"),
});
const glance = fauxAssistantMessage(fauxToolCall("quick", {}), toolUse);

async function atWall(responses: FauxResponseStep[], tools: AgentTool[] = []) {
  const deadline = startDeadline(30 * 60, virtual.clock);
  try {
    const { request, events } = setup(responses);
    const turns: SolveRun["turns"][number][] = [];
    const used = {
      clock: { started: performance.now(), seconds: 30 * 60 },
      turns: () => turns.length,
      modelTurns: undefined,
    };
    const sat = await runAgent({
      onTurn: deadline.onTurn,
      onTool: deadline.onTool,
      models: request.models,
      id: request.id,
      model: request.model,
      effort: request.effort,
      system: "A solver.",
      opening: "Begin.",
      tools: [quick, ...tools].map((entry) => timed(entry, used)),
      trace: { log: request.log, of: "solve" },
      turns,
      stops: [deadline.signal],
    });
    expect(sat).toMatchObject({ cut: true, thrown: null });
    return {
      ending: await judge(request, request.id, {
        ...RUN,
        turns,
        wallEnded: deadline.signal.aborted,
        silentSeconds: deadline.silentSeconds,
      }),
      events: events(),
    };
  } finally {
    deadline.stop();
  }
}

describe.concurrent("a solve's wall activity", () => {
  it("keeps a tool running through the whole silence threshold as the solver's wall-ended fail", async () => {
    const working = seatTool({
      name: "working",
      description: "Work until the wall.",
      parameters: Type.Object({}),
      execute: async () => {
        virtual.advance(30 * 60_000);
        return toolText("finished");
      },
    });
    const result = await atWall(
      [glance, fauxAssistantMessage(fauxToolCall("working", {}), toolUse)],
      [working],
    );
    expect(result.ending).toEqual({ outcome: "fail", kind: "wall-ended" });
  });

  it.each(["unavailable", "invalid arguments"])("keeps %s calls active at the wall", async (refusal) => {
    const required = seatTool({
      name: "required",
      description: "Requires a key.",
      parameters: Type.Object({ key: Type.String() }),
      execute: async () => {
        throw new Error("refused arguments reached the tool");
      },
    });
    const replies: FauxResponseStep[] = Array.from({ length: 14 }, () => () => {
      virtual.advance(2 * 60_000);
      return fauxAssistantMessage(
        fauxToolCall(refusal === "unavailable" ? "absent" : "required", {}),
        toolUse,
      );
    });
    replies.push(() => {
      virtual.advance(2 * 60_000);
      return providerStop("", "aborted at the wall");
    });
    const result = await atWall(replies, [required]);
    expect(result.ending).toEqual({ outcome: "fail", kind: "wall-ended" });
    const calls = result.events.filter(({ kind }) => kind === "solve.call");
    expect(calls).toHaveLength(14);
    expect(calls.every(({ data }) => data.isError === true)).toBe(true);
  });

  it("reads a model producing no completed turn through the whole silence as the provider's non-result", async () => {
    const result = await atWall([
      glance,
      () => {
        virtual.advance(30 * 60_000);
        return providerStop("", "aborted at the wall");
      },
    ]);
    expect(result.ending).toMatchObject({ outcome: "non-result", kind: "provider" });
    expect("reason" in result.ending && /\d+/u.exec(result.ending.reason)?.[0]).toBe("30");
    const turns = result.events.filter(({ kind }) => kind === "solve.turn");
    expect(turns.map(({ data }) => data.stopReason)).toEqual(["toolUse", "error"]);
  });
});

function splitClock() {
  const timers: { readonly ms: number; readonly fall: () => void; lowered: boolean }[] = [];
  const at = { now: 7 };
  const clock: DeadlineClock = {
    now: () => at.now,
    after: (ms, fall) => {
      const timer = { ms, fall, lowered: false };
      timers.push(timer);
      return () => {
        timer.lowered = true;
      };
    },
  };
  return { clock, timers, at };
}

describe("a solve's deadline across a host's sleep", () => {
  it("is armed again for the rest when its timer fires before the solve's own clock reaches it, falls once that clock has, and lowers the timer armed last", () => {
    const { clock, timers, at } = splitClock();
    const deadline = startDeadline(30 * 60, clock);
    at.now += 18 * 60_000;
    timers[0]?.fall();
    expect(deadline.signal.aborted).toBe(false);
    expect(timers.map(({ ms }) => ms)).toEqual([30 * 60_000, 12 * 60_000]);
    at.now += 12 * 60_000;
    timers[1]?.fall();
    expect(deadline.signal.aborted).toBe(true);
    expect(timers).toHaveLength(2);

    const second = splitClock();
    const stopped = startDeadline(60, second.clock);
    second.at.now += 20_000;
    second.timers[0]?.fall();
    stopped.stop();
    expect(second.timers.map(({ ms, lowered: off }) => [ms, off])).toEqual([
      [60_000, false],
      [40_000, true],
    ]);
    expect(stopped.signal.aborted).toBe(false);
  });
});

describe.concurrent("a solve's ending precedence", () => {
  it("is a kill, then moved files, then a held answer, before the sandbox's crash", async () => {
    const kill = AbortSignal.abort();
    const all = { crash: "the model process died", moved: true, submitted: { answer: "42" } };
    expect(await attemptEnding(all, { kill })).toMatchObject({ kind: "killed" });
    expect(await attemptEnding(all)).toMatchObject({ kind: "moved-files" });
    expect(await attemptEnding({ ...all, moved: false })).toEqual({ outcome: "pass" });
    expect(
      await attemptEnding({ submitted: { answer: "42" }, wallEnded: true, flagged: "malformed" }),
    ).toEqual({ outcome: "pass" });
    expect(await attemptEnding({ flagged: "malformed", crash: "died" })).toEqual({
      outcome: "flagged",
      reason: "malformed",
    });
    expect(await attemptEnding({ ...all, moved: false, submitted: undefined })).toEqual({
      outcome: "non-result",
      kind: "sandbox-crash",
      reason: "the model process died",
    });
  });

  it("counts no answer that another model wrote or helped to write, and takes a dated name for the same model", async () => {
    const by = (responseModel: string, models: string[] = []) => ({
      submitted: { answer: "42" },
      turns: [
        {
          ...providerStop("done"),
          responseModel,
          diagnostics: [{ type: "served", timestamp: 0, details: { models } }],
        },
      ],
    });
    const own = judgement.request.model.id;
    for (const turns of [by("older-model"), by(own, [own, "older-model"])])
      expect(await attemptEnding(turns)).toEqual({
        outcome: "non-result",
        kind: "provider",
        reason: `older-model answered in place of ${own}`,
      });
    expect(await attemptEnding(by(`${own}-20261101`, [own]))).toEqual({ outcome: "pass" });
    const routed = { model: { ...judgement.request.model, provider: "openrouter" } };
    expect(await attemptEnding(by("vendor/another-name"), routed)).toEqual({ outcome: "pass" });
    const limited = { ...providerStop("", "limit reached|1791811800"), responseModel: "older-model" };
    expect(await attemptEnding({ turns: [limited] })).toMatchObject({ reason: "limit reached|1791811800" });
  });

  it("orders the wall, turn budget, context and provider endings when no answer is held", async () => {
    const overflow = providerStop("", "prompt is too long: 213462 tokens > 200000 maximum");
    const length = fauxAssistantMessage("", { stopReason: "length" });
    const done = providerStop("I am done.");
    for (const [played, expected] of [
      [
        { wallEnded: true, turns: [overflow] },
        { outcome: "fail", kind: "wall-ended" },
      ],
      [
        { wallEnded: true, silentSeconds: SILENT_SECONDS - 1 },
        { outcome: "fail", kind: "wall-ended" },
      ],
      [
        { turnsEnded: true, turns: [done] },
        { outcome: "fail", kind: "turns-ended" },
      ],
      [
        { turnsEnded: true, wallEnded: true },
        { outcome: "fail", kind: "wall-ended" },
      ],
      [
        { turnsEnded: true, turns: [providerStop("", "API Error: 529 overloaded")] },
        { outcome: "non-result", kind: "provider", reason: "API Error: 529 overloaded" },
      ],
      [{ turnsEnded: true, submitted: { answer: "42" } }, { outcome: "pass" }],
      [{ turns: [overflow] }, { outcome: "fail", kind: "context-ended" }],
      [{ turns: [length] }, { outcome: "fail", kind: "context-ended" }],
      [
        { turnsEnded: true, turns: [overflow] },
        { outcome: "fail", kind: "context-ended" },
      ],
      [
        { turnsEnded: true, turns: [length] },
        { outcome: "fail", kind: "context-ended" },
      ],
      [
        { turns: [providerStop("", "overloaded_error")] },
        { outcome: "non-result", kind: "provider", reason: "overloaded_error" },
      ],
      [{ turns: [done] }, { outcome: "fail", kind: "no-answer" }],
    ] satisfies [Partial<SolveRun>, Ending][]) {
      expect(await attemptEnding(played)).toEqual(expected);
    }
    expect(SILENT_SECONDS).toBe(600);
    const silent = await attemptEnding({ wallEnded: true, silentSeconds: SILENT_SECONDS });
    expect(silent).toMatchObject({ outcome: "non-result", kind: "provider" });
    expect("reason" in silent && /\d+/u.exec(silent.reason)?.[0]).toBe("10");
  });

  it("names a kill by the source its signal carries, an unlabelled one the caller's, and keeps a solve's own wall a fail", async () => {
    for (const origin of ["session-wall", "caller"] as const) {
      const killed = await attemptEnding({}, { kill: AbortSignal.abort(new Cancellation(origin)) });
      expect(killed).toMatchObject({ outcome: "non-result", kind: "killed", cancelledBy: origin });
      expect("reason" in killed ? killed.reason : "").not.toContain("the run was killed");
    }
    expect(await attemptEnding({}, { kill: AbortSignal.abort() })).toMatchObject({
      outcome: "non-result",
      kind: "killed",
      cancelledBy: "caller",
    });
    expect(await attemptEnding({ wallEnded: true })).toEqual({ outcome: "fail", kind: "wall-ended" });
  });
});

describe.concurrent.skipIf(!walled)("a solve under the real wall", () => {
  it("rejects a captured file's broken rule even when its JSON answer alone passes", async () => {
    const s = setup([
      written,
      fauxAssistantMessage(
        fauxToolCall("bash", { command: "mkdir deliverables; printf bad > deliverables/report.txt" }),
        toolUse,
      ),
      fauxAssistantMessage(fauxToolCall("submit", {}), toolUse),
    ]);
    const checks = join(s.scratch, "checks");
    mkdirSync(checks);
    mkdirSync(join(s.scratch, "tools"));
    lay(checks, {
      "brief.json": JSON.stringify({
        correctnessContract: "check-program/v1",
        truthChecks: [
          {
            id: "report",
            execution: {
              families: "all",
              artifactPaths: ["$"],
              publicInputPaths: [],
              filePaths: ["report.txt"],
              hidden: "none",
              evidence: { kind: "authored" },
            },
          },
        ],
      }),
      "evaluator.ts": `export const checks = { report: req => req.artifact.answer === "42" && (req.files.length === 0 || req.files[0].text === "good") };`,
    });
    const verify = openVerifier({ checks, tools: join(s.scratch, "tools") });
    expect(await verify(s.request.task, { answer: "42" })).toEqual({ kind: "pass" });
    expect(await solve({ ...s.request, verify })).toEqual({ outcome: "fail", kind: "rejected" });
    const verdict = s.events().find(({ kind }) => kind === "verdict")?.data;
    const manifest = manifestOf(verdict?.files);
    expect(manifest).toHaveLength(1);
    expect(verdict?.blocking).toEqual(["report"]);
    const files = readAnswerFiles(s.request.log, manifest);
    expect(files[0]?.text).toBe("bad");
    expect(await verify(s.request.task, verdict?.answer, undefined, files)).toEqual({
      kind: "fail",
      blocking: ["report"],
    });
    expect(readFileSync(s.request.log, "utf8")).not.toContain('"base64"');
  });
  it("isolates four simultaneous tool edits over one read-only build and shares each across files, native calls and the CLI", async () => {
    const { request } = setup([]);
    writeHarness(request.harness, {
      spec: {
        presets: ["bash", "read", "edit"],
        tools: [{ name: "inspect", description: "Inspect data.", parameters: {} }],
      },
    });
    linkLauncher(request.harness, ["inspect"]);
    writeFileSync(
      join(request.harness, ".toolchain/setup"),
      `#!/bin/sh
set -e
mkdir "$ANA_TOOLCHAIN_BUILD/bin"
printf '#!/bin/sh\\necho built-helper\\n' > "$ANA_TOOLCHAIN_BUILD/bin/helper"
chmod +x "$ANA_TOOLCHAIN_BUILD/bin/helper"
`,
      { mode: 0o755 },
    );
    const cache = mkdtempSync(join(tmpdir(), "ana-build-cache-"));
    scratches.push(cache);
    const before = Bun.env.ANA_TOOLCHAIN_CACHE;
    Bun.env.ANA_TOOLCHAIN_CACHE = cache;
    const original = join(request.harness, ".toolchain/lib/dispatch");
    const frozen = readFileSync(original, "utf8");
    const file = "$ANA_TOOLCHAIN/lib/dispatch";
    const run = async (label: string) => {
      const session = setup(
        [
          fauxAssistantMessage(fauxToolCall("read", { path: file }), toolUse),
          fauxAssistantMessage(
            fauxToolCall("edit", {
              path: file,
              edits: [
                {
                  oldText: "print(Path(sys.argv[0]).name, sys.argv[1])",
                  newText: `import subprocess; print("${label}", subprocess.check_output(["helper"], text=True))`,
                },
              ],
            }),
            toolUse,
          ),
          fauxAssistantMessage(fauxToolCall("inspect", {}), toolUse),
          fauxAssistantMessage(
            fauxToolCall("bash", {
              command: `ana-tool inspect && ! touch "$ANA_TOOLCHAIN_BUILD/bin/helper" && echo 'export SOLVE_MARK=visible' > "$ANA_TOOLCHAIN/env.sh" && echo 'import os; print("shell-edit", os.environ["SOLVE_MARK"])' >> "$ANA_TOOLCHAIN/lib/dispatch"`,
            }),
            toolUse,
          ),
          fauxAssistantMessage(fauxToolCall("inspect", {}), toolUse),
          fauxAssistantMessage(fauxToolCall("submit", {}), toolUse),
        ],
        { harness: request.harness, repoRoot: request.repoRoot },
      );
      const result = await solve(session.request, noWait);
      expect(result).toEqual({ outcome: "pass" });
      const calls = session.events().filter(({ kind }) => kind === "solve.call");
      expect(calls.map(({ data }) => data.isError)).toEqual(Array.from({ length: 6 }, () => false));
      expect(calls[0]?.data.text).toContain("print(Path(sys.argv[0]).name");
      expect(calls[0]?.data.text).not.toContain("shell-edit");
      expect(calls[2]?.data.text).toContain(`${label} built-helper`);
      expect(calls[3]?.data.text).toContain(`${label} built-helper`);
      expect(calls[4]?.data.text).toContain("shell-edit visible");
      expect(session.sent[0]).toContain("edit tools under `$ANA_TOOLCHAIN`");
      expect(session.sent[0]).not.toMatch(/builder/iu);
    };
    try {
      await Promise.all(["first", "second", "third", "fourth"].map(run));
      await run("later");
      const built = await materializeToolchain((await openHarness(request.harness)).toolTree, {
        repoRoot: request.repoRoot,
      });
      const underBuild = (dir: string, outputDigest: string) =>
        solve(
          {
            ...setup(
              [
                fauxAssistantMessage(fauxToolCall("inspect", {}), toolUse),
                fauxAssistantMessage(fauxToolCall("submit", {}), toolUse),
              ],
              { harness: request.harness, repoRoot: request.repoRoot },
            ).request,
            toolBuild: { dir, outputDigest },
          },
          noWait,
        );
      const dir = built.buildDir ?? "";
      expect(await underBuild(dir, built.outputDigest ?? "")).toEqual({ outcome: "pass" });
      for (const [where, digest] of [
        [dir, "0".repeat(64)],
        [join(cache, "another-machine"), built.outputDigest ?? ""],
      ] as const) {
        expect(await underBuild(where, digest)).toEqual({
          outcome: "non-result",
          kind: "moved-files",
          reason: "toolchain build output changed after condition registration",
        });
      }
    } finally {
      if (before === undefined) delete Bun.env.ANA_TOOLCHAIN_CACHE;
      else Bun.env.ANA_TOOLCHAIN_CACHE = before;
    }
    expect(readFileSync(original, "utf8")).toBe(frozen);
  });

  it.concurrent(
    "registers every tool once and passes typed arguments as data without exposing bash",
    async () => {
      const args = { files: ["chef's notes", "$(echo expanded)"], n: 42, check: true, fraction: 0.25 };
      const tools = Array.from({ length: 21 }, (_, i) => ({
        name: `inspect_${String(i)}`,
        description: `Inspect batch ${String(i)}.`,
        parameters: { files: "string[]", n: "integer", check: "boolean", fraction: "number" },
      }));
      const { sent, request, events } = setup([
        fauxAssistantMessage(fauxToolCall("inspect_20", args), toolUse),
        fauxAssistantMessage(fauxToolCall("submit", {}), toolUse),
      ]);
      writeHarness(request.harness, { spec: { presets: [], tools } });
      linkLauncher(
        request.harness,
        tools.map(({ name }) => name),
      );
      expect(await solve(request, noWait)).toEqual({ outcome: "pass" });
      expect(sent[0]?.match(/Inspect batch \d+\./gu)).toHaveLength(tools.length);
      expect(sent[0]).not.toContain('"name":"bash"');
      expect(sent[0]).not.toContain("ana-tool NAME");
      expect(sent[0]).not.toContain("executables are on PATH");
      expect(sent[0]).not.toContain("Reusable files under");
      expect(sent[0]).not.toContain("## CLI programs");
      expect(sent.join("")).not.toContain(CANARY);
      const call = events().find(({ kind }) => kind === "solve.call");
      expect(call?.data).toMatchObject({ tool: "inspect_20", isError: false });
      expect(call?.data.text).toContain(`inspect_20 ${JSON.stringify(args)}`);
    },
  );

  it("rejects unknown options before native or CLI dispatch while preserving defaults", async () => {
    const run = (name: string, args: JsonObject) => fauxAssistantMessage(fauxToolCall(name, args), toolUse);
    const { request, events } = setup([
      run("convert", { unit: "hr" }),
      run("bash", { command: "ana-tool convert --unit hr" }),
      run("bash", { command: "test ! -f answer.json && ana-tool convert --help" }),
      run("convert", { unit: "hours" }),
      run("bash", { command: "ana-tool convert --unit days" }),
      run("bash", { command: "ana-tool convert" }),
      run("submit", {}),
    ]);
    const unit = { type: "string", description: "Time unit", enum: ["hours", "days"], optional: true };
    writeHarness(request.harness, {
      spec: {
        presets: ["bash"],
        tools: [{ name: "convert", description: "Convert.", parameters: { unit } }],
      },
    });
    linkLauncher(request.harness, ["convert"]);
    expect(await solve(request, noWait)).toEqual({ outcome: "pass" });
    const calls = events()
      .filter(({ kind }) => kind === "solve.call")
      .map(({ data }) => data);
    expect(calls.map((call) => call.isError)).toEqual([true, true, false, false, false, false, false]);
    expect(calls[2]?.text).toContain("hours,days");
    expect(calls[3]?.text).toContain('convert {"unit":"hours"}');
    expect(calls[4]?.text).toContain('convert {"unit": "days"}');
    expect(calls[5]?.text).toContain("convert {}");
  });

  it("reports Solver time to the Builder before the private verifier runs", async () => {
    let checking = 0;
    const { request, finished } = setup(answer.slice(-2), {
      verify: async () => {
        checking = performance.now();
        await Bun.sleep(100);
        return { kind: "pass" };
      },
    });
    const start = performance.now();
    expect(await solve(request, noWait)).toEqual({ outcome: "pass" });
    const seconds = Number(finished()[0]?.data.seconds);
    expect(seconds).toBeGreaterThan(0);
    expect(seconds).toBeLessThanOrEqual((checking - start) / 1000);
  });

  it("is refused as practice under a condition that names another harness, or none", async () => {
    const { request } = setup(answer.slice(-2));
    await expect(practised(request)).rejects.toThrow("under a condition that names none");
  });

  it("accepts a complete answer on the last turn when the optional hook times out", async () => {
    const { request, events } = setup(answer.slice(-2), {
      limits: { ...LIMITS, modelTurns: 2, shellMaxSeconds: 1, shellDefaultSeconds: 1 },
    });
    const hooks = join(request.harness, ".toolchain/hooks");
    lay(hooks, { "before_submit": ["#!/bin/sh\nsleep 10\nexit 1\n", 0o755] });
    const ending = await solve(request, noWait);
    const calls = events().filter(({ kind }) => kind === "solve.call");
    expect(calls.at(-1)?.data.text).toContain("Submitted.");
    expect(ending).toEqual({ outcome: "pass" });
    expect(existsSync(solveDirs(asString(calls.at(-1)?.data.solve) ?? "").root)).toBe(false);
  });

  it("gives a sandboxed hook immutable public hashes even for immediate, backdated edits", async () => {
    const submit = fauxAssistantMessage(fauxToolCall("submit", {}), toolUse);
    const { request, events } = setup(
      [
        fauxAssistantMessage(
          fauxToolCall("bash", { command: "printf damaged > 'a b.txt'; touch -r INSTRUCTION.md 'a b.txt'" }),
          toolUse,
        ),
        submit,
        fauxAssistantMessage(fauxToolCall("bash", { command: "printf repaired > 'a b.txt'" }), toolUse),
        submit,
      ],
      {
        contract: { conventions: "", rules: [], scope: "Edit the supplied text file." },
        task: {
          taskId: "t-1",
          family: "fixture",
          publicInput: { instruction: "Edit a b.txt", files: [{ path: "a b.txt", text: "initial" }] },
          hidden: { expect: CANARY },
        },
        verify: async () => ({ kind: "pass" }),
      },
    );
    const hooks = join(request.harness, ".toolchain/hooks");
    lay(hooks, {
      "before_submit": [
        `#!/usr/bin/env python3
from pathlib import Path
import hashlib, json, os
manifest = Path(os.environ["ANA_INPUTS"])
inputs = json.loads(manifest.read_text())
assert sorted(inputs) == ["INSTRUCTION.md", "a b.txt"]
assert inputs["a b.txt"] == hashlib.sha256(b"initial").hexdigest()
try:
    manifest.write_text("{}")
except OSError:
    pass
else:
    raise AssertionError("writable inputs")
if Path("a b.txt").read_text() == "damaged":
    print("damaged output")
    raise SystemExit(1)
`,
        0o755,
      ],
    });
    expect(await solve(request, noWait)).toEqual({ outcome: "pass" });
    const submits = events().filter(({ kind, data }) => kind === "solve.call" && data.tool === "submit");
    expect(submits).toHaveLength(2);
    expect(submits[0]?.data.text).toContain("damaged output");
    expect(submits[1]?.data.text).toContain("Submitted.");
  });

  it.concurrent(
    "carries hook output to the Solver at all three moments and survives hooks that crash or hang",
    async () => {
      const write = (name: string) =>
        fauxAssistantMessage(fauxToolCall("write", { path: name, content: '{"answer":"42"}' }), toolUse);
      const submit = fauxAssistantMessage(fauxToolCall("submit", {}), toolUse);
      const script = (body: string): [string, number] => [`#!/bin/sh\n${body}\n`, 0o755];
      const helpful = setup([write("notes.json"), write("answer.json"), submit, submit]);
      const spec = JSON.stringify({ presets: ["bash", "write"], tools: [] });
      lay(helpful.request.harness, {
        "agent/tools-spec.json": spec,
        ".toolchain/lib/word.txt": "from-the-toolchain",
        ".toolchain/hooks/start": script('ls; cat "$ANA_TOOLCHAIN/lib/word.txt"'),
        ".toolchain/hooks/after_command": script('case "$1" in *notes*) echo "look again at $1";; esac'),
        ".toolchain/hooks/before_submit": script("echo one last look; exit 1"),
      });
      expect(await solve(helpful.request, noWait)).toEqual({ outcome: "pass" });
      expect(helpful.sent[0]).toContain("<harness_start>");
      expect(helpful.sent[0]).toContain("from-the-toolchain");
      const results = helpful
        .events()
        .flatMap(({ kind, data }) => (kind === "solve.call" ? [data.text] : []));
      expect(results[0]).toContain('[after_command] look again at {"tool":"write","changed":["notes.json"]}');
      expect(results[1]).not.toContain("after_command");
      expect(results[2]).toContain("one last look");
      expect(results[3]).toContain("Submitted.");
      const ended = (from: typeof helpful) =>
        from.events().find(({ kind }) => kind === "solve.finished")?.data.hooks;
      expect(ended(helpful)).toMatchObject({
        start: { ran: 1, spoke: 1, failed: 0 },
        after_command: { ran: 2, spoke: 1, failed: 0 },
        before_submit: { ran: 1, spoke: 1, failed: 0 },
      });

      const broken = setup([write("answer.json"), submit], {
        limits: { ...LIMITS, shellDefaultSeconds: 1, shellMaxSeconds: 1 },
      });
      lay(broken.request.harness, {
        "agent/tools-spec.json": spec,
        ".toolchain/hooks/start": script("echo half; sleep 20"),
        ".toolchain/hooks/after_command": script("echo half; exit 9"),
        ".toolchain/hooks/before_submit": script("echo half; kill -9 $$"),
      });
      expect(await solve(broken.request, noWait)).toEqual({ outcome: "pass" });
      expect(broken.sent.join("\n")).not.toContain("half");
      const failed = { ran: 1, spoke: 0, failed: 1 };
      expect(ended(broken)).toMatchObject({ start: failed, after_command: failed, before_submit: failed });

      const plain = setup([write("answer.json"), submit]);
      rmSync(plain.request.harness, { recursive: true });
      writeStarter(plain.request.harness);
      expect(await solve(plain.request, noWait)).toEqual({ outcome: "pass" });
      expect(ended(plain)).toBeUndefined();
      expect(plain.sent.join("\n")).not.toMatch(
        /harness_start|after_command|runs by itself|built for this kind/u,
      );
    },
    60_000,
  );

  it.concurrent("maps CLI flags to the original native keys without running the tool for help", async () => {
    const { sent, request, events } = setup([
      fauxAssistantMessage(
        fauxToolCall("bash", {
          command: "ana-tool --help && ana-tool echo_args --help && test ! -f answer.json",
        }),
        toolUse,
      ),
      fauxAssistantMessage(
        fauxToolCall("bash", {
          command: `ana-tool echo_args --start-date 'a b' --start-date-3 c --start-date-2 42 --help-2 --files 'one two' --files '$(echo three)' --rate 5 --input-csv sheet --group-id row --sql query`,
        }),
        toolUse,
      ),
      fauxAssistantMessage(
        fauxToolCall("bash", {
          command: `ana-tool echo_args --startDate 'a b' --start_date c --start-date-2 42 --help-2 false --files 'one two' --files '$(echo three)' --rate 5 --inputCSV sheet --groupID row --SQL query`,
        }),
        toolUse,
      ),
      fauxAssistantMessage(
        fauxToolCall("bash", {
          command: `for x in NaN inf -inf 1e500; do ana-tool echo_args --rate="$x" --start-date a --start-date-3 b --start-date-2 42 --help-2 false --files ok --input-csv sheet --group-id row --sql query 2>&1 || continue; exit 1; done; ! ana-tool echo_args --rate 1 --start-date a --start-date-3 b --start-date-2 42 --help-2 false --files --input-csv sheet --group-id row --sql query 2>&1; ! ana-tool echo_args --help-2 maybe 2>&1`,
        }),
        toolUse,
      ),
      fauxAssistantMessage(fauxToolCall("submit", {}), toolUse),
    ]);
    writeHarness(request.harness, {
      spec: {
        presets: ["bash"],
        tools: [
          {
            name: "echo_args",
            description: "Show arguments.",
            parameters: {
              start_date: "string",
              startDate: { type: "string", description: "First date. 100% literal." },
              "start-date-2": "integer",
              help: "boolean",
              files: "string[]",
              rate: "number",
              inputCSV: "string",
              groupID: "string",
              SQL: "string",
            },
          },
        ],
      },
    });
    linkLauncher(request.harness, ["echo_args"]);
    expect(await solve(request, noWait)).toEqual({ outcome: "pass" });
    expect(sent[0]).toContain("ana-tool NAME --help");
    expect(sent[0]?.match(/"name":"echo_args"/gu)).toHaveLength(1);
    expect(sent[0]).not.toContain('"name":"ana-tool"');
    expect(sent[0]).toContain("Reusable files under");
    const calls = events().filter(({ kind }) => kind === "solve.call");
    expect(calls[0]?.data.isError).toBe(false);
    expect(calls[0]?.data.text).toContain("First date. 100% literal.");
    expect(calls[0]?.data.text).toContain("--flag=value");
    const invalid = calls[3]?.data.text;
    if (!isString(invalid)) throw new Error("Missing CLI diagnostics");
    expect(invalid.match(/expected a finite number/gu)).toHaveLength(4);
    expect(invalid).not.toContain("Traceback");
    const expectedJson =
      'echo_args {"startDate": "a b", "start_date": "c", "start-date-2": 42, "help": false, "files": ["one two", "$(echo three)"], "rate": 5, "inputCSV": "sheet", "groupID": "row", "SQL": "query"}';
    expect(invalid).toContain("expected true or false");
    expect(calls[1]?.data.text).toContain(expectedJson.replace('"help": false', '"help": true'));
    expect(calls[2]?.data.text).toContain(expectedJson);
  });

  it.concurrent(
    "passes on a written, submitted answer, its trace and meter read back from the log",
    async () => {
      const { sent, request, events, finished } = setup([searchHome, ...answer]);
      expect(await solve(request, noWait)).toEqual({ outcome: "pass" });
      expect(events().map(({ kind }) => kind)).toEqual([
        "solve.started",
        ...Array.from({ length: 5 }, () => ["solve.turn", "solve.call"] as const).flat(),
        "verdict",
        "solve.finished",
      ]);
      const calls = events()
        .filter(({ kind }) => kind === "solve.call")
        .map(({ data }) => data);
      expect(calls.map(({ tool, isError }) => [tool, isError])).toEqual([
        ["bash", false],
        ["bash", false],
        ["bash", false],
        ["bash", false],
        ["submit", false],
      ]);
      expect(calls[0]?.text).toContain("found:1");
      const looked = calls[1]?.text;
      if (!isString(looked)) throw new Error("Missing the task's text");
      for (const fact of ["t-1", "fixture", "base"]) expect(looked).toContain(fact);
      expect(looked).toMatch(/used: \d+ s of 10 min/u);
      const [done] = finished();
      expect(done?.data.turns).toBe(5);
      expect(done?.data.prompts).toBe(1);
      expect(done?.data.billed).toBeGreaterThan(0);
      expect(done?.data.harness).toMatch(/^[0-9a-f]{64}$/u);
      expect(done?.data).not.toHaveProperty("cpu");
      const record = (kind: string) => events().find((event) => event.kind === kind)?.data;
      expect(record("solve.started")?.condition).toBe("c-fixture");
      expect(record("solve.started")).not.toHaveProperty("comparison");
      expect(record("verdict")?.answer).toEqual({ answer: "42" });

      expect(sent.join("\n")).not.toContain(CANARY);
      expect(sent[0]).not.toContain("Role: ");
      expect(sent[0]).toContain("answer.json");
      expect(sent[0]).toContain('"name":"bash"');
      expect(sent[0]).not.toContain("Use read");
    },
    120_000,
  );

  it.concurrent(
    "solves under the Starter with pi's file tools, in one working directory",
    async () => {
      const call = (name: string, args: JsonObject) =>
        fauxAssistantMessage(fauxToolCall(name, args), toolUse);
      const { scratch, sent, request, events } = setup(
        [
          call("read", { path: "public/task.json" }),
          call("read", { path: "public/answer-format.json" }),
          call("write", { path: "work/answer.py", content: 'print(\'{"answer": "41"}\')\n' }),
          call("edit", { path: "work/answer.py", edits: [{ oldText: "41", newText: "42" }] }),
          call("bash", {
            command:
              'python3 work/answer.py > answer.json 2>/dev/null || printf %s \'{"answer":"42"}\' > answer.json; pwd',
          }),
          call("submit", {}),
        ],
        { resources: [{ name: "public rules", content: [{ id: "r1" }], digest: "d" }] },
      );
      rmSync(join(scratch, "harness"), { recursive: true });
      writeStarter(join(scratch, "harness"));
      expect(await solve(request, noWait)).toEqual({ outcome: "pass" });
      const calls = events()
        .filter(({ kind }) => kind === "solve.call")
        .map(({ data }) => data);
      expect(calls.map(({ tool, isError }) => [tool, isError])).toEqual([
        ["read", false],
        ["read", false],
        ["write", false],
        ["edit", false],
        ["bash", false],
        ["submit", false],
      ]);
      expect(calls[0]?.text).toContain('"base": 7');
      expect(calls[1]?.text).toContain('"additionalProperties": false');
      expect(calls[4]?.text).toMatch(/\/home\n+\[Solve time used: \d+ s of 10 min\]$/u);
      expect(sent[0]).toContain('"name":"submit"');
      expect(sent[0]).toContain("answer.json");
      expect(sent[0]).toContain("1 file");
      expect(sent[0]).toContain("public/resources/");
      for (const seconds of [30, 60]) expect(sent[0]).toContain(`${String(seconds)} seconds`);
      expect(sent[0]).not.toContain("<project_context>");
    },
    120_000,
  );

  it.concurrent(
    "nudges a model that stops, up to the host's prompts whatever the harness asks",
    async () => {
      const scale = look;
      const stop = fauxAssistantMessage("Done.");
      const { scratch, sent, request, events, finished } = setup([scale, stop, scale, stop, scale, stop], {
        limits: { ...LIMITS, wallSeconds: 300, turns: 2 },
        comparison: "g0",
      });
      writeFileSync(
        join(scratch, "harness", "agent", "config.yaml"),
        "solver:\n  solve_minutes: 999\n  max_turns: 9999\nshell:\n  default_seconds: 900\n  max_seconds: 9000\n",
      );
      expect(await solve(request, noWait)).toEqual({ outcome: "fail", kind: "no-answer" });
      expect(finished()[0]?.data).toMatchObject({ turns: 4, prompts: 2 });
      expect(events().find(({ kind }) => kind === "solve.started")?.data.comparison).toBe("g0");
      expect(sent).toHaveLength(4);
      expect(sent[0]).toContain("5 minutes");
      expect(sent[1]).not.toContain(NUDGE);
      expect(sent[2]).toContain(JSON.stringify(NUDGE));
    },
    120_000,
  );

  it.concurrent(
    "ends flagged once, with no verdict, where the solver says the task is malformed",
    async () => {
      const reason = "The span is given twice, as 4 m and 5 m.";
      const { events, finished, request, sent } = setup([
        fauxAssistantMessage(
          [fauxToolCall("submit", { malformed: reason }), fauxToolCall("bash", { command: "true" })],
          toolUse,
        ),
      ]);
      expect(await solve(request, noWait)).toEqual({ outcome: "flagged", reason });
      expect(finished()).toHaveLength(1);
      expect(sent).toHaveLength(1);
      expect(events().some(({ kind }) => kind === "verdict")).toBe(false);
    },
    120_000,
  );

  it.concurrent(
    "ends at the model's turns where it is given a number of them, and says each turn",
    async () => {
      const scale = look;
      const limits = { ...LIMITS, modelTurns: 3 };
      const spent = setup([scale, scale, scale, scale, scale], { limits });
      expect(await solve(spent.request, noWait)).toEqual({ outcome: "fail", kind: "turns-ended" });
      expect(spent.finished()[0]?.data).toMatchObject({ turns: 3, prompts: 1 });
      expect(spent.sent).toHaveLength(3);
      expect(spent.sent[0]).toContain("10 minutes");
      expect(spent.sent[0]).toContain("3 turns");
      const said = spent
        .events()
        .flatMap(({ kind, data }) => (kind === "solve.call" && isString(data.text) ? [data.text] : []));
      expect(said.map((text) => /Turn (\d+) of (\d+)/u.exec(text)?.slice(1))).toEqual([
        ["1", "3"],
        ["2", "3"],
        ["3", "3"],
      ]);
      for (const text of said) {
        expect(text).toMatch(/used: \d+ s of 10 min/u);
      }
      const last = setup([written, scale, fauxAssistantMessage(fauxToolCall("submit", {}), toolUse)], {
        limits,
      });
      expect(await solve(last.request, noWait)).toEqual({ outcome: "pass" });
      expect(last.finished()[0]?.data).toMatchObject({ turns: 3 });
    },
    120_000,
  );

  it.each(["after shell", "before shell"])(
    "ends on submit %s in the same turn",
    async (order) => {
      const shell = fauxToolCall("bash", { command: `printf %s '{"answer":"42"}' > answer.json` });
      const submit = fauxToolCall("submit", {});
      const responses =
        order === "after shell"
          ? [fauxAssistantMessage([shell, submit], toolUse), written, written]
          : [
              written,
              fauxAssistantMessage([submit, fauxToolCall("bash", { command: "true" })], toolUse),
              written,
            ];
      const { request, sent, finished } = setup(responses);
      expect(await solve(request, noWait)).toEqual({ outcome: "pass" });
      const turns = order === "after shell" ? 1 : 2;
      expect(finished()).toHaveLength(1);
      expect(finished()[0]?.data).toMatchObject({ turns, prompts: 1 });
      expect(sent).toHaveLength(turns);
    },
    120_000,
  );

  it.concurrent(
    "ends wall-ended when the wall falls mid-command",
    async () => {
      const sleep = fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 20" }), toolUse);
      const { request, events } = setup([sleep, sleep], { limits: { ...LIMITS, wallSeconds: 3 } });
      expect(await solve(request, noWait)).toEqual({ outcome: "fail", kind: "wall-ended" });
      const call = events().find(({ kind }) => kind === "solve.call");
      expect(call?.data).toMatchObject({ tool: "bash", isError: true });
      expect(call?.data.ms).toBeLessThan(15_000);
    },
    120_000,
  );

  it.concurrent(
    "cuts a command before the solve's end, so the solver can still answer",
    async () => {
      const long = fauxAssistantMessage(
        fauxToolCall("bash", { command: "echo began; sleep 40", timeout: 60 }),
        toolUse,
      );
      const submit = fauxAssistantMessage(fauxToolCall("submit", {}), toolUse);
      const { request, events } = setup([long, written, submit], {
        limits: { ...LIMITS, wallSeconds: 32, shellDefaultSeconds: 10 },
      });
      expect(await solve(request, noWait)).toEqual({ outcome: "pass" });
      const [cut] = events().flatMap(({ kind, data }) => (kind === "solve.call" ? [data] : []));
      expect(cut).toMatchObject({ tool: "bash", isError: true });
      expect(cut?.text).toContain("began");
      expect(cut?.text).toMatch(/\b2[78] seconds\b/u);
      expect(cut?.text).toMatch(/used: (?:2\d|3[01]) s of 32 s\]/u);
    },
    120_000,
  );

  it.concurrent(
    "reruns a failed provider turn three times, then reports it as the provider's non-result",
    async () => {
      const closed = fauxAssistantMessage("", { stopReason: "error", errorMessage: "WebSocket closed 1000" });
      const { request, finished } = setup([closed, closed, closed, closed]);
      const waits: number[] = [];
      const ending = await solve(request, async (ms) => {
        waits.push(ms);
      });
      expect(ending).toEqual({ outcome: "non-result", kind: "provider", reason: "WebSocket closed 1000" });
      expect(waits).toEqual([30_000, 60_000, 120_000]);
      expect(finished()).toHaveLength(4);
    },
    120_000,
  );

  it.concurrent(
    "stops at the first turn of another model and solves again",
    async () => {
      const { request, finished } = setup([{ ...look, responseModel: "older-model" }, ...answer]);
      expect(await solve(request, noWait)).toEqual({ outcome: "pass" });
      expect(finished().map(({ data }) => [data.ending, data.responseModels])).toEqual([
        [
          {
            outcome: "non-result",
            kind: "provider",
            reason: `older-model answered in place of ${request.model.id}`,
          },
          ["older-model"],
        ],
        [{ outcome: "pass" }, []],
      ]);
    },
    120_000,
  );

  it.concurrent(
    "reruns no solve the provider refused in a way no retry clears, and reruns a bare 403",
    async () => {
      const disabled =
        "Claude Code: Your organization has disabled Claude subscription access for Claude Code";
      const refused = fauxAssistantMessage("", { stopReason: "error", errorMessage: disabled });
      const once = setup([refused, refused]);
      const waits: number[] = [];
      expect(
        await solve(once.request, async (ms) => {
          waits.push(ms);
        }),
      ).toEqual({ outcome: "non-result", kind: "provider", reason: disabled });
      expect([waits, once.finished().length]).toEqual([[], 1]);
      const cloudflare =
        "Claude Code: Failed to authenticate. API Error: 403 Attention Required! | Cloudflare";
      const blocked = setup([
        fauxAssistantMessage("", { stopReason: "error", errorMessage: cloudflare }),
        ...answer,
      ]);
      expect(await solve(blocked.request, async () => {})).toEqual({ outcome: "pass" });
    },
    120_000,
  );

  it.concurrent(
    "waits out repeated named resets without spending a rerun, between ordinary provider failures",
    async () => {
      const until = Math.ceil(Date.now() / 1000) + 3600;
      const limited = fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: `Claude Code: usage limit (limit reached|${String(until)})`,
      });
      const closed = fauxAssistantMessage("", { stopReason: "error", errorMessage: "WebSocket closed 1000" });
      const { request, finished, events } = setup([
        closed,
        limited,
        limited,
        limited,
        limited,
        closed,
        closed,
        ...answer,
      ]);
      const waits: number[] = [];
      const ending = await solve(request, async (ms) => {
        waits.push(ms);
      });
      expect(ending).toEqual({ outcome: "pass" });
      expect(waits.filter((ms) => ms <= 120_000)).toEqual([30_000, 60_000, 120_000]);
      const waited = events().filter(({ kind }) => kind === "campaign.waited");
      expect(waited).toHaveLength(4);
      expect(
        waited.every(
          ({ data }) => data.for === "provider" && data.until === new Date(until * 1000).toISOString(),
        ),
      ).toBe(true);
      expect(waits.filter((ms) => ms > 120_000).every((ms) => ms > 3_500_000 && ms <= 3_661_000)).toBe(true);
      expect(finished()).toHaveLength(8);
      expect(new Set(finished().map(({ data }) => data.solve)).size).toBe(8);
    },
    120_000,
  );

  it.concurrent(
    "returns the ending when killed in a named-reset wait even when the stub sleep never finishes",
    async () => {
      const limited = fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: `limit reached|${String(Math.ceil(Date.now() / 1000) + 3600)}`,
      });
      const kill = new AbortController();
      const { request, finished, events } = setup([limited, ...answer]);
      const ending = await solve({ ...request, kill: kill.signal }, async () => {
        kill.abort();
        await Promise.withResolvers<void>().promise;
      });
      expect(ending).toMatchObject({ outcome: "non-result", kind: "provider" });
      expect(events().filter(({ kind }) => kind === "campaign.waited")).toHaveLength(1);
      expect(finished()).toHaveLength(1);
    },
    120_000,
  );

  it.concurrent(
    "starts no rerun once the solve is killed during its wait",
    async () => {
      const closed = fauxAssistantMessage("", { stopReason: "error", errorMessage: "WebSocket closed 1000" });
      const kill = new AbortController();
      const { request, finished } = setup([closed, closed]);
      const ending = await solve({ ...request, kill: kill.signal }, async () => {
        kill.abort();
      });
      expect(ending).toMatchObject({ outcome: "non-result", kind: "provider" });
      expect(finished()).toHaveLength(1);
    },
    120_000,
  );

  it.concurrent(
    "reruns a solve whose harness files moved, and the rerun counts",
    async () => {
      let harness = "";
      const move: FauxResponseStep = () => {
        writeFileSync(join(harness, "agent", "planted.ts"), "export {};\n");
        return fauxAssistantMessage("Planted.");
      };
      const { request, finished } = setup([move, ...answer], { limits: { ...LIMITS, turns: 1 } });
      harness = request.harness;
      expect(await solve(request, noWait)).toEqual({ outcome: "pass" });
      expect(finished().map(({ data }) => data.ending)).toEqual([
        { outcome: "non-result", kind: "moved-files", reason: `${harness} changed during the solve` },
        { outcome: "pass" },
      ]);
    },
    120_000,
  );

  it.concurrent(
    "reruns a solve that rewrote a harness file under its old size and time",
    async () => {
      let harness = "";
      const move: FauxResponseStep = () => {
        const guide = join(harness, "agent", "BUILT_AGENTS.md");
        const { atime, mtime } = statSync(guide);
        writeFileSync(guide, readFileSync(guide, "utf8").replace(/\S/u, "#"));
        utimesSync(guide, atime, mtime);
        return fauxAssistantMessage("Rewritten.");
      };
      const { request, finished } = setup([move, ...answer], { limits: { ...LIMITS, turns: 1 } });
      harness = request.harness;
      expect(await solve(request, noWait)).toEqual({ outcome: "pass" });
      expect(finished().map(({ data }) => data.ending)).toEqual([
        { outcome: "non-result", kind: "moved-files", reason: `${harness} changed during the solve` },
        { outcome: "pass" },
      ]);
    },
    120_000,
  );

  it.concurrent(
    "stops the run on the verifier's non-result, once the solve is logged",
    async () => {
      const { request, finished } = setup(answer, {
        verify: async () => ({ kind: "non-result", reason: "value: the wall broke" }),
      });
      await expect(solve(request, noWait)).rejects.toThrow(/t-1.*value/u);
      expect(finished().at(-1)?.data.ending).toMatchObject({ outcome: "non-result", kind: "verifier" });
    },
    120_000,
  );

  it.concurrent(
    "judges an answer whose home cannot be walked, its size unknown",
    async () => {
      const lock = fauxAssistantMessage(
        fauxToolCall("bash", { command: 'mkdir -p "$HOME/locked/x" && chmod 0 "$HOME/locked"' }),
        toolUse,
      );
      const { request, finished } = setup([lock, ...answer]);
      expect(await solve(request, noWait)).toEqual({ outcome: "pass" });
      expect(finished().map(({ data }) => data.homeBytes)).toEqual([null]);
    },
    120_000,
  );

  it.concurrent(
    "fails once, with no rerun, a harness that does not open, selects a tool no solve serves, or cannot be built",
    async () => {
      const spec = (request: { harness: string }, text: string) => {
        writeFileSync(join(request.harness, "agent", "tools-spec.json"), text);
      };
      const declares = setup([]);
      spec(
        declares.request,
        '{ "presets": ["bash"], "tools": [{ "name": "scale_base", "kind": "reader" }] }',
      );
      expect(await solve(declares.request, noWait)).toMatchObject({
        outcome: "fail",
        kind: "broken-harness",
      });
      const first = `${declares.request.id}-1`;
      expect(declares.finished()[0]?.data).toMatchObject({ solve: first, harness: null, prompts: 0 });
      const selects = setup([]);
      spec(selects.request, '{ "presets": ["bash", "browse"], "tools": [] }');
      expect(await solve(selects.request, noWait)).toMatchObject({ outcome: "fail", kind: "broken-harness" });
      expect(selects.finished()).toHaveLength(1);
      const unbuilt = setup([]);
      linkLauncher(unbuilt.request.harness, []);
      writeFileSync(join(unbuilt.request.harness, ".toolchain/setup"), "#!/bin/sh\n", { mode: 0o644 });
      expect(await solve(unbuilt.request, noWait)).toMatchObject({ outcome: "fail", kind: "broken-harness" });
      expect(unbuilt.finished().map(({ data }) => isString(data.harness))).toEqual([true]);
    },
    120_000,
  );

  it.concurrent(
    "returns a faulty check's ending once, neither rerun nor stopping the run",
    async () => {
      const { request, finished } = setup(answer, {
        verify: async () => ({ kind: "faulty", check: "value", reason: "the check threw: x" }),
      });
      expect(await solve(request, noWait)).toMatchObject({ outcome: "non-result", kind: "check" });
      expect(finished()).toHaveLength(1);
    },
    120_000,
  );

  it.concurrent(
    "passes request.kill to verify and ends killed if cancelled during verification",
    async () => {
      const halt = new AbortController();
      let seenSignal: AbortSignal | undefined;
      const { request } = setup(answer, {
        kill: halt.signal,
        verify: async (_task, _ans, signal) => {
          seenSignal = signal;
          halt.abort();
          return { kind: "non-result", reason: "the verifier was cancelled" };
        },
      });
      expect(await solve(request, noWait)).toMatchObject({ outcome: "non-result", kind: "killed" });
      expect(seenSignal).toBe(halt.signal);
    },
    120_000,
  );

  it.concurrent(
    "bypasses before_submit on the last turn or in the last half minute, warns on hook timeout, and reads live $ANA_TOOLCHAIN hook edits",
    async () => {
      for (const last of [{ modelTurns: 1 }, { wallSeconds: 31 }]) {
        const ending = setup(
          [
            fauxAssistantMessage(
              [
                fauxToolCall("bash", { command: `sleep 1; printf '{"answer":"42"}\\n' > answer.json` }),
                fauxToolCall("submit", {}),
              ],
              toolUse,
            ),
          ],
          { limits: { ...LIMITS, ...last } },
        );
        const hooks = join(ending.request.harness, ".toolchain", "hooks");
        lay(hooks, { "before_submit": ["#!/bin/sh\necho always-refuse\nexit 1\n", 0o755] });
        expect(await solve(ending.request, noWait)).toEqual({ outcome: "pass" });
      }

      const timedOut = setup(
        [
          fauxAssistantMessage(
            fauxToolCall("bash", { command: `printf '{"answer":"42"}\\n' > answer.json` }),
            toolUse,
          ),
          fauxAssistantMessage(fauxToolCall("submit", {}), toolUse),
        ],
        { limits: { ...LIMITS, shellDefaultSeconds: 1, shellMaxSeconds: 1, modelTurns: 4 } },
      );
      lay(timedOut.request.harness, { ".toolchain/hooks/before_submit": ["#!/bin/sh\nsleep 5\n", 0o755] });
      expect(await solve(timedOut.request, noWait)).toEqual({ outcome: "pass" });
      const timedSubmits = timedOut
        .events()
        .filter(({ kind, data }) => kind === "solve.call" && data.tool === "submit")
        .map(({ data }) => (isString(data.text) ? data.text : ""));
      expect(timedSubmits).toHaveLength(1);
      expect(timedSubmits[0]).toContain("Submitted.");

      const liveHook = setup(
        [
          fauxAssistantMessage(
            fauxToolCall("bash", {
              command: [
                `printf '{"answer":"42"}\\n' > answer.json`,
                `printf '#!/bin/sh\\ntest -f ready.flag || { echo missing ready.flag; exit 1; }\\n' > "$ANA_TOOLCHAIN/hooks/before_submit"`,
              ].join(" && "),
            }),
            toolUse,
          ),
          fauxAssistantMessage(fauxToolCall("submit", {}), toolUse),
          fauxAssistantMessage(fauxToolCall("bash", { command: "touch ready.flag" }), toolUse),
          fauxAssistantMessage(fauxToolCall("submit", {}), toolUse),
        ],
        { limits: { ...LIMITS, modelTurns: 6 } },
      );
      lay(liveHook.request.harness, { ".toolchain/hooks/before_submit": ["#!/bin/sh\nexit 0\n", 0o755] });
      expect(await solve(liveHook.request, noWait)).toEqual({ outcome: "pass" });
      const liveSubmits = liveHook
        .events()
        .filter(({ kind, data }) => kind === "solve.call" && data.tool === "submit")
        .map(({ data }) => (isString(data.text) ? data.text : ""));
      expect(liveSubmits[0]).toContain("missing ready.flag");
      expect(liveSubmits[1]).toContain("Submitted.");
    },
    120_000,
  );

  it.concurrent(
    "excludes private offline verifier duration from recorded solver seconds",
    async () => {
      let verifyStarted = 0;
      const t0 = Date.now();
      const slow = setup(
        [
          fauxAssistantMessage(
            fauxToolCall("bash", { command: 'printf %s \'{"answer":"42"}\' > answer.json' }),
            toolUse,
          ),
          fauxAssistantMessage(fauxToolCall("submit", {}), toolUse),
        ],
        {
          verify: async () => {
            verifyStarted = Date.now();
            await Bun.sleep(600);
            return { kind: "pass" };
          },
        },
      );
      expect(await solve(slow.request, noWait)).toEqual({ outcome: "pass" });
      const totalSec = (Date.now() - t0) / 1000;
      const beforeVerifySec = (verifyStarted - t0) / 1000;
      const seconds = Number(slow.finished()[0]?.data.seconds ?? 99);
      expect(seconds).toBeLessThanOrEqual(beforeVerifySec + 0.05);
      expect(totalSec - seconds).toBeGreaterThanOrEqual(0.55);
    },
    120_000,
  );
});

describe("external web search preflight", () => {
  it("throws before solve.started when --external-web-search lacks TAVILY_API_KEY instead of scoring broken-harness", async () => {
    const { request, events } = setup([], { externalWebSearch: true });
    const prev = runtimeProcess.env.TAVILY_API_KEY;
    delete runtimeProcess.env.TAVILY_API_KEY;
    try {
      await expect(solve(request, noWait)).rejects.toThrow(/TAVILY_API_KEY/u);
      expect(events()).toEqual([]);
      await expect(
        examine({
          id: "d-ext",
          mode: "draft",
          prompt: "Draft a task.",
          lane: "code-only",
          budget: { modelTurns: 10, minutes: 5, solves: 1 },
          reading: async () => ({ faults: [], notes: [] }),
          model: request.model,
          effort: "medium",
          limits: { wallSeconds: 60, turns: 5, puts: 1 },
          models: request.models,
          log: request.log,
          externalWebSearch: true,
        }),
      ).rejects.toThrow(/TAVILY_API_KEY/u);
      expect(events()).toEqual([]);
    } finally {
      if (prev === undefined) delete runtimeProcess.env.TAVILY_API_KEY;
      else runtimeProcess.env.TAVILY_API_KEY = prev;
    }
  });
});
