import { afterAll, describe, expect, it } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { textsOf } from "../src/agent/session.ts";
import { openHarness } from "../src/harness/programs.ts";
import { BEFORE_SUBMIT_NUDGE_PREFIX } from "../src/kernel/answer-files.ts";
import { SUBMIT_HOOK, WITHDRAWN_HOOKS } from "../src/meta/bundle-layout.ts";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { runtimeProcess } from "../src/meta/process.ts";
import { join } from "../src/meta/path.ts";
import { hookText, submitHook } from "../src/tools/hooks.ts";
import { lay } from "./helpers/lay.ts";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-hooks-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let seats = 0;

function seat(body: string | null, { turnsLeft = 5, seconds = 600, blocked = false } = {}) {
  const dir = join(root, String((seats += 1)));
  const [home, tree] = [join(dir, "home"), join(dir, ".toolchain")];
  for (const each of [home, tree]) mkdirSync(each, { recursive: true });
  lay(home, { "input.csv": "a,b\n" });
  if (body !== null) lay(tree, { [SUBMIT_HOOK.path]: [`#!/bin/sh\n${body}\n`, 0o755] });
  if (blocked) writeFileSync(join(dir, "staged"), "a file where the folder should be");
  const hook = submitHook({
    env: new NodeExecutionEnv({
      cwd: home,
      shellPath: "/bin/bash",
      shellEnv: { PATH: runtimeProcess.env.PATH, ANA_TOOLCHAIN: tree },
    }),
    installed: body !== null,
    home,
    staged: join(dir, "staged"),
    clock: { started: null, seconds },
    turnsLeft: () => turnsLeft,
  });
  const submit = async () => {
    const pause = await hook.beforeSubmit(BACKGROUND_CONTEXT);
    return pause === null ? null : textsOf(pause.output ?? []).join("");
  };
  return { home, hook, submit };
}

describe("the look a kept harness takes at submit", () => {
  it("pauses once, bounded, and knows the files the solver started with", async () => {
    const { home, hook, submit } = seat(`cat "$ANA_INPUTS"; echo noise >&2; exit 1`);
    lay(home, { "input.csv": "changed", "report.md": "x" });
    const told = await submit();
    expect(told).toStartWith(`${BEFORE_SUBMIT_NUDGE_PREFIX}:\n{"input.csv":"`);
    expect(told).not.toContain("noise");
    expect(await submit()).toBeNull();
    expect(hook.figures()).toMatchObject({ before_submit: { ran: 1, spoke: 1, failed: 0 } });
    const long = (await seat("yes finding | head -c 40000; exit 1").submit()) ?? "";
    expect(long.length).toBeGreaterThan(SUBMIT_HOOK.bytes / 2);
    expect(long.length).toBeLessThan(SUBMIT_HOOK.bytes + 400);
    expect(await seat('echo "list: ${ANA_INPUTS:-none}"; exit 1', { blocked: true }).submit()).toContain(
      "\nlist: none",
    );
  });

  it("stays silent on sound work, a crash, an ended solve and when time or turns run short", async () => {
    for (const [body, failed] of [
      ["echo all sound; exit 0", 0],
      ["echo Traceback >&2; exit 1", 1],
      ["echo no; exit 127", 1],
      ["echo half; kill -9 $$", 1],
    ] as const) {
      const { hook, submit } = seat(body);
      expect([await submit(), await submit()]).toEqual([null, null]);
      expect(hook.figures()).toMatchObject({ before_submit: { ran: 2, spoke: 0, failed: failed * 2 } });
    }
    for (const never of [
      seat("echo stop; exit 1", { turnsLeft: 1 }),
      seat("echo stop; exit 1", { seconds: SUBMIT_HOOK.seconds + 4 }),
      seat(null),
    ]) {
      expect(await never.submit()).toBeNull();
      expect(never.hook.figures()).toBeUndefined();
    }
    const ended = { ...BACKGROUND_CONTEXT, abortSignal: AbortSignal.abort() };
    await expect(seat("exit 1").hook.beforeSubmit(ended)).rejects.toThrow("cancelled");
  });

  it("refuses a harness with a withdrawn hook, which would otherwise be measured without it", async () => {
    for (const path of WITHDRAWN_HOOKS) {
      const dir = mkdtempSync(join(root, "kept-"));
      lay(dir, {
        "agent/tools-spec.json": '{"presets":["bash"],"tools":[]}',
        [`.toolchain/${path}`]: "#!/bin/sh\n",
      });
      expect((await openHarness(dir)).digest).toHaveLength(64);
      chmodSync(join(dir, ".toolchain", path), 0o755);
      await expect(openHarness(dir)).rejects.toThrow(`${path}: no solve runs this hook any more`);
    }
  });

  it("adds up what each hook did over solves, also in logs of the withdrawn ones", () => {
    const ran = { ran: 2, spoke: 1, failed: 0, seconds: 1.25 };
    expect(hookText([null, undefined, { hooks: {} }])).toBe("");
    expect(hookText([{ hooks: { before_submit: { ...ran, ran: 1 } } }])).toBe(
      "Hooks: before_submit ran 1 time, spoke 1, failed 0, 1.3 s in all.",
    );
    expect(hookText([{ hooks: { after_command: ran } }, { hooks: { after_command: ran } }, null])).toBe(
      "Hooks: after_command ran 4 times in 2 of 3 solves, spoke 2, failed 0, 2.5 s in all.",
    );
  });
});
