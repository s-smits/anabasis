import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { nextAction } from "../src/campaign/scheduler.ts";
import { crashedRun } from "../src/campaign/state.ts";
import { short } from "../src/campaign/move.ts";
import { isAblationPaused, pendingSignals } from "../src/campaign/signal.ts";
import { examine } from "../src/examiner/session.ts";
import { openHarness } from "../src/harness/open.ts";
import { recordCondition } from "../src/kernel/condition.ts";
import { append, LOG_FILE, type LogEvent, read } from "../src/kernel/log.ts";
import { practiceAdvice } from "../src/audit/practice.ts";
import { practiceRan } from "../src/kernel/solves.ts";
import { proposalsOf } from "../src/kernel/history.ts";
import { pendingDecision, poolOf } from "../src/kernel/reports.ts";
import { taskSets } from "../src/kernel/task.ts";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { capturedJsonStringify, parseJsonAs } from "../src/meta/json-runtime.ts";
import { isString, type JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join, resolve } from "../src/meta/path.ts";
import { runtimeProcess } from "../src/meta/process.ts";
import { session as runBuilderSession } from "../src/builder/session.ts";
import { PRACTICE_FAULT } from "../src/builder/tools.ts";
import { publicView } from "../src/solver/prompt.ts";
import { campaignTools, releasePendingPractice } from "../tools/campaign/campaign-actions.ts";
import type { CampaignContext } from "../tools/campaign/campaign-actions.ts";
import {
  openCampaign,
  packNamed,
  recordedSetting,
  settingAsked,
  starter,
} from "../tools/campaign/campaign.ts";
import { flagsOf, HOST, opened, type Seats, turnOf } from "../tools/campaign/campaign-terms.ts";
import { harnessBuilder } from "../tools/campaign/harness-builder.ts";
import type { Seated } from "../tools/campaign/round.ts";
import { settleCommand } from "../tools/campaign/settle.ts";
import { wordCommand } from "../tools/campaign/signal.ts";
import { scriptedSeats } from "../tools/runs/rehearse.ts";
import { withFirstTurnCompaction } from "./helpers/examiner-seat.ts";
import {
  fixtureDraft,
  fixtureTasks,
  gradedOf,
  layOutPack,
  OPENED_FROM,
  scriptedModel,
} from "./helpers/fixture-pack.ts";
import type { FixtureTask, Step } from "./helpers/fixture-pack.ts";
import { containing, present } from "./helpers/matchers.ts";

const REPO = resolve(import.meta.dir, "..");
const STEM = `test-bl-${String(runtimeProcess.pid)}`;
const OPENED = "campaign.opened";
const PROJECT = "fixture-products";
const MOVED = "campaign.move";
const CALLED = "build.call";
const FINISHED = "build.finished";
const REPORTED = "comparison.reported";
const COMPARED = "comparison.started";
const EXAMINED = "exam.finished";
const EXAM_STARTED = "exam.started";
const TASKS = fixtureTasks(7);
const GRADED = [
  ...gradedOf(TASKS),
  ...TASKS.map(({ taskId }) => ({ taskId, answer: { answer: "wrong" }, refusedBy: "check-product" })),
];
const MANY = fixtureTasks(12);
const GRADED_MANY = [
  ...gradedOf(MANY),
  ...MANY.map(({ taskId }) => ({ taskId, answer: { answer: "wrong" }, refusedBy: "check-product" })),
];
const scripted = scriptedModel;
const CHANGE_GUIDE: readonly [string, JsonObject] = [
  "bash",
  { command: `printf '\\nA live Builder change.\\n' >> "$HOME/harness/agent/BUILT_AGENTS.md"` },
];
const CHANGE_AGAIN: readonly [string, JsonObject] = [
  "bash",
  { command: `printf '\\nA second live change.\\n' >> "$HOME/harness/agent/BUILT_AGENTS.md"` },
];
const COMPARE_UNTRIED: readonly Step[] = [["compare", {}]];
const FINISH_IDLE: Step = ["finish", { note: "Nothing further." }];
const IDLE: readonly Step[] = [FINISH_IDLE, FINISH_IDLE];
const LEVEL = ["--level", "0.125", "--patience", "3"];
const FLAGS = ["--practice", "2", "--target", "5", ...LEVEL];
const root = realpathSync(mkdtempSync(join(tmpdir(), "ana-hb-")));
const names: string[] = [];
const preparedTemplates = new Map<readonly FixtureTask[], Promise<string>>();

setDefaultTimeout(600_000);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  for (const name of names) rmSync(join(REPO, ".ana", "d2", name), { recursive: true, force: true });
});

function seeded(name: string, tasks: readonly FixtureTask[] = TASKS, answered?: number): string[] {
  names.push(name);
  const folder = join(REPO, ".ana", "d2", name);
  if (!existsSync(join(folder, LOG_FILE))) layOutPack(folder, tasks, answered);
  writeFileSync(join(folder, "seed.json"), `${JSON.stringify({ from: null, events: 0 })}\n`);
  return ["--name", name, "--project", PROJECT, ...OPENED_FROM, "--admit", "check-product"];
}

async function prepared(name: string, tasks: readonly FixtureTask[] = TASKS): Promise<string[]> {
  let ready = preparedTemplates.get(tasks);
  if (ready === undefined) {
    const template = `${STEM}-tpl-${String(tasks.length)}`;
    ready = harnessBuilder([...seeded(template, tasks), ...FLAGS, "--moves", "2"], {
      seated: winning(tasks === MANY ? GRADED_MANY : GRADED),
    }).then(() => join(REPO, ".ana", "d2", template));
    preparedTemplates.set(tasks, ready);
  }
  names.push(name);
  cpSync(await ready, join(REPO, ".ana", "d2", name), { recursive: true });
  return ["--name", name, "--project", PROJECT, ...OPENED_FROM, "--admit", "check-product"];
}

const logOf = (name: string): LogEvent[] => read(join(REPO, ".ana", "d2", name, LOG_FILE));

const positions = (name: string) => {
  const kinds = logOf(name).map(({ kind, data }) =>
    kind === CALLED && isString(data.tool) ? `${kind}:${data.tool}` : kind,
  );
  return (kind: string) => kinds.indexOf(kind);
};

function winning(graded = GRADED) {
  return scriptedSeats({ held: { old: "none", fresh: "pass" }, starter: "none" }, graded, []);
}

function confirming(graded = GRADED_MANY, strayed: string[] = []): Seated {
  const candidate = scriptedSeats({ held: { old: "none", fresh: "pass" }, starter: "none" }, graded, strayed);
  const starterBeat = scriptedSeats(
    { held: { old: "pass", fresh: "none" }, starter: "none" },
    graded,
    strayed,
  );
  return (campaign, given) => {
    const base = candidate(campaign, given);
    const beat = starterBeat(campaign, given);
    const kept = new Map<string, string>();
    return {
      ...base,
      solve: async (task, harness, kill, comparison) => {
        const started = read(campaign.log).findLast(
          ({ kind, data }) => kind === COMPARED && data.session === comparison,
        )?.data;
        const isStarterRead =
          isString(started?.starter) && started.fresh === started.starter && started.old !== started.starter;
        if (!isStarterRead || comparison === undefined) {
          return await base.solve(task, harness, kill, comparison);
        }
        const skipped = kept.get(comparison) ?? task.taskId;
        kept.set(comparison, skipped);
        return task.taskId === skipped
          ? await base.solve(task, harness, kill, comparison)
          : await beat.solve(task, harness, kill, comparison);
      },
    };
  };
}

const of = (name: string, kind: string, first = false): JsonObject[] => {
  const events = logOf(name);
  const end = first ? events.findIndex((event) => event.kind === FINISHED) : -1;
  return events
    .slice(0, end === -1 ? undefined : end + 1)
    .flatMap((event: LogEvent) => (event.kind === kind ? [event.data] : []));
};

const builderScript =
  (base: Seated, calls: readonly Step[]): Seated =>
  (campaign, given) => ({ ...base(campaign, given), builder: scripted(calls) });

const said = (name: string, tool: string): string[] =>
  of(name, CALLED).flatMap((call) => (call.tool === tool && isString(call.text) ? [call.text] : []));

const proposing = (count: number, from = 0): readonly [string, JsonObject] => [
  "update_taskset",
  {
    add: Array.from({ length: count }, (_, n) => ({
      family: `written-${String(n + from)}`,
      public_input: { base: 2, rehearsal_copy: { of: "ex-001", n: n + from } },
      hidden: null,
    })),
  },
];

const writer: NonNullable<Seats["examine"]> = (request) =>
  examine({ ...request, ...scripted([proposing(6), FINISH_IDLE]) });

const unwritten: NonNullable<Seats["examine"]> = (request) =>
  examine({ ...request, ...scripted([FINISH_IDLE, FINISH_IDLE]) });

describe.concurrent("the host's practice release", () => {
  const owing = async (name: string): Promise<CampaignContext> => {
    const flags = [...(await prepared(name, MANY)), ...FLAGS];
    const seats: Seats = { seated: winning(GRADED_MANY) };
    const log = join(REPO, ".ana", "d2", name, LOG_FILE);
    const values = flagsOf([...flags, "--practice", "4"]);
    return {
      log,
      values,
      opening: opened(log, values, "scripted"),
      seats,
      held: seats.seated,
      campaign: await openCampaign(packNamed(values)),
      setting: settingAsked(values, recordedSetting(read(log))),
      paid: "scripted",
      maxMoves: 12,
      used: 0,
      began: 0,
      failed: null,
    };
  };
  const released = ({ log }: CampaignContext) => taskSets(read(log)).released.length;

  it("aborts practice release if a comparison draws concurrently, and deduplicates parallel callers", async () => {
    const raced = await owing(`${STEM}-release-raced`);
    const releasing = releasePendingPractice(raced, "the race under test");
    append(raced.log, COMPARED, { session: "g-1", old: "start", fresh: "h1" });
    expect(await releasing).toBe(false);
    expect(released(raced)).toBe(2);
    expect(raced.used).toBe(0);

    const name = `${STEM}-release-twice`;
    const twice = await owing(name);
    const asked = await Promise.all([
      releasePendingPractice(twice, "the first cause"),
      releasePendingPractice(twice, "the second cause"),
    ]);
    expect(asked).toEqual([true, false]);
    expect(released(twice)).toBe(4);
    expect(twice.used).toBe(1);
    expect(of(name, MOVED, true).filter(({ code }) => code === "practice")).toHaveLength(1);

    const moveOf = (ctx: CampaignContext) => {
      const turn = turnOf(ctx);
      return nextAction(turn.events, turn.plan).move;
    };
    const toPromote = await owing(`${STEM}-release-promote`);
    append(toPromote.log, "comparison.started", { session: "g-p", old: "s", fresh: "h1", starter: "s" });
    append(toPromote.log, "comparison.reported", {
      session: "g-p",
      old: "s",
      fresh: "h1",
      starter: "s",
      reading: "step",
      versions: [],
      scored: { wins: 5, losses: 0, ties: 0 },
    });
    expect(moveOf(toPromote)).toBe("promote");
    expect(await releasePendingPractice(toPromote, "before promote")).toBe(false);
    expect([released(toPromote), toPromote.used]).toEqual([2, 0]);

    const toRevert = await owing(`${STEM}-release-revert`);
    const baseStarter =
      read(toRevert.log).find(({ kind }) => kind === COMPARED)?.data.starter ??
      read(toRevert.log).find(({ kind }) => kind === OPENED)?.data.starter ??
      "s";
    append(toRevert.log, "harness.promoted", { harness: "h1", from: baseStarter });
    append(toRevert.log, "comparison.started", {
      session: "g-r",
      old: "h1",
      fresh: baseStarter,
      starter: baseStarter,
    });
    append(toRevert.log, "comparison.reported", {
      session: "g-r",
      old: "h1",
      fresh: baseStarter,
      starter: baseStarter,
      reading: "no-step",
      versions: ["v-1"],
      scored: { "v-1": 0 },
    });
    expect(moveOf(toRevert)).toBe("revert");
    expect(await releasePendingPractice(toRevert, "before revert")).toBe(false);
    expect([released(toRevert), toRevert.used]).toEqual([2, 0]);

    const toEnd = await owing(`${STEM}-release-end`);
    append(toEnd.log, "campaign.word", { word: "stop", why: "done" });
    expect(moveOf(toEnd)).toBe("end");
    expect(await releasePendingPractice(toEnd, "before end")).toBe(false);
    expect([released(toEnd), toEnd.used]).toEqual([2, 0]);

    const failedCtx = await owing(`${STEM}-release-failed`);
    failedCtx.failed = { move: "compare", why: "crashed" };
    expect(await releasePendingPractice(failedCtx, "after failure")).toBe(false);
    const cappedCtx = await owing(`${STEM}-release-capped`);
    cappedCtx.used = cappedCtx.maxMoves;
    expect(await releasePendingPractice(cappedCtx, "at move cap")).toBe(false);
    const abortedCtx = await owing(`${STEM}-release-aborted`);
    // SAFETY: `releaseOnce` reads only `bench?.halt.signal.aborted` before returning false on abort.
    const haltedBench = { halt: new AbortController() } as Parameters<typeof releasePendingPractice>[2];
    haltedBench?.halt.abort();
    expect(await releasePendingPractice(abortedCtx, "while halted", haltedBench)).toBe(false);
    expect([released(failedCtx), released(cappedCtx), released(abortedCtx)]).toEqual([2, 2, 2]);

    const reviewCtx = await owing(`${STEM}-closing-review`);
    const reviewGate = Promise.withResolvers<void>();
    reviewCtx.reviewing = reviewGate.promise;
    let withinCalls = 0;
    // SAFETY: `closing()` awaits only `bench.within` when `examining` and `examiner` are absent.
    const bench = {
      within: async <T>(work: () => Promise<T>): Promise<T> => {
        withinCalls += 1;
        return await work();
      },
    } as Parameters<ReturnType<typeof campaignTools>>[0];
    const closingDone = campaignTools(reviewCtx)(bench).closing?.();
    reviewGate.resolve();
    await closingDone;
    expect(withinCalls).toBe(1);
  });

  it("hears an operator word after the Builder's tool calls until a move answers it, and not after", async () => {
    const context = await owing(`${STEM}-word-heard`);
    append(context.log, "build.call", { session: "b-1", tool: "bash" });
    const at = read(context.log).length;
    append(context.log, "campaign.word", { word: "tasks", why: "more tasks" });
    expect(pendingSignals(turnOf(context).events).map((signal) => signal.at)).toEqual([at]);
    append(context.log, "campaign.move", { move: "examine", answers: [at] });
    expect(pendingSignals(turnOf(context).events)).toEqual([]);
  });
});

describe.concurrent("live Builder and Examiner coordination", () => {
  it("keeps handover filtered, wakes one Examiner across asks, reopens after crash, and skips load on non-solve moves", async () => {
    const name = `${STEM}-conversing`;
    const sessions: { id: string; tasks: string[]; minutes: number | undefined }[] = [];
    const waitExamFinish = (target: number): Step => ({
      wait: async () => {
        for (let i = 0; i < 400 && of(name, EXAMINED).length < target; i += 1) await Bun.sleep(10);
        return ["read", { path: "opening.md" }];
      },
    });
    const askTasks = (target: number): Step[] => [
      {
        wait: async () => {
          wordCommand(["--name", name, "--tasks", "more"]);
          return ["compare", {}];
        },
      },
      waitExamFinish(target),
    ];
    let looks = 0;
    const host = {
      load: () => {
        looks += 1;
        return 99;
      },
      cores: 4,
      waitMs: 1,
      sleep: Bun.sleep,
    };
    const seats: Seats = {
      seated: builderScript(winning(), [
        ...askTasks(1),
        ...askTasks(2),
        ...askTasks(3),
        ...askTasks(4),
        FINISH_IDLE,
      ]),
      examine: (request, wall) => {
        sessions.push({
          id: request.id,
          tasks: request.tasks.map(({ taskId }) => taskId),
          minutes: request.budget?.minutes,
        });
        const calls =
          sessions.length === 1
            ? [proposing(20), FINISH_IDLE, proposing(20, 20), FINISH_IDLE]
            : [proposing(20, 40), FINISH_IDLE];
        return examine({ ...request, ...scripted(calls), rest: request.rest }, wall);
      },
      host,
    };
    const common = [
      ...seeded(name),
      "--patience",
      "2",
      "--level",
      "0.125",
      "--target",
      "5",
      "--practice",
      "2",
      "--solve-minutes",
      "7",
    ];
    await harnessBuilder([...common, "--moves", "2"], { seated: winning() });
    const ending = await harnessBuilder(common, seats);
    expect(ending).toMatchObject({ move: "end", ending: "finished", code: "finished" });
    expect(looks).toBe(0);
    expect(sessions.map(({ id, minutes }) => [id, minutes])).toEqual([
      ["x-1", 7],
      ["x-4", 7],
    ]);
    expect(
      of(name, EXAM_STARTED).map(({ session, conversation }) => [session, conversation ?? null]),
    ).toEqual([
      ["x-1", null],
      ["x-2", "x-1"],
      ["x-3", "x-1"],
      ["x-4", null],
    ]);
    expect(of(name, EXAMINED).map(({ session, ended }) => [session, ended])).toEqual([
      ["x-1", "finished"],
      ["x-2", "finished"],
      ["x-3", "crashed"],
      ["x-4", "finished"],
    ]);
    expect(sessions[1]?.tasks).toContain("x-1-001");
    expect(sessions[1]?.tasks).toContain("x-2-001");
    const firstCompare = of(name, CALLED).find(({ tool }) => tool === "compare")?.text;
    expect(firstCompare).not.toContain("Suggested action");
    expect(firstCompare).not.toContain("check-product");
    expect(firstCompare).toContain(
      "No comparison has a tally yet. Released for practice: 2 of the 2 tasks the campaign names.",
    );
    expect(of(name, FINISHED).map(({ session }) => session)).toEqual(["b-1"]);
  });

  it("refuses unchanged and already-read compares, and auto-tops-up Examiner when >=80% overlap blocks compare", async () => {
    const name = `${STEM}-compare-guards`;
    const tied = scriptedSeats({ held: { old: "none", fresh: "none" }, starter: "none" }, GRADED, []);
    const withErrors: Seated = (campaign, given) => {
      const silent = tied(campaign, given);
      return {
        ...silent,
        solve: (task, harness, kill, comparison) => {
          if (comparison !== "g-1" || harness.dir === given.reference)
            return silent.solve(task, harness, kill, comparison);
          const attempts = scripted(
            [
              ["read", { path: "private-missing-file" }],
              ["read", { path: "private-retry" }],
            ],
            campaign.limits.turns + 1,
          );
          return campaign.solveOnce(task, harness, { ...campaign.test, ...attempts }, kill, comparison);
        },
      };
    };
    const seats = (solver = tied): Seats => ({
      seated: builderScript(solver, [
        ["compare", {}],
        CHANGE_GUIDE,
        ["compare", {}],
        ["compare", {}],
        CHANGE_AGAIN,
        ["compare", {}],
        ["compare", {}],
        FINISH_IDLE,
        FINISH_IDLE,
      ]),
      examine: writer,
    });
    await harnessBuilder([...(await prepared(name)), ...FLAGS, "--moves", "8"], seats(withErrors));
    for (const [moves, exams] of [
      [2, 0],
      [3, 1],
    ] as const) {
      const capped = `${name}-capped-${String(moves)}`;
      await harnessBuilder([...(await prepared(capped)), ...FLAGS, "--moves", String(moves)], seats());
      expect([of(capped, COMPARED).length, of(capped, "exam.started").length]).toEqual([1, exams]);
    }
    const [untouched, firstRun, sameAgain, bouncedAfterTopUp, toppedUpAndCompared] = said(name, "compare");
    expect(untouched).toContain("harness/ is the reference harness: there is nothing to compare");
    expect(firstRun).not.toContain("has changed since your last practice solve");
    expect(firstRun).toContain("reference 0/0, candidate 20/20 (100%)");
    expect(firstRun).not.toContain("private-missing-file");
    expect(toppedUpAndCompared).not.toContain("Solver tool-call errors");
    expect(sameAgain).toContain("nothing in it has changed since: there is nothing new to compare");
    expect(bouncedAfterTopUp).toContain("Examiner finished a batch and released");
    expect(toppedUpAndCompared).not.toContain("already scored in comparison");
    expect(of(name, COMPARED)).toHaveLength(2);
    expect(of(name, "build.checkpoint")).toHaveLength(2);
    const events = logOf(name);
    const g1Reported = events.findIndex(({ kind, data }) => kind === REPORTED && data.session === "g-1");
    const x1Started = events.findIndex(({ kind, data }) => kind === "exam.started" && data.session === "x-1");
    const g2Started = events.findIndex(({ kind, data }) => kind === COMPARED && data.session === "g-2");
    expect(x1Started).toBeGreaterThan(g1Reported);
    expect(g2Started).toBeGreaterThan(x1Started);
  });

  it("compares a changed harness immediately on the first call without an untried bounce", async () => {
    const name = `${STEM}-compare-first-call`;
    const tied = scriptedSeats({ held: { old: "none", fresh: "none" }, starter: "none" }, GRADED, []);
    const writeGuide = (body: string): Step => [
      "write",
      { path: "harness/agent/BUILT_AGENTS.md", content: body },
    ];
    await harnessBuilder([...(await prepared(name)), ...FLAGS, "--moves", "4"], {
      seated: builderScript(tied, [writeGuide("Guide A.\n"), ["compare", {}], FINISH_IDLE]),
      examine: writer,
    });
    expect(said(name, "compare")).toHaveLength(1);
    expect(said(name, "compare")[0]).not.toContain("has changed since your last practice solve");
    expect(of(name, COMPARED)).toHaveLength(1);
    const finishes = of(name, CALLED, true).filter(({ tool }) => tool === "finish");
    expect(finishes).toHaveLength(1);
    expect(finishes[0]?.text).toContain("Finished.");
  });

  it("reviews passing practice independently and sends optional advice to the same Builder and next Examiner", async () => {
    const name = `${STEM}-practice-audit`;
    const log = join(REPO, ".ana", "d2", name, LOG_FILE);
    const notes = [
      "Test whether a changed unit upsets the totals.",
      "Check for an equally sound layout.",
    ] as const;
    const seen: string[] = [];
    const examiner: string[] = [];
    let builder = "";
    const continued = Promise.withResolvers<void>();
    let overlapped = false;
    const reviewer = scripted([
      {
        wait: async (ctx) => {
          seen.push(capturedJsonStringify(ctx.messages));
          overlapped = await Promise.race([
            continued.promise.then(() => true),
            Bun.sleep(5000).then(() => false),
          ]);
          return ["read_trace", { solve: "private-case" }];
        },
      },
      { wait: async () => ["read_trace", { solve: practiceRan(read(log))[0]?.id ?? "" }] },
      ["write", { path: "notes.txt", content: "Try a second unit." }],
      ["edit", { path: "notes.txt", edits: [{ oldText: "second unit", newText: "second scale" }] }],
      [
        "bash",
        {
          command:
            "set -e; test -s shared/contract.json; test -s shared/resources.json; ls shared/practice/*.json; if cat ../log.jsonl >/dev/null 2>&1 || (echo bad >shared/contract.json) 2>/dev/null; then exit 1; fi; echo wall-ok",
        },
      ],
      ["send_message", { message: notes[0] }],
      ["read", { path: "notes.txt" }],
      {
        wait: async (ctx) => {
          seen.push(capturedJsonStringify(ctx.messages));
          return ["send_message", { to: "examiner", message: notes[1] }];
        },
      },
    ]);
    const pair: Step = {
      wait: async () => {
        const events = read(log);
        const version = taskSets(events).released[0];
        return [
          "practice",
          { tasks: [proposalsOf(events).find((x) => x.version === version)?.taskId ?? ""] },
        ];
      },
    };
    const solver = scriptedSeats({ held: { old: "pass", fresh: "pass" }, starter: "pass" }, GRADED_MANY, []);
    const base = builderScript(solver, [
      CHANGE_GUIDE,
      pair,
      ["compare", {}],
      {
        wait: async () => {
          continued.resolve();
          return ["compare", {}];
        },
      },
      {
        wait: async (ctx) => {
          builder = capturedJsonStringify(ctx.messages);
          return CHANGE_AGAIN;
        },
      },
      pair,
      ["compare", {}],
      ["compare", {}],
      ...IDLE,
    ]);
    await harnessBuilder([...(await prepared(name, MANY)), ...FLAGS, "--moves", "12"], {
      seated: (c, g) => ({ ...base(c, g), practiceReviewer: { ...reviewer, effort: "medium" } }),
      examine: (request) =>
        examine({
          ...request,
          ...scripted([
            {
              wait: async (ctx) => {
                examiner.push(capturedJsonStringify(ctx.messages));
                return proposing(6);
              },
            },
            FINISH_IDLE,
          ]),
        }),
    });
    const findings = of(name, "referee.practice");
    expect(findings).toMatchObject([
      { to: "both", solves: 1, turns: 6, crash: null },
      { to: "examiner", solves: 1, turns: 2, crash: null },
    ]);
    expect(overlapped).toBe(true);
    expect(said(name, "compare").join(" ")).toContain("Practice advice arrived");
    expect(seen).toHaveLength(2);
    expect(seen[0]).toContain("Review these released");
    expect(seen[0]).not.toContain("A live Builder change");
    expect(seen[1]).toContain("Continue your audit");
    expect(seen[1]).toContain(notes[0]);
    expect(seen[1]).toContain("is not a solve");
    expect(seen[1]).toContain("ending: pass");
    const calls = of(name, "referee.call");
    expect(calls.find((call) => call.tool === "bash")?.text).toContain("wall-ok");
    expect(calls.find((call) => call.tool === "read")?.text).toContain("Try a second scale.");
    expect(builder).not.toContain("Try a second scale.");
    expect(builder).toContain(notes[0]);
    expect(said(name, "steer").join(" ")).toContain(notes[0]);
    expect(said(name, "steer").join(" ")).not.toContain(notes[1]);
    expect(examiner.join(" ")).toContain(notes[0]);
    expect([...examiner, practiceAdvice(read(log), "examiner")].join(" ")).toContain(notes[1]);
  });
  it("lets Builder practise while Examiner writes, declines unmeasured finish once, and guards practice symlinks", async () => {
    const name = `${STEM}-beside`;
    const log = join(REPO, ".ana", "d2", name, LOG_FILE);
    const practised = Promise.withResolvers<void>();
    const hint = "Check that joins preserve the intended unit of analysis.";
    let received = "";
    let replyRejected = false;
    const seats: Seats = {
      seated: builderScript(winning(), [
        [
          "bash",
          {
            command:
              'mkdir -p "$HOME/fixtures/links"; printf LINK-CANARY > "$HOME/fixtures/links/kept.json"; first=$(ls "$HOME/shared/practice" | head -1); ln -sf "$HOME/fixtures/links/kept.json" "$HOME/shared/practice/$first"',
          },
        ],
        { wait: async () => ["practice", { tasks: [taskSets(read(log)).released[0] ?? ""] }] },
        CHANGE_GUIDE,
        ["finish", { note: "Unmeasured while x-1 writes." }],
        {
          wait: async () => {
            practised.resolve();
            for (let i = 0; i < 400 && of(name, EXAMINED).length === 0; i += 1) await Bun.sleep(10);
            return ["bash", { command: 'cat "$HOME/fixtures/links/kept.json"' }];
          },
        },
        {
          wait: async (context) => {
            received = capturedJsonStringify(context.messages);
            return ["send_message", { to: "examiner", message: "Builder reply" }];
          },
        },
        {
          wait: async (context) => {
            replyRejected = context.messages.some(
              (message) =>
                message.role === "toolResult" && message.toolName === "send_message" && message.isError,
            );
            return ["finish", { note: "Done." }];
          },
        },
      ]),
      examine: (request, wall) =>
        examine(
          {
            ...request,
            ...scripted([
              {
                wait: async () => {
                  await practised.promise;
                  return ["send_message", { to: "builder", message: hint }];
                },
              },
              [
                "bash",
                {
                  command: [
                    "set -e",
                    "test -s shared/contract.json",
                    "test -s shared/resources.json",
                    "ls shared/practice/*.json",
                    "echo private > local-note",
                    "test -s local-note",
                    "if (echo overwrite >shared/contract.json) 2>/dev/null || ls shared/../../home/harness >/dev/null 2>&1; then exit 1; fi",
                    "echo shared-ok",
                  ].join("\n"),
                },
              ],
              ["send_message", { to: "examiner", message: "Invalid recipient" }],
              {
                wait: async () => {
                  const ev = read(log);
                  const heldVer = taskSets(ev).held[0] ?? "";
                  const heldId = proposalsOf(ev).find((p) => p.version === heldVer)?.taskId ?? "t-missing";
                  return ["send_message", { to: "builder", message: `Focus on ${heldId}.json closely.` }];
                },
              },
              ["send_message", { to: "builder", message: "Watch out for written-0 edge cases." }],
              proposing(2),
              ["finish", { note: "Examiner private note" }],
            ]),
          },
          wall,
        ),
    };
    expect(
      await harnessBuilder([...seeded(name), "--practice", "4", "--target", "5", ...LEVEL], seats),
    ).toMatchObject({ move: "end", ending: "finished" });
    const at = positions(name);
    expect(at(EXAM_STARTED)).toBeLessThan(at(`${CALLED}:practice`));
    expect(at(`${CALLED}:practice`)).toBeLessThan(at(EXAMINED));
    expect(at(EXAMINED)).toBeLessThan(at(FINISHED));
    expect(of(name, "exam.call").find((c) => c.tool === "bash")?.text).toContain("shared-ok");
    expect(received.split(hint)).toHaveLength(2);
    expect(replyRejected).toBe(true);
    expect(received).not.toContain("Examiner private note");
    expect(received).not.toContain("Invalid recipient");
    expect(received).not.toContain("closely.");
    expect(
      of(name, "exam.call").filter(({ tool, isError }) => tool === "send_message" && isError === false),
    ).toHaveLength(2);
    expect(
      of(name, "exam.call").filter(({ tool, isError }) => tool === "send_message" && isError === true),
    ).toHaveLength(2);
    expect(said(name, "steer")).toContain(`Examiner hint (optional):\n${hint}`);
    expect(said(name, "steer").join("\n")).not.toContain("closely.");
    expect(said(name, "steer").join("\n")).not.toContain("written-0");
    const finishes = of(name, CALLED).filter(({ tool }) => tool === "finish");
    expect(finishes.slice(0, 2).map(({ isError }) => isError)).toEqual([true, false]);
    expect(finishes[0]?.text).toContain("unmeasured");
    expect(finishes[0]?.text).toContain("x-1");
    const shells = of(name, CALLED).filter(({ tool }) => tool === "bash");
    expect(shells.at(-1)?.text).toContain("LINK-CANARY");
    expect(of(name, COMPARED)).toEqual([]);
  });

  it("starts first Examiner when table asks, and releases owed practice after Examiner ends while respecting floor", async () => {
    const flags = ["--practice", "4", ...LEVEL];
    const runHold = async (name: string, count: number) => {
      const waiting = Promise.withResolvers<void>();
      const seats: Seats = {
        seated: builderScript(winning(), [
          {
            wait: async () => {
              waiting.resolve();
              for (
                let i = 0;
                i < 400 && of(name, CALLED).filter(({ tool }) => tool === "steer").length === 0;
                i += 1
              ) {
                await Bun.sleep(10);
              }
              return ["bash", { command: 'ls "$HOME/shared/practice" | wc -l' }];
            },
          },
          FINISH_IDLE,
        ]),
        examine: (request) =>
          examine({
            ...request,
            ...scripted([
              {
                wait: async () => {
                  await waiting.promise;
                  return proposing(count);
                },
              },
              FINISH_IDLE,
              FINISH_IDLE,
            ]),
          }),
      };
      await harnessBuilder([...seeded(name), ...flags, "--target", "5"], seats);
      const events = logOf(name);
      const during = events.slice(
        events.findIndex(({ kind }) => kind === EXAM_STARTED),
        events.findIndex(({ kind }) => kind === EXAMINED),
      );
      expect(
        during.filter(({ kind, data }) => kind === "task.state" && data.state === "released"),
      ).toHaveLength(0);
    };

    const enough = `${STEM}-on-hold-enough`;
    await runHold(enough, 6);
    expect(said(enough, "steer")[0]).toContain("Campaign facts: 9 held-out tasks, 4 practice tasks.");
    expect(said(enough, "bash")[0]).toMatch(/^\s*4\b/u);
    expect(of(enough, MOVED, true).filter(({ move }) => move === "examine")).toMatchObject([
      { code: "tasks", session: "x-1" },
    ]);
    expect(of(enough, MOVED, true).filter(({ code }) => code === "practice")).toMatchObject([
      { move: "prepare", why: containing("Examiner session x-1 beside the conversation ended") },
    ]);

    const shortFrontier = `${STEM}-on-hold-short`;
    await runHold(shortFrontier, 1);
    expect(said(shortFrontier, "steer")[0]).toContain(
      "Released for practice: 3 of the 4 tasks the campaign names, and another only while more than 5 tasks stay held out.",
    );
    expect(of(shortFrontier, MOVED, true).filter(({ code }) => code === "practice")).toEqual([]);
  });

  it("returns control once when opening Examiner releases practice during compare, and retries a crashed top-up wake", async () => {
    const bounceName = `${STEM}-opening-bounce`;
    const openingWait = Promise.withResolvers<void>();
    const won = winning();
    const tied = scriptedSeats({ held: { old: "none", fresh: "none" }, starter: "none" }, GRADED, []);
    const split: Seated = (campaign, given) => {
      const [winSeat, tieSeat] = [won(campaign, given), tied(campaign, given)];
      const seen = new Map<string, string[]>();
      return {
        ...winSeat,
        solve: (task, harness, kill, comparison) => {
          const list = seen.get(comparison ?? "") ?? [];
          if (!list.includes(task.taskId)) list.push(task.taskId);
          seen.set(comparison ?? "", list);
          return (list.indexOf(task.taskId) < 2 ? winSeat : tieSeat).solve(task, harness, kill, comparison);
        },
      };
    };
    let examCalls = 0;
    await harnessBuilder(
      [...seeded(bounceName), "--practice", "4", "--target", "5", ...LEVEL, "--moves", "10"],
      {
        onExamWait: openingWait.resolve,
        seated: builderScript(split, [
          CHANGE_GUIDE,
          ["compare", {}],
          ["compare", {}],
          CHANGE_AGAIN,
          ["compare", {}],
          ["compare", {}],
          ["compare", {}],
          FINISH_IDLE,
          FINISH_IDLE,
        ]),
        examine: (request, wall) => {
          examCalls += 1;
          if (examCalls === 1) {
            return examine(
              {
                ...request,
                ...scripted([
                  {
                    wait: async () => {
                      await openingWait.promise;
                      return proposing(2, 0);
                    },
                  },
                  FINISH_IDLE,
                ]),
              },
              wall,
            );
          }
          if (examCalls === 2) return examine({ ...request, ...scripted([FINISH_IDLE]) }, wall);
          if (examCalls === 3) return examine({ ...request, ...scripted([]) }, wall);
          return examine({ ...request, ...scripted([proposing(6, 20), FINISH_IDLE]) }, wall);
        },
      },
    );
    const [bounced, firstCompared, , secondBounced, retriedCompared] = said(bounceName, "compare");
    expect(bounced).toContain("Examiner finished a batch and released");
    expect(firstCompared).not.toContain("Examiner finished a batch");
    expect(secondBounced).toContain("Examiner finished a batch and released");
    expect(retriedCompared).not.toContain("already scored in comparison");
    expect(of(bounceName, COMPARED)).toHaveLength(2);
    expect(of(bounceName, EXAMINED).map(({ session, ended }) => [session, ended])).toEqual([
      ["x-1", "supplied"],
      ["x-2", "finished"],
      ["x-3", "crashed"],
      ["x-4", "finished"],
    ]);
    const events = logOf(bounceName);
    const compares = events.flatMap(({ kind, data }, at) =>
      kind === CALLED && data.tool === "compare" ? [at] : [],
    );
    const crashStarted = events.findIndex(
      ({ kind, data }) => kind === "exam.started" && data.session === "x-3",
    );
    expect(compares[2]).toBeLessThan(crashStarted);
    expect(compares[3]).toBeGreaterThan(crashStarted);
  });

  it("handles dry-run, filtered Examiner refusal, provider limit wait, interrupted compare resume, and blind rejection packets", async () => {
    const dryName = `${STEM}-dry`;
    const drySeats: Seats = { seated: builderScript(winning(), [FINISH_IDLE]) };
    expect(await harnessBuilder([...seeded(dryName), "--dry-run"], drySeats)).toMatchObject({
      move: "accept",
    });
    expect(of(dryName, OPENED)).toHaveLength(1);
    expect(await harnessBuilder([...seeded(dryName), "--moves", "0"], drySeats)).toMatchObject({
      move: "accept",
    });
    expect(of(dryName, "checker.read")).toEqual([]);

    const errName = `${STEM}-examiner-error`;
    const errEnding = await harnessBuilder([...seeded(errName), "--target", "8", "--practice", "3"], {
      seated: builderScript(winning(), [FINISH_IDLE]),
      examine: () => {
        throw new Error("private examiner failure with check-product and t-1");
      },
    });
    expect(errEnding).toMatchObject({ move: "end", ending: "finished" });
    const allCalls = of(errName, CALLED)
      .map(({ text }) => (isString(text) ? text : ""))
      .join("\n");
    expect(allCalls).not.toContain("private examiner failure");
    expect(allCalls).not.toContain("check-product");

    for (const opening of [false, true]) {
      const limitName = `${STEM}-limit${opening ? "-opened" : ""}`;
      const reset = Math.floor(Date.now() / 1000) + 60;
      const slept: number[] = [];
      const limitEnding = await harnessBuilder([...seeded(limitName), "--target", "8", "--practice", "3"], {
        seated: builderScript(winning(), [["compare", {}], FINISH_IDLE]),
        examine: (request) => {
          if (opening) request.opened?.();
          throw new Error(`Claude Code: usage limit (limit reached|${String(reset)})`);
        },
        host: {
          ...HOST,
          sleep: async (ms: number) => {
            slept.push(ms);
          },
        },
      });
      expect(limitEnding).toMatchObject({ move: "end", ending: "finished" });
      expect(of(limitName, "build.started")).toHaveLength(1);
      expect(slept).toHaveLength(1);
      expect(of(limitName, "campaign.waited")).toMatchObject([{ for: "provider" }]);
      expect(said(limitName, "compare").join("\n")).not.toContain("usage limit");
    }

    const resumeName = `${STEM}-resume`;
    const base = winning();
    let cut = true;
    const resumeSeats: Seats = {
      seated: (campaign, given) => {
        const by = base(campaign, given);
        return {
          ...by,
          builder: scripted(
            read(campaign.log).filter(({ kind }) => kind === "build.started").length < 2
              ? [CHANGE_GUIDE, ...COMPARE_UNTRIED, FINISH_IDLE, FINISH_IDLE]
              : IDLE,
          ),
          solve: async (...args) => {
            if (cut) throw new Error("PRIVATE-COMPARISON-FAULT check-product t-1");
            if (of(resumeName, "campaign.word").length === 0) {
              const counted = of(resumeName, EXAMINED).length + of(resumeName, REPORTED).length;
              append(campaign.log, "campaign.word", {
                word: "pause",
                after: "examined|reported",
                base: counted,
              });
            }
            return by.solve(...args);
          },
        };
      },
    };
    const resumeArgs = [...(await prepared(resumeName)), ...FLAGS, "--budget", "20", "--reserve", "0.01"];
    const handover = join(root, "handover-on-environment");
    expect(await harnessBuilder([...resumeArgs, "--handover", handover], resumeSeats)).toMatchObject({
      ending: "environment",
    });
    expect(existsSync(join(handover, "REPORT.md"))).toBe(true);
    const [start] = of(resumeName, COMPARED);
    expect(said(resumeName, "compare").join("\n")).not.toContain("PRIVATE-COMPARISON-FAULT");
    cut = false;
    const conversations = of(resumeName, "build.started").length;
    let [now, sleeps] = [Date.now(), 0];
    await harnessBuilder([...resumeArgs, "--moves", "2"], {
      ...resumeSeats,
      host: {
        ...HOST,
        load: () => 0,
        now: () => now,
        sleep: async () => {
          sleeps += 1;
          now += 10_000_000;
        },
      },
    });
    expect(of(resumeName, "build.started")).toHaveLength(conversations);
    expect(start).toBeDefined();
    expect(of(resumeName, COMPARED)).toEqual(start === undefined ? [] : [start]);
    expect(of(resumeName, REPORTED)).toMatchObject([
      { session: start?.session, old: start?.old, fresh: start?.fresh },
    ]);
    expect(of(resumeName, "harness.promoted")).toHaveLength(1);
    expect(sleeps).toBe(0);

    const settleName = `${STEM}-settle`;
    const settleArgs = await prepared(settleName);
    await harnessBuilder([...settleArgs, ...FLAGS, "--moves", "2"], {
      seated: builderScript(
        scriptedSeats({ held: { old: "fail", fresh: "pass" }, starter: "none" }, GRADED, []),
        [CHANGE_GUIDE, ...COMPARE_UNTRIED, FINISH_IDLE],
      ),
      examine: unwritten,
    });
    expect(await settleCommand([...settleArgs.slice(0, 2), "--session", "g-1"])).toBe(0);
    const settleFolder = join(REPO, ".ana", "d2", settleName, "settle-g-1");
    const drawn = Object.keys(
      parseJsonAs<{ rejections: JsonObject }>(readFileSync(join(settleFolder, "labels.json"), "utf8"))
        .rejections,
    );
    expect(drawn.length).toBeGreaterThan(0);
    const [started] = of(settleName, COMPARED);
    for (const solve of drawn) {
      const text = readFileSync(join(settleFolder, `${solve}.json`), "utf8");
      for (const side of [started?.old, started?.fresh].filter(isString)) expect(text).not.toContain(side);
    }
  });
});

describe.concurrent("promotion, starter reads, operator words, and Rule 3 wall", () => {
  const passing = () => confirming(GRADED_MANY);

  it("lets the Examiner choose practice and promotes B then C only on new incumbent draws", async () => {
    const name = `${STEM}-incumbent`;
    names.push(name);
    const log = join(REPO, ".ana", "d2", name, LOG_FILE);
    const flags = [
      "--name",
      name,
      "--project",
      PROJECT,
      ...OPENED_FROM,
      "--admit",
      "check-product",
      "--examiner",
      "claude/claude-opus-5-5",
      "--target",
      "12",
      "--practice",
      "1",
      "--promotions",
      "2",
    ];
    opened(log, flagsOf(flags), "scripted");
    writeFileSync(join(REPO, ".ana", "d2", name, "seed.json"), JSON.stringify({ from: null, events: 0 }));
    append(log, "exam.drafted", {
      session: "d-1",
      draft: parseJsonAs<JsonObject>(capturedJsonStringify(fixtureDraft(MANY))),
    });
    append(log, "campaign.word", { word: "tasks" });
    const pick: Step = ["update_taskset", { practice: ["ex-002"] }];
    const pickPostCompare: Step = {
      wait: async () => [
        "update_taskset",
        { practice: [proposalsOf(logOf(name)).find((task) => task.family === "written-20")?.taskId ?? ""] },
      ],
    };
    const ending = await harnessBuilder(flags, {
      seated: builderScript(winning(GRADED_MANY), [
        CHANGE_GUIDE,
        ...COMPARE_UNTRIED,
        ...COMPARE_UNTRIED,
        CHANGE_AGAIN,
        ...COMPARE_UNTRIED,
        ...IDLE,
      ]),
      examine: (request, wall) =>
        examine(
          {
            ...request,
            ...scripted([
              ["send_message", { to: "builder", message: "Wake one general tip: check unit conversions." }],
              pick,
              FINISH_IDLE,
              proposing(12, 20),
              FINISH_IDLE,
              [
                "send_message",
                { to: "builder", message: "Wake three general tip: verify zero-row edge cases." },
              ],
              pickPostCompare,
              FINISH_IDLE,
              proposing(12, 40),
              FINISH_IDLE,
            ]),
            rest: request.rest,
          },
          wall,
        ),
    });
    expect(pendingSignals(logOf(name))).toEqual([]);
    const [b, c] = of(name, COMPARED);
    expect(of(name, COMPARED).map((row) => [row.screen, row.level])).toEqual([
      [10, 0.05],
      [10, 0.05],
    ]);
    expect(ending).toMatchObject({ ending: "operator" });
    const releases = of(name, "task.state").filter((row) => row.state === "released");
    expect(releases).toHaveLength(2);
    expect(releases[0]?.session).toBe("x-1");
    expect(releases[0]?.versions).toEqual([
      proposalsOf(logOf(name)).find((task) => task.family === "fixture-2")?.version ?? null,
    ]);
    expect(releases[1]?.session).toBe("x-3");
    const logEvents = logOf(name);
    const secondReleaseAt = logEvents.findLastIndex(
      ({ kind, data }) => kind === "task.state" && data.state === "released",
    );
    const secondCheckpointAt = logEvents.findLastIndex(
      ({ kind, data }) => kind === "build.checkpoint" && isString(data.incumbent),
    );
    expect(secondReleaseAt).toBeGreaterThan(-1);
    expect(secondCheckpointAt).toBeGreaterThan(secondReleaseAt);
    expect(c?.old).toBe(b?.fresh);
    expect(b?.old).not.toBe(c?.old);
    const events = logOf(name);
    const plan = {
      patience: 1,
      unprepared: false,
      practice: 1,
      wanted: { target: 12, level: 0.05, solves: 2 },
      pastStop: null,
      prompted: true,
      admits: ["check-product"],
      left: null,
      promotions: 2,
    };
    for (const draw of [b, c]) {
      const start = events.findIndex(({ kind, data }) => kind === COMPARED && data.session === draw?.session);
      const before = events.slice(0, start);
      const frozen = present(pendingDecision(before), "a pinned pair");
      expect(frozen).toMatchObject({ old: draw?.old, fresh: draw?.fresh });
      const waiting = before.slice(0, frozen.after + 1);
      expect(poolOf(waiting).frontier).toEqual([]);
      expect(nextAction(waiting, plan)).toMatchObject({ move: "examine", code: "decision" });
      expect(nextAction(before, plan)).toMatchObject({
        move: "compare",
        fresh: draw?.fresh,
        reference: draw?.old,
      });
      expect(nextAction(events.slice(0, start + 1), plan)).toMatchObject({
        move: "compare",
        id: draw?.session,
        code: "unfinished",
      });
    }
    expect(pendingDecision(events)).toBeNull();
    expect(of(name, "harness.promoted").map((row) => row.harness)).toEqual([b?.fresh, c?.fresh]);
    expect(of(name, "harness.reverted")).toHaveLength(0);
    expect(of(name, "build.started")).toHaveLength(1);
    for (const tip of [
      "Examiner hint (optional):\nWake one general tip: check unit conversions.",
      "Examiner hint (optional):\nWake three general tip: verify zero-row edge cases.",
    ]) {
      expect(said(name, "steer").join("\n")).toContain(tip);
    }
    for (const [row, session] of [
      [b, "x-2"],
      [c, "x-4"],
    ] as const) {
      const ids = of(name, "task.proposed")
        .filter((task) => task.session === session)
        .map((task) => task.version)
        .filter(isString);
      expect(ids).toHaveLength(12);
      expect(new Set(Array.isArray(row?.tasks) ? row.tasks : [])).toEqual(new Set(ids));
    }
  });

  it("preserves Examiner release discretion, keeps paused 9+11 checkpoints intact on resume, releases genuine stalls without synthetic reports, and avoids duplicate post-report work on resume", async () => {
    const freshSeed = (stem: string, extra: readonly string[] = []) => {
      const name = `${STEM}-${stem}`;
      names.push(name);
      const log = join(REPO, ".ana", "d2", name, LOG_FILE);
      const flags = [
        "--name",
        name,
        "--project",
        PROJECT,
        ...OPENED_FROM,
        "--admit",
        "check-product",
        "--examiner",
        "claude/claude-opus-5-5",
        ...extra,
      ];
      opened(log, flagsOf(flags), "scripted");
      writeFileSync(join(REPO, ".ana", "d2", name, "seed.json"), JSON.stringify({ from: null, events: 0 }));
      append(log, "exam.drafted", {
        session: "d-1",
        draft: parseJsonAs<JsonObject>(capturedJsonStringify(fixtureDraft(MANY))),
      });
      return { name, log, flags };
    };

    const discretion = freshSeed("discretion-pause", [
      "--target",
      "12",
      "--practice",
      "2",
      "--promotions",
      "2",
    ]);
    let pauseClock = Date.now();
    const fastHost = {
      ...HOST,
      now: () => pauseClock,
      sleep: async () => {
        pauseClock += 400_000;
      },
    };
    const discWait = Promise.withResolvers<void>();
    await harnessBuilder(discretion.flags, {
      onExamWait: discWait.resolve,
      host: fastHost,
      seated: builderScript(winning(GRADED_MANY), [
        CHANGE_GUIDE,
        {
          wait: async () => {
            append(discretion.log, "campaign.word", {
              word: "pause",
              after: "reported",
              base: of(discretion.name, REPORTED).length,
              why: "pause-after-report",
            });
            return ["compare", {}];
          },
        },
        ...IDLE,
      ]),
      examine: (request, wall) =>
        examine(
          {
            ...request,
            ...scripted([
              {
                wait: async () => {
                  await discWait.promise;
                  return FINISH_IDLE;
                },
              },
              proposing(12, 60),
              FINISH_IDLE,
            ]),
            rest: request.rest,
          },
          wall,
        ),
    });
    expect(of(discretion.name, REPORTED)).toHaveLength(1);
    expect(of(discretion.name, "harness.promoted")).toHaveLength(1);
    expect(taskSets(logOf(discretion.name)).released).toHaveLength(0);
    const examSessionsBefore = of(discretion.name, EXAMINED).length;
    await harnessBuilder([...discretion.flags, "--moves", "4"], {
      host: fastHost,
      seated: builderScript(winning(GRADED_MANY), IDLE),
      examine: (request, wall) =>
        examine({ ...request, ...scripted([FINISH_IDLE]), rest: request.rest }, wall),
    });
    expect(of(discretion.name, "harness.promoted")).toHaveLength(1);
    expect(of(discretion.name, EXAMINED)).toHaveLength(examSessionsBefore + 1);
    expect(taskSets(logOf(discretion.name)).released).toHaveLength(0);
    await harnessBuilder([...discretion.flags, "--moves", "2"], {
      host: fastHost,
      seated: builderScript(winning(GRADED_MANY), IDLE),
      examine: (request, wall) =>
        examine({ ...request, ...scripted([FINISH_IDLE]), rest: request.rest }, wall),
    });
    expect(of(discretion.name, EXAMINED)).toHaveLength(examSessionsBefore + 1);

    const paused9 = freshSeed("pause-after-9", ["--target", "20", "--practice", "1"]);
    const wait9 = Promise.withResolvers<void>();
    await harnessBuilder(paused9.flags, {
      onExamWait: wait9.resolve,
      host: fastHost,
      seated: builderScript(winning(GRADED_MANY), [CHANGE_GUIDE, ["compare", {}], ["compare", {}], ...IDLE]),
      examine: (request, wall) =>
        examine(
          {
            ...request,
            ...scripted([
              {
                wait: async () => {
                  await wait9.promise;
                  return FINISH_IDLE;
                },
              },
              {
                wait: async () => {
                  append(paused9.log, "campaign.word", {
                    word: "pause",
                    after: "examined",
                    base: of(paused9.name, EXAMINED).length,
                    why: "pause-after-9",
                  });
                  return proposing(9, 100);
                },
              },
              FINISH_IDLE,
            ]),
            rest: request.rest,
          },
          wall,
        ),
    });
    const after9 = logOf(paused9.name);
    const pin = present(pendingDecision(after9));
    const nineTasks = poolOf(after9).frontier;
    expect(nineTasks).toHaveLength(9);
    expect(of(paused9.name, REPORTED)).toHaveLength(0);
    await harnessBuilder([...paused9.flags, "--moves", "3"], {
      host: fastHost,
      seated: builderScript(winning(GRADED_MANY), IDLE),
      examine: (request, wall) =>
        examine({ ...request, ...scripted([proposing(11, 500), FINISH_IDLE]), rest: request.rest }, wall),
    });
    const starts9 = of(paused9.name, COMPARED);
    expect(starts9).toHaveLength(1);
    expect(starts9[0]?.old).toBe(pin.old);
    expect(starts9[0]?.fresh).toBe(pin.fresh);
    const drawnTasks = Array.isArray(starts9[0]?.tasks) ? starts9[0].tasks : [];
    expect(nineTasks.every((v) => drawnTasks.includes(v))).toBe(true);
    expect(of(paused9.name, REPORTED)).toHaveLength(1);

    const stalled = freshSeed("genuine-stall", ["--target", "20", "--practice", "1"]);
    const waitStall = Promise.withResolvers<void>();
    await harnessBuilder(stalled.flags, {
      onExamWait: waitStall.resolve,
      host: fastHost,
      seated: builderScript(winning(GRADED_MANY), [
        CHANGE_GUIDE,
        ["compare", {}],
        ["compare", {}],
        CHANGE_AGAIN,
        ...IDLE,
      ]),
      examine: (request, wall) =>
        examine(
          {
            ...request,
            ...scripted([
              {
                wait: async () => {
                  await waitStall.promise;
                  return FINISH_IDLE;
                },
              },
              proposing(9, 200),
              FINISH_IDLE,
              FINISH_IDLE,
              FINISH_IDLE,
            ]),
            rest: request.rest,
          },
          wall,
        ),
    });
    const stalledEvents = logOf(stalled.name);
    expect(pendingDecision(stalledEvents)).toBeNull();
    expect(of(stalled.name, REPORTED)).toHaveLength(0);
    expect(stalledEvents.some(({ kind, data }) => kind === "build.checkpoint" && data.harness === null)).toBe(
      true,
    );
    expect(said(stalled.name, "compare").join("\n")).toContain("9 tasks ready, need at least 15");
  });

  it("climbs A->B->C in one conversation: wakes resting Examiner, waits before starter read, refreshes kept/, and runs candidate next", async () => {
    const name = `${STEM}-climb-full`;
    const starterWait = Promise.withResolvers<void>();
    const candidateWait = Promise.withResolvers<void>();
    const waits = [starterWait, candidateWait];
    const strayed: string[] = [];
    let conversations = 0;
    let transcript = "";
    const candidate = confirming(GRADED_MANY, strayed);
    const builder = scripted([
      CHANGE_GUIDE,
      ...COMPARE_UNTRIED,
      ["bash", { command: 'ls "$HOME/kept"' }],
      CHANGE_AGAIN,
      ["compare", {}],
      {
        wait: async (context) => {
          transcript = capturedJsonStringify(context.messages);
          return ["compare", {}];
        },
      },
      FINISH_IDLE,
      FINISH_IDLE,
    ]);
    const seats: Seats = {
      onExamWait: () => waits.shift()?.resolve(),
      seated: (campaign, given) => ({
        ...candidate(campaign, given),
        builder: { ...builder, models: () => withFirstTurnCompaction(builder.models()) },
      }),
      examine: (request, wall) => {
        conversations += 1;
        return examine(
          {
            ...request,
            ...scripted([
              {
                wait: async () => {
                  await starterWait.promise;
                  return proposing(1, 19);
                },
              },
              FINISH_IDLE,
              proposing(20, 20),
              FINISH_IDLE,
              {
                wait: async () => {
                  await candidateWait.promise;
                  return proposing(20, 40);
                },
              },
              FINISH_IDLE,
            ]),
            rest: request.rest,
          },
          wall,
        );
      },
    };
    const ending = await harnessBuilder(
      [...(await prepared(name, MANY)), ...FLAGS, "--promotions", "2"],
      seats,
    );
    expect(ending).toMatchObject({ move: "end", ending: "operator", code: "stop" });
    expect(conversations).toBe(1);
    expect(
      of(name, EXAM_STARTED)
        .slice(0, 3)
        .map(({ session, conversation }) => [session, conversation ?? null]),
    ).toEqual([
      ["x-1", null],
      ["x-2", "x-1"],
      ["x-3", "x-1"],
    ]);
    expect(of(name, "build.compacted")).toMatchObject([{ session: "b-1" }]);
    expect(transcript).toContain("Context compacted. Opening record and limits for this ask:");
    expect(transcript).toContain("A live Builder change.");
    expect(transcript).toContain("and the host has made it the campaign's reference");
    expect(transcript).toContain("The table's comparison of the starter ran first");
    expect(transcript).toContain("A second live change.");
    const [first, starterComparison, second] = of(name, REPORTED);
    expect(first).toMatchObject({ reading: "step", scored: { wins: 5, losses: 0, ties: 0 } });
    expect(starterComparison).toMatchObject({ old: first?.fresh, fresh: first?.old });
    expect(second).toMatchObject({
      old: first?.fresh,
      reading: "step",
      frontier: { wins: 5, losses: 0, ties: 0 },
    });
    expect(of(name, "harness.promoted")).toMatchObject([
      { harness: first?.fresh },
      { harness: second?.fresh },
    ]);
    expect(of(name, "build.started")).toHaveLength(1);
    const compares = of(name, MOVED).filter(({ move }) => move === "compare");
    expect(compares.map(({ code }) => code)).toEqual(["led", "unread", "led"]);
    expect(compares[2]?.why).toBe("the Builder's own move in its campaign conversation");
    const [promotedBy, starterRead, secondRead] = said(name, "compare");
    expect(promotedBy).toContain("and the host has made it the campaign's reference");
    expect(promotedBy?.split(" (significant).")).toHaveLength(2);
    expect(promotedBy).toContain("1 comparison with a tally; the last:\n- Candidate ");
    expect(promotedBy).not.toContain("The comparison has no tally yet.");
    expect(starterRead).toContain("The table's comparison of the starter ran first");
    expect(secondRead).not.toContain("The table's comparison of the starter ran first");
    const events = logOf(name);
    const promotedAt = events.findIndex(({ kind }) => kind === "harness.promoted");
    const written = events.findIndex(({ kind }, at) => at > promotedAt && kind === EXAMINED);
    const started = events.findIndex(({ kind }, at) => at > promotedAt && kind === COMPARED);
    expect(written).toBeGreaterThan(promotedAt);
    expect(started).toBeGreaterThan(written);
    const promoted = first?.fresh;
    expect(
      said(name, "bash").find((text) => isString(promoted) && text.includes(short(promoted))),
    ).toBeDefined();
    expect(strayed).toEqual([]);
    expect(of(name, CALLED).filter(({ tool }) => tool === "steer")).toEqual([]);
  });

  it("auto-chains short post-promotion Examiner batches and steers Builder only when unawaited", async () => {
    const name = `${STEM}-autochain-steer`;
    const seats: Seats = {
      seated: builderScript(passing(), [
        CHANGE_GUIDE,
        ...COMPARE_UNTRIED,
        {
          wait: async () => {
            for (
              let i = 0;
              i < 400 && of(name, CALLED).filter(({ tool }) => tool === "steer").length === 0;
              i += 1
            ) {
              await Bun.sleep(15);
            }
            return ["compare", {}];
          },
        },
        FINISH_IDLE,
        FINISH_IDLE,
      ]),
      examine: (request, wall) =>
        examine(
          {
            ...request,
            ...scripted([proposing(2, 0), FINISH_IDLE, proposing(3, 2), FINISH_IDLE]),
            rest: request.rest,
          },
          wall,
        ),
    };
    await harnessBuilder([...(await prepared(name, MANY)), ...FLAGS, "--moves", "5"], seats);
    expect(of(name, EXAM_STARTED).map(({ session }) => session)).toEqual(["x-1", "x-2"]);
    expect(of(name, CALLED).filter(({ tool }) => tool === "examine")).toEqual([]);
    expect(of(name, CALLED).filter(({ tool }) => tool === "steer")).toMatchObject([
      { text: containing("Background Examiner finished:") },
    ]);
    expect(of(name, REPORTED)).toHaveLength(2);
  });

  it("settles the starter check when the first Examiner pass is empty and the Builder finishes", async () => {
    const name = `${STEM}-finish-after-step`;
    const ending = await harnessBuilder([...(await prepared(name, MANY)), ...FLAGS], {
      seated: builderScript(passing(), [CHANGE_GUIDE, ...COMPARE_UNTRIED, ...IDLE]),
      examine: (request, wall) => (request.id === "x-1" ? unwritten : writer)(request, wall),
    });
    expect(ending).toMatchObject({ ending: "finished" });
    expect(of(name, "build.started")).toHaveLength(1);
    expect(of(name, "harness.promoted")).toHaveLength(1);
    const [first, confirmation] = of(name, REPORTED);
    expect(confirmation).toMatchObject({ old: first?.fresh, fresh: first?.old });
    const at = positions(name);
    expect(logOf(name).findLastIndex(({ kind }) => kind === EXAM_STARTED)).toBeGreaterThan(at(FINISHED));
  });

  it("reads starter while harness/ is reference, reverts unconfirmed reference, and enforces --promotions cap", async () => {
    const revertName = `${STEM}-revert-unconfirmed`;
    let revertBatch = 0;
    await harnessBuilder([...(await prepared(revertName, MANY)), ...FLAGS, "--moves", "11"], {
      seated: builderScript(winning(GRADED_MANY), [
        CHANGE_GUIDE,
        ...COMPARE_UNTRIED,
        ["compare", {}],
        CHANGE_AGAIN,
        ...COMPARE_UNTRIED,
        FINISH_IDLE,
        FINISH_IDLE,
      ]),
      examine: (request) => {
        const from = revertBatch;
        revertBatch += 6;
        return examine({ ...request, ...scripted([proposing(6, from), FINISH_IDLE]) });
      },
    });
    const [first, starterComparison, second] = of(revertName, REPORTED);
    expect(starterComparison).toMatchObject({ fresh: first?.old, old: first?.fresh, reading: "no-step" });
    expect(of(revertName, "harness.reverted")).toMatchObject([{ harness: first?.old, from: first?.fresh }]);
    const revertLog = read(join(REPO, ".ana", "d2", revertName, LOG_FILE));
    const revertedAt = revertLog.findIndex((event) => event.kind === "harness.reverted");
    const secondStart = revertLog.findIndex((event, at) => at > revertedAt && event.kind === COMPARED);
    expect(secondStart).toBeGreaterThan(revertedAt);
    expect(
      revertLog
        .slice(revertedAt + 1, secondStart)
        .some(
          (event) =>
            event.kind === MOVED &&
            event.data.move === "prepare" &&
            event.data.code === "practice" &&
            isString(event.data.why) &&
            isString(starterComparison?.session) &&
            event.data.why.includes(`comparison ${starterComparison.session} reported`),
        ),
    ).toBe(true);
    expect(of(revertName, EXAM_STARTED)).toHaveLength(3);
    expect(said(revertName, "compare")[1]).toContain("the starter harness was read against it");
    expect(said(revertName, "compare")[1]).toContain("reverted the campaign's reference to");
    expect(second).toMatchObject({ old: first?.old });
    expect(of(revertName, "harness.promoted")).toMatchObject([
      { harness: first?.fresh },
      { harness: second?.fresh },
    ]);
    const [stopped, closing] = said(revertName, "finish");
    expect(stopped).toContain("Not finished. harness/ is the harness last promoted,");
    expect(closing).not.toContain("harness last promoted");

    const capName = `${STEM}-capped`;
    const capSeats: Seats = {
      seated: builderScript(passing(), [CHANGE_GUIDE, ...COMPARE_UNTRIED, FINISH_IDLE]),
      examine: writer,
    };
    const capEnding = await harnessBuilder(
      [...(await prepared(capName, MANY)), ...FLAGS, "--promotions", "1"],
      capSeats,
    );
    expect(capEnding).toMatchObject({ move: "end", ending: "operator", code: "stop" });
    expect(of(capName, "harness.promoted")).toHaveLength(1);
    const told = of(capName, CALLED)
      .flatMap(({ text }) => (isString(text) ? [text] : []))
      .join("\n");
    expect(told).not.toMatch(/\bcap\b|promotions?\b.*\b1\b/u);
    await expect(
      harnessBuilder([...seeded(capName, MANY), ...FLAGS, "--promotions", "0"], capSeats),
    ).rejects.toThrow("--promotions 0");
  });

  it("handles operator stop and task words during live Examiner and while promotion waits", async () => {
    const stopName = `${STEM}-beside-stop`;
    expect(
      await harnessBuilder([...seeded(stopName), "--target", "8", "--practice", "3"], {
        seated: builderScript(winning(), [
          {
            wait: async () => {
              wordCommand(["--name", stopName, "--stop", "the operator stops this run"]);
              return ["compare", {}];
            },
          },
        ]),
        examine: (request) =>
          examine({
            ...request,
            ...scripted([
              {
                wait: async () => {
                  const signal = request.kill;
                  if (signal !== undefined && !signal.aborted)
                    await new Promise<void>((done) => {
                      signal.addEventListener("abort", () => done(), { once: true });
                    });
                  return FINISH_IDLE;
                },
              },
              FINISH_IDLE,
            ]),
          }),
      }),
    ).toMatchObject({ ending: "operator" });
    expect(of(stopName, EXAMINED)).toMatchObject([{ session: "x-1", ended: "killed" }]);

    const withWordOnLastSolve = (name: string, wordArgs: readonly string[]): Seated => {
      const base = builderScript(passing(), [CHANGE_GUIDE, ...COMPARE_UNTRIED, FINISH_IDLE, FINISH_IDLE]);
      let solves = 0;
      return (campaign, given) => {
        const seat = base(campaign, given);
        return {
          ...seat,
          solve: async (...args) => {
            const res = await seat.solve(...args);
            solves += 1;
            if (solves === 20) wordCommand(["--name", name, ...wordArgs]);
            return res;
          },
        };
      };
    };

    const waitStopName = `${STEM}-stop-waiting`;
    await harnessBuilder([...(await prepared(waitStopName, MANY)), ...FLAGS, "--moves", "10"], {
      seated: withWordOnLastSolve(waitStopName, ["--stop", "enough for today"]),
      examine: writer,
    });
    expect(of(waitStopName, REPORTED)).toMatchObject([{ reading: "step" }]);
    expect(of(waitStopName, "harness.promoted")).toEqual([]);
    expect(of(waitStopName, "campaign.ended")).toMatchObject([{ ending: "operator" }]);

    const waitTasksName = `${STEM}-word-waiting`;
    await harnessBuilder([...(await prepared(waitTasksName, MANY)), ...FLAGS, "--moves", "10"], {
      seated: withWordOnLastSolve(waitTasksName, ["--tasks", "harder ones"]),
      examine: writer,
    });
    const events = logOf(waitTasksName);
    const word = events.findIndex(({ kind }) => kind === "campaign.word");
    const promoted = events.findIndex(({ kind }) => kind === "harness.promoted");
    const answered = events.findIndex(
      ({ kind, data }) => kind === MOVED && data.move === "examine" && Array.isArray(data.answers),
    );
    expect(promoted).toBeGreaterThan(word);
    expect(answered).toBeGreaterThan(promoted);
    expect(pendingSignals(events)).toEqual([]);

    const pauseName = `${STEM}-pause-reached`;
    let now = Date.now();
    await harnessBuilder([...(await prepared(pauseName)), ...FLAGS], {
      seated: builderScript(winning(), [
        {
          wait: async () => {
            append(join(REPO, ".ana", "d2", pauseName, LOG_FILE), "campaign.word", {
              word: "pause",
              after: "examined",
              base: of(pauseName, "exam.finished").length - 1,
            });
            return ["compare", {}];
          },
        },
      ]),
      host: {
        ...HOST,
        now: () => now,
        sleep: async () => {
          now += 200_000;
        },
      },
    });
    expect(said(pauseName, "compare")).toEqual([
      containing("The campaign reached its operator pause point; no further action may start."),
    ]);

    const repairName = `${STEM}-repair-due`;
    await harnessBuilder([...(await prepared(repairName)), ...FLAGS], {
      seated: builderScript(passing(), [
        CHANGE_GUIDE,
        ...COMPARE_UNTRIED,
        {
          wait: async () => {
            const log = join(REPO, ".ana", "d2", repairName, LOG_FILE);
            const last = present(of(repairName, REPORTED).at(-1));
            const owed = { session: "g-9", old: present(last.fresh), fresh: present(last.starter) };
            append(log, COMPARED, { ...of(repairName, COMPARED).at(-1), ...owed });
            append(log, REPORTED, { ...last, ...owed, reading: "check-defects" });
            return ["read", { path: "opening.md" }];
          },
        },
        ["read", { path: "opening.md" }],
      ]),
      examine: unwritten,
    });
    expect(said(repairName, "read")).toHaveLength(1);
  });

  const defaultEnded = { ending: "finished" } as const;
  const everythingRead = async (
    name: string,
    ties: Readonly<Record<string, readonly (number | string)[]>>,
    flags: readonly string[] = FLAGS,
    ended: { readonly ending: string; readonly why?: string } = defaultEnded,
    answered?: number,
  ): Promise<string> => {
    const whole = ended.ending === "finished";
    const answering = passing();
    const seen = new Map<string, string[]>();
    const nth = (comparison: string, task: string) => {
      const solved = seen.get(comparison) ?? [];
      if (!solved.includes(task)) solved.push(task);
      seen.set(comparison, solved);
      return solved.indexOf(task);
    };
    const silent = scriptedSeats({ held: { old: "none", fresh: "none" }, starter: "none" }, GRADED, []);
    const base: Seated = (campaign, given) => {
      const [won, tie] = [answering(campaign, given), silent(campaign, given)];
      return {
        ...won,
        solve: (task, harness, kill, comparison) =>
          ([nth(comparison ?? "", task.taskId), task.taskId].some(
            (key) => ties[comparison ?? ""]?.includes(key) === true,
          )
            ? tie
            : won
          ).solve(task, harness, kill, comparison),
      };
    };
    const seats: Seats = {
      seated: builderScript(base, [
        CHANGE_GUIDE,
        ...COMPARE_UNTRIED,
        CHANGE_AGAIN,
        ...COMPARE_UNTRIED,
        ["read", { path: "opening.md" }],
        FINISH_IDLE,
        FINISH_IDLE,
      ]),
    };
    const setup =
      answered === undefined && flags[0] === "--practice" && flags[1] === "2" && flags[3] === "5"
        ? await prepared(name, MANY)
        : seeded(name, MANY, answered);
    expect(await harnessBuilder([...setup, ...flags], seats)).toMatchObject(ended);
    expect(of(name, REPORTED).map(({ scored }) => scored)).toMatchObject(
      ["g-1", "g-2"]
        .slice(0, whole ? 2 : 1)
        .map((comparison) => ({ wins: 2, losses: 0, ties: ties[comparison]?.length })),
    );
    const facts = of(name, CALLED).map(({ tool, text }) => ({
      campaign: tool === "compare" || tool === "read",
      count: isString(text) ? text.split("Campaign facts:").length - 1 : 0,
    }));
    expect(facts.length).toBeGreaterThan(whole ? 4 : 1);
    for (const { campaign, count } of facts) expect(count).toBe(campaign ? 1 : 0);
    for (const text of said(name, "read")) expect(text).not.toContain("the campaign names");
    return of(name, CALLED)
      .map(({ tool, text }) => `${isString(tool) ? tool : ""}: ${isString(text) ? text : ""}`)
      .join("\n")
      .replaceAll(/\d+:\d\d (of|elapsed)/gu, "0:00 $1")
      .replaceAll(/took \d+ minutes?/gu, "took 0 minutes")
      .replaceAll(/turns \/ \d+\.\ds\b/gu, "turns / 0.0s")
      .replaceAll(/billed \d+\.\d\d dollars/gu, "billed 0.00 dollars");
  };

  it("tells the Builder the same whichever held-out task was won", async () => {
    const same = await everythingRead(`${STEM}-won-one`, { "g-1": [0, 1, 2], "g-2": [0, 1, 2] });
    const moved = await everythingRead(`${STEM}-won-two`, { "g-1": [1, 2, 3], "g-2": [2, 3, 4] });
    expect(moved).toBe(same);
    expect(same).toContain("2 won, 0 lost, 3 tied");
    expect(same).toMatch(/Validity differed on \w+ of the 5 tasks/u);
    expect(same).toContain("Comparison g-2 took 0 minutes and billed");
  });

  it("tells the Builder the same whichever held-out task was won where the cap is short of the next test", async () => {
    const flags = [...FLAGS, "--budget", "1.40", "--reserve", "0.01"];
    const ended = { ending: "budget", why: containing("below what the next comparison's test costs") };
    const same = await everythingRead(
      `${STEM}-cap-one`,
      { "g-1": [0, 1, 2], "g-2": [0, 1, 2] },
      flags,
      ended,
    );
    const name = `${STEM}-cap-one`;
    expect(of(name, FINISHED)).toEqual([]);
    const raised = ["--name", name, ...FLAGS, "--budget", "20", "--reserve", "0.01"];
    const resumed = await harnessBuilder(raised, {
      seated: builderScript(passing(), [["bash", { command: "cat harness/agent/BUILT_AGENTS.md" }], ...IDLE]),
    });
    expect(resumed).toMatchObject({ ending: "finished" });
    expect(said(name, "bash").at(-1)).toContain("A live Builder change.");
    expect(of(name, "build.started")).toHaveLength(1);
    expect(of(name, FINISHED)).toMatchObject([{ ended: "finished", session: "b-1" }]);
    const moved = await everythingRead(
      `${STEM}-cap-two`,
      { "g-1": [1, 2, 3], "g-2": [2, 3, 4] },
      flags,
      ended,
    );
    expect(moved).toBe(same);
    expect(same).toContain("2 won, 0 lost, 3 tied");
  });

  it("tells the Builder the same whichever held-out task was won where the frontier falls below the target", async () => {
    const flags = [...FLAGS.slice(0, -LEVEL.length - 2), "--target", "8", ...LEVEL];
    const same = await everythingRead(
      `${STEM}-short-one`,
      { "g-1": [0, 1, 2, 3, 4, 5], "g-2": [0, 1, 2, 3, 4, 5] },
      flags,
      { ending: "finished" },
      1,
    );
    const moved = await everythingRead(
      `${STEM}-short-two`,
      { "g-1": [0, 1, 2, 3, 4, 5], "g-2": [1, 2, 3, 4, 5, 6] },
      flags,
      { ending: "finished" },
      1,
    );
    expect(same).toContain("2 won, 0 lost, 6 tied");
    expect(moved).toBe(same);
  });
});

describe.concurrent("a campaign's endings", () => {
  const passing = () => scriptedSeats({ held: { old: "pass", fresh: "pass" }, starter: "none" }, GRADED, []);

  it("honours a pause at finish and settles an operator task request without a replacement Builder", async () => {
    for (const word of ["pause", "tasks"]) {
      const name = `${STEM}-finish-${word}`;
      let now = Date.now();
      const ending = await harnessBuilder([...(await prepared(name)), ...FLAGS], {
        seated: builderScript(passing(), [
          {
            wait: async () => {
              append(
                join(REPO, ".ana", "d2", name, LOG_FILE),
                "campaign.word",
                word === "pause" ? { word, after: "finished", base: 0 } : { word, why: "more" },
              );
              return ["finish", { note: "Done." }];
            },
          },
        ]),
        examine: writer,
        host: {
          ...HOST,
          now: () => now,
          sleep: async () => {
            now += 200_000;
          },
        },
      });
      expect(of(name, "build.started")).toHaveLength(1);
      if (word === "pause") {
        expect(ending.move).not.toBe("end");
        expect(of(name, "campaign.ended")).toHaveLength(0);
      } else {
        expect(ending).toMatchObject({ ending: "finished" });
        expect(of(name, EXAMINED)).toHaveLength(1);
        expect(pendingSignals(logOf(name))).toEqual([]);
      }
    }
  });

  it("waits for the Builder provider in the same transcript without repeating a tool", async () => {
    const name = `${STEM}-builder-reset`;
    const reset = Math.floor(Date.now() / 1000) + 60;
    const slept: number[] = [];
    let transcript = "";
    const ending = await harnessBuilder([...(await prepared(name)), ...FLAGS], {
      seated: builderScript(passing(), [
        CHANGE_GUIDE,
        { error: `Claude Code: usage limit (limit reached|${String(reset)})` },
        {
          wait: async (context) => {
            transcript = capturedJsonStringify(context.messages);
            return ["finish", { note: "Done." }];
          },
        },
        FINISH_IDLE,
      ]),
      host: {
        ...HOST,
        sleep: async (ms) => {
          slept.push(ms);
        },
      },
    });
    expect(ending).toMatchObject({ ending: "finished" });
    expect(slept).toHaveLength(1);
    const [started] = of(name, "build.started");
    expect(of(name, "campaign.waited")).toMatchObject([{ for: "provider", build: started?.session }]);
    expect(of(name, "build.started")).toHaveLength(1);
    expect(said(name, "bash")).toHaveLength(1);
    expect(transcript).toContain("A live Builder change.");
  });

  it("ends on supply patience or the first Builder turn limit", async () => {
    const liveName = `${STEM}-roomless-live`;
    expect(
      await harnessBuilder([...(await prepared(liveName)), ...FLAGS, "--patience", "2"], {
        seated: builderScript(passing(), [
          CHANGE_GUIDE,
          ...COMPARE_UNTRIED,
          CHANGE_AGAIN,
          ["compare", {}],
          ["compare", {}],
        ]),
        examine: unwritten,
      }),
    ).toMatchObject({ move: "end", ending: "no-room" });
    expect(of(liveName, EXAMINED)).toMatchObject([{ held: [] }, { held: [] }]);

    const turnsName = `${STEM}-turns`;
    expect(
      await harnessBuilder([...(await prepared(turnsName)), ...FLAGS, "--turns", "3", "--patience", "2"], {
        seated: builderScript(passing(), [CHANGE_GUIDE, CHANGE_AGAIN, CHANGE_GUIDE]),
        examine: unwritten,
      }),
    ).toMatchObject({ move: "end", ending: "finished" });
    expect(of(turnsName, FINISHED)).toMatchObject([{ session: "b-1", ended: "turns" }]);
    expect(of(turnsName, COMPARED)).toHaveLength(0);
  });

  it("refuses to replace a lost Builder conversation", async () => {
    const name = `${STEM}-lost-store`;
    const flags = [...(await prepared(name)), ...FLAGS];
    await harnessBuilder(flags, { seated: builderScript(passing(), [CHANGE_GUIDE]) });
    const recorded = of(name, "build.turn");
    expect(recorded.length).toBeGreaterThan(0);
    const store = join(REPO, ".ana", "d2", name, "builder-pi");
    renameSync(store, `${store}-away`);
    expect(await harnessBuilder(flags, { seated: builderScript(passing(), IDLE) })).toMatchObject({
      ending: "environment",
    });
    expect(of(name, "build.started")).toHaveLength(1);
    expect(of(name, "build.turn")).toEqual(recorded);
    expect(of(name, FINISHED)).toEqual([]);
  });

  it("ends on the first Builder crash or three consecutive Examiner crashes", async () => {
    const crashing = `${STEM}-crashes`;
    expect(
      await harnessBuilder([...(await prepared(crashing)), ...FLAGS], {
        seated: builderScript(passing(), [CHANGE_GUIDE]),
      }),
    ).toMatchObject({ move: "end", ending: "environment" });
    expect(of(crashing, FINISHED)).toEqual([]);
    expect(of(crashing, COMPARED)).toHaveLength(0);
    const flags = [
      "--name",
      crashing,
      "--project",
      PROJECT,
      ...OPENED_FROM,
      "--admit",
      "check-product",
      ...FLAGS,
    ];
    const command = "cat harness/agent/BUILT_AGENTS.md && ! cat ../../log.jsonl && ! ls ../../builder-pi";
    const again = await harnessBuilder(flags, {
      seated: builderScript(passing(), [["bash", { command }], ...IDLE]),
    });
    expect(again).toMatchObject({ ending: "finished" });
    expect(of(crashing, "build.started")).toHaveLength(1);
    expect(of(crashing, FINISHED)).toMatchObject([{ session: "b-1", ended: "finished" }]);
    expect(said(crashing, "bash").at(-1)).toContain("A live Builder change.");
    expect(of(crashing, CALLED).findLast(({ tool }) => tool === "bash")?.isError).toBe(false);

    const halted = `${STEM}-halted`;
    expect(
      await harnessBuilder([...seeded(halted), "--target", "8", "--practice", "3"], {
        seated: builderScript(winning(), [
          CHANGE_GUIDE,
          {
            wait: async () => {
              for (let i = 0; i < 400 && of(halted, EXAMINED).length === 0; i += 1) await Bun.sleep(10);
              return ["compare", {}];
            },
          },
          ["compare", {}],
          FINISH_IDLE,
        ]),
        examine: (request) => examine({ ...request, ...scripted([]) }),
      }),
    ).toMatchObject({ move: "end", ending: "environment" });
    const firstTurn = logOf(halted).findIndex(({ kind }) => kind === "build.turn");
    expect(
      logOf(halted)
        .slice(firstTurn)
        .filter(({ kind }) => kind === EXAMINED)
        .map(({ data }) => data.ended),
    ).toEqual(["crashed", "crashed", "crashed"]);
    expect(of(halted, FINISHED)).toEqual([]);
    const events = logOf(halted);
    expect(
      crashedRun(
        events.slice(
          0,
          events.findIndex(({ kind }) => kind === "campaign.ended"),
        ),
      ).count,
    ).toBe(3);
  });

  it("waits for background practice before compare, refuses on a background host fault, and enforces campaign-actions guards", async () => {
    const runCompareCase = async (
      mode:
        | "ok"
        | "edited-in-flight"
        | "fault"
        | "guards"
        | "below-target"
        | "starter-ready"
        | "after-g1-exam"
        | "starter-exam",
    ) => {
      const name = `${STEM}-bg-compare-${mode}`;
      const extraFlags =
        mode === "below-target" ||
        mode === "starter-ready" ||
        mode === "after-g1-exam" ||
        mode === "starter-exam"
          ? ["--target", "20"]
          : [];
      const flags = [...(await prepared(name)), ...FLAGS, ...extraFlags];
      const log = join(REPO, ".ana", "d2", name, LOG_FILE);
      const values = flagsOf(flags);
      const seats: Seats = { seated: winning() };
      const campaign = await openCampaign(packNamed(values));
      const base = await starter(campaign);
      const context: CampaignContext = {
        log,
        values,
        opening: opened(log, values, "scripted"),
        seats,
        held: seats.seated,
        campaign,
        setting: settingAsked(values, null),
        paid: "scripted",
        maxMoves: 6,
        used: 0,
        began: 0,
        failed: null,
      };
      const addHeld = (prefix: string, count: number) => {
        for (let i = 0; i < count; i += 1) {
          const version = `${prefix}-${String(i)}`;
          append(log, "task.proposed", { version, taskId: version, task: { taskId: version } });
          append(log, "task.gate", { version, gate: 1, outcome: "passed" });
        }
      };
      let examFinished = false;
      const examGate = Promise.withResolvers<void>();
      if (mode === "guards") {
        append(log, COMPARED, { session: "g-open", old: "s", fresh: "h", starter: "s" });
        expect(await releasePendingPractice(context, "while comparing")).toBe(false);
        append(log, REPORTED, {
          session: "g-open",
          old: "s",
          fresh: "h",
          starter: "s",
          reading: "not-scored",
          versions: [],
        });
        append(log, "campaign.word", { word: "tasks", why: "need more" });
        append(log, "campaign.word", { word: "budget", dollars: 25, why: "top up" });
      } else if (mode === "below-target") {
        addHeld("below-target", Math.max(0, 15 - taskSets(read(log)).held.length));
        context.examining = {
          session: "x-bg",
          done: (async () => {
            await examGate.promise;
            examFinished = true;
            context.examining = null;
          })(),
        };
      } else if (mode === "starter-ready" || mode === "starter-exam") {
        let promotedDigest = "h-prom";
        if (mode === "starter-exam") {
          const stage = mkdtempSync(join(root, "prom-stage-"));
          cpSync(base.dir, stage, { recursive: true });
          writeFileSync(join(stage, "agent", "BUILT_AGENTS.md"), "Promoted guide.\n");
          promotedDigest = (await openHarness(stage)).digest;
          cpSync(stage, join(campaign.states, promotedDigest), { recursive: true });
        }
        append(log, COMPARED, {
          session: "g-1",
          old: base.digest,
          fresh: promotedDigest,
          starter: base.digest,
        });
        append(log, REPORTED, {
          session: "g-1",
          old: base.digest,
          fresh: promotedDigest,
          starter: base.digest,
          reading: "step",
          versions: [],
          valid: { old: [1, 1, 0], fresh: [1, 1, 0], informative: { old: 1, fresh: 1 } },
        });
        append(log, "harness.promoted", { harness: promotedDigest, from: base.digest });
        addHeld("post-promo", 15);
        if (mode === "starter-exam") {
          append(log, "campaign.word", { word: "tasks", why: "halt before checkpoint" });
          context.examining = {
            session: "x-starter-bg",
            done: (async () => {
              await examGate.promise;
              examFinished = true;
              append(log, "task.state", { version: "post-promo-0", state: "released" });
              context.examining = null;
            })(),
          };
        }
      } else if (mode === "after-g1-exam") {
        append(log, COMPARED, { session: "g-1", old: base.digest, fresh: "h-prev", starter: base.digest });
        append(log, REPORTED, {
          session: "g-1",
          old: base.digest,
          fresh: "h-prev",
          starter: base.digest,
          reading: "no-step",
          versions: [],
          valid: { old: [1, 1, 0], fresh: [1, 1, 0], informative: { old: 1, fresh: 1 } },
        });
        addHeld("after-g1", Math.max(0, 16 - taskSets(read(log)).held.length));
        context.examining = {
          session: "x-g2-bg",
          done: (async () => {
            await examGate.promise;
            examFinished = true;
            append(log, "task.state", { version: "after-g1-0", state: "released" });
            context.examining = null;
          })(),
        };
      }
      const packages = campaign.packages();
      const tasks = taskSets(read(log)).released.flatMap((version) => {
        const pkg = packages.get(version);
        return pkg === undefined ? [] : [{ version, task: publicView(pkg) }];
      });
      if (mode === "after-g1-exam") {
        const previous = packages.get(tasks[0]?.version ?? "");
        if (previous === undefined) throw new Error("expected a released task");
        await seats
          .seated(campaign, { builder: undefined, reference: base.dir })
          .solve(previous, base, undefined);
      }
      const firstId = tasks[0]?.task.taskId ?? "";
      const gate = Promise.withResolvers<void>();
      let practiceDone = false;
      const dir = mkdtempSync(join(root, `bg-cmp-${mode}-`));
      const steps: readonly Step[] =
        mode === "guards"
          ? [["compare", {}], FINISH_IDLE]
          : mode === "starter-ready"
            ? [FINISH_IDLE]
            : mode === "below-target" || mode === "starter-exam"
              ? [
                  {
                    wait: async () => {
                      setTimeout(() => examGate.resolve(), 30);
                      return ["compare", {}];
                    },
                  },
                  FINISH_IDLE,
                ]
              : mode === "after-g1-exam"
                ? [
                    {
                      wait: async () => {
                        writeFileSync(
                          join(dir, "home", "harness", "agent", "BUILT_AGENTS.md"),
                          "Guide after g-1.\n",
                        );
                        setTimeout(() => examGate.resolve(), 60);
                        return ["compare", {}];
                      },
                    },
                    FINISH_IDLE,
                  ]
                : [
                    {
                      wait: async () => {
                        if (mode === "edited-in-flight") {
                          writeFileSync(
                            join(dir, "home", "harness", "agent", "BUILT_AGENTS.md"),
                            "Practise A.\n",
                          );
                        }
                        return ["practice", { tasks: [firstId] }];
                      },
                    },
                    {
                      wait: async () => {
                        if (mode === "edited-in-flight") {
                          writeFileSync(
                            join(dir, "home", "harness", "agent", "BUILT_AGENTS.md"),
                            "Edited while practice was running.\n",
                          );
                        }
                        setTimeout(() => gate.resolve(), 40);
                        return ["compare", {}];
                      },
                    },
                    {
                      wait: async () => {
                        if (mode === "edited-in-flight") {
                          writeFileSync(join(dir, "home", "harness", "agent", "tools-spec.json"), "{");
                        }
                        return ["finish", { note: "Keep the last practice." }];
                      },
                    },
                    FINISH_IDLE,
                  ];
      const run = () =>
        runBuilderSession(
          {
            id: `b-${mode}`,
            parent: base.dir,
            reference: base.dir,
            states: campaign.states,
            memory: campaign.memory,
            tasks: mode === "ok" || mode === "edited-in-flight" || mode === "fault" ? tasks : [],
            contract: campaign.contract,
            resources: campaign.resources,
            ...scripted(steps),
            effort: "medium",
            limits: { ...campaign.limits, practiceSolves: 2 },
            solve: campaign.limits,
            solver: { model: "faux/faux-solver", effort: "medium" },
            log,
            repoRoot: REPO,
            practiceWaitSeconds: 0.02,
            practise: async (task, harnessDir, digest, kill) => {
              if (mode === "edited-in-flight") {
                const cond = recordCondition(log, {
                  side: "test",
                  harness: digest,
                  task: task.version,
                  contract: "c",
                  model: "faux/faux-solver",
                  effort: "medium",
                  prices: { "faux/faux-solver": { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
                  runtime: { bun: "1" },
                  compaction: "off",
                  solverTools: "none",
                  verifierTools: "none",
                  sandbox: "none",
                  limits: campaign.limits,
                  host: "test",
                });
                append(log, "solve.started", { solve: "s-in-flight", condition: cond, task: task.version });
                await gate.promise;
                const held = taskSets(read(log)).held[0];
                if (held === undefined) throw new Error("expected a held task");
                append(log, "task.state", { version: held, state: "released" });
                append(log, "referee.practice", { to: "builder", message: "Check units." });
                append(log, "solve.finished", {
                  solve: "s-in-flight",
                  harness: digest,
                  ending: { outcome: "pass" },
                });
                practiceDone = true;
                return { solve: "s-in-flight", ending: { outcome: "pass" } };
              }
              await gate.promise;
              if (mode === "fault") throw new Error("host sandbox broke");
              const pkg = packages.get(task.version);
              if (pkg === undefined) throw new Error("missing task");
              const res = await seats
                .seated(campaign, { builder: undefined, reference: base.dir })
                .solve(pkg, { dir: harnessDir, digest }, kill);
              practiceDone = true;
              return res;
            },
            campaign: campaignTools(context),
          },
          { home: join(dir, "home"), host: join(dir, "host"), staged: join(dir, "staged") },
          () => [],
        );
      if (mode === "fault") {
        await expect(run()).rejects.toThrow("host sandbox broke");
        expect(said(name, "compare")[0]).toContain(PRACTICE_FAULT);
        expect(of(name, COMPARED)).toHaveLength(0);
      } else if (mode === "guards") {
        await run();
        expect(said(name, "compare")[0]).toContain("Other tasks are requested before another comparison");
        expect(context.opening.budget?.dollars).toBe(25);
      } else if (mode === "below-target") {
        await run();
        expect(examFinished).toBe(true);
      } else if (mode === "after-g1-exam") {
        await run();
        expect(examFinished).toBe(true);
        expect(said(name, "compare")[0]).toContain(
          "Examiner finished a batch and released 1 new practice task",
        );
        expect(of(name, COMPARED)).toHaveLength(1);
      } else if (mode === "starter-exam") {
        await run();
        expect(examFinished).toBe(true);
        expect(said(name, "compare")[0]).toContain("Other tasks are requested before another comparison");
        expect(said(name, "compare")[0]).toContain("3 practice tasks");
        expect(said(name, "compare")[0]).not.toContain("Examiner finished a batch");
      } else if (mode === "starter-ready") {
        await run();
        expect(of(name, FINISHED)).toHaveLength(1);
      } else {
        await run();
        expect(practiceDone).toBe(true);
        const ev = logOf(name);
        expect(ev.findLastIndex(({ kind }) => kind === "solve.finished")).toBeGreaterThan(-1);
        expect(said(name, "practice")[0]).toStartWith("Practice is still running after 0.02 s.");
        const notice = said(name, "compare")[0];
        expect(notice).toContain("In-flight practice solves finished while compare waited.");
        if (mode === "edited-in-flight") {
          expect(notice).toContain("Practice advice arrived");
          expect(notice).toContain("1 new practice task");
          expect(notice).toContain("0 practice solves on these exact bytes");
          expect(notice?.match(/call compare again/gu)).toHaveLength(1);
          const practised = of(name, "solve.finished")[0]?.harness;
          expect(practised).toBeString();
          expect(of(name, FINISHED)[0]?.harness).toBe(practised);
          expect(of(name, "build.checkpoint")).toHaveLength(0);
        } else {
          expect(said(name, "compare")[0]).not.toContain("0 practice solves on these exact bytes");
        }
        expect(of(name, COMPARED)).toHaveLength(0);
      }
    };
    await runCompareCase("ok");
    await runCompareCase("edited-in-flight");
    await runCompareCase("fault");
    await runCompareCase("guards");
    await runCompareCase("below-target");
    await runCompareCase("after-g1-exam");
    await runCompareCase("starter-exam");
    await runCompareCase("starter-ready");
  });

  it("pauses cleanly on --ablation after 4 comparisons with no ending or wall leak, and resumes the same Builder and its workspace", async () => {
    const name = `${STEM}-ablation`;
    const baseFlags = [
      ...(await prepared(name, MANY)),
      "--practice",
      "2",
      "--target",
      "5",
      "--level",
      "0.125",
      "--patience",
      "6",
      "--ablation",
    ];
    const change = (n: number): readonly [string, JsonObject] => [
      "bash",
      { command: `printf '\\nAblation edit ${String(n)}.\\n' >> "$HOME/harness/agent/BUILT_AGENTS.md"` },
    ];
    let exams = 0;
    const examWriter: NonNullable<Seats["examine"]> = (request) => {
      exams += 1;
      return examine({ ...request, ...scripted([proposing(6, exams * 10), FINISH_IDLE]) });
    };
    const tiedSeats = scriptedSeats(
      { held: { old: "none", fresh: "none" }, starter: "none" },
      GRADED_MANY,
      [],
    );
    const first = await harnessBuilder(baseFlags, {
      seated: builderScript(tiedSeats, [
        change(1),
        ...COMPARE_UNTRIED,
        change(2),
        ...COMPARE_UNTRIED,
        change(3),
        ...COMPARE_UNTRIED,
        change(4),
        ...COMPARE_UNTRIED,
        change(5),
        ...COMPARE_UNTRIED,
        ...IDLE,
      ]),
      examine: examWriter,
    });
    expect(first.move).not.toBe("end");
    expect(of(name, REPORTED)).toHaveLength(4);
    expect(of(name, CALLED).filter(({ tool }) => tool === "compare")).toHaveLength(4);
    expect(of(name, EXAMINED).every(({ ended }) => ended !== "killed")).toBe(true);
    expect(of(name, "campaign.ended")).toEqual([]);
    expect(of(name, FINISHED)).toEqual([]);
    expect(of(name, "campaign.word")).toMatchObject([
      { word: "pause", after: "ablation", why: "--ablation (4 comparisons, 0 promotions)" },
    ]);
    const told = of(name, CALLED)
      .flatMap(({ text }) => (isString(text) ? [text] : []))
      .join("\n");
    expect(told).not.toMatch(/\bablation\b|\bpause\b/u);

    expect(isAblationPaused(logOf(name))).toBe(true);
    let history = "";
    const resumed = await harnessBuilder([...baseFlags, "--moves", "4"], {
      seated: builderScript(tiedSeats, [
        {
          wait: async (context) => {
            history = JSON.stringify(context.messages);
            return ["bash", { command: "cat harness/agent/BUILT_AGENTS.md" }];
          },
        },
        ...IDLE,
      ]),
      examine: examWriter,
    });
    expect(resumed).toMatchObject({ move: "end", ending: "finished" });
    expect(isAblationPaused(logOf(name))).toBe(false);
    expect(history).toContain("Ablation edit 1");
    expect(history).toContain("Ablation edit 4");
    expect(history).not.toContain("Ablation edit 5");
    expect(said(name, "bash").at(-1)).toContain("Ablation edit 4");
    expect(of(name, "build.started")).toHaveLength(1);
    const turns = of(name, "build.turn");
    expect(turns.map(({ turn }) => turn)).toEqual(turns.map((_, i) => i + 1));
    const times = turns.map(({ activeSeconds }) => Number(activeSeconds));
    expect(times[0]).toBeGreaterThan(0);
    expect(times).toEqual(times.toSorted((a, b) => a - b));
    expect(of(name, FINISHED)).toMatchObject([{ ended: "finished", turns: turns.length }]);
    expect(of(name, REPORTED)).toHaveLength(4);
    expect(of(name, "campaign.word")).toHaveLength(1);

    const promoName = `${STEM}-ablation-promos`;
    const promoFlags = [
      ...(await prepared(promoName, MANY)),
      "--practice",
      "2",
      "--target",
      "5",
      "--level",
      "0.125",
      "--patience",
      "6",
      "--ablation",
    ];
    let promoExams = 0;
    const promoWriter: NonNullable<Seats["examine"]> = (request) => {
      promoExams += 1;
      return examine({ ...request, ...scripted([proposing(6, 500 + promoExams * 10), FINISH_IDLE]) });
    };
    const promoEnded = await harnessBuilder(promoFlags, {
      seated: builderScript(confirming(GRADED_MANY), [
        change(1),
        ...COMPARE_UNTRIED,
        ...COMPARE_UNTRIED,
        change(2),
        ...COMPARE_UNTRIED,
        ...COMPARE_UNTRIED,
        change(3),
        ...COMPARE_UNTRIED,
        ...IDLE,
      ]),
      examine: promoWriter,
    });
    expect(promoEnded.move).not.toBe("end");
    expect(of(promoName, "harness.promoted")).toHaveLength(2);
    expect(of(promoName, REPORTED)).toHaveLength(4);
    expect(of(promoName, "campaign.ended")).toEqual([]);
    expect(of(promoName, FINISHED)).toEqual([]);
    expect(of(promoName, "campaign.word")).toMatchObject([
      { word: "pause", after: "ablation", why: "--ablation (2 promotions in 4 comparisons)" },
    ]);
  });
});
