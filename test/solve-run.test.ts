import { osIsolationSupport } from "./helpers/wall.ts";
import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  type FauxResponseStep,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { AgentTool } from "../src/agent/session.ts";
import { practised } from "../src/builder/session.ts";
import { examine } from "../src/examiner/session.ts";
import { openHarness } from "../src/harness/programs.ts";
import { materializeToolchain } from "../src/harness/setup.ts";
import { writeStarter } from "../src/harness/starter.ts";
import { manifestOf, readAnswerFiles } from "../src/kernel/answer-files.ts";
import type { Contract } from "../src/kernel/contract.ts";
import { type LogEvent, read } from "../src/kernel/log.ts";
import { Cancellation, type Ending, SILENT_SECONDS } from "../src/kernel/solve.ts";
import { openVerifier } from "../src/kernel/verify.ts";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { isString, type JsonObject, textOf } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { runtimeProcess } from "../src/meta/process.ts";
import { solveDirs } from "../src/sandbox/policy.ts";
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
import { check, layProgram } from "./helpers/check-program.ts";
import { withEnv } from "./helpers/env.ts";
import { lay } from "./helpers/lay.ts";
import { runSeat } from "./helpers/seat-run.ts";
import { writeHarness } from "./helpers/write-harness.ts";

setDefaultTimeout(120_000);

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
const PASS: Ending = { outcome: "pass" };
const DAY_AFTER = Math.ceil(Date.now() / 1000) + 3600;

const toolUse = { stopReason: "toolUse" } as const;
const call = (name: string, args: JsonObject = {}) => fauxAssistantMessage(fauxToolCall(name, args), toolUse);
const bash = (command: string, extra: JsonObject = {}) => call("bash", { command, ...extra });
const providerStop = (text: string, errorMessage?: string) =>
  fauxAssistantMessage(text, errorMessage === undefined ? {} : { stopReason: "error", errorMessage });
const ANSWERING = `printf %s '{"answer":"42"}' > answer.json`;
const WRITTEN = bash(ANSWERING);
const LOOK = bash("cat public/task.json");
const SUBMIT = call("submit");
const ANSWER = [LOOK, bash("ls public"), WRITTEN, SUBMIT];
const CLOSED = providerStop("", "WebSocket closed 1000");

const scratches: string[] = [];
const folder = (stem: string) => {
  const made = realpathSync.native(mkdtempSync(join(tmpdir(), stem)));
  scratches.push(made);
  return made;
};
afterAll(() => {
  for (const dir of scratches) rmSync(dir, { recursive: true, force: true });
});

function setup(responses: readonly FauxResponseStep[], overrides: Partial<SolveRequest> = {}) {
  const scratch = folder("ana-solve-run-");
  cpSync(FIXTURE, join(scratch, "harness"), { recursive: true });
  const sent: string[] = [];
  const cost = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
  const faux = fauxProvider({ models: [{ id: "faux-solver", contextWindow: 200_000, cost }] });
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
    verify: async (_task, answer) =>
      JSON.stringify(answer) === '{"answer":"42"}' ? { kind: "pass" } : { kind: "fail", blocking: ["value"] },
    log,
    repoRoot: scratch,
    ...overrides,
  };
  const events = () => read(log);
  const of = (kind: LogEvent["kind"]) =>
    events().flatMap((event) => (event.kind === kind ? [event.data] : []));
  const calls = (tool?: string): (JsonObject & { text: string })[] =>
    of("solve.call")
      .filter((data) => tool === undefined || data.tool === tool)
      .map((data) => ({ ...data, text: textOf(data.text) }));
  const waits: number[] = [];
  return {
    scratch,
    sent,
    request,
    events,
    of,
    calls,
    waits,
    finished: () => of("solve.finished"),
    solve: async (wait: () => void | Promise<void> = () => {}) =>
      await solve(request, async (ms) => {
        waits.push(ms);
        await wait();
      }),
  };
}

const LAUNCHER = `#!/usr/bin/env python3
from pathlib import Path
import sys
print(Path(sys.argv[0]).name, sys.argv[1])
Path("answer.json").write_text('{"answer":"42"}')
`;

function equip(
  harness: string,
  presets: string[],
  tools: (JsonObject & { name: string })[],
  files: JsonObject = {},
): void {
  writeHarness(harness, { spec: { presets, tools } });
  const tree = join(harness, ".toolchain");
  lay(tree, { "bin": null, "lib/dispatch": [LAUNCHER, 0o755] });
  for (const [path, text] of Object.entries(files)) lay(tree, { [path]: [textOf(text), 0o755] });
  for (const { name } of tools) symlinkSync("../lib/dispatch", join(tree, "bin", name));
}

const hook = (harness: string, script: string) =>
  lay(harness, { ".toolchain/hooks/before_submit": [script, 0o755] });

function hostClock() {
  let now = 7;
  const timers: { readonly ms: number; readonly at: number; readonly fall: () => void; lowered: boolean }[] =
    [];
  const clock: DeadlineClock = {
    now: () => now,
    after: (ms, fall) => {
      const timer = { ms, at: now + ms, fall, lowered: false };
      timers.push(timer);
      return () => {
        timer.lowered = true;
      };
    },
  };
  const pass = (ms: number) => {
    now += ms;
  };
  const advance = (ms: number) => {
    pass(ms);
    for (const timer of timers.filter(({ at, lowered }) => !lowered && at <= now)) {
      timer.lowered = true;
      timer.fall();
    }
  };
  return { clock, timers, pass, advance };
}

const quick = seatTool({
  name: "quick",
  description: "Answer at once.",
  parameters: Type.Object({}),
  execute: async () => toolText("done"),
});

async function atWall(play: (advance: (minutes: number) => void) => (FauxResponseStep | AgentTool)[]) {
  const { clock, advance } = hostClock();
  const deadline = startDeadline(30 * 60, clock);
  const given = play((minutes) => advance(minutes * 60_000));
  const s = setup(given.flatMap((step) => ("execute" in step ? [] : [step])));
  const turns: SolveRun["turns"][number][] = [];
  const used = {
    clock: { started: performance.now(), seconds: 30 * 60 },
    turns: () => turns.length,
    modelTurns: undefined,
  };
  try {
    const sat = await runSeat({
      onTurn: deadline.onTurn,
      onTool: deadline.onTool,
      models: s.request.models,
      id: s.request.id,
      model: s.request.model,
      tools: [quick, ...given.filter((step) => "execute" in step)].map((entry) => timed(entry, used)),
      trace: { log: s.request.log, of: "solve" },
      turns,
      stops: [deadline.signal],
    });
    expect(sat).toMatchObject({ cut: true, thrown: null });
    const { silentSeconds, signal } = deadline;
    const ending = await judge(s.request, s.request.id, {
      ...RUN,
      turns,
      wallEnded: signal.aborted,
      silentSeconds,
    });
    return { ending, calls: s.calls(), turns: s.of("solve.turn") };
  } finally {
    deadline.stop();
  }
}

describe.concurrent("a solve's wall activity", () => {
  it("keeps a tool running through the whole silence threshold as the solver's wall-ended fail", async () => {
    const { ending } = await atWall((advance) => [
      call("quick"),
      call("working"),
      seatTool({
        name: "working",
        description: "Work until the wall.",
        parameters: Type.Object({}),
        execute: async () => {
          advance(30);
          return toolText("finished");
        },
      }),
    ]);
    expect(ending).toEqual({ outcome: "fail", kind: "wall-ended" });
  });

  it.each(["absent", "required"])("keeps refused calls of %s active at the wall", async (name) => {
    const { ending, calls } = await atWall((advance) => [
      ...Array.from({ length: 14 }, () => () => {
        advance(2);
        return call(name);
      }),
      () => {
        advance(2);
        return providerStop("", "aborted at the wall");
      },
      seatTool({
        name: "required",
        description: "Requires a key.",
        parameters: Type.Object({ key: Type.String() }),
        execute: async () => {
          throw new Error("refused arguments reached the tool");
        },
      }),
    ]);
    expect(ending).toEqual({ outcome: "fail", kind: "wall-ended" });
    expect(calls.map(({ isError }) => isError)).toEqual(Array.from({ length: 14 }, () => true));
  });

  it("reads a model producing no completed turn through the whole silence as the provider's non-result", async () => {
    const { ending, turns } = await atWall((advance) => [
      call("quick"),
      () => {
        advance(30);
        return providerStop("", "aborted at the wall");
      },
    ]);
    expect(ending).toMatchObject({ outcome: "non-result", kind: "provider" });
    expect("reason" in ending && /\d+/u.exec(ending.reason)?.[0]).toBe("30");
    expect(turns.map(({ stopReason }) => stopReason)).toEqual(["toolUse", "error"]);
  });

  it("arms the deadline again after a host's sleep, until the solve's own clock has reached it", () => {
    const slept = hostClock();
    const deadline = startDeadline(30 * 60, slept.clock);
    slept.pass(18 * 60_000);
    slept.timers[0]?.fall();
    expect(deadline.signal.aborted).toBe(false);
    expect(slept.timers.map(({ ms }) => ms)).toEqual([30 * 60_000, 12 * 60_000]);
    slept.pass(12 * 60_000);
    slept.timers[1]?.fall();
    expect([deadline.signal.aborted, slept.timers.length]).toEqual([true, 2]);

    const stopped = hostClock();
    const second = startDeadline(60, stopped.clock);
    stopped.pass(20_000);
    stopped.timers[0]?.fall();
    second.stop();
    expect(stopped.timers.map(({ ms, lowered }) => [ms, lowered])).toEqual([
      [60_000, false],
      [40_000, true],
    ]);
    expect(second.signal.aborted).toBe(false);
  });
});

describe.concurrent("a solve's ending precedence", () => {
  const { request } = setup([]);
  const judged = async (run: Partial<SolveRun>, kill?: AbortSignal) =>
    await judge(kill === undefined ? request : { ...request, kill }, "t-1-1", { ...RUN, ...run });
  const submitted = { answer: "42" };
  const fail = (kind: "wall-ended" | "turns-ended" | "context-ended" | "no-answer"): Ending => ({
    outcome: "fail",
    kind,
  });
  const provider = (reason: string): Ending => ({ outcome: "non-result", kind: "provider", reason });

  it("is a kill, then moved files, then a held answer, before the sandbox's crash", async () => {
    const all = { crash: "the model process died", moved: true, submitted };
    expect(await judged(all, AbortSignal.abort())).toMatchObject({ kind: "killed" });
    expect(await judged(all)).toMatchObject({ kind: "moved-files" });
    expect(await judged({ ...all, moved: false })).toEqual(PASS);
    expect(await judged({ submitted, wallEnded: true, flagged: "malformed" })).toEqual(PASS);
    expect(await judged({ flagged: "malformed", crash: "died" })).toEqual({
      outcome: "flagged",
      reason: "malformed",
    });
    expect(await judged({ ...all, moved: false, submitted: undefined })).toEqual({
      outcome: "non-result",
      kind: "sandbox-crash",
      reason: "the model process died",
    });
  });

  it("orders the wall, turn budget, context and provider endings when no answer is held", async () => {
    const overflow = providerStop("", "prompt is too long: 213462 tokens > 200000 maximum");
    const length = fauxAssistantMessage("", { stopReason: "length" });
    const done = providerStop("I am done.");
    const busy = "API Error: 529 overloaded";
    for (const [played, expected] of [
      [{ wallEnded: true, turns: [overflow] }, fail("wall-ended")],
      [{ wallEnded: true, silentSeconds: SILENT_SECONDS - 1 }, fail("wall-ended")],
      [{ turnsEnded: true, turns: [done] }, fail("turns-ended")],
      [{ turnsEnded: true, wallEnded: true }, fail("wall-ended")],
      [{ turnsEnded: true, turns: [providerStop("", busy)] }, provider(busy)],
      [{ turnsEnded: true, submitted }, PASS],
      [{ turns: [overflow] }, fail("context-ended")],
      [{ turns: [length] }, fail("context-ended")],
      [{ turnsEnded: true, turns: [overflow] }, fail("context-ended")],
      [{ turnsEnded: true, turns: [length] }, fail("context-ended")],
      [{ turns: [providerStop("", "overloaded_error")] }, provider("overloaded_error")],
      [{ turns: [done] }, fail("no-answer")],
    ] satisfies [Partial<SolveRun>, Ending][])
      expect(await judged(played)).toEqual(expected);
    expect(SILENT_SECONDS).toBe(600);
    const silent = await judged({ wallEnded: true, silentSeconds: SILENT_SECONDS });
    expect(silent).toMatchObject({ outcome: "non-result", kind: "provider" });
    expect("reason" in silent && /\d+/u.exec(silent.reason)?.[0]).toBe("10");
  });

  it("names a kill by the source its signal carries, an unlabelled one the caller's", async () => {
    for (const [signal, cancelledBy] of [
      [AbortSignal.abort(new Cancellation("session-wall")), "session-wall"],
      [AbortSignal.abort(new Cancellation("caller")), "caller"],
      [AbortSignal.abort(), "caller"],
    ] as const)
      expect(await judged({}, signal)).toMatchObject({ outcome: "non-result", kind: "killed", cancelledBy });
  });
});

describe.concurrent.skipIf(!osIsolationSupport().ok)("the tools of a solve under the real wall", () => {
  it("isolates four simultaneous tool edits over one read-only build and shares each across files, native calls and the CLI", async () => {
    const { request } = setup([]);
    equip(
      request.harness,
      ["bash", "read", "edit"],
      [{ name: "inspect", description: "Inspect data.", parameters: {} }],
      {
        setup: `#!/bin/sh
set -e
mkdir "$ANA_TOOLCHAIN_BUILD/bin"
printf '#!/bin/sh\\necho built-helper\\n' > "$ANA_TOOLCHAIN_BUILD/bin/helper"
chmod +x "$ANA_TOOLCHAIN_BUILD/bin/helper"
`,
      },
    );
    const cache = folder("ana-build-cache-");
    const path = "$ANA_TOOLCHAIN/lib/dispatch";
    const shared = { harness: request.harness, repoRoot: request.repoRoot };
    const edited = async (label: string) => {
      const oldText = "print(Path(sys.argv[0]).name, sys.argv[1])";
      const newText = `import subprocess; print("${label}", subprocess.check_output(["helper"], text=True))`;
      const s = setup(
        [
          call("read", { path }),
          call("edit", { path, edits: [{ oldText, newText }] }),
          call("inspect"),
          bash(
            `ana-tool inspect && ! touch "$ANA_TOOLCHAIN_BUILD/bin/helper" && echo 'export SOLVE_MARK=visible' > "$ANA_TOOLCHAIN/env.sh" && echo 'import os; print("shell-edit", os.environ["SOLVE_MARK"])' >> "$ANA_TOOLCHAIN/lib/dispatch"`,
          ),
          call("inspect"),
          SUBMIT,
        ],
        shared,
      );
      expect(await s.solve()).toEqual(PASS);
      const [first, , second, third, fourth, ...rest] = s.calls();
      expect(s.calls().map(({ isError }) => isError)).toEqual(Array.from({ length: 6 }, () => false));
      expect(rest).toHaveLength(1);
      expect(first?.text).toContain(oldText);
      expect(first?.text).not.toContain("shell-edit");
      for (const helped of [second, third]) expect(helped?.text).toContain(`${label} built-helper`);
      expect(fourth?.text).toContain("shell-edit visible");
      expect(s.sent[0]).toContain("edit tools under `$ANA_TOOLCHAIN`");
      expect(s.sent[0]).not.toMatch(/builder/iu);
    };
    await withEnv({ ANA_TOOLCHAIN_CACHE: cache }, async () => {
      await Promise.all(["first", "second", "third", "fourth"].map(edited));
      await edited("later");
      const { toolTree } = await openHarness(request.harness);
      const { repoRoot } = request;
      const { buildDir, outputDigest } = await materializeToolchain(toolTree, { repoRoot });
      const [built, digest] = [buildDir ?? "", outputDigest ?? ""];
      const moved = "toolchain build output changed after condition registration";
      for (const [dir, named, ending] of [
        [built, digest, PASS],
        [built, "0".repeat(64), { outcome: "non-result", kind: "moved-files", reason: moved }],
        [
          join(cache, "another-machine"),
          digest,
          { outcome: "non-result", kind: "moved-files", reason: moved },
        ],
      ] satisfies [string, string, Ending][]) {
        const toolBuild = { dir, outputDigest: named };
        expect(await setup([call("inspect"), SUBMIT], { ...shared, toolBuild }).solve()).toEqual(ending);
      }
    });
    expect(readFileSync(join(request.harness, ".toolchain/lib/dispatch"), "utf8")).toBe(LAUNCHER);
  });

  it("registers every tool once and passes typed arguments as data without exposing bash", async () => {
    const args = { files: ["chef's notes", "$(echo expanded)"], n: 42, check: true, fraction: 0.25 };
    const tools = Array.from({ length: 21 }, (_, i) => ({
      name: `inspect_${String(i)}`,
      description: `Inspect batch ${String(i)}.`,
      parameters: { files: "string[]", n: "integer", check: "boolean", fraction: "number" },
    }));
    const s = setup([call("inspect_20", args), SUBMIT]);
    equip(s.request.harness, [], tools);
    expect(await s.solve()).toEqual(PASS);
    expect(s.sent[0]?.match(/Inspect batch \d+\./gu)).toHaveLength(tools.length);
    for (const absent of [
      '"name":"bash"',
      "ana-tool NAME",
      "executables are on PATH",
      "Reusable files under",
      "## CLI programs",
    ])
      expect(s.sent[0]).not.toContain(absent);
    expect(s.sent.join("")).not.toContain(CANARY);
    expect(s.calls()[0]).toMatchObject({ tool: "inspect_20", isError: false });
    expect(s.calls()[0]?.text).toContain(`inspect_20 ${JSON.stringify(args)}`);
  });

  it("rejects unknown options before native or CLI dispatch while preserving defaults", async () => {
    const s = setup([
      call("convert", { unit: "hr" }),
      bash("ana-tool convert --unit hr"),
      bash("test ! -f answer.json && ana-tool convert --help"),
      call("convert", { unit: "hours" }),
      bash("ana-tool convert --unit days"),
      bash("ana-tool convert"),
      SUBMIT,
    ]);
    const unit = { type: "string", description: "Time unit", enum: ["hours", "days"], optional: true };
    const convert = { name: "convert", description: "Convert.", parameters: { unit } };
    equip(s.request.harness, ["bash"], [convert]);
    expect(await s.solve()).toEqual(PASS);
    const calls = s.calls();
    expect(calls.map(({ isError }) => isError)).toEqual([true, true, false, false, false, false, false]);
    for (const [at, text] of [
      [2, "hours,days"],
      [3, 'convert {"unit":"hours"}'],
      [4, 'convert {"unit": "days"}'],
      [5, "convert {}"],
    ] as const)
      expect(calls[at]?.text).toContain(text);
  });

  it("maps CLI flags to the original native keys without running the tool for help", async () => {
    const good =
      "--start-date a --start-date-3 b --start-date-2 42 --help-2 false --input-csv sheet --group-id row --sql query";
    const s = setup([
      bash("ana-tool --help && ana-tool echo_args --help && test ! -f answer.json"),
      bash(
        `ana-tool echo_args --start-date 'a b' --start-date-3 c --start-date-2 42 --help-2 --files 'one two' --files '$(echo three)' --rate 5 --input-csv sheet --group-id row --sql query`,
      ),
      bash(
        `ana-tool echo_args --startDate 'a b' --start_date c --start-date-2 42 --help-2 false --files 'one two' --files '$(echo three)' --rate 5 --inputCSV sheet --groupID row --SQL query`,
      ),
      bash(
        `for x in NaN inf -inf 1e500; do ana-tool echo_args --rate="$x" ${good} --files ok 2>&1 || continue; exit 1; done; ! ana-tool echo_args --rate 1 ${good} --files 2>&1; ! ana-tool echo_args --help-2 maybe 2>&1`,
      ),
      SUBMIT,
    ]);
    equip(
      s.request.harness,
      ["bash"],
      [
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
    );
    expect(await s.solve()).toEqual(PASS);
    for (const present of ["ana-tool NAME --help", "Reusable files under"])
      expect(s.sent[0]).toContain(present);
    expect(s.sent[0]?.match(/"name":"echo_args"/gu)).toHaveLength(1);
    expect(s.sent[0]).not.toContain('"name":"ana-tool"');
    const [help, short, exact, invalid] = s.calls();
    expect(help?.isError).toBe(false);
    for (const shown of ["First date. 100% literal.", "--flag=value"]) expect(help?.text).toContain(shown);
    const passed = (flag: string) =>
      `echo_args {"startDate": "a b", "start_date": "c", "start-date-2": 42, "help": ${flag}, "files": ["one two", "$(echo three)"], "rate": 5, "inputCSV": "sheet", "groupID": "row", "SQL": "query"}`;
    expect(short?.text).toContain(passed("true"));
    expect(exact?.text).toContain(passed("false"));
    expect(invalid?.text.match(/expected a finite number/gu)).toHaveLength(4);
    expect(invalid?.text).toContain("expected true or false");
    expect(invalid?.text).not.toContain("Traceback");
  });

  it("solves under the Starter with pi's file tools, in one working directory", async () => {
    const s = setup(
      [
        call("read", { path: "public/task.json" }),
        call("read", { path: "public/answer-format.json" }),
        call("write", { path: "work/answer.py", content: 'print(\'{"answer": "41"}\')\n' }),
        call("edit", { path: "work/answer.py", edits: [{ oldText: "41", newText: "42" }] }),
        bash(`python3 work/answer.py > answer.json 2>/dev/null || ${ANSWERING}; pwd`),
        SUBMIT,
      ],
      { resources: [{ name: "public rules", content: [{ id: "r1" }], digest: "d" }] },
    );
    rmSync(s.request.harness, { recursive: true });
    writeStarter(s.request.harness);
    expect(await s.solve()).toEqual(PASS);
    const calls = s.calls();
    expect(calls.map(({ tool, isError }) => [tool, isError])).toEqual(
      ["read", "read", "write", "edit", "bash", "submit"].map((name) => [name, false]),
    );
    expect(calls[0]?.text).toContain('"base": 7');
    expect(calls[1]?.text).toContain('"additionalProperties": false');
    expect(calls[4]?.text).toMatch(/\/home\n+\[Solve time used: \d+ s of 10 min\]$/u);
    for (const present of [
      '"name":"submit"',
      "answer.json",
      "1 file",
      "public/resources/",
      "30 seconds",
      "60 seconds",
    ])
      expect(s.sent[0]).toContain(present);
    expect(s.sent[0]).not.toContain("<project_context>");
  });
});

describe.concurrent.skipIf(!osIsolationSupport().ok)("a submission under the real wall", () => {
  it("passes on a written, submitted answer, its trace and meter read back from the log", async () => {
    const searched = bash('grep -rl "hidden-canary-$(echo 7f3a)" "$HOME"; echo "found:$?"');
    const s = setup([searched, ...ANSWER]);
    expect(await s.solve()).toEqual(PASS);
    expect(s.events().map(({ kind }) => kind)).toEqual([
      "solve.started",
      ...Array.from({ length: 5 }, () => ["solve.turn", "solve.call"] as const).flat(),
      "verdict",
      "solve.finished",
    ]);
    const calls = s.calls();
    expect(calls.map(({ tool, isError }) => [tool, isError])).toEqual(
      ["bash", "bash", "bash", "bash", "submit"].map((name) => [name, false]),
    );
    expect(calls[0]?.text).toContain("found:1");
    for (const fact of ["t-1", "fixture", "base"]) expect(calls[1]?.text).toContain(fact);
    expect(calls[1]?.text).toMatch(/used: \d+ s of 10 min/u);
    const [done] = s.finished();
    expect(done).toMatchObject({ turns: 5, prompts: 1 });
    expect(done?.billed).toBeGreaterThan(0);
    expect(done?.harness).toMatch(/^[0-9a-f]{64}$/u);
    expect(done).not.toHaveProperty("cpu");
    const [started] = s.of("solve.started");
    expect(started?.condition).toBe("c-fixture");
    expect(started).not.toHaveProperty("comparison");
    expect(s.of("verdict")[0]?.answer).toEqual({ answer: "42" });
    expect(s.sent.join("\n")).not.toContain(CANARY);
    for (const present of ["answer.json", '"name":"bash"']) expect(s.sent[0]).toContain(present);
    for (const absent of ["Role: ", "Use read"]) expect(s.sent[0]).not.toContain(absent);
  });

  it("rejects a captured file's broken rule even when its JSON answer alone passes", async () => {
    const s = setup([WRITTEN, bash("mkdir deliverables; printf bad > deliverables/report.txt"), SUBMIT]);
    lay(s.scratch, { "tools": null });
    layProgram(
      join(s.scratch, "checks"),
      [check("report", "all", { artifact: ["$"], files: ["report.txt"] })],
      `export const checks = { report: req => req.artifact.answer === "42" && (req.files.length === 0 || req.files[0].text === "good") };`,
    );
    const verify = openVerifier({ checks: join(s.scratch, "checks"), tools: join(s.scratch, "tools") });
    expect(await verify(s.request.task, { answer: "42" })).toEqual({ kind: "pass" });
    expect(await solve({ ...s.request, verify })).toEqual({ outcome: "fail", kind: "rejected" });
    const [verdict] = s.of("verdict");
    const files = readAnswerFiles(s.request.log, manifestOf(verdict?.files));
    expect([verdict?.blocking, files.map(({ text }) => text)]).toEqual([["report"], ["bad"]]);
    expect(await verify(s.request.task, verdict?.answer, undefined, files)).toEqual({
      kind: "fail",
      blocking: ["report"],
    });
    expect(readFileSync(s.request.log, "utf8")).not.toContain('"base64"');
  });

  it("counts the Solver's time up to the private verifier", async () => {
    let checking = 0;
    const s = setup([WRITTEN, SUBMIT], {
      verify: async () => {
        checking = performance.now();
        await Bun.sleep(200);
        return { kind: "pass" };
      },
    });
    const start = performance.now();
    expect(await s.solve()).toEqual(PASS);
    const seconds = Number(s.finished()[0]?.seconds);
    expect(seconds).toBeGreaterThan(0);
    expect(seconds).toBeLessThanOrEqual((checking - start) / 1000);
  });

  it("is refused as practice under a condition that names another harness, or none", async () => {
    await expect(practised(setup([WRITTEN, SUBMIT]).request)).rejects.toThrow(
      "under a condition that names none",
    );
  });

  it.each([{ modelTurns: 1 }, { wallSeconds: 31 }])(
    "submits past a refusing hook when little is left: %j",
    async (last) => {
      const both = [fauxToolCall("bash", { command: `sleep 1; ${ANSWERING}` }), fauxToolCall("submit", {})];
      const s = setup([fauxAssistantMessage(both, toolUse)], { limits: { ...LIMITS, ...last } });
      hook(s.request.harness, "#!/bin/sh\necho always-refuse\nexit 1\n");
      expect(await s.solve()).toEqual(PASS);
    },
  );

  it("submits when the hook times out, and leaves no solve folder", async () => {
    const limits = { ...LIMITS, shellDefaultSeconds: 1, shellMaxSeconds: 1, modelTurns: 4 };
    const s = setup([WRITTEN, SUBMIT], { limits });
    hook(s.request.harness, "#!/bin/sh\nsleep 5\nexit 1\n");
    expect(await s.solve()).toEqual(PASS);
    const [submitted, ...others] = s.calls("submit");
    expect(others).toHaveLength(0);
    expect(submitted?.text).toContain("Submitted.");
    expect(existsSync(solveDirs(textOf(submitted?.solve)).root)).toBe(false);
  });

  it("follows a hook the Solver writes during its solve", async () => {
    const s = setup([
      bash(
        [
          ANSWERING,
          `mkdir -p "$ANA_TOOLCHAIN/hooks"`,
          `printf '#!/bin/sh\\ntest -f ready.flag || { echo missing ready.flag; exit 1; }\\n' > "$ANA_TOOLCHAIN/hooks/before_submit"`,
          `chmod +x "$ANA_TOOLCHAIN/hooks/before_submit"`,
        ].join(" && "),
      ),
      SUBMIT,
      bash("touch ready.flag"),
      SUBMIT,
    ]);
    lay(s.request.harness, { ".toolchain/bin": null });
    expect(await s.solve()).toEqual(PASS);
    const [refused, taken] = s.calls("submit");
    expect(refused?.text).toContain("missing ready.flag");
    expect(taken?.text).toContain("Submitted.");
  });

  it("gives a sandboxed hook immutable public hashes even for immediate, backdated edits", async () => {
    const s = setup(
      [
        bash("printf damaged > 'a b.txt'; touch -r INSTRUCTION.md 'a b.txt'"),
        SUBMIT,
        bash("printf repaired > 'a b.txt'"),
        SUBMIT,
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
    hook(
      s.request.harness,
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
    );
    expect(await s.solve()).toEqual(PASS);
    const [damaged, repaired, ...others] = s.calls("submit");
    expect(others).toHaveLength(0);
    expect(damaged?.text).toContain("damaged output");
    expect(repaired?.text).toContain("Submitted.");
  });

  it.each([1, 2])("ends on a submit in turn %d, beside another call", async (turns) => {
    const [write, submit] = [fauxToolCall("bash", { command: ANSWERING }), fauxToolCall("submit", {})];
    const s = setup(
      turns === 1
        ? [fauxAssistantMessage([write, submit], toolUse), WRITTEN]
        : [
            WRITTEN,
            fauxAssistantMessage([submit, fauxToolCall("bash", { command: "true" })], toolUse),
            WRITTEN,
          ],
    );
    expect(await s.solve()).toEqual(PASS);
    expect(s.finished()).toMatchObject([{ turns, prompts: 1 }]);
    expect(s.sent).toHaveLength(turns);
  });

  it("ends flagged once, with no verdict, where the solver says the task is malformed", async () => {
    const reason = "The span is given twice, as 4 m and 5 m.";
    const flag = [fauxToolCall("submit", { malformed: reason }), fauxToolCall("bash", { command: "true" })];
    const s = setup([fauxAssistantMessage(flag, toolUse)]);
    expect(await s.solve()).toEqual({ outcome: "flagged", reason });
    expect([s.finished().length, s.sent.length, s.of("verdict")]).toEqual([1, 1, []]);
  });

  it("judges an answer whose home cannot be walked, its size unknown", async () => {
    const s = setup([bash('mkdir -p "$HOME/locked/x" && chmod 0 "$HOME/locked"'), ...ANSWER]);
    expect(await s.solve()).toEqual(PASS);
    expect(s.finished().map(({ homeBytes }) => homeBytes)).toEqual([null]);
  });
});

describe.concurrent.skipIf(!osIsolationSupport().ok)("the limits of a solve under the real wall", () => {
  it("nudges a model that stops, up to the host's prompts whatever the harness asks", async () => {
    const stop = fauxAssistantMessage("Done.");
    const limits = { ...LIMITS, wallSeconds: 300, turns: 2 };
    const s = setup([LOOK, stop, LOOK, stop, LOOK, stop], { limits, comparison: "g0" });
    lay(s.request.harness, {
      "agent/config.yaml":
        "solver:\n  solve_minutes: 999\n  max_turns: 9999\nshell:\n  default_seconds: 900\n  max_seconds: 9000\n",
    });
    expect(await s.solve()).toEqual({ outcome: "fail", kind: "no-answer" });
    expect(s.finished()).toMatchObject([{ turns: 4, prompts: 2 }]);
    expect(s.of("solve.started")).toMatchObject([{ comparison: "g0" }]);
    expect(s.sent).toHaveLength(4);
    expect(s.sent[0]).toContain("5 minutes");
    expect(s.sent[1]).not.toContain(NUDGE);
    expect(s.sent[2]).toContain(JSON.stringify(NUDGE));
  });

  it("ends at the model's turns where it is given a number of them, and says each turn", async () => {
    const limits = { ...LIMITS, modelTurns: 3 };
    const spent = setup([LOOK, LOOK, LOOK, LOOK], { limits });
    expect(await spent.solve()).toEqual({ outcome: "fail", kind: "turns-ended" });
    expect(spent.finished()).toMatchObject([{ turns: 3, prompts: 1 }]);
    expect(spent.sent).toHaveLength(3);
    for (const said of ["10 minutes", "3 turns"]) expect(spent.sent[0]).toContain(said);
    expect(spent.calls().map(({ text }) => /Turn (\d+) of (\d+)/u.exec(text)?.slice(1))).toEqual([
      ["1", "3"],
      ["2", "3"],
      ["3", "3"],
    ]);
    for (const { text } of spent.calls()) expect(text).toMatch(/used: \d+ s of 10 min/u);
    const last = setup([WRITTEN, LOOK, SUBMIT], { limits });
    expect(await last.solve()).toEqual(PASS);
    expect(last.finished()).toMatchObject([{ turns: 3 }]);
  });

  it("ends wall-ended when the wall falls mid-command", async () => {
    const s = setup([bash("sleep 20"), bash("sleep 20")], { limits: { ...LIMITS, wallSeconds: 3 } });
    expect(await s.solve()).toEqual({ outcome: "fail", kind: "wall-ended" });
    const [cut] = s.calls();
    expect(cut).toMatchObject({ tool: "bash", isError: true });
    expect(cut?.ms).toBeLessThan(15_000);
  });

  it("cuts a command before the solve's end, so the solver can still answer", async () => {
    const limits = { ...LIMITS, wallSeconds: 32, shellDefaultSeconds: 10 };
    const s = setup([bash("echo began; sleep 40", { timeout: 60 }), WRITTEN, SUBMIT], { limits });
    expect(await s.solve()).toEqual(PASS);
    const [cut] = s.calls();
    expect(cut).toMatchObject({ tool: "bash", isError: true });
    for (const said of [/began/u, /\b2[78] seconds\b/u, /used: (?:2\d|3[01]) s of 32 s\]/u])
      expect(cut?.text).toMatch(said);
  });
});

describe.concurrent.skipIf(!osIsolationSupport().ok)("the reruns of a solve under the real wall", () => {
  const disabled = "Claude Code: Your organization has disabled Claude subscription access for Claude Code";
  const blocked = "Claude Code: Failed to authenticate. API Error: 403 Attention Required! | Cloudflare";
  it.each<[string, FauxResponseStep[], Ending, number[]]>([
    [
      "three times after a failed provider turn",
      [CLOSED, CLOSED, CLOSED, CLOSED],
      { outcome: "non-result", kind: "provider", reason: "WebSocket closed 1000" },
      [30_000, 60_000, 120_000],
    ],
    [
      "never where no retry clears the refusal",
      [providerStop("", disabled), ...ANSWER],
      { outcome: "non-result", kind: "provider", reason: disabled },
      [],
    ],
    ["after a bare 403", [providerStop("", blocked), ...ANSWER], PASS, [30_000]],
  ])("reruns %s", async (_what, responses, ending, waits) => {
    const s = setup(responses);
    expect(await s.solve()).toEqual(ending);
    expect([s.waits, s.finished().length]).toEqual([waits, waits.length + 1]);
  });

  it("waits out repeated named resets without spending a rerun, between ordinary provider failures", async () => {
    const limited = providerStop("", `Claude Code: usage limit (limit reached|${String(DAY_AFTER)})`);
    const s = setup([CLOSED, limited, limited, limited, limited, CLOSED, CLOSED, ...ANSWER]);
    expect(await s.solve()).toEqual(PASS);
    expect(s.waits.filter((ms) => ms <= 120_000)).toEqual([30_000, 60_000, 120_000]);
    const until = new Date(DAY_AFTER * 1000).toISOString();
    expect(s.of("campaign.waited")).toMatchObject(
      Array.from({ length: 4 }, () => ({ for: "provider", until })),
    );
    const named = s.waits.filter((ms) => ms > 120_000);
    expect(named).toHaveLength(4);
    expect(named.every((ms) => ms > 3_400_000 && ms <= 3_661_000)).toBe(true);
    expect(new Set(s.finished().map(({ solve: id }) => id)).size).toBe(8);
  });

  it.each<[string, FauxResponseStep, number, boolean]>([
    [
      "a named reset, even when the wait never ends",
      providerStop("", `limit reached|${String(DAY_AFTER)}`),
      1,
      true,
    ],
    ["an ordinary failure", CLOSED, 0, false],
  ])("starts no rerun once killed in the wait for %s", async (_what, failed, waited, endless) => {
    const kill = new AbortController();
    const s = setup([failed, ...ANSWER], { kill: kill.signal });
    const ending = await s.solve(async () => {
      kill.abort();
      if (endless) await Promise.withResolvers<void>().promise;
    });
    expect(ending).toMatchObject({ outcome: "non-result", kind: "provider" });
    expect([s.of("campaign.waited").length, s.finished().length]).toEqual([waited, 1]);
  });

  it.each<[string, (harness: string) => void]>([
    ["gained a file", (harness) => lay(harness, { "agent/planted.ts": "export {};\n" })],
    [
      "was rewritten under its old size and time",
      (harness) => {
        const guide = join(harness, "agent", "BUILT_AGENTS.md");
        const { atime, mtime } = statSync(guide);
        writeFileSync(guide, readFileSync(guide, "utf8").replace(/\S/u, "#"));
        utimesSync(guide, atime, mtime);
      },
    ],
  ])("reruns a solve whose harness %s, and the rerun counts", async (_what, move) => {
    let harness = "";
    const moving: FauxResponseStep = () => {
      move(harness);
      return fauxAssistantMessage("Moved.");
    };
    const s = setup([moving, ...ANSWER], { limits: { ...LIMITS, turns: 1 } });
    ({ harness } = s.request);
    expect(await s.solve()).toEqual(PASS);
    expect(s.finished().map(({ ending }) => ending)).toEqual([
      { outcome: "non-result", kind: "moved-files", reason: `${harness} changed during the solve` },
      PASS,
    ]);
  });

  it("stops the run on the verifier's non-result, but returns a faulty check's ending, each logged once", async () => {
    const broke = setup(ANSWER, {
      verify: async () => ({ kind: "non-result", reason: "value: the wall broke" }),
    });
    await expect(broke.solve()).rejects.toThrow(/t-1.*value/u);
    expect(broke.finished()).toMatchObject([{ ending: { outcome: "non-result", kind: "verifier" } }]);
    const faulty = setup(ANSWER, {
      verify: async () => ({ kind: "faulty", check: "value", reason: "the check threw: x" }),
    });
    expect(await faulty.solve()).toMatchObject({ outcome: "non-result", kind: "check" });
    expect(faulty.finished()).toHaveLength(1);
  });

  it("passes request.kill to verify and ends killed if cancelled during verification", async () => {
    const halt = new AbortController();
    let seen: AbortSignal | undefined;
    const s = setup(ANSWER, {
      kill: halt.signal,
      verify: async (_task, _answer, signal) => {
        seen = signal;
        halt.abort();
        return { kind: "non-result", reason: "the verifier was cancelled" };
      },
    });
    expect(await s.solve()).toMatchObject({ outcome: "non-result", kind: "killed" });
    expect(seen).toBe(halt.signal);
  });

  it.each<[string, (harness: string) => void, boolean]>([
    [
      "does not open",
      (harness) =>
        lay(harness, {
          "agent/tools-spec.json":
            '{ "presets": ["bash"], "tools": [{ "name": "scale_base", "kind": "reader" }] }',
        }),
      false,
    ],
    [
      "selects a tool no solve serves",
      (harness) =>
        lay(harness, { "agent/tools-spec.json": '{ "presets": ["bash", "browse"], "tools": [] }' }),
      true,
    ],
    [
      "cannot be built",
      (harness) => lay(harness, { ".toolchain/bin": null, ".toolchain/setup": ["#!/bin/sh\n", 0o644] }),
      true,
    ],
  ])("fails once, with no rerun, a harness that %s", async (_what, spoil, opened) => {
    const s = setup([]);
    spoil(s.request.harness);
    expect(await s.solve()).toMatchObject({ outcome: "fail", kind: "broken-harness" });
    const [done, ...others] = s.finished();
    expect(others).toHaveLength(0);
    expect(done).toMatchObject({ solve: `${s.request.id}-1`, prompts: 0 });
    expect(isString(done?.harness)).toBe(opened);
  });
});

describe("external web search preflight", () => {
  it("throws before solve.started when --external-web-search lacks TAVILY_API_KEY instead of scoring broken-harness", async () => {
    const { solve: begin, request, events } = setup([], { externalWebSearch: true });
    await withEnv({ TAVILY_API_KEY: undefined }, async () => {
      await expect(begin()).rejects.toThrow(/TAVILY_API_KEY/u);
      const drafting = examine({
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
      });
      await expect(drafting).rejects.toThrow(/TAVILY_API_KEY/u);
    });
    expect(events()).toEqual([]);
  });
});
