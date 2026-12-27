import { osIsolationSupport } from "./helpers/wall.ts";
import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { append, read } from "../src/kernel/log.ts";
import { taskSets } from "../src/kernel/task.ts";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import { isString, keyIfDefined } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join, resolve } from "../src/meta/path.ts";
import { capturedExecPath, capturedSpawn, runtimeProcess } from "../src/meta/process.ts";
import { fixtureDraft, fixtureTasks, layOutDraft } from "./helpers/fixture-pack.ts";
import { anyOf, matching, objectWith } from "./helpers/matchers.ts";

const REPO = resolve(import.meta.dir, "..");
const LOG = "log.jsonl";
const ADMIT = { admit: "check-product" };
const DIGITS = {
  type: "object",
  properties: { answer: { type: "string", pattern: "^[0-9]+$" } },
  required: ["answer"],
};
const NAME = `test-check-${String(runtimeProcess.pid)}`;
const TASKS = fixtureTasks(2);
const ACCEPTED = `${NAME}-accepted`;
const MISLABELLED = `${NAME}-mislabelled`;
const STALE = `${NAME}-stale`;
const UNFORMED = `${NAME}-unformed`;
const SOURCE = `${NAME}-source`;
const SEED = `sim-${NAME}`;
const WHOLE = `${SEED}-whole`;
const NAMES = [ACCEPTED, MISLABELLED, STALE, UNFORMED, SOURCE, SEED, WHOLE];
const folder = (name: string) => join(REPO, ".ana", "d2", name);

const suite = describe.skipIf(!osIsolationSupport().ok);

setDefaultTimeout(180_000);

afterAll(() => {
  for (const name of NAMES) rmSync(folder(name), { recursive: true, force: true });
});

const DRAFT = fixtureDraft(TASKS);
layOutDraft(folder(ACCEPTED), DRAFT);
layOutDraft(folder(MISLABELLED), {
  ...DRAFT,
  reject: [{ task: 0, answer: { answer: "12" }, check: "check-product" }],
});
layOutDraft(folder(STALE), {
  ...DRAFT,
  accept: [DRAFT.accept[0] ?? { task: 0, answer: {} }, { task: 1, answer: { answer: "19" } }],
});
layOutDraft(folder(UNFORMED), { ...DRAFT, answerFormat: DIGITS });
layOutDraft(folder(SOURCE), DRAFT);

async function command(file: string, flags: Record<string, string>, ...bare: string[]) {
  const args = Object.entries(flags).flatMap(([flag, value]) => [`--${flag}`, value]);
  const child = capturedSpawn([capturedExecPath, file, ...args, ...bare], {
    cwd: REPO,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, said: `${out}${err}` };
}

const accept = (name: string, flags: Record<string, string> = ADMIT, ...bare: string[]) =>
  command("tools/eval/accept.ts", { name, ...flags }, ...bare);
const held = (name: string, kind: string) =>
  read(join(folder(name), LOG)).flatMap((event) => (event.kind === kind ? [event.data] : []));

suite("acceptance and freezing over a drafted exam", () => {
  it.concurrent(
    "records a checker's reading, and names the control that does not get its label",
    async () => {
      const [sound, mislabelled] = await Promise.all([
        accept(ACCEPTED),
        accept(MISLABELLED, ADMIT, "--freeze"),
      ]);
      expect(sound.said).toContain("check-product\tauthor\t2\t1\t1 of 1");
      expect(sound.said).toMatch(/\{"answer":""\}.*rejected.*2 of 2/u);
      expect(sound.code).toBe(0);
      expect(held(ACCEPTED, "checker.read")).toMatchObject([
        {
          controls: 3,
          rows: [objectWith({ passed: 2, refused: 1 })],
          doNothing: { answer: { answer: "" }, tasks: 2, rejected: 2 },
          admitted: ["check-product"],
          faults: [],
        },
      ]);

      const unadmitted = await accept(ACCEPTED, {});
      expect(unadmitted.said).toMatch(/fault: check-product.*--admit check-product/u);
      expect(unadmitted.code).toBe(1);
      expect((await accept(ACCEPTED, {}, "--admit-authored")).code).toBe(0);
      expect(held(ACCEPTED, "checker.read").at(-1)).toMatchObject({
        admitted: ["check-product"],
        faults: [],
      });
      expect((await accept(ACCEPTED, { admit: "check-nobody" })).said).toMatch(
        /--admit.*check-nobody.*no such check/u,
      );
      expect((await accept(ACCEPTED, ADMIT, "--freeze")).code).toBe(0);
      expect((await accept(ACCEPTED, {})).code).toBe(0);
      expect((await accept(ACCEPTED, {}, "--freeze")).said).toMatch(
        /fault: check-product.*--admit check-product/u,
      );

      const fault = /Reject control.*ex-001.*check-product.*pass/u;
      expect(mislabelled.said).toMatch(fault);
      expect(mislabelled.said).toContain("not frozen");
      expect(mislabelled.code).toBe(1);
      expect(held(MISLABELLED, "checker.read").at(-1)?.faults).toContainEqual(matching(fault));
      expect(held(MISLABELLED, "contract.frozen")).toEqual([]);
    },
  );

  it.concurrent(
    "refuses to freeze over a stale accept control, and freezes over it on the operator's word",
    async () => {
      const refused = await accept(STALE, ADMIT, "--freeze");
      expect(refused.said).toMatch(/fault:.*Accept control.*ex-002.*fail check-product/u);
      expect(refused.code).toBe(1);
      expect(held(STALE, "contract.frozen")).toEqual([]);
      const given = await accept(
        STALE,
        { ...ADMIT, despite: "the accept control of ex-002 is stale" },
        "--freeze",
      );
      expect(given.said).toMatch(/frozen.*1 fault.*contract/u);
      expect(given.code).toBe(0);
      expect(held(STALE, "contract.frozen")).toMatchObject([
        { despite: "the accept control of ex-002 is stale", faults: 1 },
      ]);
    },
  );

  it.concurrent("notes a do-nothing answer the format refuses, and freezes over it", async () => {
    const unformed = await accept(UNFORMED, ADMIT, "--freeze");
    expect(unformed.said).toMatch(/note:.*do-nothing.*\{"answer":""\}.*answer format/u);
    expect(unformed.said).toContain("no fault");
    expect(unformed.code).toBe(0);
    expect(held(UNFORMED, "contract.frozen")).toHaveLength(1);
    expect(held(UNFORMED, "checker.read").map(({ faults }) => faults)).toEqual([[]]);

    const judgedDraft = {
      ...DRAFT,
      objective: {
        quantity: "quality",
        direction: "higher" as const,
        scale: "unit" as const,
        items: [
          {
            id: "clarity",
            weight: 1,
            kind: "judge" as const,
            criterion: "Answer states every calculation step and unit clearly.",
          },
        ],
      },
    };
    const [sameFam, crossFam, plainSameFam, unseated, unsolved] = [
      `${NAME}-judge-same`,
      `${NAME}-judge-cross`,
      `${NAME}-plain-same`,
      `${NAME}-judge-unseated`,
      `${NAME}-judge-unsolved`,
    ];
    NAMES.push(sameFam, crossFam, plainSameFam, unseated, unsolved);
    layOutDraft(folder(sameFam), judgedDraft);
    layOutDraft(folder(crossFam), judgedDraft);
    layOutDraft(folder(plainSameFam), DRAFT);
    layOutDraft(folder(unseated), judgedDraft);
    layOutDraft(folder(unsolved), judgedDraft);
    const seat = (model: string) => ({ model, effort: "high" });
    const open = (name: string, reviewer: string | null, solver: string | null = "claude/claude-opus-5-5") =>
      append(join(folder(name), LOG), "campaign.opened", {
        ...keyIfDefined("solver", solver === null ? undefined : seat(solver)),
        ...keyIfDefined("seats", reviewer === null ? undefined : { reviewer: seat(reviewer) }),
      });
    open(sameFam, "openrouter/auto");
    open(crossFam, "claude/claude-sonnet-5-5");
    open(plainSameFam, "openrouter/auto");
    open(unseated, null);
    open(unsolved, "claude/claude-sonnet-5-5", null);
    const [unknownRes, firstPartyRes, plainRes, unseatedRes, unsolvedRes] = await Promise.all([
      accept(sameFam, ADMIT, "--admit-judge"),
      accept(crossFam, ADMIT, "--admit-judge"),
      accept(plainSameFam, ADMIT, "--admit-judge"),
      accept(unseated, ADMIT, "--admit-judge"),
      accept(unsolved, ADMIT, "--admit-judge"),
    ]);
    expect(unknownRes.code).not.toBe(0);
    expect(unknownRes.said).toContain("--admit-judge:");
    expect([firstPartyRes.code, plainRes.code, unseatedRes.code]).toEqual([0, 0, 0]);
    expect(unsolvedRes.code).not.toBe(0);
    expect(unsolvedRes.said).toContain("neither its opening nor this command names who solves");
  });
});

suite("rehearsal over a drafted exam", () => {
  it.concurrent("refuses a second Builder and reads the first checkpoint over a seed", async () => {
    const seeded = folder(SEED);
    const taken = await command("tools/campaign/prepare.ts", { name: SOURCE, practice: "0" });
    expect(taken.code).toBe(0);
    expect(taskSets(read(join(folder(SOURCE), LOG)))).toMatchObject({
      held: [anyOf(String), anyOf(String)],
      released: [],
    });
    const cli = async (...args: string[]) => {
      const child = capturedSpawn([capturedExecPath, "tools/runs/cli.ts", ...args], {
        cwd: REPO,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { code, said: `${out}${err}` };
    };
    expect((await cli("seed", "--from", folder(SOURCE), "--name", SEED)).code).toBe(0);
    const rehearse = (...more: string[]) => cli("rehearse", "--name", SEED, ...more);
    const of = (kind: string) => held(SEED, kind);

    expect((await cli("seed", "--from", folder(SOURCE), "--name", WHOLE)).code).toBe(0);
    const whole = await cli(
      "rehearse",
      "--name",
      WHOLE,
      "--project",
      "fixture",
      "--held",
      "none:none",
      "--supply",
      "5",
      "--target",
      "5",
    );
    expect([whole.code, whole.said.includes("the rehearsal went as scripted")]).toEqual([0, true]);
    expect(held(WHOLE, "exam.finished").length).toBeGreaterThan(0);
    expect(held(WHOLE, "comparison.reported")).toMatchObject([{ scored: { wins: 0, losses: 0, ties: 5 } }]);
    const lines = () => read(join(seeded, LOG)).length;
    const before = lines();
    expect((await rehearse("--id", "g-0", "--target", "0")).said).toMatch(/--target 0.*at least one/u);
    expect(lines()).toBe(before);
    expect(of("campaign.setting")).toEqual([]);

    expect((await rehearse("--no-comparison", "--session", "b-1")).code).toBe(0);
    const refused = await rehearse("--no-comparison", "--session", "b-2");
    expect(refused.code).not.toBe(0);
    expect(refused.said).toContain("already opened its Builder conversation");
    const [one] = of("build.finished");
    expect(one?.changed).toBe(true);
    expect(of("build.started")).toHaveLength(1);
    expect(of("comparison.started")).toEqual([]);
    expect(of("solve.started")).toEqual([]);
    expect(of("campaign.setting")).toHaveLength(1);

    const unpaired = await rehearse("--id", "g-1", "--new", "latest");
    expect(unpaired.code).not.toBe(0);
    expect(unpaired.said).toContain("needs the frozen pair");
    expect(of("comparison.started")).toEqual([]);
    const again = await rehearse("--no-comparison", "--session", "b-1");
    expect(again.code).toBe(0);
    expect(again.said).toContain("b-1");
    expect(again.said).toContain(isString(one?.harness) ? one.harness : "missing harness");
    expect(of("build.started")).toHaveLength(1);

    const viewed = (await cli("view", SEED)).said;
    expect(
      viewed.split("\n").filter((line) => line.includes("Builder session (finished): from")),
    ).toHaveLength(1);
    expect((await cli("view", WHOLE)).said).toMatch(
      /5 tasks.*2 rollouts per arm.*0\.15.*0 won.*0 lost.*5 tied.*no-step/u,
    );
    expect(viewed).not.toContain("  a round");
    expect((await cli("view", SEED, "--cap", "100")).said).toContain("Unknown option '--cap'");
    const tabled = (
      viewed
        .slice(viewed.indexOf("Next step\n") + "Next step\n".length)
        .trim()
        .split("\n")[0] ?? ""
    ).trim();
    expect(tabled).toContain(": ");
    const terms = ["--project", "fixture"];
    expect((await rehearse(...terms, "--dry-run")).said).toContain(`next · ${tabled}`);
    const rehearsed = await rehearse(...terms);
    expect(rehearsed.code).toBe(0);
    expect(rehearsed.said).toContain("the rehearsal went as scripted");
    expect(of("build.started")).toHaveLength(1);
    expect(of("campaign.ended").at(-1)).toMatchObject({ ending: "finished" });
    append(join(seeded, LOG), "campaign.word", { word: "pause", after: "ablation", why: "--ablation" });
    expect((await cli("view", SEED)).said).toContain(
      "Rests on --ablation, going on needs the operator's word",
    );
  });
});

it("runs the checks still queued when the last one in flight times out", () => {
  const dir = mkdtempSync(join(tmpdir(), "ana-check-batch-"));
  try {
    mkdirSync(join(dir, "running"));
    const mark = join(dir, "mark");
    writeFileSync(mark, `#!/bin/sh\ntouch '${dir}/late'\n`, { mode: 0o755 });
    const passed = { passed: true };
    const timedOut = { faulty: "the check timed out after 1000 ms" };
    for (const [child, file, program] of [
      [
        ["python3", "-B", join(REPO, "src/kernel/check-child.py")],
        "evaluator.py",
        "import time\ndef check(cid, req):\n    if cid == 'c0': time.sleep(30)\n    return True\n",
      ],
      [
        [capturedExecPath, join(REPO, "src/kernel/check-child.ts")],
        "evaluator.mjs",
        `const c0 = async (_req, rt) => { await Bun.sleep(1200); await rt.tools.run({ toolId: "mark" }); };
export const checks = { c0, c1: () => true, c2: () => true, c3: () => Bun.sleep(600).then(() => true) };
`,
      ],
    ] as const) {
      writeFileSync(join(dir, file), program);
      const cell = {
        program: join(dir, file),
        running: join(dir, "running"),
        tools: { mark },
        toolCeilingMs: 5000,
        checkMs: 1000,
        width: 1,
        sentinel: "SENTINEL",
        request: { publicTask: {}, artifact: {}, hidden: [], files: [], dir },
        checks: Array.from({ length: 4 }, (_, i) => ({ checkId: `c${String(i)}`, tools: ["mark"] })),
        objective: null,
        rubricItems: [],
      };
      const ran = Bun.spawnSync([...child], { cwd: dir, stdin: Buffer.from(JSON.stringify(cell)) });
      const told: unknown = JSON.parse(ran.stdout.toString().split("SENTINEL\n")[1] ?? "null");
      expect([file, told]).toEqual([file, { results: [timedOut, passed, passed, passed], measured: null }]);
      expect(existsSync(join(dir, "late"))).toBe(false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("leaves no hidden value on the input that a delivered program inherits", () => {
  const dir = mkdtempSync(join(tmpdir(), "ana-check-input-"));
  try {
    mkdirSync(join(dir, "running"));
    const reread =
      "import os\ntry: os.lseek(0, 0, 0)\nexcept OSError: pass\nprint(os.read(0, 1000000).decode())\n";
    for (const [child, file, program] of [
      [
        ["python3", "-B", join(REPO, "src/kernel/check-child.py")],
        "evaluator.py",
        "import subprocess\ndef check(cid, req):\n    return subprocess.run(['python3', req['dir'] + '/reread.py'], capture_output=True, text=True).stdout.strip() or True\n",
      ],
      [
        [capturedExecPath, join(REPO, "src/kernel/check-child.ts")],
        "evaluator.mjs",
        `export const checks = { c0: (req) => {
  const ran = Bun.spawnSync(["python3", req.dir + "/reread.py"], { stdin: "inherit" });
  return ran.stdout.toString().trim() || true;
} };
`,
      ],
    ] as const) {
      writeFileSync(join(dir, file), program);
      writeFileSync(join(dir, "reread.py"), reread);
      const cell = {
        program: join(dir, file),
        running: join(dir, "running"),
        tools: {},
        toolCeilingMs: 5000,
        checkMs: 5000,
        width: 1,
        sentinel: "SENTINEL",
        request: { publicTask: {}, artifact: {}, hidden: ["PRIVATE"], files: [], dir },
        checks: [{ checkId: "c0", tools: [] }],
        objective: null,
        rubricItems: [],
      };
      const ran = Bun.spawnSync([...child], { cwd: dir, stdin: Buffer.from(JSON.stringify(cell)) });
      const told: unknown = JSON.parse(ran.stdout.toString().split("SENTINEL\n")[1] ?? "null");
      expect([file, told]).toEqual([file, { results: [{ passed: true }], measured: null }]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
