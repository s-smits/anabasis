import { afterAll, describe, expect, it } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { err, ExecutionError } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { Type } from "typebox";
import { type AgentTool, textsOf } from "../src/agent/session.ts";
import { BEFORE_SUBMIT_NUDGE_PREFIX } from "../src/kernel/answer-files.ts";
import { HOOK_NAMES, HOOKS } from "../src/meta/bundle-layout.ts";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { runtimeProcess } from "../src/meta/process.ts";
import { join } from "../src/meta/path.ts";
import { text, tool } from "../src/tools/answer.ts";
import { hookText, solveHooks } from "../src/tools/hooks.ts";
import { lay } from "./helpers/lay.ts";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-hooks-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

// SAFETY: these tools read only `output` and `retainedOutput` from `ToolExecutionApi`.
const API = {
  output: () => undefined,
  retainedOutput: () => ({ text: "", truncated: false }),
} as unknown as ToolExecutionApi;
const script = (body: string): [string, number] => [`#!/bin/sh\n${body}\n`, 0o755];
let seats = 0;

function seat(
  hooks: Readonly<Record<string, string>> | null,
  { turnsLeft = 5, seconds = 600, blocked = false, hangs = false } = {},
) {
  const dir = join(root, String((seats += 1)));
  const [home, tree] = [join(dir, "home"), join(dir, ".toolchain")];
  for (const each of [home, tree]) mkdirSync(each, { recursive: true });
  lay(home, { "input.csv": "a,b\n" });
  for (const [name, body] of Object.entries(hooks ?? {})) lay(tree, { [`hooks/${name}`]: script(body) });
  if (blocked) writeFileSync(join(dir, "staged"), "a file where the folder should be");
  const env = new NodeExecutionEnv({
    cwd: home,
    shellPath: "/bin/bash",
    shellEnv: { PATH: runtimeProcess.env.PATH, ANA_TOOLCHAIN: tree },
  });
  const made = solveHooks({
    env: hangs ? { exec: async () => err(new ExecutionError("timeout", "timeout:10")) } : env,
    installed: Object.keys(hooks ?? {}),
    home,
    staged: join(dir, "staged"),
    clock: { started: null, seconds },
    turnsLeft: () => turnsLeft,
  });
  const writer = (name: string, act: (path: string) => void, isError = false): AgentTool =>
    tool({
      name,
      description: "Act on the workspace.",
      parameters: Type.Object({}),
      execute: async () => {
        act(home);
        return { ...text("done"), isError };
      },
    });
  const said = async (made_: AgentTool) =>
    textsOf((await made_.execute({}, API, BACKGROUND_CONTEXT)).output ?? []).join("");
  return { home, hooks: made, writer, said };
}

describe("the three moments of a harness", () => {
  it("shows what start prints, bounded, and counts a crash or an empty run without showing it", async () => {
    const speaking = seat({ start: "echo two files disagree; echo noise >&2" });
    expect(await speaking.hooks.start(BACKGROUND_CONTEXT)).toBe("two files disagree");
    expect(speaking.hooks.figures()).toMatchObject({ start: { ran: 1, spoke: 1, failed: 0 } });
    const long = seat({ start: "yes finding | head -c 40000" });
    const shown = (await long.hooks.start(BACKGROUND_CONTEXT)) ?? "";
    expect(shown.length).toBeGreaterThan(HOOKS.start.bytes / 2);
    expect(shown.length).toBeLessThan(HOOKS.start.bytes + 200);
    for (const [body, failed] of [
      ["echo half a finding; exit 3", 1],
      ["kill -9 $$", 1],
      ["exit 0", 0],
    ] as const) {
      const quiet = seat({ start: body });
      expect(await quiet.hooks.start(BACKGROUND_CONTEXT)).toBeNull();
      expect(quiet.hooks.figures()).toMatchObject({ start: { ran: 1, spoke: 0, failed } });
    }
  });

  it("runs after_command whenever a tool changed the work, names the files and repeats no text", async () => {
    const { hooks, writer, said } = seat({ after_command: `echo "$1" | grep -q loud && echo "$1"; exit 0` });
    const calls = async (name: string, act: (path: string) => void) =>
      await said(hooks.watched(writer(name, act)));
    expect(await calls("bash", () => undefined)).toBe("done");
    expect(await calls("bash", (home) => mkdirSync(join(home, ".cache")))).toBe("done");
    expect(await calls("bash", (home) => writeFileSync(join(home, ".cache", "loud.txt"), "x"))).toBe("done");
    expect(await calls("read", (home) => writeFileSync(join(home, "seen.md"), "x"))).toBe("done");
    expect(hooks.figures()).toBeUndefined();
    expect(await calls("bash", (home) => writeFileSync(join(home, "quiet.md"), "x"))).toBe("done");
    for (const [at, name] of ["bash", "edit", "plan-rota"].entries())
      expect(await calls(name, (home) => writeFileSync(join(home, "loud.md"), "x".repeat(at + 2)))).toBe(
        `done[after_command] {"tool":"${name}","changed":["loud.md"]}`,
      );
    expect(await calls("bash", (home) => writeFileSync(join(home, "loud.md"), "again"))).toBe("done");
    expect(hooks.figures()).toMatchObject({ after_command: { ran: 5, spoke: 3, failed: 0 } });
  });

  it("waits past a failed call, takes its files up at the next one, and never sees what a hook wrote", async () => {
    const { hooks, writer, said } = seat({ after_command: `echo "$1"; echo note >>own-notes.md` });
    const act = (name: string, path: string, isError = false): AgentTool =>
      hooks.watched(writer(name, (home) => lay(home, { [path]: crypto.randomUUID() }), isError));
    expect(await said(act("bash", "half.md", true))).toBe("done");
    expect(hooks.figures()).toBeUndefined();
    expect(await said(act("write", "whole.md"))).toBe(
      'done[after_command] {"tool":"write","changed":["half.md","whole.md"]}',
    );
    expect(await said(hooks.watched(writer("bash", () => undefined)))).toBe("done");
    expect(hooks.figures()).toMatchObject({ after_command: { ran: 1, spoke: 1, failed: 0 } });
  });

  it("counts a crashing after_command, and gives up one that hangs twice", async () => {
    let size = 0;
    const write = (made: ReturnType<typeof seat>) =>
      made.said(
        made.hooks.watched(made.writer("write", (home) => lay(home, { "a.md": "x".repeat((size += 1)) }))),
      );
    const crashing = seat({ after_command: "echo broken; exit 1" });
    expect(await write(crashing)).toBe("done");
    expect(crashing.hooks.figures()).toMatchObject({ after_command: { ran: 1, spoke: 0, failed: 1 } });
    const hanging = seat({ after_command: "echo late" }, { hangs: true });
    for (let call = 0; call < 4; call += 1) expect(await write(hanging)).toBe("done");
    expect(hanging.hooks.figures()).toMatchObject({ after_command: { ran: 2, spoke: 0, failed: 2 } });
  });

  it("stops the submission of a fault that after_command had already named", async () => {
    const same = "echo the total is off; exit";
    const { hooks, writer, said } = seat({ after_command: `${same} 0`, before_submit: `${same} 1` });
    expect(await said(hooks.watched(writer("write", (home) => lay(home, { "a.md": "x" }))))).toContain(
      "total",
    );
    const pause = await hooks.beforeSubmit(BACKGROUND_CONTEXT);
    expect(textsOf(pause?.output ?? []).join("")).toContain("the total is off");
  });

  it("pauses submit once, knows the first inputs, and never when it cannot start or time runs short", async () => {
    const { home, hooks } = seat({ before_submit: `cat "$ANA_INPUTS"; exit 1` });
    lay(home, { "input.csv": "changed", "report.md": "x" });
    const pause = await hooks.beforeSubmit(BACKGROUND_CONTEXT);
    const [told] = textsOf(pause?.output ?? []);
    expect(told).toStartWith(`${BEFORE_SUBMIT_NUDGE_PREFIX}:\n{"input.csv":"`);
    expect(await hooks.beforeSubmit(BACKGROUND_CONTEXT)).toBeNull();
    expect(hooks.figures()).toMatchObject({ before_submit: { ran: 1, spoke: 1, failed: 0 } });
    for (const [body, failed] of [
      ["echo all sound; exit 0", 0],
      ["echo Traceback >&2; exit 1", 1],
      ["echo no; exit 127", 1],
      ["echo half; kill -9 $$", 1],
    ] as const) {
      const silent = seat({ before_submit: body });
      expect(await silent.hooks.beforeSubmit(BACKGROUND_CONTEXT)).toBeNull();
      expect(silent.hooks.figures()).toMatchObject({ before_submit: { ran: 1, spoke: 0, failed } });
    }
    for (const short of [{ turnsLeft: 1 }, { seconds: HOOKS.before_submit.seconds + 4 }]) {
      const late = seat({ before_submit: "echo stop; exit 1" }, short);
      expect(await late.hooks.beforeSubmit(BACKGROUND_CONTEXT)).toBeNull();
      expect(late.hooks.figures()).toBeUndefined();
    }
    const ended = { ...BACKGROUND_CONTEXT, abortSignal: AbortSignal.abort() };
    await expect(seat({ before_submit: "exit 1" }).hooks.beforeSubmit(ended)).rejects.toThrow("cancelled");
  });

  it("runs without the list of first inputs where the host cannot write it", async () => {
    const { hooks } = seat({ start: 'echo "list: ${ANA_INPUTS:-none}"' }, { blocked: true });
    expect(await hooks.start(BACKGROUND_CONTEXT)).toBe("list: none");
  });

  it("does nothing at all for a harness without a toolchain", async () => {
    const { hooks, writer } = seat(null);
    const bash = writer("bash", () => undefined);
    expect(hooks.watched(bash)).toBe(bash);
    expect(await hooks.start(BACKGROUND_CONTEXT)).toBeNull();
    expect(await hooks.beforeSubmit(BACKGROUND_CONTEXT)).toBeNull();
    expect(hooks.figures()).toBeUndefined();
  });

  it("adds up each hook over solves and leaves out one that never ran", () => {
    const ran = { ran: 2, spoke: 1, failed: 0, seconds: 1.25 };
    expect(hookText([null, undefined, { hooks: {} }])).toBe("");
    expect(hookText([{ hooks: { start: { ...ran, ran: 1 } } }])).toBe(
      "Hooks: start ran 1 time, spoke 1, failed 0, 1.3 s in all.",
    );
    expect(hookText([{ hooks: { after_command: ran } }, { hooks: { after_command: ran } }, null])).toBe(
      "Hooks: after_command ran 4 times in 2 of 3 solves, spoke 2, failed 0, 2.5 s in all.",
    );
    expect(HOOK_NAMES.map((name) => HOOKS[name].seconds)).toEqual([30, 10, 30]);
  });
});
