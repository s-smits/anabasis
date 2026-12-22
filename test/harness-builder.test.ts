import { afterAll, describe, expect, it, setDefaultTimeout, spyOn } from "bun:test";
import { draftInstrumentDigest } from "../src/audit/draft-audit.ts";
import { examine } from "../src/examiner/session.ts";
import { append, LOG_FILE, type LogEvent, read } from "../src/kernel/log.ts";
import { pendingSignals } from "../src/campaign/opening.ts";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { decodeOutput, hold, release, runSync } from "../src/meta/subprocess.ts";
import { parseJsonAs } from "../src/meta/json-runtime.ts";
import { asArray, asRecord, isString, type JsonObject } from "../src/meta/json-shape.ts";
import { JUDGE_POINTS } from "./helpers/examiner-seat.ts";
import { tmpdir } from "../src/meta/os.ts";
import { capturedExecPath, errorMessage, runtimeProcess } from "../src/meta/process.ts";
import { join, resolve } from "../src/meta/path.ts";
import { openCampaign, packNamed } from "../tools/campaign/campaign.ts";
import { flagsHelp, flagsOf, opened, type Seats } from "../tools/campaign/campaign-terms.ts";
import { closeCommand } from "../tools/campaign/close.ts";
import { harnessBuilder } from "../tools/campaign/harness-builder.ts";
import { importCommand } from "../tools/campaign/import.ts";
import { packetOf, settleCommand } from "../tools/campaign/settle.ts";
import { wordCommand } from "../tools/campaign/signal.ts";
import { runAccept } from "../tools/eval/accept.ts";
import { harnessesOf } from "../tools/runs/registry.ts";
import { nextRun, writeReceipt } from "../tools/runs/receipt.ts";
import { scriptedSeats } from "../tools/runs/rehearse.ts";
import { view } from "../tools/runs/view.ts";
import {
  type FixtureTask,
  fixtureTasks,
  FORMAT,
  gradedOf,
  layOutPack,
  OPENED_FROM,
  scriptedModel,
} from "./helpers/fixture-pack.ts";
import { anyOf, arrayWith, containing, objectWith } from "./helpers/matchers.ts";

const REPO = resolve(import.meta.dir, "..");
const FIXTURE = join(REPO, "test", "fixtures", "harness-min");
const STEM = `test-hb-${String(runtimeProcess.pid)}`;
const OPENED = "campaign.opened";
const PROJECT = "fixture-products";
const MOVED = "campaign.move";
const SMALL = fixtureTasks(7);
const TASKS = fixtureTasks(16);
const scripted = scriptedModel;
const GRADED = gradedOf(TASKS);
const GRADED_SMALL = gradedOf(SMALL);
const root = realpathSync(mkdtempSync(join(tmpdir(), "ana-hb-")));
const names: string[] = [];

setDefaultTimeout(600_000);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  for (const name of names) rmSync(join(REPO, ".ana", "d2", name), { recursive: true, force: true });
});

function draftedOf(tasks: readonly FixtureTask[]) {
  const exam = {
    domain: "Fixture products",
    scope: "A task gives a base and asks for six times it.",
    conventions: "The answer is a decimal string without a sign.",
    rules: [
      { id: "R1", statement: "The answer is the base times six.", source: "A fixture: no field states it." },
    ],
    answer_format: FORMAT,
    checks: [{ id: "check-product", rule: "R1", assertion: "The answer is six times the base." }],
    evaluator: `export const checks = {\n  "check-product": (req) => req.artifact.answer === String(req.publicTask.publicInput.base * 6),\n};\n`,
    tasks: tasks.map(({ family, publicInput, hidden }) => ({ family, public_input: publicInput, hidden })),
    accept_controls: tasks.map(({ publicInput }, task) => ({
      task,
      answer: { answer: String(publicInput.base * 6) },
    })),
    reject_controls: [{ task: 0, answer: { answer: "13" }, check: "check-product" }],
    objective: { none: "A fixture: every task has one product, and no product is better than another." },
  };
  const examples = tasks.map(({ publicInput }, index) => ({
    taskId: `ex-${String(index + 1).padStart(3, "0")}`,
    answer: { answer: String(publicInput.base * 6) },
    refusedBy: null,
  }));
  return { exam, examples };
}

function seeded(name: string, tasks: readonly FixtureTask[] = SMALL, admit = true): string[] {
  names.push(name);
  const folder = join(REPO, ".ana", "d2", name);
  if (!existsSync(join(folder, LOG_FILE))) layOutPack(folder, tasks);
  writeFileSync(join(folder, "seed.json"), `${JSON.stringify({ from: null, events: 0 })}\n`);
  const flags = ["--name", name, "--project", PROJECT, ...OPENED_FROM];
  return admit ? [...flags, "--admit", "check-product"] : flags;
}

const of = (name: string, kind: string): JsonObject[] =>
  read(join(REPO, ".ana", "d2", name, LOG_FILE)).flatMap((event: LogEvent) =>
    event.kind === kind ? [event.data] : [],
  );

const answering = (strayed: string[] = [], graded = GRADED) =>
  scriptedSeats({ held: { old: "none", fresh: "pass" }, starter: "none" }, graded, strayed);

const idle: NonNullable<Seats["examine"]> = (request) =>
  examine({
    ...request,
    ...scripted([
      ["finish", { note: "No further tasks." }],
      ["finish", { note: "No further tasks." }],
    ]),
  });

describe("the campaign's executing Bun and opening guards", () => {
  it("refuses a mismatched Bun pin from its tree manifest before writing a campaign", () => {
    const tree = join(root, "pinned");
    mkdirSync(tree);
    cpSync(join(REPO, "tools"), join(tree, "tools"), { recursive: true });
    for (const part of ["src", "vendor", "node_modules"]) symlinkSync(join(REPO, part), join(tree, part));
    const manifest = parseJsonAs<JsonObject>(readFileSync(join(REPO, "package.json"), "utf8"));
    writeFileSync(
      join(tree, "package.json"),
      JSON.stringify({ ...manifest, packageManager: "bun@0.0.1", engines: { bun: "0.0.1" } }),
    );
    const opening = ["--project", PROJECT, "--prompt", "Multiply a base by six.", "--budget", "100"];
    const seats = ["builder", "examiner", "reviewer", "solver"].flatMap((seat) => [
      `--${seat}`,
      "claude/claude-opus-5-5",
    ]);
    const result = runSync(
      [
        capturedExecPath,
        join(tree, "tools/campaign/harness-builder.ts"),
        "--name",
        "pinned",
        ...opening,
        ...seats,
        "--moves",
        "0",
      ],
      {
        cwd: root,
        env: { PATH: "/usr/bin:/bin", HOME: root, CLAUDE_CODE_OAUTH_TOKEN: "fixture", ANA_TEST_TMPDIR: root },
      },
    );
    expect(result.exitCode).toBe(1);
    expect(decodeOutput(result.stderr)).toContain(`${join(tree, "package.json")}: `);
    expect(decodeOutput(result.stderr)).toContain(`executing Bun ${Bun.version}`);
    expect(existsSync(join(tree, ".ana"))).toBe(false);
  });

  it("enforces opening, reviewer, budget-word, paid-target, credential, and empty-move guards", async () => {
    const ledName = `${STEM}-led-term`;
    const ledLog = join(REPO, ".ana", "d2", ledName, LOG_FILE);
    names.push(ledName);
    const launch = ["--name", ledName, "--project", PROJECT, ...OPENED_FROM];
    const ledFlags = flagsOf(launch);
    const help = flagsHelp();
    for (const flag of ["--name", "--budget", "--target", "--solves"]) expect(help).toContain(flag);
    await expect(harnessBuilder([...launch, "--dry-run"])).rejects.toThrow("name --budget");
    opened(ledLog, ledFlags, "scripted");
    await expect(harnessBuilder(["--name", ledName, "--dry-run"])).rejects.toThrow("name --budget");
    const [firstOpen] = read(ledLog);
    expect(firstOpen?.data.externalWebSearch).toBeUndefined();
    append(ledLog, OPENED, { ...firstOpen?.data, led: true });
    expect(opened(ledLog, ledFlags, "scripted")).not.toHaveProperty("led");
    expect(read(ledLog)).toHaveLength(2);

    const reviewerLog = join(root, "terms", "reviewer", LOG_FILE);
    const termFlags = (...more: string[]) =>
      flagsOf(["--name", "terms", "--project", PROJECT, ...OPENED_FROM, "--budget", "100", ...more]);
    expect(() => opened(reviewerLog, termFlags(), "paid")).toThrow("--reviewer");
    expect(read(reviewerLog)).toEqual([]);
    expect(opened(reviewerLog, termFlags(), "scripted")).toMatchObject({
      seats: { reviewer: null },
      terms: { level: "0.05" },
    });
    expect(() => opened(reviewerLog, termFlags(), "paid")).toThrow("--reviewer");
    const model = "claude/claude-opus-5-5";
    expect(opened(reviewerLog, termFlags("--reviewer", model), "paid").seats.reviewer?.model).toBe(model);
    expect(opened(reviewerLog, termFlags(), "paid").seats.reviewer?.model).toBe(model);
    const judgedLog = join(root, "terms", "judged", LOG_FILE);
    expect(() => termFlags("--reviewer", model, "--admit-judge")).toThrow("Unknown option");
    for (const reviewer of [model, "openrouter/anthropic/claude-fable-5-2", "anthropic/sonnet-5-5"]) {
      expect(opened(judgedLog, termFlags("--reviewer", reviewer), "paid").judged).toBe(true);
    }
    expect(opened(judgedLog, termFlags("--reviewer", "openrouter/auto"), "paid").judged).toBe(false);
    expect(opened(judgedLog, termFlags("--reviewer", "codex/gpt-6.1-sol"), "paid").judged).toBe(true);
    expect(opened(judgedLog, termFlags("--reviewer", "codex/gpt-6.1-sol", "--hitl"), "paid").judged).toBe(
      false,
    );

    const name = `${STEM}-hb-budget`;
    names.push(name);
    const log = join(REPO, ".ana", "d2", name, LOG_FILE);
    const file = join(root, "prompt.txt");
    writeFileSync(file, `  ${OPENED_FROM[1]}\n`);
    const run = (...args: string[]) =>
      harnessBuilder(["--name", name, "--moves", "0", ...args], { seated: answering() });
    const flags = ["--project", PROJECT, "--prompt-file", file, "--solver", model];
    for (const [flag, value] of [
      ["--seed-dir", file],
      ["--seed-dir", join(root, "absent")],
      ["--patience", "0"],
      ["--promotions", "1.5"],
    ] as const) {
      await expect(run(...flags, flag, value)).rejects.toThrow(flag);
    }
    expect(read(log)).toEqual([]);
    await run(...flags, "--seed-dir", root, "--external-web-search", "--budget", "300", "--patience", "1");
    expect(of(name, OPENED)).toMatchObject([
      { prompt: OPENED_FROM[1], seedDir: root, budget: { dollars: 300, reserve: 3 } },
    ]);
    wordCommand(["--name", name, "--budget", "1"]);
    expect(await run("--budget", "300")).toMatchObject({ move: "end", ending: "budget" });
    expect(of(name, OPENED).at(-1)).toMatchObject({
      prompt: OPENED_FROM[1],
      seedDir: root,
      externalWebSearch: true,
      patience: 1,
      budget: { dollars: 1, reserve: 3 },
    });
    expect(pendingSignals(read(log))).toEqual([]);

    const refusedFirst = `${STEM}-refused-first`;
    names.push(refusedFirst);
    await expect(
      harnessBuilder(
        [
          "--name",
          refusedFirst,
          "--project",
          PROJECT,
          "--solver",
          model,
          "--prompt",
          "Multiply a base by six.",
        ],
        { seated: answering([], GRADED_SMALL) },
      ),
    ).rejects.toThrow("a rehearsal seats no Examiner");
    expect(of(refusedFirst, "campaign.setting")).toHaveLength(1);
    expect(of(refusedFirst, "campaign.move")).toEqual([]);
    expect(of(refusedFirst, "campaign.ended")).toEqual([]);

    const smallName = `${STEM}-small`;
    const seatFlags = ["builder", "examiner", "reviewer"].flatMap((seat) => [`--${seat}`, model]);
    const paid = [...seeded(smallName, SMALL), "--budget", "100", ...seatFlags];
    const [token, key] = [Bun.env.CLAUDE_CODE_OAUTH_TOKEN, Bun.env.OPENROUTER_API_KEY];
    Bun.env.CLAUDE_CODE_OAUTH_TOKEN = "a-login";
    delete Bun.env.OPENROUTER_API_KEY;
    try {
      await expect(harnessBuilder([...paid, "--target", "5", "--dry-run"])).rejects.toThrow(
        "name a --target of at least 7",
      );
      expect(await harnessBuilder([...paid, "--target", "7", "--dry-run"])).toMatchObject({ move: "accept" });
      await expect(
        harnessBuilder([
          ...paid,
          "--solver",
          "openrouter/deepseek/deepseek-v4.1-flash-1017",
          "--target",
          "8",
          "--dry-run",
        ]),
      ).rejects.toThrow("its provider holds no credential");
    } finally {
      if (token === undefined) delete Bun.env.CLAUDE_CODE_OAUTH_TOKEN;
      else Bun.env.CLAUDE_CODE_OAUTH_TOKEN = token;
      if (key === undefined) delete Bun.env.OPENROUTER_API_KEY;
      else Bun.env.OPENROUTER_API_KEY = key;
    }

    expect(() => wordCommand(["--name", `${STEM}-missing`, "--stop", "x"])).toThrow(
      "has no opening on record",
    );
    expect(() => wordCommand(["--name", ledName, "--stop", "x", "--budget", "5"])).toThrow("one word");
    expect(() => wordCommand(["--name", ledName, "--cause", "the host was loaded"])).toThrow();

    await expect(harnessBuilder([], { seated: answering([], GRADED_SMALL) })).rejects.toThrow(
      "name --name, the campaign",
    );
    for (const badMoves of ["-1", "abc"]) {
      await expect(
        harnessBuilder([...seeded(`${STEM}-bad-moves-${badMoves}`, SMALL), `--moves=${badMoves}`], {
          seated: answering([], GRADED_SMALL),
        }),
      ).rejects.toThrow("the moves to make are a number");
    }

    const judgedFreezeLog = join(root, "terms", "judged-freeze", LOG_FILE);
    mkdirSync(join(root, "terms", "judged-freeze"), { recursive: true });
    append(judgedFreezeLog, "exam.drafted", {
      session: "d-1",
      draft: {
        objective: {
          quantity: "quality",
          direction: "higher",
          scale: "unit",
          items: [
            { id: "clarity", weight: 1, kind: "judge", criterion: "Clear structure and complete steps." },
          ],
        },
      },
    });
    expect(() => opened(judgedFreezeLog, termFlags("--reviewer", "openrouter/auto"), "paid")).not.toThrow();
    append(judgedFreezeLog, "contract.frozen", { contract: "c", checks: "k" });
    expect(() => opened(judgedFreezeLog, termFlags("--reviewer", "openrouter/auto"), "paid")).toThrow(
      /unknown vendor/u,
    );
    expect(() => opened(judgedFreezeLog, termFlags("--reviewer", model), "paid")).not.toThrow();
  });

  it("ends open build, exam, and draft sessions as killed before its first move, and never twice", async () => {
    const name = `${STEM}-cut`;
    const flags = [
      ...seeded(name, SMALL),
      "--patience",
      "1",
      "--target",
      "5",
      "--level",
      "0.125",
      "--practice",
      "2",
    ];
    const solves = answering([], GRADED_SMALL);
    const seats: Seats = {
      seated: (campaign, given) => ({
        ...solves(campaign, given),
        builder: scripted([["finish", { note: "Done." }]]),
      }),
      examine: idle,
    };
    await harnessBuilder([...flags, "--moves", "2"], seats);
    const log = join(REPO, ".ana", "d2", name, LOG_FILE);
    const usage = { cost: { total: 0.25 } };
    for (const kind of ["exam", "build", "draft"] as const) {
      const session = kind === "exam" ? "x-1" : `${kind[0]}-1`;
      append(log, `${kind}.started`, { session });
      append(log, `${kind}.turn`, { session, usage });
    }
    const before = read(log).length;
    await harnessBuilder([...flags, "--moves", "1"], seats);
    const after = read(log).slice(before);
    const cut = { ended: "killed", crash: null, turns: 1, billed: 0.25 };
    expect(after.slice(0, 2)).toMatchObject([
      { kind: "build.finished", data: { session: "b-1", ...cut } },
      { kind: "exam.finished", data: { session: "x-1", ...cut } },
    ]);
    expect(after.find(({ kind }) => kind === "draft.finished")).toMatchObject({
      data: { session: "d-1", ...cut },
    });
    expect(after.some(({ kind }) => kind === "build.started")).toBe(false);
    await harnessBuilder([...flags, "--moves", "0"], seats);
    expect(read(log).filter(({ data }) => data.ended === "killed")).toHaveLength(3);
  });
});

describe.concurrent("end-to-end campaign lifecycles, settlement, and handover", () => {
  it("runs --hitl promotion, load-wait, a starter read on unchosen tasks, revert, blind settlement, and handover", async () => {
    const name = `${STEM}-climb`;
    const flags = [...seeded(name, TASKS, false), "--practice", "2", "--target", "8", "--patience", "1"];
    const strayed: string[] = [];
    const written = [41, 42, 43, 44, 45, 46, 47, 48, 49, 50].map((base) => ({
      family: `written-${String(base)}`,
      public_input: { base },
      hidden: null,
    }));
    const seats: Seats = {
      seated: answering(strayed),
      examine: (request) =>
        examine({
          ...request,
          ...scripted([
            ["update_taskset", { add: written }],
            ["finish", { note: "Ten more." }],
          ]),
        }),
    };
    let loaded = true;
    const host = {
      load: () => {
        const once = loaded && of(name, "comparison.started").length > 0;
        loaded &&= !once;
        return once ? 99 : 0;
      },
      cores: 4,
      waitMs: 1,
      sleep: Bun.sleep,
    };

    const attended = [...flags, "--hitl"];
    await harnessBuilder(attended, { ...seats, host });
    expect(of(name, "checker.read").at(-1)).toMatchObject({
      admitted: [],
      faults: [containing("--admit check-product")],
    });
    expect(of(name, "contract.frozen")).toEqual([]);
    const awaitsFreeze = await harnessBuilder([...attended, "--admit", "check-product"], { ...seats, host });
    expect(awaitsFreeze).toMatchObject({ move: "end", ending: "exam" });
    expect(of(name, "checker.read").at(-1)).toMatchObject({ admitted: ["check-product"], faults: [] });
    expect(of(name, "contract.frozen")).toEqual([]);
    expect(
      await runAccept(await openCampaign(packNamed({ name })), { admit: ["check-product"], freeze: true }),
    ).toBe(0);
    const waits = await harnessBuilder(attended, { ...seats, host });
    expect(waits).toMatchObject({ move: "promote" });
    const kept = read(join(REPO, ".ana", "d2", name, LOG_FILE));
    const waited = kept.findIndex(({ kind }) => kind === "campaign.waited");
    expect(of(name, "campaign.waited")).toEqual([
      objectWith({ comparison: "g-1", load: 99, cores: 4, ms: anyOf(Number) }),
    ]);
    const held = kept[waited]?.data.task;
    expect(waited).toBeLessThan(
      kept.findLastIndex(({ kind, data }) => kind === "solve.started" && data.task === held),
    );
    expect(of(name, MOVED).filter(({ load }) => load !== undefined)).toEqual([]);
    for (const made of of(name, MOVED).filter(({ move }) => move === "compare")) {
      expect(made).toMatchObject({ level: 0.05 });
    }
    const [first] = of(name, "comparison.reported");
    expect(first).toMatchObject({
      reading: "step",
      scored: { wins: 8, losses: 0, ties: 0 },
      settled: "unsettled",
    });
    expect(of(name, "harness.promoted")).toEqual([]);
    expect(await harnessBuilder(flags, seats)).toMatchObject({ move: "promote" });
    expect(of(name, OPENED).at(-1)).toMatchObject({ attended: true });

    const releasedBeforePromo = of(name, "task.state").filter(({ state }) => state === "released").length;
    const next = await harnessBuilder([...flags, "--no-hitl", "--moves", "3"], seats);
    expect(of(name, "build.started")).toHaveLength(1);
    expect(of(name, OPENED).at(-1)).not.toHaveProperty("attended");
    expect(of(name, "harness.promoted")).toMatchObject([{ harness: first?.fresh }]);
    expect(of(name, "exam.finished")).toMatchObject([{ session: "x-1", proposed: 10, ended: "supplied" }]);
    expect(of(name, "task.state").filter(({ state }) => state === "released")).toHaveLength(
      releasedBeforePromo,
    );
    const { tasks } = of(name, "comparison.started").at(-1) ?? {};
    const chose = of(name, "comparison.started").find(({ session }) => session === "g-1")?.tasks;
    expect(
      Array.isArray(chose) && Array.isArray(tasks) && tasks.filter((task) => chose.includes(task)),
    ).toEqual([]);
    expect(of(name, "comparison.reported").at(-1)).toMatchObject({
      session: "g-2",
      reading: "no-step",
      valid: { old: [8, 0, 0], fresh: [8, 0, 0], informative: { old: 0, fresh: 0 } },
    });
    expect(next).toMatchObject({ move: "revert", harness: first?.starter });
    expect(strayed).toEqual([]);

    const pack = ["--name", name];
    const folder = join(REPO, ".ana", "d2", name, "settle-g-1");
    const file = join(folder, "labels.json");
    const packet = () =>
      parseJsonAs<{ rejections: JsonObject; passes: JsonObject }>(readFileSync(file, "utf8"));
    const lastOf = () => of(name, "comparison.reported").findLast(({ session }) => session === "g-1");
    await settleCommand([...pack, "--session", "g-1"]);
    const drawn = Object.keys(packet().passes);
    expect(Object.keys(packet().rejections)).toEqual([]);
    expect(drawn).toHaveLength(3);
    rmSync(file);
    await settleCommand([...pack, "--session", "g-1"]);
    expect(Object.keys(packet().passes)).toEqual(drawn);
    const shown = readFileSync(join(folder, `${drawn[0]}.json`), "utf8");
    expect(Object.keys(parseJsonAs<{ contract: JsonObject }>(shown).contract)).toEqual(
      arrayWith(["scope", "conventions", "rules", "answerFormat"]),
    );
    expect(shown).not.toContain(first?.fresh ?? "");
    const [a = "", b = "", c = ""] = drawn;
    const answer = (labels: JsonObject) =>
      writeFileSync(file, JSON.stringify({ rejections: {}, passes: labels }));
    answer({ [a]: "sound", [b]: "wrng", [c]: "sound" });
    await expect(settleCommand([...pack, "--session", "g-1"])).rejects.toThrow(
      "holds what is no label (sound, wrong, unclear) for 1 answer",
    );
    answer({ [a]: "sound", [b]: "", [c]: "sound" });
    await settleCommand([...pack, "--session", "g-1"]);
    expect(lastOf()).toMatchObject({ settled: "unsettled" });
    answer({ [a]: "sound", [b]: "wrong", [c]: "sound" });
    const said = spyOn(console, "log");
    await settleCommand([...pack, "--session", "g-1"]);
    const lines = said.mock.calls.map(([line]) => (isString(line) ? line : ""));
    said.mockRestore();
    expect(lines).toContain("3 labelled passes: sound 2, wrong 1, unclear 0; wrong rate 0.33 (1/3 decided)");
    await settleCommand([...pack, "--session", "g-1"]);
    expect(lastOf()).toMatchObject({
      reading: "step",
      scored: { wins: 8, losses: 0, ties: 0 },
      settled: { labelled: 0, passes: { [a]: "sound", [b]: "wrong", [c]: "sound" } },
    });
    expect(of(name, "comparison.reported").filter(({ session }) => session === "g-1")).toHaveLength(2);

    const to = join(root, "handover");
    await expect(closeCommand([...pack, "--to", join(REPO, ".ana", "handover")])).rejects.toThrow(
      "lies inside the repository",
    );
    const handed = await closeCommand([...pack, "--to", to]);
    expect((await closeCommand([...pack, "--to", to])).harness).toBe(handed.harness);
    const other = join(root, "other");
    mkdirSync(other);
    writeFileSync(join(other, "notes.txt"), "");
    await expect(closeCommand([...pack, "--to", other])).rejects.toThrow(
      "holds something besides a handover",
    );
    const inside = harnessesOf(REPO, `test-${crypto.randomUUID()}`);
    try {
      const starterHandover = await closeCommand([...pack, "--to", inside, "--harness", "starter"]);
      expect(starterHandover.harness).not.toBe(handed.harness);
      const selected = readFileSync(join(inside, "REPORT.md"), "utf8");
      expect(selected).toContain("which is not the reference harness");
      expect(selected).toContain(`The current reference is B (${handed.harness.slice(0, 8)})`);
    } finally {
      rmSync(inside, { recursive: true, force: true });
    }
    const report = readFileSync(join(to, "REPORT.md"), "utf8");
    expect(report).toContain("settled 1 comparison, and 1 comparison is unsettled");
    expect(report).toContain("## The chance of a false promotion\n\n- Epoch 1:");
    expect(report).not.toContain("ex-001");
    expect(report).not.toContain("check-product");
    const links = readdirSync(join(to, "harness"), { recursive: true }).filter((entry) =>
      lstatSync(join(to, "harness", String(entry))).isSymbolicLink(),
    );
    expect(links).toEqual([]);
    expect(readFileSync(join(to, "RULES.md"), "utf8")).toContain("- R1: The answer is the base times six.");

    const before = read(join(REPO, ".ana", "d2", name, LOG_FILE)).length;
    const trial = join(root, "handover-solved");
    await expect(closeCommand([...pack, "--to", trial, "--solve", "no-such-task"])).rejects.toThrow(
      "--solve no-such-task: the campaign holds no task by that id",
    );
    rmSync(trial, { recursive: true, force: true });
    const solved = await closeCommand([...pack, "--to", trial, "--solve", "ex-001"], answering(strayed));
    expect(solved).toMatchObject({ harness: handed.harness, solved: ["pass"] });
    expect(read(join(REPO, ".ana", "d2", name, LOG_FILE))).toHaveLength(before);

    await harnessBuilder([...flags, "--moves", "1"], seats);
    expect(of(name, "harness.reverted")).toMatchObject([{ from: handed.harness, harness: first?.starter }]);
    const restored = join(root, "handover-reverted");
    const reverted = await closeCommand([...pack, "--to", restored]);
    expect(first?.starter).toBe(reverted.harness);
    const output = spyOn(console, "log");
    const hop = runtimeProcess.env.ANA_HOP;
    try {
      runtimeProcess.env.ANA_HOP = "1";
      await view([name]);
      const summary = output.mock.calls.flat().join("\n");
      expect(summary).toContain("1 revert");
      expect(summary).toContain("vs Starter Pack 0 won, 0 lost, 8 tied (no step)");
    } finally {
      output.mockRestore();
      if (hop === undefined) delete runtimeProcess.env.ANA_HOP;
      else runtimeProcess.env.ANA_HOP = hop;
    }
    expect(readFileSync(join(restored, "REPORT.md"), "utf8")).toContain(
      "The current reference is the Starter Built Harness",
    );
  });

  it("opens from a prompt, retries an invalid draft, waits under --hitl, and locks setting and level", async () => {
    const name = `${STEM}-prompt`;
    names.push(name);
    const folder = join(REPO, ".ana", "d2", name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "seed.json"), `${JSON.stringify({ from: null, events: 0 })}\n`);
    const prompt = "Multiplying a base by six, as a fixture.";
    const solver = ["--solver", "claude/claude-opus-5-5"];
    const flags = [
      "--name",
      name,
      "--project",
      PROJECT,
      ...solver,
      "--practice",
      "2",
      "--solve-minutes",
      "8",
      "--target",
      "5",
      "--level",
      "0.125",
      "--solves",
      "3",
      "--patience",
      "2",
    ];
    const { exam, examples } = draftedOf(SMALL);
    const wrong = {
      ...exam,
      reject_controls: [{ task: 0, answer: { answer: "12" }, check: "check-product" }],
    };
    const strayed: string[] = [];
    const seats: Seats = {
      seated: scriptedSeats({ held: { old: "none", fresh: "pass" }, starter: "none" }, examples, strayed),
      draft: (request) =>
        examine({
          ...request,
          ...scripted([
            ["draft_exam", wrong],
            ["draft_exam", exam],
          ]),
        }),
    };
    await expect(harnessBuilder(["--name", name], seats)).rejects.toThrow(
      "give the prompt the campaign opens from",
    );
    await expect(harnessBuilder([...flags, "--prompt", " "], seats)).rejects.toThrow("the prompt is empty");
    expect(await harnessBuilder([...flags, "--prompt", prompt, "--dry-run"], seats)).toMatchObject({
      move: "draft",
    });
    expect(existsSync(join(folder, LOG_FILE))).toBe(false);

    const fresh = `${STEM}-fresh`;
    names.push(fresh);
    const opening = ["--name", fresh, ...solver, "--prompt", prompt, "--patience", "1", "--moves", "0"];
    await expect(harnessBuilder(opening, seats)).rejects.toThrow("name --project");
    await expect(harnessBuilder([...opening, "--project", "a/b"], seats)).rejects.toThrow("--project a/b");
    expect(existsSync(join(REPO, ".ana", "d2", fresh))).toBe(false);
    expect(await harnessBuilder([...opening, "--project", PROJECT], seats)).toMatchObject({ move: "draft" });
    await expect(
      harnessBuilder(["--name", fresh, "--project", "elsewhere", "--moves", "0"], seats),
    ).rejects.toThrow(`this campaign belongs to project ${PROJECT}, and keeps it`);

    const waits = await harnessBuilder([...flags, "--prompt", prompt, "--hitl"], seats);
    expect(waits).toMatchObject({ move: "end", ending: "exam" });
    expect(of(name, "campaign.setting")).toMatchObject([{ minutes: 8, target: 5, solves: 3 }]);
    expect(of(name, "draft.finished")).toMatchObject([{ session: "d-1", stands: true, tries: 2 }]);
    expect(of(name, "checker.read").at(-1)).toMatchObject({
      admitted: [],
      faults: [containing("--admit check-product")],
    });
    expect(of(name, "contract.frozen")).toEqual([]);

    await expect(
      harnessBuilder([...flags, "--prompt", "Another exam", "--moves", "0"], seats),
    ).rejects.toThrow("another prompt");
    const next = await harnessBuilder(["--name", name, "--no-hitl", "--moves", "3"], seats);
    expect(of(name, "comparison.started")).toMatchObject([{ solves: 3 }]);
    expect(of(name, "comparison.started")[0]?.tasks).toHaveLength(5);
    expect(of(name, "comparison.reported")).toMatchObject([
      { reading: "step", scored: { wins: 5, losses: 0, ties: 0 } },
    ]);
    expect(next).toMatchObject({ move: "promote", code: "step" });
    expect(strayed).toEqual([]);

    await harnessBuilder(["--name", name, "--minutes", "200", "--moves", "0"], seats);
    expect(of(name, OPENED).at(-1)).toMatchObject({
      project: PROJECT,
      terms: { practice: "2", minutes: "200" },
    });
    await expect(
      harnessBuilder(["--name", name, "--solve-minutes", "30", "--moves", "0"], seats),
    ).rejects.toThrow("--solve-minutes 30 names another setting than the campaign's");
    const before = read(join(REPO, ".ana", "d2", name, LOG_FILE)).length;
    await expect(
      harnessBuilder(["--name", name, "--external-web-search", "--moves", "0"], seats),
    ).rejects.toThrow("solves already began");
    await expect(harnessBuilder(["--name", name, "--level", "0.05", "--moves", "0"], seats)).rejects.toThrow(
      "--level 0.05: the campaign's comparisons began at level 0.125",
    );
    expect(read(join(REPO, ".ana", "d2", name, LOG_FILE))).toHaveLength(before);
    await harnessBuilder(["--name", name, "--level", "0.125", "--moves", "0"], seats);
  });

  it.serial(
    "gates judged drafting on verified first-party reviewer capability while keeping dynamic lane choice flag-free",
    async () => {
      const { exam, examples } = draftedOf(SMALL);
      const judgedExam = {
        ...exam,
        tasks: asArray(exam.tasks).map((task) => ({
          ...asRecord(task),
          hidden: { ...asRecord(asRecord(task)?.hidden), judge_points: JUDGE_POINTS },
        })),
        objective: {
          quantity: "answer quality",
          direction: "higher",
          items: [
            {
              id: "clarity",
              kind: "judge",
              criterion: "Which answer explains the multiplication more clearly and concisely?",
            },
          ],
        },
      };
      const sameFamily = [
        "--project",
        PROJECT,
        "--solver",
        "claude/claude-opus-5-5",
        "--reviewer",
        "claude/claude-opus-5-5",
        "--prompt",
        "Multiplying a base by six, as a fixture.",
        "--practice",
        "2",
        "--target",
        "5",
        "--level",
        "0.125",
      ];
      const unknownReviewer = [...sameFamily, "--reviewer", "openrouter/auto"];
      const crossFamily = [...sameFamily, "--reviewer", "openai-codex/gpt-6.1-sol"];
      const makeSeats = (...drafts: JsonObject[]): Seats => ({
        seated: scriptedSeats({ held: { old: "none", fresh: "pass" }, starter: "none" }, examples, []),
        draft: (request) =>
          examine({ ...request, ...scripted(drafts.map((draft) => ["draft_exam", draft] as const)) }),
      });

      const unknownMendName = `${STEM}-unknown-reviewer-mend`;
      names.push(unknownMendName);
      await harnessBuilder(
        ["--name", unknownMendName, ...unknownReviewer, "--moves", "1"],
        makeSeats(judgedExam, exam),
      );
      expect(
        of(unknownMendName, "draft.call").some(
          ({ isError, text }) => isError === true && isString(text) && text.includes('expected "code"'),
        ),
      ).toBe(true);
      expect(of(unknownMendName, "draft.finished")).toMatchObject([
        { session: "d-1", stands: true, tries: 1 },
      ]);
      expect(of(unknownMendName, "contract.frozen")).toHaveLength(1);
      expect(of(unknownMendName, "checker.read").at(-1)?.faults).toEqual([]);

      const sameFamilyJudgeName = `${STEM}-same-family-judge`;
      names.push(sameFamilyJudgeName);
      await harnessBuilder(
        ["--name", sameFamilyJudgeName, ...sameFamily, "--moves", "1"],
        makeSeats(judgedExam),
      );
      expect(of(sameFamilyJudgeName, "draft.finished")).toMatchObject([{ session: "d-1", stands: true }]);
      expect(of(sameFamilyJudgeName, "checker.read").at(-1)?.faults).toEqual([]);
      expect(of(sameFamilyJudgeName, "contract.frozen")).toHaveLength(1);

      const crossCodeName = `${STEM}-cross-code`;
      names.push(crossCodeName);
      await harnessBuilder(["--name", crossCodeName, ...crossFamily, "--moves", "1"], makeSeats(exam));
      expect(of(crossCodeName, "contract.frozen")).toHaveLength(1);
      expect(of(crossCodeName, "checker.read").at(-1)?.faults).toEqual([]);

      const crossJudgeName = `${STEM}-cross-judge`;
      names.push(crossJudgeName);
      await harnessBuilder(["--name", crossJudgeName, ...crossFamily, "--moves", "1"], makeSeats(judgedExam));
      expect(of(crossJudgeName, "draft.finished")).toMatchObject([{ session: "d-1", stands: true }]);
      expect(of(crossJudgeName, "checker.read").at(-1)?.faults).toEqual([]);
      expect(of(crossJudgeName, "contract.frozen")).toHaveLength(1);
      const openCount = of(crossJudgeName, OPENED).length;
      expect(() =>
        opened(
          join(REPO, ".ana", "d2", crossJudgeName, LOG_FILE),
          flagsOf(["--name", crossJudgeName, "--reviewer", "openrouter/auto", "--budget", "100"]),
          "paid",
        ),
      ).toThrow("unknown vendor");
      expect(of(crossJudgeName, OPENED)).toHaveLength(openCount);

      const hitlName = `${STEM}-dyn-hitl`;
      names.push(hitlName);
      const said = spyOn(console, "log");
      const hitl = await harnessBuilder(
        ["--name", hitlName, ...crossFamily, "--hitl"],
        makeSeats(judgedExam),
      );
      const lines = said.mock.calls.map(([line]) => (isString(line) ? line : ""));
      said.mockRestore();
      expect(hitl).toMatchObject({ move: "end", ending: "exam" });
      expect(
        lines.filter((line) => line.startsWith("fault: ") && line.includes("--admit-judge")),
      ).toHaveLength(1);
      expect(lines.filter((line) => line.startsWith("to admit the judged"))).toEqual([
        containing("accept.ts"),
      ]);
      expect(of(hitlName, "contract.frozen")).toEqual([]);
      expect(of(hitlName, "checker.read").at(-1)?.faults).toEqual([
        containing("--admit check-product"),
        containing("--admit-judge"),
      ]);
    },
  );

  it("hands over a harness's links as links, and leaves nothing where the copy is not the harness", async () => {
    const name = `${STEM}-links`;
    seeded(name, SMALL);
    const pack = ["--name", name];
    const to = join(root, "handover-linked");
    await closeCommand([...pack, "--to", to, "--harness", "starter"]);
    expect(readFileSync(join(to, "REPORT.md"), "utf8")).toContain(
      "The current reference is the Starter Built Harness",
    );
    const host = join(root, "host-file.txt");
    writeFileSync(host, "HOST-FILE-CANARY\n");
    const built = join(root, "linked", "harness");
    cpSync(FIXTURE, built, { recursive: true });
    mkdirSync(join(built, ".toolchain", "bin"), { recursive: true });
    symlinkSync(host, join(built, ".toolchain", "bin", "leak"));
    const kept = await importCommand(["--name", name, "--harness", built]);
    await closeCommand([...pack, "--to", to, "--harness", kept.digest]);
    expect(readFileSync(join(to, "REPORT.md"), "utf8")).toContain("which is not the reference harness");
    append(join(REPO, ".ana", "d2", name, LOG_FILE), "harness.promoted", { harness: kept.digest });
    expect(await closeCommand([...pack, "--to", to])).toMatchObject({ harness: kept.digest });
    expect(lstatSync(join(to, "harness", ".toolchain")).isDirectory()).toBe(true);
    expect(readlinkSync(join(to, "harness", ".toolchain", "bin", "leak"))).toBe(host);
    const guide = join(kept.dir, "agent", "BUILT_AGENTS.md");
    renameSync(guide, join(kept.dir, "agent", "guide.md"));
    symlinkSync(join(kept.dir, "agent", "guide.md"), guide);
    const refused = join(root, "handover-refused");
    await expect(closeCommand([...pack, "--to", refused])).rejects.toThrow(
      "agent/BUILT_AGENTS.md links outside the harness",
    );
    expect(readdirSync(refused)).toEqual([]);
  });
});

describe.concurrent("a campaign's recovery from throws and pauses", () => {
  const LIMIT = "You've hit your limit · resets 11pm (UTC)";
  const stoppingHost = (name: string, nth: number) => {
    const sleeps: number[] = [];
    let now = Date.now();
    const host = {
      load: () => 0,
      cores: 1,
      waitMs: 1,
      now: () => now,
      sleep: async (ms: number) => {
        if (sleeps.push(ms) !== nth) return;
        wordCommand(["--name", name, "--stop", "done"]);
        now += 10_000_000;
      },
    };
    return { host, sleeps };
  };

  it("waits out a provider limit and two network crashes, then holds a pause before the next move", async () => {
    const name = `${STEM}-recover`;
    const flags = [...seeded(name, SMALL), "--practice", "2", "--target", "5", "--level", "0.125"];
    const log = join(REPO, ".ana", "d2", name, LOG_FILE);
    const { host, sleeps } = stoppingHost(name, 4);
    let tries = 0;
    const handover = join(root, "handover-on-end");
    const paused = await harnessBuilder([...flags, "--handover", handover, "--moves", "6"], {
      seated: answering([], GRADED_SMALL),
      host,
      prepare: async () => {
        tries += 1;
        if (tries === 1) throw new Error(LIMIT);
        if (tries === 2 || tries === 3) {
          const session = `b-${String(tries - 1)}`;
          append(log, "build.started", { session });
          append(log, "build.finished", {
            session,
            ended: "crashed",
            crash: tries === 2 ? "getaddrinfo ENOTFOUND api.example.test" : "ECONNRESET",
            turns: 0,
            billed: 0,
          });
          throw new Error("crashed");
        }
        append(log, "campaign.word", { word: "pause" });
        return 1;
      },
    });
    expect(paused).toMatchObject({ move: "end", ending: "operator" });
    expect(tries).toBe(4);
    expect(of(name, "campaign.waited")).toMatchObject([
      { for: "provider" },
      { for: "network", ms: 60_000, build: "b-1" },
      { for: "network", ms: 300_000, build: "b-2" },
    ]);
    expect(sleeps.slice(1)).toEqual([60_000, 300_000, host.waitMs]);
    expect(
      read(log)
        .filter(
          ({ kind }) => kind === "campaign.waited" || kind === "campaign.word" || kind === "build.finished",
        )
        .map(({ data }) => data.for ?? data.word ?? data.session),
    ).toEqual(["provider", "b-1", "network", "b-2", "network", "pause", "stop"]);
    expect(readFileSync(join(handover, "REPORT.md"), "utf8")).toContain(name);
  });

  it("ends on the environment where a move throws after a session that finished whole", async () => {
    const name = `${STEM}-noncrash`;
    const log = join(REPO, ".ana", "d2", name, LOG_FILE);
    await expect(
      harnessBuilder([...seeded(name, SMALL), "--moves", "2"], {
        seated: answering([], GRADED_SMALL),
        host: stoppingHost(name, 0).host,
        prepare: async () => {
          append(log, "build.finished", { session: "b-ok", ended: "finished", turns: 1, billed: 0 });
          throw new Error("plain failure");
        },
      }),
    ).rejects.toThrow("plain failure");
    expect(of(name, "campaign.ended")).toMatchObject([{ ending: "environment" }]);
  });

  it("ends on the environment where a Builder conversation throws without a crash", async () => {
    const name = `${STEM}-builderless`;
    const log = join(REPO, ".ana", "d2", name, LOG_FILE);
    const base = answering([], GRADED_SMALL);
    const flags = [...seeded(name, SMALL), "--practice", "2", "--target", "5", "--level", "0.125"];
    await expect(
      harnessBuilder([...flags, "--moves", "3"], {
        seated: (campaign, given) => {
          if (of(name, "campaign.move").some(({ move }) => move === "build")) {
            append(log, "campaign.word", { word: "stop", why: "a retried conversation would end here" });
          }
          return { ...base(campaign, given), builder: null };
        },
      }),
    ).rejects.toThrow("name --builder");
    expect(of(name, "campaign.ended")).toMatchObject([{ ending: "environment", move: "build" }]);
  });

  it("holds a pause before an exam is drafted, on the host's default wall", async () => {
    const name = `${STEM}-undrafted`;
    names.push(name);
    const { host, sleeps } = stoppingHost(name, 2);
    let drafts = 0;
    const prompt = [
      "--prompt",
      "Multiplying a base by six, as a fixture.",
      "--solver",
      "claude/claude-opus-5-5",
    ];
    const ended = await harnessBuilder(["--name", name, "--project", PROJECT, ...prompt, "--moves", "2"], {
      seated: answering([], GRADED_SMALL),
      host,
      draft: async () => {
        drafts += 1;
        append(join(REPO, ".ana", "d2", name, LOG_FILE), "campaign.word", { word: "pause" });
        throw new Error(LIMIT);
      },
    });
    expect(ended).toMatchObject({ move: "end", ending: "operator" });
    expect(drafts).toBe(1);
    expect(sleeps).toHaveLength(2);
  });

  it("exits cleanly on a reached bounded pause when the external waiter is gone instead of starting another move", async () => {
    const name = `${STEM}-bounded-pause`;
    const flags = [...seeded(name, SMALL), "--practice", "2", "--target", "5", "--level", "0.125"];
    const log = join(REPO, ".ana", "d2", name, LOG_FILE);
    let now = Date.now();
    let prepares = 0;
    const ended = await harnessBuilder([...flags, "--moves", "5"], {
      seated: answering([], GRADED_SMALL),
      host: {
        load: () => 0,
        cores: 1,
        waitMs: 1,
        now: () => now,
        sleep: async () => {
          now += 200_000;
        },
      },
      prepare: async () => {
        prepares += 1;
        append(log, "campaign.word", {
          word: "pause",
          why: "runs pause --after reported",
          after: "reported",
          base: 0,
        });
        append(log, "comparison.started", { session: "g-1", old: "s", fresh: "h1", starter: "s" });
        append(log, "comparison.reported", { session: "g-1", old: "s", fresh: "h1", reading: "no-step" });
        return 1;
      },
    });
    expect(prepares).toBe(1);
    expect(ended.move).not.toBe("end");
    expect(of(name, "campaign.ended")).toEqual([]);
  });

  it("pins harness-builder dry-run on ended log, duplicate ending dedup and empty-move refusal", async () => {
    const name = `${STEM}-hb-guards`;
    const flags = [...seeded(name, SMALL), "--practice", "2", "--target", "5", "--level", "0.125"];
    const log = join(REPO, ".ana", "d2", name, LOG_FILE);
    const seated = answering([], GRADED_SMALL);
    append(log, "campaign.word", { word: "stop", why: "done" });
    expect(await harnessBuilder([...flags, "--dry-run"], { seated })).toMatchObject({
      move: "end",
      ending: "operator",
    });
    expect(of(name, "campaign.ended")).toEqual([]);
    const capFlags = [...flags, "--budget", "0.5", "--reserve", "1"];
    expect(await harnessBuilder(capFlags, { seated })).toMatchObject({ move: "end", ending: "operator" });
    expect(await harnessBuilder(capFlags, { seated })).toMatchObject({ move: "end", ending: "budget" });
    expect(of(name, "campaign.ended")).toHaveLength(2);
    await harnessBuilder(capFlags, { seated });
    expect(of(name, "campaign.ended")).toHaveLength(2);
    await expect(
      harnessBuilder(
        [
          ...seeded(`${STEM}-hb-noop`, SMALL),
          "--practice",
          "2",
          "--target",
          "5",
          "--level",
          "0.125",
          "--moves",
          "2",
        ],
        { seated, prepare: async () => 0 },
      ),
    ).rejects.toThrow("the move changed nothing");
    expect(of(`${STEM}-hb-noop`, "campaign.ended")).toMatchObject([
      { ending: "environment", move: "prepare" },
    ]);
    const uncapped = `${STEM}-uncapped`;
    const resume = seeded(uncapped, SMALL);
    wordCommand(["--name", uncapped, "--budget", "42"]);
    await harnessBuilder([...resume, "--moves", "0"], { seated });
    expect(of(uncapped, OPENED).at(-1)?.budget).toEqual({ dollars: 42, reserve: 3 });
  });

  it("pauses immediately in the main loop when already past --ablation, after finishing any open comparison", async () => {
    const seated = answering([], GRADED_SMALL);
    const pastAblation = async (name: string) => {
      const flags = [...seeded(name, SMALL), "--practice", "2", "--target", "5", "--level", "0.125"];
      await harnessBuilder([...flags, "--moves", "2"], { seated });
      for (const n of [1, 2, 3, 4]) {
        const terms = { session: `g-${String(n)}`, old: "starter", fresh: `h-${String(n)}` };
        append(join(REPO, ".ana", "d2", name, LOG_FILE), "comparison.started", {
          ...terms,
          starter: "starter",
        });
        append(join(REPO, ".ana", "d2", name, LOG_FILE), "comparison.reported", {
          ...terms,
          reading: "no-step",
        });
      }
      return flags;
    };
    const offName = `${STEM}-ablation-off`;
    await harnessBuilder([...(await pastAblation(offName)), "--moves", "1"], { seated });
    expect(of(offName, "campaign.word")).toEqual([]);
    const doneName = `${STEM}-ablation-ready`;
    const doneFlags = await pastAblation(doneName);
    const paused = await harnessBuilder([...doneFlags, "--ablation", "--moves", "5"], { seated });
    expect(paused.move).not.toBe("end");
    expect(of(doneName, "campaign.word")).toMatchObject([
      { word: "pause", after: "ablation", why: "--ablation (4 comparisons, 0 promotions)" },
    ]);
    expect(of(doneName, "campaign.ended")).toEqual([]);
    expect(of(doneName, "build.started")).toEqual([]);

    const openName = `${STEM}-ablation-open`;
    const openFlags = [...seeded(openName, SMALL), "--practice", "2", "--target", "5", "--level", "0.125"];
    const tiedSeated = scriptedSeats(
      { held: { old: "none", fresh: "none" }, starter: "none" },
      GRADED_SMALL,
      [],
    );
    const bounded = await harnessBuilder([...openFlags, "--moves", "3"], { seated: tiedSeated });
    expect(bounded).toMatchObject({ move: "build" });
    expect(of(openName, "build.finished")).toEqual([]);
    expect(of(openName, "campaign.ended")).toEqual([]);
    const openLog = join(REPO, ".ana", "d2", openName, LOG_FILE);
    const g1Start = of(openName, "comparison.started")[0] ?? {};
    const starterDigest = g1Start.starter ?? "starter";
    for (const n of [2, 3, 4]) {
      append(openLog, "comparison.started", {
        ...g1Start,
        session: `g-${String(n)}`,
        fresh: `h-${String(n)}`,
      });
      append(openLog, "comparison.reported", {
        session: `g-${String(n)}`,
        old: starterDigest,
        fresh: `h-${String(n)}`,
        reading: "no-step",
      });
    }
    append(openLog, "comparison.started", { ...g1Start, session: "g-5" });
    const afterOpen = await harnessBuilder([...openFlags, "--ablation", "--moves", "5"], {
      seated: tiedSeated,
    });
    expect(afterOpen.move).not.toBe("end");
    expect(of(openName, "comparison.reported").map(({ session }) => session)).toContain("g-5");
    expect(of(openName, "campaign.word")).toMatchObject([
      { word: "pause", after: "ablation", why: "--ablation (5 comparisons, 0 promotions)" },
    ]);
    expect(of(openName, "campaign.ended")).toEqual([]);
    expect(of(openName, "build.started")).toHaveLength(1);
  });

  it("reopens campaign fresh after draft replacement so preparation validates the replacement exam", async () => {
    const name = `${STEM}-reopen-after-draft`;
    names.push(name);
    const { exam: examA, examples: examplesA } = draftedOf(SMALL);
    const replacedTasks = SMALL.map((task, idx) => ({
      ...task,
      family: `replaced-${String(idx + 1)}`,
      publicInput: { base: 101 + idx },
    }));
    const { exam: examB, examples: examplesB } = draftedOf(replacedTasks);
    const baseFlags = [
      "--name",
      name,
      "--project",
      PROJECT,
      "--solver",
      "claude/claude-opus-5-5",
      "--reviewer",
      "claude/claude-opus-5-5",
      "--prompt",
      "Multiplying a base by six, as a fixture.",
      "--practice",
      "2",
      "--target",
      "5",
      "--level",
      "0.125",
    ];
    await expect(
      harnessBuilder([...baseFlags, "--moves", "1"], {
        seated: scriptedSeats({ held: { old: "none", fresh: "pass" }, starter: "none" }, examplesA, []),
        draft: (request) => examine({ ...request, ...scripted([["draft_exam", examA]]) }),
        audit: async (_reader, target) => {
          append(target.log, "referee.draft", {
            session: target.session,
            pass: target.pass ?? 1,
            error: "transient provider error",
          });
          return {
            verdict: "skipped",
            error: "transient provider error",
            findings: [],
            summary: "transient provider error",
            probes: [],
          };
        },
      }),
    ).rejects.toThrow("transient provider error");
    expect(of(name, "exam.drafted")).toHaveLength(1);
    expect(of(name, "contract.frozen")).toEqual([]);

    let auditCount = 0;
    const seats: Seats = {
      seated: scriptedSeats({ held: { old: "none", fresh: "pass" }, starter: "none" }, examplesB, []),
      draft: (request) => examine({ ...request, ...scripted([["draft_exam", examB]]) }),
      audit: async (_reader, target) => {
        auditCount += 1;
        if (auditCount === 1) {
          const finding = {
            verdict: "defects" as const,
            findings: [
              { kind: "vacuous-pass" as const, task: "ex-001", rule: "R1", probe: 1, reason: "replace A" },
            ],
            summary: "replace A with B",
            probes: [],
          };
          append(target.log, "referee.draft", {
            session: target.session,
            pass: target.pass ?? 1,
            verdict: finding.verdict,
            findings: finding.findings,
            summary: finding.summary,
            error: "transcript incomplete",
            probeRows: [],
          });
          return finding;
        }
        append(target.log, "referee.draft", {
          session: target.session,
          pass: target.pass ?? 1,
          ...(target.sandbox?.engines === undefined
            ? {}
            : { instrumentDigest: draftInstrumentDigest(target.contract, target.sandbox.engines) }),
          verdict: "sound",
          findings: [],
          summary: "sound on B",
          probeRows: [],
        });
        return { verdict: "sound", findings: [], summary: "sound on B", probes: [] };
      },
    };
    await harnessBuilder(["--name", name, "--moves", "1"], seats);
    expect(auditCount).toBe(1);
    expect(of(name, "draft.started")).toHaveLength(1);
    expect(of(name, "contract.frozen")).toEqual([]);
    await harnessBuilder(["--name", name, "--moves", "2"], seats);
    expect(of(name, "exam.drafted")).toHaveLength(2);
    expect(of(name, "contract.frozen")).toHaveLength(1);
    const proposedFamilies = of(name, "task.proposed").map((d) => d.family);
    expect(proposedFamilies).toEqual(replacedTasks.map(({ family }) => family));
  });
});

describe("a comparison's packet for a person", () => {
  it("holds every rejection that set a task aside, and three earned rejections and three passes drawn by the comparison's id", () => {
    const named = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, index) => `${prefix}-${String(index)}`);
    const aside = named("aside", 12);
    const [earned, passed] = [named("solver-fail", 9), named("pass", 9)];
    const packet = packetOf({ aside, others: earned }, passed, "g-1");
    expect(packet.rejections.slice(0, 12)).toEqual(aside);
    expect(packet.rejections.slice(12)).toHaveLength(3);
    expect(packet.rejections.slice(12).every((solve) => earned.includes(solve))).toBe(true);
    expect(packet.passes).toHaveLength(3);
    expect(packet.passes.every((solve) => passed.includes(solve))).toBe(true);
    expect(packetOf({ aside, others: earned.toReversed() }, passed.toReversed(), "g-1")).toEqual(packet);
    expect(packetOf({ aside, others: earned }, passed, "g-2")).not.toEqual(packet);
    expect(packetOf({ aside: [], others: ["e"] }, ["p", "q"], "g-1")).toEqual({
      rejections: ["e"],
      passes: arrayWith(["p", "q"]),
    });
  });

  it("prints usage on checkpoint.ts --help without throwing", () => {
    const help = runSync([capturedExecPath, join(REPO, "tools/campaign/checkpoint.ts"), "--help"], {
      cwd: REPO,
    });
    expect(help.exitCode).toBe(0);
    expect(decodeOutput(help.stdout)).toContain("bun tools/campaign/checkpoint.ts --name <name> --id <id>");
    expect(decodeOutput(help.stdout)).toContain("--new");
    expect(decodeOutput(help.stdout)).toContain("--target");
    expect(decodeOutput(help.stderr)).toBe("");
  });

  it("acquires campaign.lock before the first persistent opening on fresh runs while keeping dry runs read-only", async () => {
    const dryName = `${STEM}-fresh-lock-dry`;
    names.push(dryName);
    const dryFolder = join(REPO, ".ana", "d2", dryName);
    const baseSeated = scriptedSeats(
      { held: { old: "none", fresh: "pass" }, starter: "none" },
      GRADED_SMALL,
      [],
    );
    await harnessBuilder(
      [
        "--name",
        dryName,
        "--project",
        PROJECT,
        "--prompt",
        "dry run lock check",
        ...OPENED_FROM,
        "--dry-run",
        "--moves",
        "0",
      ],
      { seated: baseSeated },
    );
    expect(existsSync(dryFolder)).toBe(false);

    const lockedFreshName = `${STEM}-fresh-lock-preheld`;
    names.push(lockedFreshName);
    const lockedFreshFolder = join(REPO, ".ana", "d2", lockedFreshName);
    mkdirSync(lockedFreshFolder, { recursive: true });
    const preheldLock = join(lockedFreshFolder, "campaign.lock");
    expect(hold(preheldLock, "other-holder")).toBe(true);
    try {
      await expect(
        harnessBuilder(
          [
            "--name",
            lockedFreshName,
            "--project",
            PROJECT,
            "--prompt",
            "blocked before opening",
            ...OPENED_FROM,
            "--moves",
            "0",
          ],
          { seated: baseSeated },
        ),
      ).rejects.toThrow(/already held by another live campaign process/u);
      expect(existsSync(join(lockedFreshFolder, LOG_FILE))).toBe(false);
    } finally {
      release(preheldLock);
    }

    const raceName = `${STEM}-fresh-lock-race`;
    names.push(raceName);
    const raceFolder = join(REPO, ".ana", "d2", raceName);
    let sawLockAtDraft = false;
    let secondError = "";
    const seats: Seats = {
      seated: baseSeated,
      draft: async () => {
        sawLockAtDraft = readlinkSync(join(raceFolder, "campaign.lock")).length > 0;
        try {
          await harnessBuilder(
            [
              "--name",
              raceName,
              "--project",
              PROJECT,
              "--prompt",
              "second launch",
              ...OPENED_FROM,
              "--moves",
              "0",
            ],
            { seated: baseSeated },
          );
        } catch (error) {
          secondError = errorMessage(error);
        }
        throw new Error("stop-after-lock-check");
      },
    };
    await expect(
      harnessBuilder(
        [
          "--name",
          raceName,
          "--project",
          PROJECT,
          "--prompt",
          "first launch",
          ...OPENED_FROM,
          "--moves",
          "1",
        ],
        seats,
      ),
    ).rejects.toThrow("stop-after-lock-check");
    expect(sawLockAtDraft).toBe(true);
    expect(secondError).toMatch(/already held by another live campaign process/u);
    expect(of(raceName, OPENED)).toHaveLength(1);
  });

  it("refuses under campaign.lock when ANA_EXPECTED_LAUNCH sees a reached pause or newer launch", async () => {
    const guarded = `${STEM}-expected-launch`;
    const log = join(REPO, ".ana", "d2", guarded, LOG_FILE);
    const flags = [...seeded(guarded, SMALL), "--moves", "1"];
    append(log, "campaign.word", { word: "pause", after: "ablation", why: "--ablation (4 comparisons)" });
    const beforeCount = read(log).length;
    const prevExpected = runtimeProcess.env.ANA_EXPECTED_LAUNCH;
    const prevAfterMove = runtimeProcess.env.ANA_AFTER_MOVE;
    runtimeProcess.env.ANA_EXPECTED_LAUNCH = "";
    delete runtimeProcess.env.ANA_AFTER_MOVE;
    try {
      const outcome = await harnessBuilder(flags, { seated: answering([], GRADED_SMALL) });
      expect(outcome).toMatchObject({ move: "end", ending: "stop", code: "superseded" });
      expect(read(log)).toHaveLength(beforeCount);

      const newer = `${STEM}-newer-launch`;
      const newerLog = join(REPO, ".ana", "d2", newer, LOG_FILE);
      const newerFlags = [...seeded(newer, SMALL), "--moves", "1"];
      writeReceipt(newerLog, nextRun(newerLog), {
        at: "2026-12-14T00:00:00.000Z",
        pid: runtimeProcess.pid,
        flags: newerFlags,
        envFile: null,
        commit: "a".repeat(40),
        dirty: false,
        load: 0,
        cores: 1,
      });
      const newerBefore = read(newerLog).length;
      runtimeProcess.env.ANA_EXPECTED_LAUNCH = "2026-12-13T23:00:00.000Z";
      const newerOutcome = await harnessBuilder(newerFlags, { seated: answering([], GRADED_SMALL) });
      expect(newerOutcome).toMatchObject({ move: "end", ending: "stop", code: "superseded" });
      expect(read(newerLog)).toHaveLength(newerBefore);
    } finally {
      if (prevExpected === undefined) delete runtimeProcess.env.ANA_EXPECTED_LAUNCH;
      else runtimeProcess.env.ANA_EXPECTED_LAUNCH = prevExpected;
      if (prevAfterMove === undefined) delete runtimeProcess.env.ANA_AFTER_MOVE;
      else runtimeProcess.env.ANA_AFTER_MOVE = prevAfterMove;
    }
  });
});
