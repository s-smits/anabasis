import { describe, expect, it, setDefaultTimeout, spyOn } from "bun:test";
import { draftInstrumentDigest } from "../src/audit/draft-audit.ts";
import { pendingSignals } from "../src/campaign/opening.ts";
import { examine } from "../src/examiner/session.ts";
import { append, LOG_FILE, read } from "../src/kernel/log.ts";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { parseJsonAs } from "../src/meta/json-runtime.ts";
import { isString, type JsonObject, textOf } from "../src/meta/json-shape.ts";
import { join } from "../src/meta/path.ts";
import { capturedExecPath, errorMessage, runtimeProcess } from "../src/meta/process.ts";
import { decodeOutput, hold, release, runSync } from "../src/meta/subprocess.ts";
import { openCampaign, packNamed } from "../tools/campaign/campaign.ts";
import { flagsHelp, flagsOf, opened, type Seats } from "../tools/campaign/campaign-terms.ts";
import { closeCommand } from "../tools/campaign/close.ts";
import { harnessBuilder } from "../tools/campaign/harness-builder.ts";
import { importCommand } from "../tools/campaign/import.ts";
import { packetOf, settleCommand } from "../tools/campaign/settle.ts";
import { wordCommand } from "../tools/campaign/signal.ts";
import { runAccept } from "../tools/eval/accept.ts";
import { nextRun, writeReceipt } from "../tools/runs/receipt.ts";
import { harnessesOf } from "../tools/runs/registry.ts";
import { scriptedSeats } from "../tools/runs/rehearse.ts";
import { ADMIT, campaignRuns, clockedHost, PROJECT, REPO } from "./helpers/campaign-run.ts";
import { withEnv } from "./helpers/env.ts";
import { answered, control, draftArgs, HANDED, handed, SOUND } from "./helpers/examiner-seat.ts";
import {
  FINISH_IDLE,
  type FixtureTask,
  fixtureTasks,
  gradedOf,
  OPENED_FROM,
  scriptedModel,
  type Step,
  supplying,
} from "./helpers/fixture-pack.ts";
import { lay } from "./helpers/lay.ts";
import { anyOf, arrayWith, containing, objectWith } from "./helpers/matchers.ts";

const { root, folder, log, named, events, add, of, seeded } = campaignRuns("hb");
const OPENED = "campaign.opened";
const REPORTED = "comparison.reported";
const FROZEN = "contract.frozen";
const MODEL = "claude/claude-opus-5-5";
const PROMPT = ["--prompt", "Multiplying a base by six, as a fixture."] as const;
const PINNED = "--practice 2 --target 5 --level 0.125".split(" ");
const STILL = ["--moves", "0"] as const;
const TASKS = fixtureTasks(16);
const SMALL = fixtureTasks(7);

setDefaultTimeout(600_000);

type Graded = Parameters<typeof scriptedSeats>[1];
const seating = (graded: Graded, strayed: string[] = [], fresh: "pass" | "none" = "pass") =>
  scriptedSeats({ held: { old: "none", fresh }, starter: "none" }, graded, strayed);
const seated = seating(gradedOf(SMALL));
const examining =
  (...calls: Step[]): NonNullable<Seats["examine"]> =>
  (request) =>
    examine({ ...request, ...scriptedModel(calls) });
const drafting =
  (...drafts: JsonObject[]): NonNullable<Seats["draft"]> =>
  (request) =>
    examine({ ...request, ...scriptedModel(drafts.map((draft) => ["draft_exam", draft] as const)) });
const small = (part: string) => [...seeded(named(part), SMALL), ...ADMIT];

function draftedOf(tasks: readonly FixtureTask[]) {
  const args = draftArgs({
    ...SOUND,
    tasks: tasks.map(({ family, publicInput, hidden }) => ({
      family,
      publicInput: { instruction: `Write six times the base to ${HANDED}.`, ...publicInput },
      hidden,
    })),
    accept: tasks.map(({ publicInput }, task) => ({ task, ...control(String(publicInput.base * 6)) })),
  });
  const objective = { none: "A fixture: every task has one product, and no product is better than another." };
  const examples = tasks.map(({ taskId, publicInput }) => ({
    taskId,
    ...answered(String(publicInput.base * 6)),
    refusedBy: null,
  }));
  return { exam: { ...args, objective }, examples };
}

async function printed<T>(run: () => Promise<T>) {
  const said = spyOn(console, "log");
  try {
    const made = await run();
    return { made, lines: said.mock.calls.map(([line]) => (isString(line) ? line : "")) };
  } finally {
    said.mockRestore();
  }
}

describe("the campaign's executing Bun and opening guards", () => {
  it("refuses a mismatched Bun pin from its tree manifest before writing a campaign", () => {
    const tree = join(root, "pinned");
    mkdirSync(tree);
    cpSync(join(REPO, "tools"), join(tree, "tools"), { recursive: true });
    for (const part of ["src", "vendor", "node_modules"]) symlinkSync(join(REPO, part), join(tree, part));
    const manifest = parseJsonAs<JsonObject>(readFileSync(join(REPO, "package.json"), "utf8"));
    const pinned = { ...manifest, packageManager: "bun@0.0.1", engines: { bun: "0.0.1" } };
    lay(tree, { "package.json": JSON.stringify(pinned) });
    const seats = ["builder", "examiner", "reviewer", "solver"].flatMap((seat) => [`--${seat}`, MODEL]);
    const opening = ["--name", "pinned", "--project", PROJECT, ...PROMPT, "--budget", "100", ...STILL];
    const result = runSync(
      [capturedExecPath, join(tree, "tools/campaign/harness-builder.ts"), ...opening, ...seats],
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

  it("asks for a reviewer and an Examiner before paid work, keeps them, and has only a known vendor judge", () => {
    const at = (part: string) => join(root, "terms", part, LOG_FILE);
    const flags = (...more: string[]) =>
      flagsOf(["--name", "terms", "--project", PROJECT, ...OPENED_FROM, "--budget", "100", ...more]);
    const paid = (part: string, ...more: string[]) => opened(at(part), flags(...more), "paid");
    const seats = ["--examiner", MODEL, "--reviewer"];
    expect(() => paid("reviewer")).toThrow("--reviewer");
    expect(read(at("reviewer"))).toEqual([]);
    expect(opened(at("reviewer"), flags(), "scripted")).toMatchObject({
      seats: { reviewer: null },
      terms: { level: "0.15" },
    });
    expect(() => paid("reviewer")).toThrow("--reviewer");
    expect(() => paid("reviewer", "--reviewer", MODEL)).toThrow("--examiner");
    for (const more of [[...seats, MODEL], []])
      expect(paid("reviewer", ...more).seats.reviewer?.model).toBe(MODEL);

    expect(() => flags("--reviewer", MODEL, "--admit-judge")).toThrow("Unknown option");
    for (const [judged, ...reviewer] of [
      [true, MODEL],
      [true, "openrouter/anthropic/claude-fable-5-2"],
      [true, "anthropic/sonnet-5-5"],
      [false, "openrouter/auto"],
      [true, "codex/gpt-6.1-sol"],
      [false, "codex/gpt-6.1-sol", "--hitl"],
    ] as const)
      expect(paid("judged", ...seats, ...reviewer).judged).toBe(judged);

    mkdirSync(join(root, "terms", "frozen"), { recursive: true });
    const clarity = { id: "clarity", weight: 1, kind: "judge", criterion: "Clear and complete steps." };
    const objective = { quantity: "quality", direction: "higher", scale: "unit", items: [clarity] };
    append(at("frozen"), "exam.drafted", { session: "d-1", draft: { objective } });
    paid("frozen", ...seats, "openrouter/auto");
    append(at("frozen"), FROZEN, { contract: "c", checks: "k" });
    expect(() => paid("frozen", "--reviewer", "openrouter/auto")).toThrow(/unknown vendor/u);
    paid("frozen", "--reviewer", MODEL);
  });

  it("refuses a launch without a budget, target, credential, name or whole number, and one that is no word", async () => {
    const name = named("led-term");
    const launch = ["--name", name, "--project", PROJECT, ...OPENED_FROM];
    for (const flag of ["--name", "--budget", "--target", "--solves"]) expect(flagsHelp()).toContain(flag);
    await expect(harnessBuilder([...launch, "--dry-run"])).rejects.toThrow("name --budget");
    opened(log(name), flagsOf(launch), "scripted");
    await expect(harnessBuilder(["--name", name, "--dry-run"])).rejects.toThrow("name --budget");
    const [first] = of(name, OPENED);
    expect(first?.externalWebSearch).toBeUndefined();
    add(name, OPENED, { ...first, led: true });
    expect(opened(log(name), flagsOf(launch), "scripted")).not.toHaveProperty("led");
    expect(events(name)).toHaveLength(2);

    for (const [flags, refusal] of [
      [["--name", `${name}-missing`, "--stop", "x"], "has no opening on record"],
      [["--name", name, "--stop", "x", "--budget", "5"], "one word"],
      [["--name", name, "--cause", "the host was loaded"], ""],
    ] as const)
      expect(() => wordCommand([...flags])).toThrow(refusal);
    await expect(harnessBuilder([], { seated })).rejects.toThrow("name --name, the campaign");
    for (const moves of ["-1", "abc"])
      await expect(
        harnessBuilder([...small(`bad-moves-${moves}`), `--moves=${moves}`], { seated }),
      ).rejects.toThrow("the moves to make are a number");

    const seats = ["builder", "examiner", "reviewer"].flatMap((seat) => [`--${seat}`, MODEL]);
    const paid = [...small("small"), "--budget", "100", ...seats, "--dry-run"];
    await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: "a-login", OPENROUTER_API_KEY: undefined }, async () => {
      const untargeted = harnessBuilder([...paid, "--target", "4"]);
      await expect(untargeted).rejects.toThrow("name a --target of at least 5");
      expect(await harnessBuilder([...paid, "--target", "5"])).toMatchObject({ move: "accept" });
      const keyless = [...paid, "--solver", "openrouter/deepseek/deepseek-v4.1-flash-1017", "--target", "8"];
      await expect(harnessBuilder(keyless)).rejects.toThrow("its provider holds no credential");
    });
  });

  it("opens from a prompt file, keeps its terms, and ends on a budget word lower than its flag", async () => {
    const name = named("budget");
    const file = join(root, "prompt.txt");
    writeFileSync(file, `  ${OPENED_FROM[1]}\n`);
    const run = (...args: string[]) =>
      harnessBuilder(["--name", name, ...STILL, ...args], { seated: seating(gradedOf(TASKS)) });
    const flags = ["--project", PROJECT, "--prompt-file", file, "--solver", MODEL];
    for (const [flag, value] of [
      ["--seed-dir", file],
      ["--seed-dir", join(root, "absent")],
      ["--patience", "0"],
      ["--promotions", "1.5"],
    ] as const)
      await expect(run(...flags, flag, value)).rejects.toThrow(flag);
    expect(events(name)).toEqual([]);
    await run(...flags, "--seed-dir", root, "--external-web-search", "--budget", "300", "--patience", "1");
    const terms = { prompt: OPENED_FROM[1], seedDir: root, externalWebSearch: true, patience: 1 };
    expect(of(name, OPENED)).toMatchObject([{ ...terms, budget: { dollars: 300, reserve: 3 } }]);
    wordCommand(["--name", name, "--budget", "1"]);
    expect(await run("--budget", "300")).toMatchObject({ move: "end", ending: "budget" });
    expect(of(name, OPENED).at(-1)).toMatchObject({ ...terms, budget: { dollars: 1, reserve: 3 } });
    expect(pendingSignals(events(name))).toEqual([]);

    const uncapped = named("uncapped");
    const resumed = [...seeded(uncapped, SMALL), ...ADMIT, ...STILL];
    wordCommand(["--name", uncapped, "--budget", "42"]);
    await harnessBuilder(resumed, { seated });
    expect(of(uncapped, OPENED).at(-1)?.budget).toEqual({ dollars: 42, reserve: 3 });

    const unseated = named("refused-first");
    await expect(
      harnessBuilder(["--name", unseated, "--project", PROJECT, ...OPENED_FROM], { seated }),
    ).rejects.toThrow("a rehearsal seats no Examiner");
    expect(of(unseated, "campaign.setting")).toHaveLength(1);
    for (const kind of ["campaign.move", "campaign.ended"] as const) expect(of(unseated, kind)).toEqual([]);
  });

  it("ends open build, exam, and draft sessions as killed before its first move, and never twice", async () => {
    const name = named("cut");
    const flags = [...seeded(name, SMALL), ...ADMIT, ...PINNED, "--patience", "1"];
    const seats: Seats = {
      seated: (campaign, given) => ({
        ...seated(campaign, given),
        builder: scriptedModel([["finish", { note: "Done." }]]),
      }),
      examine: examining(FINISH_IDLE, FINISH_IDLE),
    };
    await harnessBuilder([...flags, "--moves", "2"], seats);
    for (const [kind, session] of [
      ["exam", "x-1"],
      ["build", "b-1"],
      ["draft", "d-1"],
    ] as const) {
      add(name, `${kind}.started`, { session });
      add(name, `${kind}.turn`, { session, usage: { cost: { total: 0.25 } } });
    }
    const before = events(name).length;
    await harnessBuilder([...flags, "--moves", "1"], seats);
    const after = events(name).slice(before);
    const cut = { ended: "killed", crash: null, turns: 1, billed: 0.25 };
    expect(after.slice(0, 2)).toMatchObject([
      { kind: "build.finished", data: { session: "b-1", ...cut } },
      { kind: "exam.finished", data: { session: "x-1", ...cut } },
    ]);
    expect(after.find(({ kind }) => kind === "draft.finished")?.data).toMatchObject({
      session: "d-1",
      ...cut,
    });
    expect(after.some(({ kind }) => kind === "build.started")).toBe(false);
    await harnessBuilder([...flags, ...STILL], seats);
    expect(events(name).filter(({ data }) => data.ended === "killed")).toHaveLength(3);
  });
});

describe.concurrent("end-to-end campaign lifecycles, settlement, and handover", () => {
  it("runs --hitl promotion, load-wait, revert, blind settlement, and handover", async () => {
    const name = named("climb");
    const pack = ["--name", name];
    const flags = [...seeded(name, TASKS), ..."--practice 2 --target 8 --patience 1".split(" ")];
    const strayed: string[] = [];
    const seats: Seats = { seated: seating(gradedOf(TASKS), strayed), examine: supplying(8) };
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
    const attended = (...more: string[]) => harnessBuilder([...flags, "--hitl", ...more], { ...seats, host });
    await attended();
    expect(of(name, "checker.read").at(-1)).toMatchObject({
      admitted: [],
      faults: [containing("--admit check-product")],
    });
    expect(of(name, FROZEN)).toEqual([]);
    expect(await attended(...ADMIT)).toMatchObject({ move: "end", ending: "exam" });
    expect(of(name, "checker.read").at(-1)).toMatchObject({ admitted: ["check-product"], faults: [] });
    expect(of(name, FROZEN)).toEqual([]);
    const campaign = await openCampaign(packNamed({ name }));
    expect(await runAccept(campaign, { admit: ["check-product"], freeze: true })).toBe(0);
    expect(await attended()).toMatchObject({ move: "promote" });
    const kept = events(name);
    const waited = kept.findIndex(({ kind }) => kind === "campaign.waited");
    expect(of(name, "campaign.waited")).toEqual([
      objectWith({ comparison: "g-1", load: 99, cores: 4, ms: anyOf(Number) }),
    ]);
    const held = kept[waited]?.data.task;
    expect(waited).toBeLessThan(
      kept.findLastIndex(({ kind, data }) => kind === "solve.started" && data.task === held),
    );
    const moves = of(name, "campaign.move");
    expect(moves.filter(({ load }) => load !== undefined)).toEqual([]);
    for (const made of moves.filter(({ move }) => move === "compare"))
      expect(made).toMatchObject({ level: 0.15 });
    const [first] = of(name, REPORTED);
    const stepped = { reading: "step", scored: { wins: 8, losses: 0, ties: 0 } };
    expect(first).toMatchObject({ ...stepped, settled: "unsettled" });
    expect(of(name, "harness.promoted")).toEqual([]);
    expect(await harnessBuilder(flags, seats)).toMatchObject({ move: "promote" });
    expect(of(name, OPENED).at(-1)).toMatchObject({ attended: true });
    await harnessBuilder([...flags, "--no-hitl", "--moves", "1"], seats);
    expect(of(name, "build.started")).toHaveLength(1);
    expect(of(name, OPENED).at(-1)).not.toHaveProperty("attended");
    expect(of(name, "harness.promoted")).toMatchObject([{ harness: first?.fresh }]);
    expect(strayed).toEqual([]);

    const settling = join(folder(name), "settle-g-1");
    const file = join(settling, "labels.json");
    const settle = () => settleCommand([...pack, "--session", "g-1"]);
    const reports = () => of(name, REPORTED).filter(({ session }) => session === "g-1");
    const packet = () => {
      const { rejections, passes } = parseJsonAs<Record<string, JsonObject>>(readFileSync(file, "utf8"));
      return [Object.keys(rejections ?? {}), Object.keys(passes ?? {})] as const;
    };
    await settle();
    const [rejected, drawn] = packet();
    expect(rejected).toEqual([]);
    expect(drawn).toHaveLength(3);
    rmSync(file);
    await settle();
    expect(packet()[1]).toEqual(drawn);
    const shown = readFileSync(join(settling, `${drawn[0]}.json`), "utf8");
    expect(Object.keys(parseJsonAs<{ contract: JsonObject }>(shown).contract)).toEqual(
      arrayWith(["scope", "conventions", "rules", "answerFormat"]),
    );
    expect(shown).not.toContain(first?.fresh ?? "");
    const label = (second: string) => {
      const passes = Object.fromEntries(drawn.map((solve, at) => [solve, at === 1 ? second : "sound"]));
      writeFileSync(file, JSON.stringify({ rejections: {}, passes }));
      return passes;
    };
    label("wrng");
    await expect(settle()).rejects.toThrow("holds what is no label (sound, wrong, unclear) for 1 answer");
    label("");
    await settle();
    expect(reports().at(-1)).toMatchObject({ settled: "unsettled" });
    const passes = label("wrong");
    const { lines } = await printed(settle);
    expect(lines).toContain("3 labelled passes: sound 2, wrong 1, unclear 0; wrong rate 0.33 (1/3 decided)");
    await settle();
    expect(reports().at(-1)).toMatchObject({ ...stepped, settled: { labelled: 0, passes } });
    expect(reports()).toHaveLength(2);

    const to = join(root, "handover");
    const close = (...more: string[]) => closeCommand([...pack, "--to", ...more]);
    const report = (dir: string) => readFileSync(join(dir, "REPORT.md"), "utf8");
    await expect(close(join(REPO, ".ana", "handover"))).rejects.toThrow("lies inside the repository");
    const handover = await close(to);
    expect((await close(to)).harness).toBe(handover.harness);
    const other = join(root, "other");
    lay(other, { "notes.txt": "" });
    await expect(close(other)).rejects.toThrow("holds something besides a handover");
    const inside = harnessesOf(REPO, `test-${crypto.randomUUID()}`);
    try {
      expect((await close(inside, "--harness", "starter")).harness).not.toBe(handover.harness);
      expect(report(inside)).toContain("which is not the reference harness");
      expect(report(inside)).toContain(`The current reference is B (${handover.harness.slice(0, 8)})`);
    } finally {
      rmSync(inside, { recursive: true, force: true });
    }
    expect(report(to)).toContain("settled 1 comparison");
    expect(report(to)).toContain("## The chance of a false promotion\n\n- Epoch 1:");
    for (const inner of ["ex-001", "check-product"]) expect(report(to)).not.toContain(inner);
    const entries = readdirSync(join(to, "harness"), { recursive: true }).map(String);
    expect(entries.filter((entry) => lstatSync(join(to, "harness", entry)).isSymbolicLink())).toEqual([]);
    expect(readFileSync(join(to, "RULES.md"), "utf8")).toContain("- R1: The answer is the base times six.");

    const before = events(name).length;
    const trial = join(root, "handover-solved");
    await expect(close(trial, "--solve", "no-such-task")).rejects.toThrow(
      "--solve no-such-task: the campaign holds no task by that id",
    );
    rmSync(trial, { recursive: true, force: true });
    const solved = await closeCommand([...pack, "--to", trial, "--solve", "ex-001"], seats.seated);
    expect(solved).toMatchObject({ harness: handover.harness, solved: ["pass"] });
    expect(events(name)).toHaveLength(before);

    const starter = textOf(first?.starter);
    add(name, "harness.reverted", { harness: starter, from: handover.harness });
    const restored = join(root, "handover-reverted");
    expect((await close(restored)).harness).toBe(starter);
    expect(report(restored)).toContain("The current reference is the Starter Built Harness");
  });

  it("opens from a prompt, retries an invalid draft, waits under --hitl, and locks setting and level", async () => {
    const name = named("prompt");
    lay(folder(name), { "seed.json": `${JSON.stringify({ from: null, events: 0 })}\n` });
    const solver = ["--solver", MODEL];
    const terms = "--practice 2 --solve-minutes 8 --target 5 --level 0.125 --solves 3 --patience 2".split(
      " ",
    );
    const flags = ["--name", name, "--project", PROJECT, ...solver, ...terms];
    const { exam, examples } = draftedOf(SMALL);
    const wrong = { ...exam, reject_controls: [{ task: 0, ...handed("12"), check: "check-product" }] };
    const strayed: string[] = [];
    const seats: Seats = {
      seated: seating(examples, strayed),
      draft: drafting(wrong, exam),
      examine: supplying(5, { instruction: `Write six times the base to ${HANDED}.` }),
    };
    const run = (...given: string[]) => harnessBuilder(given, seats);
    const resumed = (...more: string[]) => run("--name", name, ...more, ...STILL);
    await expect(run("--name", name)).rejects.toThrow("give the prompt the campaign opens from");
    await expect(run(...flags, "--prompt", " ")).rejects.toThrow("the prompt is empty");
    expect(await run(...flags, ...PROMPT, "--dry-run")).toMatchObject({ move: "draft" });
    expect(existsSync(log(name))).toBe(false);

    const fresh = named("fresh");
    const opening = ["--name", fresh, ...solver, ...PROMPT, "--patience", "1", ...STILL];
    await expect(run(...opening)).rejects.toThrow("name --project");
    await expect(run(...opening, "--project", "a/b")).rejects.toThrow("--project a/b");
    expect(existsSync(folder(fresh))).toBe(false);
    expect(await run(...opening, "--project", PROJECT)).toMatchObject({ move: "draft" });
    await expect(run("--name", fresh, "--project", "elsewhere", ...STILL)).rejects.toThrow(
      `this campaign belongs to project ${PROJECT}, and keeps it`,
    );

    expect(await run(...flags, ...PROMPT, "--hitl")).toMatchObject({ move: "end", ending: "exam" });
    expect(of(name, "campaign.setting")).toMatchObject([{ minutes: 8, target: 5, solves: 3 }]);
    expect(of(name, "draft.finished")).toMatchObject([{ session: "d-1", stands: true, tries: 2 }]);
    expect(of(name, "checker.read").at(-1)).toMatchObject({
      admitted: [],
      faults: [containing("--admit check-product")],
    });
    expect(of(name, FROZEN)).toEqual([]);

    await expect(run(...flags, "--prompt", "Another exam", ...STILL)).rejects.toThrow("another prompt");
    const next = await run("--name", name, "--no-hitl", "--moves", "4");
    expect(of(name, "comparison.started")).toMatchObject([{ solves: 3 }]);
    expect(of(name, "comparison.started")[0]?.tasks).toHaveLength(5);
    expect(of(name, REPORTED)).toMatchObject([{ reading: "step", scored: { wins: 5, losses: 0, ties: 0 } }]);
    expect(next).toMatchObject({ move: "promote", code: "step" });
    expect(strayed).toEqual([]);

    await resumed("--minutes", "200");
    expect(of(name, OPENED).at(-1)).toMatchObject({
      project: PROJECT,
      terms: { practice: "2", minutes: "200" },
    });
    const before = events(name).length;
    for (const [flag, refusal] of [
      [["--solve-minutes", "30"], "--solve-minutes 30 names another setting than the campaign's"],
      [["--external-web-search"], "solves already began"],
      [["--level", "0.05"], "--level 0.05: the campaign's comparisons began at level 0.125"],
    ] as const)
      await expect(resumed(...flag)).rejects.toThrow(refusal);
    expect(events(name)).toHaveLength(before);
    await resumed("--level", "0.125");
  });

  it.serial(
    "has judged items drafted only where a verified reviewer can judge them, and asks a person under --hitl",
    async () => {
      const { exam, examples } = draftedOf(SMALL);
      const clarity = {
        id: "clarity",
        kind: "judge",
        criterion: "Which answer explains the product better?",
      };
      const judged = {
        ...exam,
        objective: { quantity: "answer quality", direction: "higher", items: [clarity] },
      };
      const run = async (part: string, reviewer: string, drafts: JsonObject[], ...more: string[]) => {
        const name = named(part);
        const seats = ["--solver", MODEL, "--reviewer", reviewer];
        const flags = ["--name", name, "--project", PROJECT, ...seats, ...PROMPT, ...PINNED, ...more];
        const ended = await harnessBuilder(flags, { seated: seating(examples), draft: drafting(...drafts) });
        return { name, ended };
      };
      const outsider = "openai-codex/gpt-6.1-sol";
      for (const [part, reviewer, drafts] of [
        ["unknown-mend", "openrouter/auto", [judged, exam]],
        ["same-family-judge", MODEL, [judged]],
        ["cross-code", outsider, [exam]],
        ["cross-judge", outsider, [judged]],
      ] as const) {
        const { name } = await run(part, reviewer, [...drafts], "--moves", "1");
        const refused = of(name, "draft.call").filter(({ isError }) => isError === true);
        expect(refused.some(({ text }) => textOf(text).includes('expected "code"'))).toBe(drafts.length > 1);
        expect(of(name, "draft.finished")).toMatchObject([{ session: "d-1", stands: true, tries: 1 }]);
        expect(of(name, "checker.read").at(-1)?.faults).toEqual([]);
        expect(of(name, FROZEN)).toHaveLength(1);
        if (part !== "cross-judge") continue;
        const openings = of(name, OPENED).length;
        const changed = flagsOf(["--name", name, "--reviewer", "openrouter/auto", "--budget", "100"]);
        expect(() => opened(log(name), changed, "paid")).toThrow("unknown vendor");
        expect(of(name, OPENED)).toHaveLength(openings);
      }
      const { made, lines } = await printed(() => run("judge-hitl", outsider, [judged], "--hitl"));
      expect(made.ended).toMatchObject({ move: "end", ending: "exam" });
      expect(
        lines.filter((line) => line.startsWith("fault: ") && line.includes("--admit-judge")),
      ).toHaveLength(1);
      expect(lines.filter((line) => line.startsWith("to admit the judged"))).toEqual([
        containing("accept.ts"),
      ]);
      expect(of(made.name, FROZEN)).toEqual([]);
      expect(of(made.name, "checker.read").at(-1)?.faults).toEqual([
        containing("--admit check-product"),
        containing("--admit-judge"),
      ]);
    },
  );

  it("hands over a harness's links as links, and leaves nothing where the copy is not the harness", async () => {
    const name = named("links");
    seeded(name, SMALL);
    const pack = ["--name", name];
    const to = join(root, "handover-linked");
    const report = () => readFileSync(join(to, "REPORT.md"), "utf8");
    await closeCommand([...pack, "--to", to, "--harness", "starter"]);
    expect(report()).toContain("The current reference is the Starter Built Harness");
    const host = join(root, "host-file.txt");
    writeFileSync(host, "HOST-FILE-CANARY\n");
    const built = join(root, "linked", "harness");
    cpSync(join(REPO, "test", "fixtures", "harness-min"), built, { recursive: true });
    mkdirSync(join(built, ".toolchain", "bin"), { recursive: true });
    symlinkSync(host, join(built, ".toolchain", "bin", "leak"));
    const kept = await importCommand([...pack, "--harness", built]);
    await closeCommand([...pack, "--to", to, "--harness", kept.digest]);
    expect(report()).toContain("which is not the reference harness");
    add(name, "harness.promoted", { harness: kept.digest });
    expect(await closeCommand([...pack, "--to", to])).toMatchObject({ harness: kept.digest });
    expect(lstatSync(join(to, "harness", ".toolchain")).isDirectory()).toBe(true);
    expect(readlinkSync(join(to, "harness", ".toolchain", "bin", "leak"))).toBe(host);
    const [guide, moved] = ["BUILT_AGENTS.md", "guide.md"].map((file) => join(kept.dir, "agent", file));
    renameSync(guide ?? "", moved ?? "");
    symlinkSync(moved ?? "", guide ?? "");
    const refused = join(root, "handover-refused");
    await expect(closeCommand([...pack, "--to", refused])).rejects.toThrow(
      "agent/BUILT_AGENTS.md links outside the harness",
    );
    expect(readdirSync(refused)).toEqual([]);
  });
});

describe.concurrent("a campaign's recovery from throws and pauses", () => {
  const LIMIT = "You've hit your limit · resets 11pm (UTC)";
  const stoppingHost = (name: string, last: number) =>
    clockedHost((_ms, nth) => {
      if (nth !== last) return;
      wordCommand(["--name", name, "--stop", "done"]);
      return 10_000_000;
    });
  const compared = (name: string, n: number, more: JsonObject = {}) => {
    const terms = { session: `g-${String(n)}`, old: "starter", fresh: `h-${String(n)}`, starter: "starter" };
    add(name, "comparison.started", { ...terms, ...more });
    add(name, REPORTED, { ...terms, reading: "no-step" });
  };

  it("waits out a provider limit and two network crashes, then holds a pause before the next move", async () => {
    const name = named("recover");
    const flags = [...seeded(name, SMALL), ...ADMIT, ...PINNED];
    const { host, sleeps } = stoppingHost(name, 4);
    let tries = 0;
    const handover = join(root, "handover-on-end");
    const paused = await harnessBuilder([...flags, "--handover", handover, "--moves", "6"], {
      seated,
      host,
      prepare: async () => {
        tries += 1;
        if (tries === 1) throw new Error(LIMIT);
        const crash = [null, "getaddrinfo ENOTFOUND api.example.test", "ECONNRESET"][tries - 1];
        if (isString(crash)) {
          const session = `b-${String(tries - 1)}`;
          add(name, "build.started", { session });
          add(name, "build.finished", { session, ended: "crashed", crash, turns: 0, billed: 0 });
          throw new Error("crashed");
        }
        add(name, "campaign.word", { word: "pause" });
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
    const kinds = new Set(["campaign.waited", "campaign.word", "build.finished"]);
    expect(
      events(name).flatMap(({ kind, data }) =>
        kinds.has(kind) ? [data.for ?? data.word ?? data.session] : [],
      ),
    ).toEqual(["provider", "b-1", "network", "b-2", "network", "pause", "stop"]);
    expect(readFileSync(join(handover, "REPORT.md"), "utf8")).toContain(name);
  });

  it("ends on the environment where a move throws or changes nothing without a crashed session", async () => {
    const whole = named("noncrash");
    const plain = harnessBuilder([...seeded(whole, SMALL), ...ADMIT, "--moves", "2"], {
      seated,
      host: stoppingHost(whole, 0).host,
      prepare: async () => {
        add(whole, "build.finished", { session: "b-ok", ended: "finished", turns: 1, billed: 0 });
        throw new Error("plain failure");
      },
    });
    await expect(plain).rejects.toThrow("plain failure");
    expect(of(whole, "campaign.ended")).toMatchObject([{ ending: "environment" }]);

    const unseated = named("builderless");
    const throwing = harnessBuilder([...seeded(unseated, SMALL), ...ADMIT, ...PINNED, "--moves", "3"], {
      seated: (campaign, given) => {
        if (of(unseated, "campaign.move").some(({ move }) => move === "build"))
          add(unseated, "campaign.word", { word: "stop", why: "a retried conversation would end here" });
        return { ...seated(campaign, given), builder: null };
      },
    });
    await expect(throwing).rejects.toThrow("name --builder");
    expect(of(unseated, "campaign.ended")).toMatchObject([{ ending: "environment", move: "build" }]);

    const idle = named("noop");
    const flags = [...seeded(idle, SMALL), ...ADMIT, ...PINNED, "--moves", "2"];
    await expect(harnessBuilder(flags, { seated, prepare: async () => 0 })).rejects.toThrow(
      "the move changed nothing",
    );
    expect(of(idle, "campaign.ended")).toMatchObject([{ ending: "environment", move: "prepare" }]);
  });

  it("holds a pause before an exam is drafted, on the host's default wall", async () => {
    const name = named("undrafted");
    const { host, sleeps } = stoppingHost(name, 2);
    let drafts = 0;
    const flags = ["--name", name, "--project", PROJECT, ...OPENED_FROM, "--moves", "2"];
    const ended = await harnessBuilder(flags, {
      seated,
      host,
      draft: async () => {
        drafts += 1;
        add(name, "campaign.word", { word: "pause" });
        throw new Error(LIMIT);
      },
    });
    expect(ended).toMatchObject({ move: "end", ending: "operator" });
    expect(drafts).toBe(1);
    expect(sleeps).toHaveLength(2);
  });

  it("exits cleanly on a reached bounded pause when the external waiter is gone instead of starting another move", async () => {
    const name = named("bounded-pause");
    let prepares = 0;
    const ended = await harnessBuilder([...seeded(name, SMALL), ...ADMIT, ...PINNED, "--moves", "5"], {
      seated,
      host: clockedHost(() => 200_000).host,
      prepare: async () => {
        prepares += 1;
        const why = "runs pause --after reported";
        add(name, "campaign.word", { word: "pause", why, after: "reported", base: 0 });
        compared(name, 1);
        return 1;
      },
    });
    expect(prepares).toBe(1);
    expect(ended.move).not.toBe("end");
    expect(of(name, "campaign.ended")).toEqual([]);
  });

  it("logs no ending in a dry run, and each ending once", async () => {
    const name = named("guards");
    const flags = [...seeded(name, SMALL), ...ADMIT, ...PINNED];
    add(name, "campaign.word", { word: "stop", why: "done" });
    expect(await harnessBuilder([...flags, "--dry-run"], { seated })).toMatchObject({
      move: "end",
      ending: "operator",
    });
    expect(of(name, "campaign.ended")).toEqual([]);
    for (const [ending, logged] of [
      ["operator", 1],
      ["budget", 2],
      ["budget", 2],
    ] as const) {
      const ended = await harnessBuilder([...flags, "--budget", "0.5", "--reserve", "1"], { seated });
      expect(ended).toMatchObject({ move: "end", ending });
      expect(of(name, "campaign.ended")).toHaveLength(logged);
    }
  });

  it("pauses immediately in the main loop when already past --ablation, after finishing any open comparison", async () => {
    const pausedAt = (count: number) => [
      { word: "pause", after: "ablation", why: `--ablation (${String(count)} comparisons)` },
    ];
    for (const ablation of [false, true]) {
      const name = named(`ablation-${String(ablation)}`);
      const flags = [...seeded(name, SMALL), ...ADMIT, ...PINNED];
      await harnessBuilder([...flags, "--moves", "2"], { seated });
      for (const n of [1, 2]) compared(name, n);
      const more = ablation ? ["--ablation", "--moves", "5"] : ["--moves", "1"];
      const { move } = await harnessBuilder([...flags, ...more], { seated });
      expect(of(name, "campaign.word")).toMatchObject(ablation ? pausedAt(2) : []);
      if (!ablation) continue;
      expect(move).not.toBe("end");
      for (const kind of ["campaign.ended", "build.started"] as const) expect(of(name, kind)).toEqual([]);
    }

    const name = named("ablation-open");
    const flags = [...seeded(name, SMALL), ...ADMIT, ...PINNED];
    const tied = seating(gradedOf(SMALL), [], "none");
    const bounded = await harnessBuilder([...flags, "--moves", "4"], { seated: tied, examine: supplying(5) });
    expect(bounded).toMatchObject({ move: "build" });
    for (const kind of ["build.finished", "campaign.ended"] as const) expect(of(name, kind)).toEqual([]);
    const [begun = {}] = of(name, "comparison.started");
    compared(name, 2, { ...begun, session: "g-2", fresh: "h-2" });
    add(name, "comparison.started", { ...begun, session: "g-3" });
    const after = await harnessBuilder([...flags, "--ablation", "--moves", "5"], { seated: tied });
    expect(after.move).not.toBe("end");
    expect(of(name, REPORTED).map(({ session }) => session)).toContain("g-3");
    expect(of(name, "campaign.word")).toMatchObject(pausedAt(3));
    expect(of(name, "campaign.ended")).toEqual([]);
    expect(of(name, "build.started")).toHaveLength(1);
  });

  it("reopens campaign fresh after draft replacement so preparation validates the replacement exam", async () => {
    const name = named("reopen-after-draft");
    const replaced = SMALL.map((task, at) => ({
      ...task,
      family: `replaced-${String(at + 1)}`,
      publicInput: { base: 101 + at },
    }));
    const [first, second] = [draftedOf(SMALL), draftedOf(replaced)];
    const reviewed = ["--solver", MODEL, "--reviewer", MODEL, ...PROMPT, ...PINNED];
    const nothing = { findings: [], probes: [] };
    type Audited = Parameters<NonNullable<Seats["audit"]>>[1];
    const ruled = ({ session, pass = 1 }: Audited, said: JsonObject) =>
      add(name, "referee.draft", { session, pass, probeRows: [], ...said });
    const error = "transient provider error";
    await expect(
      harnessBuilder(["--name", name, "--project", PROJECT, ...reviewed, "--moves", "1"], {
        seated: seating(first.examples),
        draft: drafting(first.exam),
        audit: async (_reader, target) => {
          ruled(target, { error });
          return { ...nothing, verdict: "skipped", error, summary: error };
        },
      }),
    ).rejects.toThrow(error);
    expect(of(name, "exam.drafted")).toHaveLength(1);
    expect(of(name, FROZEN)).toEqual([]);

    let audits = 0;
    const seats: Seats = {
      seated: seating(second.examples),
      draft: drafting(second.exam),
      audit: async (_reader, target) => {
        audits += 1;
        if (audits === 1) {
          const defect = { kind: "vacuous-pass", task: "ex-001", rule: "R1", probe: 1, reason: "replace" };
          const found = { verdict: "defects", summary: "replace A with B" } as const;
          ruled(target, { ...found, findings: [defect], error: "transcript incomplete" });
          return { ...nothing, ...found, findings: [{ ...defect, kind: "vacuous-pass" }] };
        }
        const sound = { ...nothing, verdict: "sound", summary: "sound on B" } as const;
        const engines = target.sandbox?.engines;
        ruled(target, {
          ...sound,
          ...(engines === undefined
            ? {}
            : { instrumentDigest: draftInstrumentDigest(target.contract, engines) }),
        });
        return sound;
      },
    };
    await harnessBuilder(["--name", name, "--moves", "1"], seats);
    expect(audits).toBe(1);
    expect(of(name, "draft.started")).toHaveLength(1);
    expect(of(name, FROZEN)).toEqual([]);
    await harnessBuilder(["--name", name, "--moves", "2"], seats);
    expect(of(name, "exam.drafted")).toHaveLength(2);
    expect(of(name, FROZEN)).toHaveLength(1);
    expect(of(name, "task.proposed").map(({ family }) => family)).toEqual(
      replaced.map(({ family }) => family),
    );
  });
});

describe("a comparison's packet for a person", () => {
  it("holds every rejection that set a task aside, and three earned rejections and three passes drawn by the comparison's id", () => {
    const made = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, index) => `${prefix}-${String(index)}`);
    const [aside, others, passes] = [made("aside", 12), made("solver-fail", 9), made("pass", 9)];
    const packet = packetOf({ aside, others }, passes, "g-1");
    expect(packet.rejections.slice(0, 12)).toEqual(aside);
    for (const [drawn, from] of [
      [packet.rejections.slice(12), others],
      [packet.passes, passes],
    ] as const) {
      expect(drawn).toHaveLength(3);
      expect(from).toEqual(arrayWith(drawn));
    }
    expect(packetOf({ aside, others: others.toReversed() }, passes.toReversed(), "g-1")).toEqual(packet);
    expect(packetOf({ aside, others }, passes, "g-2")).not.toEqual(packet);
    expect(packetOf({ aside: [], others: ["e"] }, ["p", "q"], "g-1")).toEqual({
      rejections: ["e"],
      passes: arrayWith(["p", "q"]),
    });
  });
});

describe("a launch beside another", () => {
  const launch = (name: string, ...more: string[]) => [
    "--name",
    name,
    "--project",
    PROJECT,
    ...OPENED_FROM,
    ...more,
  ];

  it("takes campaign.lock before the first opening of a fresh run, and leaves a dry run read-only", async () => {
    const dry = named("lock-dry");
    await harnessBuilder(launch(dry, "--dry-run", ...STILL), { seated });
    expect(existsSync(folder(dry))).toBe(false);

    const HELD = /already held by another live campaign process/u;
    const held = named("lock-held");
    mkdirSync(folder(held), { recursive: true });
    const lock = join(folder(held), "campaign.lock");
    expect(hold(lock, "other-holder")).toBe(true);
    try {
      await expect(harnessBuilder(launch(held, ...STILL), { seated })).rejects.toThrow(HELD);
      expect(existsSync(log(held))).toBe(false);
    } finally {
      release(lock);
    }

    const raced = named("lock-race");
    let locked = "";
    let second = "";
    const first = harnessBuilder(launch(raced, "--moves", "1"), {
      seated,
      draft: async () => {
        locked = readlinkSync(join(folder(raced), "campaign.lock"));
        second = await harnessBuilder(launch(raced, ...STILL), { seated }).then(() => "", errorMessage);
        throw new Error("stop-after-lock-check");
      },
    });
    await expect(first).rejects.toThrow("stop-after-lock-check");
    expect(locked).not.toBe("");
    expect(second).toMatch(HELD);
    expect(of(raced, OPENED)).toHaveLength(1);
  });

  it("refuses under campaign.lock when ANA_EXPECTED_LAUNCH sees a reached pause or newer launch", async () => {
    const paused = named("expected-launch");
    const newer = named("newer-launch");
    const flags = Object.fromEntries(
      [paused, newer].map((name) => [name, [...seeded(name, SMALL), ...ADMIT, "--moves", "1"]]),
    );
    add(paused, "campaign.word", { word: "pause", after: "ablation", why: "--ablation (4 comparisons)" });
    writeReceipt(log(newer), nextRun(log(newer)), {
      at: "2026-12-14T00:00:00.000Z",
      pid: runtimeProcess.pid,
      flags: flags[newer] ?? [],
      envFile: null,
      commit: "a".repeat(40),
      dirty: false,
      load: 0,
      cores: 1,
    });
    for (const [name, expected] of [
      [paused, ""],
      [newer, "2026-12-13T23:00:00.000Z"],
    ] as const)
      await withEnv({ ANA_EXPECTED_LAUNCH: expected, ANA_AFTER_MOVE: undefined }, async () => {
        const before = events(name).length;
        expect(await harnessBuilder(flags[name] ?? [], { seated })).toMatchObject({
          move: "end",
          ending: "stop",
          code: "superseded",
        });
        expect(events(name)).toHaveLength(before);
      });
  });
});
