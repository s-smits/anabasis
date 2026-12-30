import {
  calibrationsOf,
  passed,
  practiceRan,
  proposalsOf,
  ranUnder,
  recordCondition,
} from "../src/kernel/solves.ts";
import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { getCurrentTools } from "@earendil-works/pi-ai";
import { nextAction } from "../src/campaign/scheduler.ts";
import { crashedRun, short } from "../src/campaign/admission.ts";
import { isAblationPaused, pendingSignals } from "../src/campaign/opening.ts";
import { examine } from "../src/examiner/session.ts";
import { append, LOG_FILE, type LogEvent, read } from "../src/kernel/log.ts";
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
import { asRecord, asString, asStrings, isString, type JsonObject, textOf } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { runtimeProcess } from "../src/meta/process.ts";
import { dirname, join, resolve } from "../src/meta/path.ts";
import { session as runBuilderSession } from "../src/builder/session.ts";
import { PRACTICE_FAULT, referenceWork } from "../src/builder/tools.ts";
import { publicView } from "../src/solver/prompt.ts";
import {
  type CampaignContext,
  campaignTools,
  releasePendingPractice,
} from "../tools/campaign/campaign-actions.ts";
import {
  campaignLog,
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
import { answered, control, pythonCheck, withFirstTurnCompaction } from "./helpers/examiner-seat.ts";
import {
  FINISH_IDLE,
  fixtureDraft,
  fixtureTasks,
  gradedOf,
  layOutDraft,
  layOutPack,
  OPENED_FROM,
  proposing,
  scriptedModel,
  type Step,
  supplying,
} from "./helpers/fixture-pack.ts";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { containing, present } from "./helpers/matchers.ts";
import { waitFor } from "./helpers/processes.ts";

const REPO = resolve(import.meta.dir, "..");
const STEM = `test-bl-${String(runtimeProcess.pid)}`;
const OPENED = "campaign.opened";
const PROJECT = "fixture-products";
const MOVED = "campaign.move";
const CALLED = "build.call";
const FINISHED = "build.finished";
const FROZEN = "build.checkpoint";
const REPORTED = "comparison.reported";
const COMPARED = "comparison.started";
const EXAMINED = "exam.finished";
const EXAM_STARTED = "exam.started";
const TASKS = fixtureTasks(7);
const GRADED = [
  ...gradedOf(TASKS),
  ...TASKS.map(({ taskId }) => ({ taskId, ...answered("wrong"), refusedBy: "check-product" })),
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
const COMPARE: readonly [string, JsonObject] = ["compare", {}];
const IDLE: readonly Step[] = [FINISH_IDLE, FINISH_IDLE];
const FLAGS = ["--practice", "2", "--target", "5", "--level", "0.125", "--patience", "3"];
const root = realpathSync(mkdtempSync(join(tmpdir(), "ana-hb-")));
const names: string[] = [];
let preparedTemplate: Promise<string> | null = null;

setDefaultTimeout(600_000);

const folderOf = (name: string): string => join(REPO, ".ana", "d2", name);
const logFile = (name: string): string => join(folderOf(name), LOG_FILE);
const logOf = (name: string): LogEvent[] => read(logFile(name));

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  for (const name of names) rmSync(folderOf(name), { recursive: true, force: true });
});

const flagsFor = (name: string): string[] => [
  "--name",
  name,
  "--project",
  PROJECT,
  ...OPENED_FROM,
  "--admit",
  "check-product",
];

function seeded(name: string): string[] {
  names.push(name);
  if (!existsSync(logFile(name))) layOutPack(folderOf(name), TASKS);
  writeFileSync(join(folderOf(name), "seed.json"), `${JSON.stringify({ from: null, events: 0 })}\n`);
  return flagsFor(name);
}

async function prepared(name: string): Promise<string[]> {
  preparedTemplate ??= (async () => {
    const template = `${STEM}-tpl`;
    await harnessBuilder([...seeded(template), ...FLAGS, "--moves", "2"], { seated: winning() });
    return folderOf(template);
  })();
  names.push(name);
  cpSync(await preparedTemplate, folderOf(name), { recursive: true });
  return [...flagsFor(name), ...FLAGS];
}

function freshSeed(stem: string, extra: readonly string[]) {
  const name = `${STEM}-${stem}`;
  return { name, log: logFile(name), flags: [...seeded(name), ...extra] };
}

function addHeld(log: string, count: number): void {
  for (let i = 0; i < count; i += 1) {
    const version = `held-${String(i)}`;
    append(log, "task.proposed", { version, taskId: version, task: { taskId: version } });
    append(log, "task.gate", { version, gate: 1, outcome: "passed" });
  }
}

const askTasks = (name: string) => append(logFile(name), "campaign.word", { word: "tasks", why: "more" });

const logUntil = (name: string, kind: string): LogEvent[] => {
  const events = logOf(name);
  const end = events.findIndex((event) => event.kind === kind);
  return events.slice(0, end === -1 ? undefined : end);
};
const dataOf = (events: readonly LogEvent[], kind: string): JsonObject[] =>
  events.flatMap((event) => (event.kind === kind ? [event.data] : []));

const steps = (name: string, kinds: readonly string[]): string[] =>
  logOf(name).flatMap(({ kind, data }) => {
    const step = kind === CALLED && isString(data.tool) ? `${kind}:${data.tool}` : kind;
    return kinds.includes(step) ? [step] : [];
  });

function winning(graded = GRADED, strayed: string[] = []) {
  return scriptedSeats({ held: { old: "none", fresh: "pass" }, starter: "none" }, graded, strayed);
}

const tying = () => scriptedSeats({ held: { old: "none", fresh: "none" }, starter: "none" }, GRADED, []);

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

const builderSessions = (base: Seated, sessions: readonly (readonly Step[])[]): Seated => {
  let next = 0;
  return (campaign, given) => ({ ...base(campaign, given), builder: scripted(sessions[next++] ?? []) });
};

const said = (name: string, tool: string): string[] =>
  of(name, CALLED).flatMap((call) => (call.tool === tool && isString(call.text) ? [call.text] : []));

const untilStopped: NonNullable<Seats["examine"]> = async (request, wall) => {
  await waitFor(() => request.kill?.aborted === true);
  return examine(request, wall);
};
const unwritten: NonNullable<Seats["examine"]> = (request) =>
  examine({ ...request, ...scripted([FINISH_IDLE, FINISH_IDLE]) });

describe.concurrent("the host's practice release", () => {
  const owing = async (name: string): Promise<CampaignContext> => {
    const values = flagsOf(await prepared(name));
    const seats: Seats = { seated: winning() };
    const log = logFile(name);
    addHeld(log, 2);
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
      over: new AbortController(),
    };
  };
  const released = ({ log }: CampaignContext) => taskSets(read(log)).released.length;

  it("aborts practice release if a comparison draws concurrently, and deduplicates parallel callers", async () => {
    const [before, after] = [TASKS.length, TASKS.length + 2];
    const raced = await owing(`${STEM}-release-raced`);
    const releasing = releasePendingPractice(raced, "the race under test");
    append(raced.log, FROZEN, { session: "b-1", harness: "h1", incumbent: "start" });
    append(raced.log, COMPARED, { session: "g-1", old: "start", fresh: "h1" });
    expect(await releasing).toBe(false);
    expect(released(raced)).toBe(before);
    expect(raced.used).toBe(0);

    const name = `${STEM}-release-twice`;
    const twice = await owing(name);
    const asked = await Promise.all([
      releasePendingPractice(twice, "the first cause"),
      releasePendingPractice(twice, "the second cause"),
    ]);
    expect(asked).toEqual([true, false]);
    expect(released(twice)).toBe(after);
    expect(twice.used).toBe(1);
    expect(of(name, MOVED, true).filter(({ code }) => code === "practice")).toHaveLength(1);

    const moveOf = (ctx: CampaignContext) => {
      const turn = turnOf(ctx);
      return nextAction(turn.events, turn.plan).move;
    };
    const toPromote = await owing(`${STEM}-release-promote`);
    const pair = { session: "g-p", old: "s", fresh: "h1", starter: "s" };
    append(toPromote.log, COMPARED, pair);
    append(toPromote.log, REPORTED, {
      ...pair,
      reading: "step",
      versions: [],
      scored: { wins: 5, losses: 0, ties: 0 },
    });
    expect(moveOf(toPromote)).toBe("promote");
    expect(await releasePendingPractice(toPromote, "before promote")).toBe(false);
    expect([released(toPromote), toPromote.used]).toEqual([before, 0]);

    const toEnd = await owing(`${STEM}-release-end`);
    append(toEnd.log, "campaign.word", { word: "stop", why: "done" });
    expect(moveOf(toEnd)).toBe("end");
    expect(await releasePendingPractice(toEnd, "before end")).toBe(false);
    expect([released(toEnd), toEnd.used]).toEqual([before, 0]);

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
    expect([released(failedCtx), released(cappedCtx), released(abortedCtx)]).toEqual([
      before,
      before,
      before,
    ]);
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
  it("keeps handover filtered, wakes one Examiner until a frozen pair has its tasks, reopens after a crash, and reads no load before a solve", async () => {
    const name = `${STEM}-conversing`;
    const sessions: { id: string; tasks: string[]; minutes: number | undefined }[] = [];
    const looks = { before: 0, during: 0 };
    const seats: Seats = {
      seated: builderScript(winning(), [CHANGE_GUIDE, COMPARE, ...IDLE]),
      examine: (request, wall) => {
        sessions.push({
          id: request.id,
          tasks: request.tasks.map(({ taskId }) => taskId),
          minutes: request.budget?.minutes,
        });
        if (sessions.length > 2) return untilStopped(request, wall);
        const calls =
          sessions.length === 1
            ? [proposing(1), FINISH_IDLE, proposing(1, 1), FINISH_IDLE]
            : [proposing(3, 2), FINISH_IDLE];
        return examine({ ...request, ...scripted(calls), rest: request.rest }, wall);
      },
      host: {
        load: () => {
          looks[of(name, COMPARED).length === 0 ? "before" : "during"] += 1;
          return 0;
        },
        cores: 4,
        waitMs: 1,
        sleep: Bun.sleep,
      },
    };
    const ending = await harnessBuilder([...seeded(name), ...FLAGS, "--solve-minutes", "7"], seats);
    expect(ending).toMatchObject({ move: "end", ending: "finished", code: "finished" });
    const practised = of(name, "solve.started").filter(({ comparison }) => comparison === undefined);
    expect(practised).not.toHaveLength(0);
    expect(looks.before).toBe(practised.length);
    expect(looks.during).toBeGreaterThan(0);
    expect(sessions.slice(0, 2).map(({ id, minutes }) => [id, minutes])).toEqual([
      ["x-1", 7],
      ["x-4", 7],
    ]);
    const drawn = logUntil(name, COMPARED);
    expect(
      dataOf(drawn, EXAM_STARTED).map(({ session, conversation }) => [session, conversation ?? null]),
    ).toEqual([
      ["x-1", null],
      ["x-2", "x-1"],
      ["x-3", "x-1"],
      ["x-4", null],
    ]);
    expect(dataOf(drawn, EXAMINED).map(({ session, ended }) => [session, ended])).toEqual([
      ["x-1", "finished"],
      ["x-2", "finished"],
      ["x-3", "crashed"],
      ["x-4", "supplied"],
    ]);
    expect(sessions[1]?.tasks).toContain("x-1-001");
    expect(sessions[1]?.tasks).toContain("x-2-001");
    expect(said(name, "compare")).toHaveLength(1);
    expect(said(name, "compare")[0]).not.toContain("check-product");
    expect(of(name, FINISHED).map(({ session }) => session)).toEqual(["b-1"]);
  });

  it("compares only on tasks that leave a harness room to win, tries each session before the next, and ends without a comparison where the plain agent does them all", async () => {
    const scored = async (stem: string, old: "none" | "pass", writes = supplying(6)) => {
      const name = `${STEM}-${stem}`;
      names.push(name);
      const plain = fixtureDraft(TASKS);
      layOutDraft(folderOf(name), {
        ...plain,
        objective: { quantity: "accuracy", direction: "higher", scale: "unit" },
        evaluator: pythonCheck(
          "given.isdigit()",
          `def objective(request, runtime):
    return 1 if _given(request) == str(request["publicTask"]["publicInput"]["base"] * 6) else 0.5
`,
        ),
        baseline: [{ task: 0, ...control("13") }],
        reject: [{ task: 0, ...control("wrong"), check: "check-product" }],
      });
      writeFileSync(join(folderOf(name), "seed.json"), `${JSON.stringify({ from: null, events: 0 })}\n`);
      await harnessBuilder([...flagsFor(name), "--admit", "objective", ...FLAGS], {
        seated: builderScript(scriptedSeats({ held: { old, fresh: "pass" }, starter: "none" }, GRADED, []), [
          CHANGE_GUIDE,
          COMPARE,
          ...IDLE,
        ]),
        examine: writes,
      });
      const drawn = logUntil(name, REPORTED);
      const [gates, tried] = [dataOf(drawn, "task.gate"), calibrationsOf(drawn)];
      return { name, tried, returned: gates.filter(({ gate }) => gate === 3) };
    };
    const besideName = `${STEM}-room-beside`;
    const wentBack = () => of(besideName, "task.gate").filter(({ gate }) => gate === 3).length;
    const [open, full, parts] = await Promise.all([
      scored("room", "none"),
      scored("no-room", "pass"),
      scored("room-in-parts", "none", supplying(3)),
      scored("room-beside", "pass", (request, wall) => {
        const waiting: Step = {
          wait: async () => {
            await waitFor(() => wentBack() > 0);
            return proposing(1, 3);
          },
        };
        const calls = request.id === "x-1" ? [proposing(3), waiting, FINISH_IDLE] : [FINISH_IDLE];
        return examine({ ...request, ...scripted(calls) }, wall);
      }),
    ]);
    const first = logOf(besideName).findIndex(({ kind }) => kind === EXAMINED);
    const during = calibrationsOf(logOf(besideName).slice(0, first));
    expect(during.length).toBeGreaterThanOrEqual(3);
    expect(
      of(besideName, "exam.call")
        .map(({ text }) => textOf(text))
        .join("\n"),
    ).toContain("went back. No room");
    expect([open.tried.length, open.returned.length]).toEqual([6, 0]);
    expect(of(open.name, REPORTED)).toMatchObject([{ reading: "step" }]);
    expect(of(full.name, "campaign.ended")).toMatchObject([{ ending: "no-room" }]);
    expect(of(full.name, COMPARED)).toEqual([]);
    expect(of(full.name, EXAMINED)).toHaveLength(3);
    const order = logOf(parts.name).flatMap(({ kind, data }) =>
      kind === "exam.started"
        ? [data.session]
        : kind === "referee.batch" || data.comparison === "x-1"
          ? ["tried"]
          : [],
    );
    expect(order.indexOf("tried")).toBeGreaterThan(order.indexOf("x-1"));
    expect(order.indexOf("tried")).toBeLessThan(order.indexOf("x-2"));
    expect(of(parts.name, REPORTED)).toMatchObject([{ reading: "step" }]);
    expect(full.returned).toHaveLength(full.tried.length - 1);
  });

  it("refuses unchanged and already-read compares, and has tasks written for each frozen pair while a move is left to compare them", async () => {
    const name = `${STEM}-compare-guards`;
    const tied = tying();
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
        COMPARE,
        CHANGE_GUIDE,
        COMPARE,
        COMPARE,
        CHANGE_AGAIN,
        COMPARE,
        ...IDLE,
      ]),
      examine: supplying(6),
    });
    await harnessBuilder(await prepared(name), seats(withErrors));
    for (const [moves, made] of [
      [1, [FROZEN, FINISHED, EXAM_STARTED]],
      [2, [EXAM_STARTED, FROZEN, COMPARED]],
    ] as const) {
      const capped = `${name}-capped-${String(moves)}`;
      await harnessBuilder([...(await prepared(capped)), "--moves", String(moves)], seats());
      expect(steps(capped, [FROZEN, EXAM_STARTED, COMPARED, FINISHED])).toEqual([...made]);
    }
    const [untouched, firstRun, sameAgain, secondRun] = said(name, "compare");
    expect(untouched).toContain("harness/ is the reference harness: there is nothing to compare");
    expect(firstRun).toContain("reference 0/0, candidate 20/20 (100%)");
    expect(firstRun).not.toContain("private-missing-file");
    expect(sameAgain).toContain("which a comparison has read against the reference, and nothing in it has");
    expect(sameAgain).toContain("5 tied (inconclusive)");
    expect(secondRun).toContain("Compared harness");
    expect(secondRun).not.toContain("Solver tool-call errors");
    const round = [FROZEN, COMPARED, REPORTED];
    expect(steps(name, round)).toEqual([...round, ...round]);
    expect(dataOf(logUntil(name, FROZEN), EXAM_STARTED)).toHaveLength(1);
  });

  it("compares a changed harness immediately on the first call without an untried bounce", async () => {
    const name = `${STEM}-compare-first-call`;
    await harnessBuilder([...(await prepared(name)), "--moves", "4"], {
      seated: builderScript(tying(), [
        ["write", { path: "harness/agent/BUILT_AGENTS.md", content: "Guide A.\n" }],
        COMPARE,
        FINISH_IDLE,
      ]),
      examine: supplying(6),
    });
    expect(said(name, "compare")).toHaveLength(1);
    expect(of(name, COMPARED)).toHaveLength(1);
    const finishes = of(name, CALLED, true).filter(({ tool }) => tool === "finish");
    expect(finishes).toHaveLength(1);
    expect(finishes[0]?.text).toContain("Finished.");
  });

  it("reviews once before each freeze and once after each report, at a pause only when the run goes on, and writes to the Builder alone", async () => {
    const { name, log, flags } = freshSeed("practice-audit", [
      "--target",
      "12",
      "--practice",
      "1",
      "--ablation",
    ]);
    const openings: string[] = [];
    const examiner: string[] = [];
    let warned = 0;
    const states = join(log, "..", "states");
    const probe = [
      "test -s shared/contract.json && ls shared/practice/*.json >/dev/null && echo shared",
      "ls harnesses/candidate/agent harnesses/reference/agent >/dev/null 2>&1 && echo built",
      `cat "${join(log, "..", "exams")}"/*/checks/* >/dev/null 2>&1 && echo exam`,
      "ls checks/evaluator* >/dev/null 2>&1 && echo scorer",
      "(echo changed >checks/new) 2>/dev/null && echo leak-checks",
      "harnesses/candidate/.toolchain/bin/probe 2>/dev/null",
      `echo "kept $(ls "${states}" 2>/dev/null | wc -l | tr -d ' ')"`,
      `cat "${log}" >/dev/null 2>&1 && echo leak-log`,
      "(echo changed >shared/contract.json) 2>/dev/null && echo leak-shared",
      "(echo changed >harnesses/candidate/agent/new) 2>/dev/null && echo leak-harness",
      "true",
    ].join("\n");
    const reviewer = scripted(
      Array.from({ length: 18 }, () => ({
        wait: async (ctx: TranscriptContext): Promise<readonly [string, JsonObject] | null> => {
          const asked = ctx.messages.findLastIndex(({ role }) => role === "user");
          const answers = ctx.messages.slice(asked).filter(({ role }) => role === "toolResult").length;
          if (answers > 1) {
            const last = capturedJsonStringify(ctx.messages.slice(asked));
            if (last.includes("Comparison g-1 is over")) throw new Error("the reviewer is gone");
            return null;
          }
          if (answers === 1) {
            warned += 1;
            return ["send_message", { to: "builder", message: `Warning ${String(warned)}.` }];
          }
          openings.push(capturedJsonStringify(ctx));
          return ["bash", { command: probe }];
        },
      })),
    );
    const program =
      'cd "$HOME/harness" && mkdir -p .toolchain/bin && printf "#!/bin/sh\\necho kept-program\\n" >.toolchain/bin/probe && chmod +x .toolchain/bin/probe';
    const base = builderScript(winning(), [
      ["bash", { command: program }],
      CHANGE_GUIDE,
      COMPARE,
      COMPARE,
      CHANGE_AGAIN,
      COMPARE,
      COMPARE,
      ...IDLE,
    ]);
    const seats: Seats = {
      seated: (c, g) => ({ ...base(c, g), practiceReviewer: { ...reviewer, effort: "medium" } }),
      examine: (request, wall) =>
        examine(
          {
            ...request,
            ...scripted(
              [20, 40].flatMap((from) => [
                {
                  wait: async (ctx: TranscriptContext) => {
                    examiner.push(capturedJsonStringify(ctx.messages));
                    return proposing(12, from, {}, {});
                  },
                },
                FINISH_IDLE,
              ]),
            ),
            rest: request.rest,
          },
          wall,
        ),
    };
    await harnessBuilder(flags, seats);
    const events = logOf(name);
    const at = (kind: string, holds: (data: JsonObject) => boolean = () => true) =>
      events.flatMap((each, index) => (each.kind === kind && holds(each.data) ? [index] : []));
    const audits = of(name, "referee.practice");
    const [reviews, sent] = [
      audits.filter(({ reader }) => reader !== undefined),
      audits.filter(({ message }) => message !== undefined),
    ];
    expect(reviews.map(({ reader }) => reader)).toEqual([
      "practice-opening-before-work",
      "practice-g-1-after-work",
      "practice-g-1-before-work",
    ]);
    for (const { reader, crash } of reviews)
      expect(crash).toBe(reader === "practice-g-1-after-work" ? "the reviewer is gone" : null);
    const probes = of(name, "referee.call").filter(({ tool }) => tool === "bash");
    expect(probes).toHaveLength(3);
    for (const { text } of probes) {
      for (const shown of ["shared", "built", "kept-program"]) expect(text).toContain(shown);
      expect(text).not.toMatch(/scorer|exam|leak/u);
      expect(Number(/kept (\d+)/u.exec(textOf(text))?.[1])).toBeLessThanOrEqual(4);
    }
    const order = [
      ...at("build.checkpoint", (data) => isString(data.incumbent)).map(
        (index) => [index, "freeze"] as const,
      ),
      ...at(REPORTED).map((index) => [index, "report"] as const),
      ...at("task.state", (data) => data.state === "released").map((index) => [index, "release"] as const),
      ...at("referee.practice", (data) => data.reader !== undefined).map(
        (index) => [index, "review"] as const,
      ),
      ...at("campaign.word", (data) => data.word === "pause").map((index) => [index, "pause"] as const),
    ].toSorted(([a], [b]) => a - b);
    const round: readonly string[] = ["review", "freeze", "report", "release"];
    expect(order.map(([, what]): string => what)).toEqual(["release", ...round, "review", ...round, "pause"]);
    const told = said(name, "compare").join("\n");
    expect(sent.map(({ to }) => to)).toEqual(["builder", "builder", "builder"]);
    for (const { message } of sent) {
      expect(told).toContain(textOf(message));
      expect(examiner.join("\n")).not.toContain(textOf(message));
    }
    expect(openings.join("\n")).toContain("compared, result withheld");
    const continued = openings.filter((seen) => seen.includes("Continue the audit session."));
    expect([openings.length, continued.length]).toEqual([3, 1]);
    for (const shown of ["Warning ", "kept-program"]) expect(continued[0]).toContain(shown);
    expect(openings.join("\n")).not.toContain(" won, ");
    const idle = builderScript(winning(), IDLE);
    await harnessBuilder([...flags, "--moves", "2"], {
      seated: (c, g) => ({ ...idle(c, g), practiceReviewer: { ...reviewer, effort: "medium" } }),
      examine: unwritten,
    });
    expect(
      of(name, "referee.practice")
        .flatMap(({ reader }) => asString(reader) ?? [])
        .slice(3),
    ).toEqual(["practice-g-2-after-work"]);
  });
  it("lets Builder practise while Examiner writes with no way to write to each other, declines unmeasured finish once, and guards practice symlinks", async () => {
    const name = `${STEM}-beside`;
    const log = logFile(name);
    const flags = await prepared(name);
    askTasks(name);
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
            await waitFor(() => of(name, EXAMINED).length > 0);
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
      examine: (request, wall) => {
        if (request.id !== "x-1") return untilStopped(request, wall);
        return examine(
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
              proposing(1, 10),
              proposing(2),
              ["finish", { note: "Examiner private note" }],
            ]),
          },
          wall,
        );
      },
    };
    expect(await harnessBuilder(flags, seats)).toMatchObject({ move: "end", ending: "finished" });
    const order = [EXAM_STARTED, `${CALLED}:practice`, EXAMINED, FINISHED];
    expect([...new Set(steps(name, order))]).toEqual(order);
    expect(of(name, "exam.call").find(({ tool }) => tool === "bash")?.text).toContain("shared-ok");
    expect(replyRejected).toBe(true);
    for (const kept of [hint, "Examiner private note"]) expect(received).not.toContain(kept);
    const messages = of(name, "exam.call").filter(({ tool }) => tool === "send_message");
    expect(new Set(messages.map(({ isError }) => isError))).toEqual(new Set([true]));
    expect(said(name, "steer").join("\n")).not.toContain(hint);
    const finishes = of(name, CALLED).filter(({ tool }) => tool === "finish");
    expect(finishes.slice(0, 2).map(({ isError }) => isError)).toEqual([true, false]);
    expect(finishes[0]?.text).toContain("unmeasured");
    expect(finishes[0]?.text).not.toContain("x-1");
    const shells = of(name, CALLED).filter(({ tool }) => tool === "bash");
    expect(shells.at(-1)?.text).toContain("LINK-CANARY");
    expect(of(name, COMPARED)).toEqual([]);
  });

  it("writes the first draw while the Builder works, and shows the Builder none of it", async () => {
    const name = `${STEM}-on-hold`;
    const flags = await prepared(name);
    const waiting = Promise.withResolvers<void>();
    await harnessBuilder(flags, {
      seated: builderScript(winning(), [
        {
          wait: async () => {
            waiting.resolve();
            await waitFor(() => of(name, EXAMINED).length > 0);
            return ["bash", { command: 'ls "$HOME/shared/practice"; grep -rl "x-1-00" "$HOME" | wc -l' }];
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
                return proposing(6);
              },
            },
            ...IDLE,
          ]),
        }),
    });
    expect(of(name, MOVED).filter(({ move }) => move === "examine")).toMatchObject([
      { code: "beside", session: "x-1" },
    ]);
    const [shown = ""] = said(name, "bash");
    expect(shown).not.toContain("x-1-");
    expect(shown).toMatch(/^\s*0\s*$/mu);
    expect(said(name, "steer")).toEqual([]);
    const { held, released: practised } = taskSets(logOf(name));
    expect([held.length, practised.length]).toEqual([6, TASKS.length]);
    expect(poolOf(logOf(name)).frontier).toEqual(held);
  });

  it("freezes a pair while the Examiner writes, waits for its tasks, and retries a crashed session", async () => {
    const name = `${STEM}-opening-bounce`;
    const flags = await prepared(name);
    askTasks(name);
    const awaited = Promise.withResolvers<void>();
    const wakes: (readonly Step[])[] = [
      [
        {
          wait: async () => {
            await awaited.promise;
            return proposing(2);
          },
        },
        FINISH_IDLE,
      ],
      [],
      [proposing(6, 20), FINISH_IDLE],
    ];
    await harnessBuilder(flags, {
      onExamWait: awaited.resolve,
      seated: builderScript(winning(), [CHANGE_GUIDE, COMPARE, COMPARE, ...IDLE]),
      examine: (request, wall) => examine({ ...request, ...scripted(wakes.shift() ?? []) }, wall),
    });
    const [compared] = said(name, "compare");
    expect(existsSync(join(dirname(campaignLog(name)), "exam-shared"))).toBe(true);
    expect(compared).toContain("Compared harness");
    expect(compared).not.toContain("Examiner finished a batch");
    const drawn = logUntil(name, COMPARED);
    expect(taskSets(drawn).released).toHaveLength(TASKS.length);
    expect(dataOf(drawn, EXAMINED).map(({ session, ended }) => [session, ended])).toEqual([
      ["x-1", "finished"],
      ["x-2", "crashed"],
      ["x-3", "supplied"],
    ]);
    expect(steps(name, [FROZEN, EXAM_STARTED, COMPARED]).slice(0, 5)).toEqual([
      EXAM_STARTED,
      FROZEN,
      EXAM_STARTED,
      EXAM_STARTED,
      COMPARED,
    ]);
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
    expect(
      await harnessBuilder(await prepared(errName), {
        seated: builderScript(winning(), [CHANGE_GUIDE, COMPARE, ...IDLE]),
        examine: () => {
          throw new Error("private examiner failure with check-product and t-1");
        },
      }),
    ).toMatchObject({ ending: "environment", why: containing("private examiner failure") });
    expect(of(errName, COMPARED)).toEqual([]);
    const allCalls = capturedJsonStringify(of(errName, CALLED));
    expect(allCalls).not.toContain("private examiner failure");
    expect(allCalls).not.toContain("check-product");

    for (const opening of [false, true]) {
      const limitName = `${STEM}-limit${opening ? "-opened" : ""}`;
      const reset = Math.floor(Date.now() / 1000) + 60;
      const slept: number[] = [];
      const written = supplying(5);
      const limitEnding = await harnessBuilder(await prepared(limitName), {
        seated: builderScript(winning(), [CHANGE_GUIDE, COMPARE, COMPARE, ...IDLE]),
        examine: (request) => {
          if (slept.length > 0) return written(request);
          if (opening) request.turning?.();
          throw new Error(`Claude Code: usage limit (limit reached|${String(reset)})`);
        },
        host: {
          ...HOST,
          load: () => 0,
          sleep: async (ms: number) => {
            slept.push(ms);
          },
        },
      });
      expect(limitEnding).toMatchObject({ move: "end", ending: "finished" });
      expect(of(limitName, "build.started")).toHaveLength(1);
      expect(slept).toHaveLength(1);
      expect(of(limitName, "campaign.waited")).toMatchObject([{ for: "provider" }]);
      expect(steps(limitName, [FROZEN, REPORTED])).toEqual([FROZEN, REPORTED]);
      expect(said(limitName, "compare").join("\n")).not.toContain("usage limit");
    }

    const resumeName = `${STEM}-resume`;
    const base = winning();
    let cut = true;
    const resumeSeats: Seats = {
      examine: supplying(5),
      seated: (campaign, given) => {
        const by = base(campaign, given);
        return {
          ...by,
          builder: scripted(
            read(campaign.log).filter(({ kind }) => kind === "build.started").length < 2
              ? [CHANGE_GUIDE, COMPARE, ...IDLE]
              : IDLE,
          ),
          solve: async (...args) => {
            if (of(resumeName, COMPARED).length === 0) return by.solve(...args);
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
    const resumeArgs = [...(await prepared(resumeName)), "--budget", "20", "--reserve", "0.01"];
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
    await harnessBuilder([...settleArgs, "--moves", "2"], {
      seated: builderScript(
        scriptedSeats({ held: { old: "fail", fresh: "pass" }, starter: "none" }, GRADED, []),
        [CHANGE_GUIDE, COMPARE, FINISH_IDLE],
      ),
      examine: supplying(5),
    });
    expect(await settleCommand([...settleArgs.slice(0, 2), "--session", "g-1"])).toBe(0);
    const settleFolder = join(folderOf(settleName), "settle-g-1");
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

describe.concurrent("promotion, operator words, and Rule 3 wall", () => {
  it("releases the opening tasks, then every task of a comparison without a visible loss, and promotes B then C only on new incumbent draws", async () => {
    const { name, flags } = freshSeed("incumbent", [
      "--target",
      "12",
      "--practice",
      "1",
      "--promotions",
      "2",
    ]);
    const ending = await harnessBuilder(flags, {
      seated: builderScript(winning(), [CHANGE_GUIDE, COMPARE, COMPARE, CHANGE_AGAIN, COMPARE, ...IDLE]),
      examine: (request, wall) =>
        examine(
          {
            ...request,
            ...scripted([proposing(12, 20), FINISH_IDLE, proposing(12, 40), FINISH_IDLE]),
            rest: request.rest,
          },
          wall,
        ),
    });
    const [b, c] = of(name, COMPARED);
    expect(of(name, COMPARED).map((row) => [row.screen, row.level])).toEqual([
      [10, 0.15],
      [10, 0.15],
    ]);
    expect(ending).toMatchObject({ ending: "operator" });
    const releases = of(name, "task.state")
      .filter((row) => row.state === "released")
      .flatMap((row) => asStrings(row.versions));
    const opening = proposalsOf(logOf(name)).slice(0, TASKS.length);
    expect(releases.slice(0, TASKS.length)).toEqual(opening.map((task) => task.version));
    expect(releases.slice(TASKS.length).toSorted()).toEqual(asStrings(b?.tasks).toSorted());
    const released = said(name, "compare").map((text) =>
      text.includes("New practice tasks from this comparison"),
    );
    expect(released).toEqual([true, false, false]);
    const drafts = of(name, EXAM_STARTED).map(({ limits }) => asRecord(limits)?.proposals);
    expect(drafts).toEqual([36, 36]);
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
      wanted: { target: 12, level: 0.15, solves: 2, judged: false },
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
      const seen = new Set(taskSets(before).released);
      expect(asStrings(draw?.tasks).filter((version) => seen.has(version))).toEqual([]);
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
    for (const [row, session] of [
      [b, "x-1"],
      [c, "x-2"],
    ] as const) {
      const ids = of(name, "task.proposed")
        .filter((task) => task.session === session)
        .map((task) => task.version)
        .filter(isString);
      expect(ids).toHaveLength(12);
      expect(new Set(Array.isArray(row?.tasks) ? row.tasks : [])).toEqual(new Set(ids));
    }
  });

  it("releases spent practice once after a pause, keeps paused 9+11 checkpoints intact on resume, ends a genuine stall with its harness still frozen, and avoids duplicate post-report work on resume", async () => {
    const spent = freshSeed("spent-pause", ["--target", "12", "--practice", "2", "--promotions", "2"]);
    let pauseClock = Date.now();
    const fastHost = {
      ...HOST,
      now: () => pauseClock,
      sleep: async () => {
        pauseClock += 400_000;
      },
    };
    await harnessBuilder(spent.flags, {
      host: fastHost,
      seated: builderScript(winning(), [
        CHANGE_GUIDE,
        {
          wait: async () => {
            append(spent.log, "campaign.word", {
              word: "pause",
              after: "reported",
              base: of(spent.name, REPORTED).length,
              why: "pause-after-report",
            });
            return ["compare", {}];
          },
        },
        ...IDLE,
      ]),
      examine: (request, wall) =>
        examine({ ...request, ...scripted([proposing(12, 60), FINISH_IDLE]), rest: request.rest }, wall),
    });
    expect(of(spent.name, REPORTED)).toHaveLength(1);
    expect(of(spent.name, "harness.promoted")).toHaveLength(1);
    expect(taskSets(logOf(spent.name)).released).toHaveLength(TASKS.length);
    for (const moves of ["4", "2"]) {
      await harnessBuilder([...spent.flags, "--moves", moves], {
        host: fastHost,
        seated: (c, g) => ({
          ...builderScript(winning(), IDLE)(c, g),
          practiceReviewer: { ...scripted([["send_message", { message: "Caught up." }]]), effort: "medium" },
        }),
        examine: unwritten,
      });
      expect(of(spent.name, "referee.practice").flatMap(({ reader }) => asString(reader) ?? [])).toEqual([
        "practice-g-1-after-work",
      ]);
      expect(of(spent.name, "harness.promoted")).toHaveLength(1);
      expect(taskSets(logOf(spent.name)).released).toHaveLength(TASKS.length + 12);
    }

    const paused9 = freshSeed("pause-after-9", ["--target", "20", "--practice", "1"]);
    await harnessBuilder(paused9.flags, {
      host: fastHost,
      seated: builderScript(winning(), [CHANGE_GUIDE, COMPARE, COMPARE, ...IDLE]),
      examine: (request, wall) =>
        examine(
          {
            ...request,
            ...scripted([
              {
                wait: async () => {
                  await waitFor(() => of(paused9.name, FROZEN).length > 0);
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
      seated: builderScript(winning(), IDLE),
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

    const held = freshSeed("pre-solves", ["--target", "12", "--practice", "1"]);
    let heldSolves = 0;
    const counting: Seated = (campaign, given) => {
      const seat = winning()(campaign, given);
      return {
        ...seat,
        solve: async (...args) => {
          if (of(held.name, "build.turn").length > 0) heldSolves += 1;
          return seat.solve(...args);
        },
      };
    };
    const hold = (base: number) =>
      append(held.log, "campaign.word", {
        word: "pause",
        after: "pre-solves",
        base,
        why: "runs pause --after pre-solves",
      });
    const intended = () => of(held.name, MOVED).filter(({ move }) => move === "compare");
    await harnessBuilder(held.flags, {
      host: fastHost,
      seated: builderScript(counting, [
        CHANGE_GUIDE,
        {
          wait: async () => {
            hold(0);
            return ["compare", {}];
          },
        },
        ...IDLE,
      ]),
      examine: (request, wall) =>
        examine({ ...request, ...scripted([proposing(12, 60), FINISH_IDLE]), rest: request.rest }, wall),
    });
    const pair = present(pendingDecision(logOf(held.name)));
    expect(poolOf(logOf(held.name)).frontier).toHaveLength(12);
    expect(said(held.name, "compare").join("\n")).toContain("The host paused the campaign here");
    expect(intended()).toMatchObject([{ session: "g-1", fresh: pair.fresh }]);
    let armed = false;
    await harnessBuilder(held.flags, {
      host: {
        ...fastHost,
        now: () => {
          if (!armed) hold(1);
          armed = true;
          return pauseClock;
        },
      },
      seated: builderScript(counting, IDLE),
      examine: unwritten,
    });
    expect(intended()).toMatchObject([{ session: "g-1" }, { session: "g-2", fresh: pair.fresh }]);
    expect(of(held.name, COMPARED)).toEqual([]);
    expect(of(held.name, "campaign.ended")).toEqual([]);
    expect(heldSolves).toBe(0);
    await harnessBuilder([...held.flags, "--moves", "2"], {
      host: fastHost,
      seated: builderScript(counting, IDLE),
      examine: unwritten,
    });
    expect(of(held.name, COMPARED)).toMatchObject([{ session: "g-3", old: pair.old, fresh: pair.fresh }]);
    expect(of(held.name, REPORTED)).toHaveLength(1);
    expect(heldSolves).toBeGreaterThan(0);

    const stalled = freshSeed("genuine-stall", ["--target", "20", "--practice", "1"]);
    await harnessBuilder(stalled.flags, {
      host: fastHost,
      seated: builderScript(winning(), [CHANGE_GUIDE, COMPARE, COMPARE, CHANGE_AGAIN, ...IDLE]),
      examine: async (request, wall) => {
        await waitFor(() => of(stalled.name, FROZEN).length > 0);
        return examine(
          { ...request, ...scripted([proposing(9, 200), FINISH_IDLE]), rest: request.rest },
          wall,
        );
      },
    });
    const stalledEvents = logOf(stalled.name);
    expect(pendingDecision(stalledEvents)).not.toBeNull();
    expect(poolOf(stalledEvents).frontier).toHaveLength(9);
    expect(of(stalled.name, REPORTED)).toHaveLength(0);
    expect(of(stalled.name, "build.checkpoint").filter(({ incumbent }) => isString(incumbent))).toHaveLength(
      1,
    );
    expect(of(stalled.name, "campaign.ended").at(-1)).toMatchObject({ ending: "exam" });
  });

  it("climbs A->B->C in one conversation: refreshes kept/ and compares the next candidate with the promoted one", async () => {
    const name = `${STEM}-climb-full`;
    const strayed: string[] = [];
    let conversations = 0;
    let transcript = "";
    const candidate = winning(GRADED, strayed);
    const builder = scripted([
      CHANGE_GUIDE,
      COMPARE,
      ["bash", { command: 'ls "$HOME/kept"' }],
      CHANGE_AGAIN,
      {
        wait: async (context) => {
          transcript = capturedJsonStringify(context.messages);
          return COMPARE;
        },
      },
      ...IDLE,
    ]);
    const seats: Seats = {
      seated: (campaign, given) => ({
        ...candidate(campaign, given),
        builder: { ...builder, models: () => withFirstTurnCompaction(builder.models()) },
      }),
      examine: (request, wall) => {
        conversations += 1;
        const calls = [proposing(5), FINISH_IDLE, proposing(5, 5), FINISH_IDLE];
        return examine({ ...request, ...scripted(calls), rest: request.rest }, wall);
      },
    };
    const ending = await harnessBuilder([...(await prepared(name)), "--promotions", "2"], seats);
    expect(ending).toMatchObject({ move: "end", ending: "operator", code: "stop" });
    expect(conversations).toBe(1);
    expect(
      of(name, EXAM_STARTED).map(({ session, conversation }) => [session, conversation ?? null]),
    ).toEqual([
      ["x-1", null],
      ["x-2", "x-1"],
    ]);
    expect(of(name, "build.compacted")).toMatchObject([{ session: "b-1" }]);
    expect(transcript).toContain("Context compacted. Opening record and limits for this ask:");
    expect(transcript).toContain("A live Builder change.");
    expect(transcript).toContain("and the host has made it the campaign's reference");
    expect(transcript).toContain("A second live change.");
    const [first, second] = of(name, REPORTED);
    expect(first).toMatchObject({ reading: "step", scored: { wins: 5, losses: 0, ties: 0 } });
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
    expect(of(name, MOVED).filter(({ move }) => move === "compare")).toMatchObject([
      { code: "decision", why: "decide promotion on 5 newly written tasks" },
      { code: "decision", why: "decide promotion on 5 newly written tasks" },
    ]);
    const [promotedBy] = said(name, "compare");
    expect(promotedBy).toContain("and the host has made it the campaign's reference");
    expect(promotedBy?.split(" (significant).")).toHaveLength(2);
    expect(promotedBy).toContain("1 comparison with a tally; the last:\n- Candidate ");
    expect(promotedBy).not.toContain("The comparison has no tally yet.");
    const round = [EXAMINED, COMPARED, "harness.promoted"];
    expect(steps(name, round)).toEqual([...round, ...round]);
    const promoted = first?.fresh;
    expect(
      said(name, "bash").find((text) => isString(promoted) && text.includes(short(promoted))),
    ).toBeDefined();
    expect(strayed).toEqual([]);
    expect(said(name, "steer")).toEqual([]);
  });

  it("enforces --promotions without telling the Builder", async () => {
    const capName = `${STEM}-capped`;
    const capSeats: Seats = {
      seated: builderScript(winning(), [CHANGE_GUIDE, COMPARE, FINISH_IDLE]),
      examine: supplying(5),
    };
    const capEnding = await harnessBuilder([...(await prepared(capName)), "--promotions", "1"], capSeats);
    expect(capEnding).toMatchObject({ move: "end", ending: "operator", code: "stop" });
    expect(of(capName, "harness.promoted")).toHaveLength(1);
    const told = of(capName, CALLED)
      .flatMap(({ text }) => (isString(text) ? [text] : []))
      .join("\n");
    expect(told).not.toMatch(/\bcap\b|promotions?\b.*\b1\b/u);
    await expect(
      harnessBuilder([...seeded(capName), ...FLAGS, "--promotions", "0"], capSeats),
    ).rejects.toThrow("--promotions 0");
  });

  it("ends a live Examiner at the operator's stop", async () => {
    const name = `${STEM}-beside-stop`;
    const flags = await prepared(name);
    askTasks(name);
    const ending = await harnessBuilder(flags, {
      seated: builderScript(winning(), [
        {
          wait: async () => {
            wordCommand(["--name", name, "--stop", "the operator stops this run"]);
            return COMPARE;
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
    });
    expect(ending).toMatchObject({ ending: "operator" });
    expect(of(name, EXAMINED)).toMatchObject([{ session: "x-1", ended: "killed" }]);

    const during = `${STEM}-stop-while-writing`;
    const stopped = await harnessBuilder(await prepared(during), {
      seated: builderScript(winning(), [CHANGE_GUIDE, COMPARE, ...IDLE]),
      examine: (request) =>
        examine({
          ...request,
          ...scripted([
            {
              wait: async () => {
                wordCommand(["--name", during, "--stop", "enough"]);
                return ["bash", { command: "true" }];
              },
            },
            FINISH_IDLE,
          ]),
        }),
    });
    expect(stopped).toMatchObject({ ending: "operator" });
    expect(of(during, EXAMINED)).toMatchObject([{ session: "x-1", ended: "killed" }]);
  }, 60_000);

  it("handles operator stop and task words while promotion waits, a reached pause and repeated check defects", async () => {
    const withWordOnLastSolve = (name: string, wordArgs: readonly string[]): Seated => {
      const base = builderScript(winning(), [CHANGE_GUIDE, COMPARE, ...IDLE]);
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
    await harnessBuilder([...(await prepared(waitStopName)), "--moves", "10"], {
      seated: withWordOnLastSolve(waitStopName, ["--stop", "enough for today"]),
      examine: supplying(5),
    });
    expect(of(waitStopName, REPORTED)).toMatchObject([{ reading: "step" }]);
    expect(of(waitStopName, "harness.promoted")).toEqual([]);
    expect(of(waitStopName, "campaign.ended")).toMatchObject([{ ending: "operator" }]);

    const waitTasksName = `${STEM}-word-waiting`;
    await harnessBuilder([...(await prepared(waitTasksName)), "--moves", "10"], {
      seated: withWordOnLastSolve(waitTasksName, ["--tasks", "harder ones"]),
      examine: supplying(5),
    });
    const events = logOf(waitTasksName);
    const word = events.findIndex(({ kind }) => kind === "campaign.word");
    const promoted = events.findIndex(({ kind }) => kind === "harness.promoted");
    const examined = events.findIndex(
      ({ kind, data }) => kind === MOVED && data.move === "examine" && Array.isArray(data.answers),
    );
    expect(promoted).toBeGreaterThan(word);
    expect(examined).toBeGreaterThan(promoted);
    expect(pendingSignals(events)).toEqual([]);

    const pauseName = `${STEM}-pause-reached`;
    let now = Date.now();
    await harnessBuilder(await prepared(pauseName), {
      seated: builderScript(winning(), [
        {
          wait: async () => {
            append(logFile(pauseName), "campaign.word", {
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
    expect(said(pauseName, "compare")).toEqual([containing("The host paused the campaign here.")]);

    const repairName = `${STEM}-repair-due`;
    await harnessBuilder(await prepared(repairName), {
      seated: builderScript(winning(), [
        CHANGE_GUIDE,
        COMPARE,
        {
          wait: async () => {
            const log = logFile(repairName);
            const last = present(of(repairName, REPORTED).at(-1));
            const owed = { old: present(last.fresh), fresh: "f".repeat(64) };
            append(log, FROZEN, { session: "b-1", harness: owed.fresh, incumbent: owed.old });
            for (const session of ["g-8", "g-9"]) {
              append(log, COMPARED, { ...of(repairName, COMPARED).at(-1), ...owed, session });
              append(log, REPORTED, { ...last, ...owed, session, reading: "check-defects" });
            }
            return ["read", { path: "opening.md" }];
          },
        },
        ["read", { path: "opening.md" }],
      ]),
      examine: supplying(5),
    });
    expect(of(repairName, REPORTED)).toHaveLength(3);
    expect(said(repairName, "read")).toHaveLength(1);
  });

  const everythingRead = async (
    name: string,
    ties: Readonly<Record<string, readonly number[]>>,
    {
      flags = [],
      ended = { ending: "finished" },
      examine: written = supplying(5),
    }: {
      readonly flags?: readonly string[];
      readonly ended?: { readonly ending: string; readonly why?: string };
      readonly examine?: Seats["examine"];
    } = {},
  ) => {
    const whole = ended.ending === "finished";
    const [answering, silent] = [winning(), tying()];
    const base: Seated = (campaign, given) => {
      const [won, tie] = [answering(campaign, given), silent(campaign, given)];
      return {
        ...won,
        solve: (task, harness, kill, comparison = "") =>
          (ties[comparison]?.includes(Number(task.taskId.slice(-3)) - 1) === true ? tie : won).solve(
            task,
            harness,
            kill,
            comparison,
          ),
      };
    };
    const seats: Seats = {
      seated: builderScript(base, [
        CHANGE_GUIDE,
        COMPARE,
        CHANGE_AGAIN,
        COMPARE,
        ["read", { path: "opening.md" }],
        ["bash", { command: 'cat "$HOME"/shared/practice/*' }],
        ...IDLE,
      ]),
      examine: written,
    };
    const opening = flags.includes("--target") ? [...seeded(name), ...FLAGS] : await prepared(name);
    expect(await harnessBuilder([...opening, ...flags], seats)).toMatchObject(ended);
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
    const won = ranUnder(logOf(name)).flatMap((solve) =>
      passed(solve) === true ? [`${textOf(solve.start.comparison)} ${solve.under.task}`] : [],
    );
    const told = of(name, CALLED)
      .map(({ tool, text }) => `${isString(tool) ? tool : ""}: ${isString(text) ? text : ""}`)
      .join("\n")
      .replaceAll(/(?:\d+ min \d+ s|\d+ min|\d+ s) (of|elapsed)/gu, "0 s $1")
      .replaceAll(/took \d+ minutes?/gu, "took 0 minutes")
      .replaceAll(/turns \/ \d+\.\ds\b/gu, "turns / 0.0s")
      .replaceAll(/billed \d+\.\d\d dollars/gu, "billed 0.00 dollars")
      .replaceAll(/\$\d+\.\d\d campaign budget left/gu, "$0.00 campaign budget left");
    return { told, won: new Set(won) };
  };

  it("tells the Builder the same whichever held-out task was won", async () => {
    const same = await everythingRead(`${STEM}-won-one`, { "g-1": [0, 1, 2], "g-2": [0, 1, 2] });
    const moved = await everythingRead(`${STEM}-won-two`, { "g-1": [1, 2, 3], "g-2": [2, 3, 4] });
    expect(moved.won).not.toEqual(same.won);
    expect(moved.told).toBe(same.told);
    expect(same.told).toContain("2 won, 0 lost, 3 tied");
    expect(same.told).toMatch(/Validity differed on \w+ of the 5 tasks/u);
    expect(same.told).toContain("Comparison g-2 took 0 minutes and billed");
    expect(same.told).not.toContain("held its own, so your next harness meets this one");
    const [first, second] = of(`${STEM}-won-one`, COMPARED);
    expect(first).toMatchObject({ old: first?.starter });
    expect(second).toMatchObject({ old: first?.starter });
    expect(same.told).toContain("written-9");
    expect(same.told).not.toMatch(/Examiner session|held-out task/u);
  });

  it("tells the Builder the same whichever held-out task was won where the cap is short of the next test", async () => {
    const name = `${STEM}-cap-one`;
    const capped = {
      flags: ["--budget", "1.40", "--reserve", "0.01"],
      ended: { ending: "budget", why: containing("below what the next comparison's test costs") },
    };
    const same = await everythingRead(name, { "g-1": [0, 1, 2] }, capped);
    expect(of(name, FINISHED)).toEqual([]);
    const raised = ["--name", name, ...FLAGS, "--budget", "20", "--reserve", "0.01"];
    const resumed = await harnessBuilder(raised, {
      seated: builderScript(winning(), [["bash", { command: "cat harness/agent/BUILT_AGENTS.md" }], ...IDLE]),
    });
    expect(resumed).toMatchObject({ ending: "finished" });
    expect(said(name, "bash").at(-1)).toContain("A live Builder change.");
    expect(of(name, "build.started")).toHaveLength(1);
    expect(of(name, FINISHED)).toMatchObject([{ ended: "finished", session: "b-1" }]);
    const moved = await everythingRead(`${STEM}-cap-two`, { "g-1": [1, 2, 3] }, capped);
    expect(moved.won).not.toEqual(same.won);
    expect(moved.told).toBe(same.told);
    expect(same.told).toContain("2 won, 0 lost, 3 tied");
  });

  it("tells the Builder the same whichever held-out task was won where the Examiner writes fewer tasks than the target", async () => {
    const shortOf16 = () => {
      const wakes = [supplying(15), unwritten];
      let wake = 0;
      const next: NonNullable<Seats["examine"]> = (request, wall) => {
        const seat = wakes[wake % 2] ?? unwritten;
        wake += 1;
        return seat(request, wall);
      };
      return { flags: ["--target", "16", "--patience", "6"], examine: next };
    };
    const tied = (...wins: number[]) =>
      Array.from({ length: 15 }, (_, n) => n).filter((n) => !wins.includes(n));
    const same = await everythingRead(
      `${STEM}-short-one`,
      { "g-1": tied(0, 1), "g-2": tied(0, 1) },
      shortOf16(),
    );
    const moved = await everythingRead(
      `${STEM}-short-two`,
      { "g-1": tied(2, 3), "g-2": tied(4, 5) },
      shortOf16(),
    );
    expect(moved.won).not.toEqual(same.won);
    expect(moved.told).toBe(same.told);
    expect(same.told).toContain("2 won, 0 lost, 13 tied");
  });
});

describe.concurrent("a campaign's endings", () => {
  const passing = () => scriptedSeats({ held: { old: "pass", fresh: "pass" }, starter: "none" }, GRADED, []);

  it("honours a pause at finish and settles an operator task request without a replacement Builder", async () => {
    for (const word of ["pause", "tasks"]) {
      const name = `${STEM}-finish-${word}`;
      let now = Date.now();
      const ending = await harnessBuilder(await prepared(name), {
        seated: builderScript(passing(), [
          {
            wait: async () => {
              append(
                logFile(name),
                "campaign.word",
                word === "pause" ? { word, after: "finished", base: 0 } : { word, why: "more" },
              );
              return ["finish", { note: "Done." }];
            },
          },
        ]),
        examine: supplying(6),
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
        expect(of(name, MOVED).filter(({ answers }) => Array.isArray(answers))).toMatchObject([
          { move: "examine" },
        ]);
        expect(pendingSignals(logOf(name))).toEqual([]);
      }
    }
  });

  it.each([6, 3])(
    "attacks the %i tasks of a frozen pair first where a pause fell after they were written",
    async (count) => {
      const name = `${STEM}-unread-${String(count)}`;
      const write = supplying(count);
      const flags = await prepared(name);
      const seated = builderScript(winning(), [CHANGE_GUIDE, COMPARE, ...IDLE]);
      let now = Date.now();
      const host = {
        ...HOST,
        now: () => now,
        sleep: async () => {
          now += 200_000;
        },
      };
      await harnessBuilder(flags, {
        seated,
        host,
        examine: async (request, wall) => {
          append(logFile(name), "campaign.word", { word: "pause", after: "examined", base: 0 });
          return write(request, wall);
        },
      });
      expect([of(name, EXAMINED).length, of(name, "comparison.started").length]).toEqual([1, 0]);
      const finish = ["finish_review", { report: "They hold." }] as const;
      const reviewer = scripted([finish, finish]);
      await harnessBuilder([...flags, "--moves", "2"], {
        host,
        examine: write,
        seated: (campaign, given) => ({
          ...seated(campaign, given),
          practiceReviewer: { ...reviewer, effort: "medium" },
        }),
      });
      const order = steps(name, [EXAMINED, "referee.batch", "comparison.started"]);
      expect(order.slice(0, count === 6 ? 4 : 3)).toEqual(
        count === 6
          ? [EXAMINED, "referee.batch", "referee.batch", "comparison.started"]
          : [EXAMINED, "referee.batch", EXAMINED],
      );
      if (count === 6) return;

      const whole = `${name}-whole`;
      const answer: Step = {
        wait: async (context) =>
          getCurrentTools(context.messages).some(({ name: tool }) => tool === "finish_review")
            ? finish
            : null,
      };
      const steady = scripted(Array.from({ length: 6 }, () => answer));
      await harnessBuilder([...(await prepared(whole)), "--moves", "4"], {
        host,
        examine: supplying(count),
        seated: (campaign, given) => ({
          ...seated(campaign, given),
          practiceReviewer: { ...steady, effort: "medium" },
        }),
      });
      expect(steps(whole, [EXAMINED, "referee.batch", "comparison.started"]).slice(0, 5)).toEqual([
        EXAMINED,
        "referee.batch",
        EXAMINED,
        "referee.batch",
        "comparison.started",
      ]);
    },
  );

  it("starts no further Examiner session until a pause has passed", async () => {
    const name = `${STEM}-paused-writing`;
    const flags = await prepared(name);
    let [now, slept] = [Date.now(), 0];
    const at: number[] = [];
    await harnessBuilder(flags, {
      host: {
        ...HOST,
        now: () => now,
        sleep: async () => {
          if (at.length === 0) return;
          now += 2_000_000;
          slept += 1;
        },
      },
      seated: builderScript(winning(), [
        {
          wait: async () => {
            await waitFor(() => of(name, EXAMINED).length > 1);
            return FINISH_IDLE;
          },
        },
        ...IDLE,
      ]),
      examine: async (request, wall) => {
        at.push(slept);
        if (at.length === 1) append(logFile(name), "campaign.word", { word: "pause", why: "operator" });
        return supplying(1)(request, wall);
      },
    });
    expect(at[1]).toBeGreaterThan(at[0] ?? 0);
  });

  it("stops the Builder at its next turn where a pause falls while it still builds, and goes on after a restart", async () => {
    const name = `${STEM}-paused-building`;
    const flags = await prepared(name);
    const write = supplying(6);
    let now = Date.now();
    const host = {
      ...HOST,
      now: () => now,
      sleep: async () => {
        now += 200_000;
      },
    };
    await harnessBuilder(flags, {
      host,
      seated: builderScript(winning(), [
        {
          wait: async () => {
            await waitFor(() => of(name, EXAMINED).length > 0);
            return CHANGE_GUIDE;
          },
        },
        COMPARE,
        ...IDLE,
      ]),
      examine: async (request, wall) => {
        append(logFile(name), "campaign.word", { word: "pause", after: "examined", base: 0 });
        return write(request, wall);
      },
    });
    expect(steps(name, [`${CALLED}:compare`, FROZEN, FINISHED, "campaign.ended"])).toEqual([]);
    await harnessBuilder(flags, {
      host,
      seated: builderScript(winning(), [COMPARE, ...IDLE]),
      examine: write,
    });
    expect(of(name, REPORTED)).toMatchObject([{ reading: "step" }]);
    expect(of(name, "build.started")).toHaveLength(1);
  });

  it("has the missing tasks of a frozen pair written and compared before a restart wakes its Builder", async () => {
    const name = `${STEM}-restarted`;
    const flags = await prepared(name);
    const seated = builderScript(winning(), [CHANGE_GUIDE, COMPARE, ...IDLE]);
    let now = Date.now();
    const host = {
      ...HOST,
      now: () => now,
      sleep: async () => {
        now += 200_000;
      },
    };
    const write = supplying(1);
    await harnessBuilder(flags, {
      seated,
      host,
      examine: async (request, wall) => {
        await waitFor(() => of(name, FROZEN).length > 0);
        append(logFile(name), "campaign.word", { word: "pause", after: "examined", base: 0 });
        return write(request, wall);
      },
    });
    const before = logOf(name).length;
    expect([of(name, FROZEN).length, of(name, COMPARED).length]).toEqual([1, 0]);
    await harnessBuilder([...flags, "--moves", "3"], { seated, host, examine: supplying(7) });
    const woken = logOf(name)
      .slice(before)
      .map(({ kind }) => kind)
      .filter((kind) => ["build.turn", EXAM_STARTED, COMPARED].includes(kind));
    expect(woken.slice(0, 2)).toEqual([EXAM_STARTED, COMPARED]);
  });

  it("waits for the Builder provider in the same transcript without repeating a tool", async () => {
    const name = `${STEM}-builder-reset`;
    const reset = Math.floor(Date.now() / 1000) + 60;
    const slept: number[] = [];
    let transcript = "";
    const ending = await harnessBuilder(await prepared(name), {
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
        load: () => 0,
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

  it("ends on supply patience, on comparisons without a step, or at the first Builder turn limit", async () => {
    const unsupplied = `${STEM}-unsupplied`;
    expect(
      await harnessBuilder([...(await prepared(unsupplied)), "--patience", "2"], {
        seated: builderScript(passing(), [CHANGE_GUIDE, COMPARE]),
        examine: unwritten,
      }),
    ).toMatchObject({ move: "end", ending: "exam" });
    expect(of(unsupplied, EXAMINED)).toMatchObject([{ held: [] }, { held: [] }]);
    expect(of(unsupplied, COMPARED)).toEqual([]);

    const stepless = `${STEM}-stepless`;
    expect(
      await harnessBuilder([...(await prepared(stepless)), "--patience", "2"], {
        seated: builderScript(passing(), [CHANGE_GUIDE, COMPARE, CHANGE_AGAIN, COMPARE]),
        examine: supplying(5),
      }),
    ).toMatchObject({ move: "end", ending: "stop" });
    expect(of(stepless, REPORTED)).toHaveLength(2);

    const turnsName = `${STEM}-turns`;
    expect(
      await harnessBuilder([...(await prepared(turnsName)), "--turns", "3", "--patience", "2"], {
        seated: builderScript(passing(), [CHANGE_GUIDE, CHANGE_AGAIN, CHANGE_GUIDE]),
        examine: untilStopped,
      }),
    ).toMatchObject({ move: "end", ending: "finished" });
    expect(of(turnsName, FINISHED)).toMatchObject([{ session: "b-1", ended: "turns" }]);
    expect(of(turnsName, COMPARED)).toHaveLength(0);
  });

  it("refuses to replace a lost Builder conversation", async () => {
    const name = `${STEM}-lost-store`;
    const flags = await prepared(name);
    await harnessBuilder(flags, { seated: builderSessions(passing(), [[CHANGE_GUIDE]]) });
    const recorded = of(name, "build.turn");
    expect(recorded.length).toBeGreaterThan(0);
    const store = join(folderOf(name), "builder-pi");
    renameSync(store, `${store}-away`);
    expect(await harnessBuilder(flags, { seated: builderScript(passing(), IDLE) })).toMatchObject({
      ending: "environment",
    });
    expect(of(name, "build.started")).toHaveLength(1);
    expect(of(name, "build.turn")).toEqual(recorded);
    expect(of(name, FINISHED)).toEqual([]);
  });

  it("reopens a durable Builder after a transient model-turn crash, stops after three consecutive failed turns or non-retryable/host faults, and stops on three Examiner crashes", async () => {
    const command = "cat harness/agent/BUILT_AGENTS.md && ! cat ../../log.jsonl && ! ls ../../builder-pi";
    const recovered = `${STEM}-reopen-once`;
    expect(
      await harnessBuilder(await prepared(recovered), {
        seated: builderSessions(passing(), [[CHANGE_GUIDE], [["bash", { command }], ...IDLE]]),
      }),
    ).toMatchObject({ move: "end", ending: "finished" });
    expect(of(recovered, "build.started")).toHaveLength(1);
    expect(of(recovered, FINISHED)).toMatchObject([{ session: "b-1", ended: "finished" }]);
    const callIds = of(recovered, CALLED).map(({ toolCallId }) => toolCallId);
    expect(new Set(callIds).size).toBe(callIds.length);
    expect(said(recovered, "bash").at(-1)).toContain("A live Builder change.");
    expect(of(recovered, CALLED).findLast(({ tool }) => tool === "bash")?.isError).toBe(false);

    const crashing = `${STEM}-crashes`;
    const crashSlept: number[] = [];
    expect(
      await harnessBuilder(await prepared(crashing), {
        seated: builderSessions(passing(), [[CHANGE_GUIDE]]),
        host: {
          ...HOST,
          load: () => 0,
          sleep: async (ms: number) => {
            crashSlept.push(ms);
          },
        },
      }),
    ).toMatchObject({ move: "end", ending: "environment" });
    expect(crashSlept).toEqual([30_000, 60_000]);
    expect(of(crashing, FINISHED)).toEqual([]);
    expect(of(crashing, COMPARED)).toHaveLength(0);
    expect(of(crashing, "build.turn").filter(({ error }) => isString(error))).toHaveLength(3);
    const flags = [...flagsFor(crashing), ...FLAGS];
    const again = await harnessBuilder(flags, {
      seated: builderScript(passing(), [["bash", { command }], ...IDLE]),
    });
    expect(again).toMatchObject({ ending: "finished" });
    expect(of(crashing, "build.started")).toHaveLength(1);
    expect(of(crashing, FINISHED)).toMatchObject([{ session: "b-1", ended: "finished" }]);
    expect(said(crashing, "bash").at(-1)).toContain("A live Builder change.");
    expect(of(crashing, CALLED).findLast(({ tool }) => tool === "bash")?.isError).toBe(false);

    for (const [tag, msg] of [
      ["fatal-turn", "the model is not supported"],
      ["overflow-turn", "prompt is too long: 210000 tokens > 200000 maximum"],
    ] as const) {
      const stopName = `${STEM}-${tag}`;
      expect(
        await harnessBuilder(await prepared(stopName), {
          seated: builderSessions(passing(), [[CHANGE_GUIDE, { error: msg }], IDLE]),
        }),
      ).toMatchObject({ move: "end", ending: "environment" });
      expect(of(stopName, "build.turn").filter(({ error }) => isString(error))).toHaveLength(1);
    }

    const bareName = `${STEM}-bare-exhausted`;
    const bareSlept: number[] = [];
    const bareErr = { error: "Codex error: The usage limit has been reached" } as const;
    expect(
      await harnessBuilder(await prepared(bareName), {
        seated: builderSessions(passing(), [[CHANGE_GUIDE, bareErr, bareErr, bareErr, bareErr], IDLE]),
        host: {
          ...HOST,
          load: () => 0,
          sleep: async (ms: number) => {
            bareSlept.push(ms);
          },
        },
      }),
    ).toMatchObject({ move: "end", ending: "environment" });
    expect(bareSlept).toEqual([5, 10, 20].map((m) => m * 60_000));
    expect(of(bareName, "build.turn").filter(({ error }) => isString(error))).toHaveLength(1);

    const faultName = `${STEM}-host-fault-after-turn`;
    const faultFlags = await prepared(faultName);
    const faulted = Promise.withResolvers<void>();
    const faultBase = passing();
    expect(
      await harnessBuilder(faultFlags, {
        seated: (campaign, given) => {
          const by = faultBase(campaign, given);
          return {
            ...by,
            builder: scripted([
              CHANGE_GUIDE,
              ["practice", { tasks: ["ex-001"] }],
              {
                wait: async () => {
                  await faulted.promise;
                  return { error: "overloaded" };
                },
              },
            ]),
            solve: async () => {
              faulted.resolve();
              throw new Error("host sandbox broke");
            },
          };
        },
      }),
    ).toMatchObject({ move: "end", ending: "environment" });
    expect(of(faultName, "build.turn").filter(({ error }) => isString(error))).toHaveLength(0);
    expect(of(faultName, "campaign.move").filter(({ move }) => move === "build")).toHaveLength(1);
    expect(of(faultName, "campaign.ended")[0]?.why).toContain("host sandbox broke");

    const halted = `${STEM}-halted`;
    expect(
      await harnessBuilder(await prepared(halted), {
        seated: builderScript(winning(), [CHANGE_GUIDE, COMPARE, FINISH_IDLE]),
        examine: (request) => examine({ ...request, ...scripted([]) }),
      }),
    ).toMatchObject({ move: "end", ending: "environment" });
    expect(of(halted, EXAMINED).map(({ ended }) => ended)).toEqual(["crashed", "crashed", "crashed"]);
    expect(steps(halted, [COMPARED])).toEqual([]);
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
      mode: "ok" | "edited-in-flight" | "fault" | "guards" | "frozen-pair" | "beside-exam",
    ) => {
      const name = `${STEM}-bg-compare-${mode}`;
      const values = flagsOf(await prepared(name));
      const log = logFile(name);
      const written = mode !== "guards" && mode !== "frozen-pair";
      const seats: Seats = { seated: winning(), ...(written ? { examine: unwritten } : {}) };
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
        over: new AbortController(),
      };
      const practises = mode === "ok" || mode === "edited-in-flight" || mode === "fault";
      let examFinished = false;
      const examGate = Promise.withResolvers<void>();
      if (mode === "guards") {
        askTasks(name);
        append(log, "campaign.word", { word: "budget", dollars: 25, why: "top up" });
      } else addHeld(log, 1);
      let frozenBeside = 0;
      if (mode === "frozen-pair" || mode === "beside-exam") {
        if (mode === "frozen-pair")
          append(log, FROZEN, { session: "b-0", harness: "h-1", incumbent: base.digest });
        context.examining = true;
        context.supplying = (async () => {
          await examGate.promise;
          await waitFor(() => of(name, FROZEN).length > 0);
          frozenBeside = of(name, FROZEN).length;
          examFinished = true;
          context.examining = false;
          context.supplying = null;
        })();
      }
      const packages = campaign.packages();
      const tasks = taskSets(read(log)).released.flatMap((version) => {
        const pkg = packages.get(version);
        return pkg === undefined ? [] : [{ version, task: publicView(pkg) }];
      });
      const firstId = tasks[0]?.task.taskId ?? "";
      const gate = Promise.withResolvers<void>();
      let practiceDone = false;
      const dir = mkdtempSync(join(root, `bg-cmp-${mode}-`));
      const edit = (file: string, text: string) =>
        writeFileSync(join(dir, "home", "harness", "agent", file), text);
      const script: readonly Step[] = practises
        ? [
            {
              wait: async () => {
                edit("BUILT_AGENTS.md", "Practise A.\n");
                return ["practice", { tasks: [firstId] }];
              },
            },
            {
              wait: async () => {
                if (mode === "edited-in-flight")
                  edit("BUILT_AGENTS.md", "Edited while practice was running.\n");
                setTimeout(() => gate.resolve(), 40);
                return COMPARE;
              },
            },
            {
              wait: async () => {
                if (mode === "edited-in-flight") edit("tools-spec.json", "{");
                return ["finish", { note: "Keep the last practice." }];
              },
            },
            FINISH_IDLE,
          ]
        : [
            {
              wait: async () => {
                if (mode === "beside-exam") edit("BUILT_AGENTS.md", "Written beside the Examiner.\n");
                setTimeout(() => examGate.resolve(), 60);
                return COMPARE;
              },
            },
            ...IDLE,
          ];
      const run = () =>
        runBuilderSession(
          {
            id: `b-${mode}`,
            parent: base.dir,
            reference: base.dir,
            states: campaign.states,
            tasks: practises ? tasks : [],
            contract: campaign.contract,
            resources: campaign.resources,
            ...scripted(script),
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
      await (mode === "fault" ? expect(run()).rejects.toThrow("host sandbox broke") : run());
      const [notice] = said(name, "compare");
      expect(of(name, COMPARED)).toHaveLength(0);
      if (mode === "fault") expect(notice).toContain(PRACTICE_FAULT);
      else if (mode === "guards") {
        expect(notice).toContain("No Examiner is seated");
        expect(context.opening.budget?.dollars).toBe(25);
      } else if (mode === "frozen-pair") {
        expect(examFinished).toBe(true);
        expect(notice).toContain("The frozen candidate awaits newly written tasks.");
      } else if (mode === "beside-exam") {
        expect([examFinished, frozenBeside]).toEqual([true, 1]);
        expect(notice).toContain("The campaign is at its exam gate");
      } else {
        expect(practiceDone).toBe(true);
        expect(of(name, "solve.finished")).not.toHaveLength(0);
        expect(said(name, "practice")[0]).toStartWith("Practice is still running after 0.02 s.");
        expect(notice).toContain("In-flight practice solves finished while compare waited.");
        expect(of(name, FROZEN)).toHaveLength(0);
        if (mode === "edited-in-flight") {
          expect(notice).toContain("Practice Auditor:\nCheck units.");
          expect(notice).toContain("0 practice solves on these exact bytes");
          expect(notice?.match(/call compare again/gu)).toHaveLength(1);
          const practised = of(name, "solve.finished")[0]?.harness;
          expect(practised).toBeString();
          expect(of(name, FINISHED)[0]?.harness).toBe(practised);
        } else expect(notice).not.toContain("0 practice solves on these exact bytes");
      }
    };
    await runCompareCase("ok");
    await runCompareCase("edited-in-flight");
    await runCompareCase("fault");
    await runCompareCase("guards");
    await runCompareCase("frozen-pair");
    await runCompareCase("beside-exam");
  });

  it("ends on a host fault in the reference's first practice before the Builder takes a turn", async () => {
    const name = `${STEM}-first-practice-fault`;
    const seats = winning();
    const ending = await harnessBuilder([...seeded(name), ...FLAGS], {
      seated: (campaign, given) => ({
        ...seats(campaign, given),
        solve: () => Promise.reject(new Error("host sandbox broke")),
      }),
    });
    expect(ending).toMatchObject({ move: "end", ending: "environment" });
    expect(capturedJsonStringify(ending)).toContain("host sandbox broke");
    expect(of(name, "build.started")).toHaveLength(1);
    expect(of(name, "build.turn")).toEqual([]);
  });

  it("has the reference try the practice tasks first only where the budget holds a solve for each", async () => {
    const tried = async (stem: string, dollars: number) => {
      const name = `${STEM}-first-practice-${stem}`;
      await harnessBuilder([...seeded(name), ...FLAGS, "--budget", String(dollars), "--reserve", "1"], {
        seated: builderScript(winning(), IDLE),
      });
      const open = of(name, "build.started")[0]?.tasks;
      expect(of(name, "build.turn")).not.toEqual([]);
      return { open: Array.isArray(open) ? open.length : 0, solves: of(name, "solve.started").length };
    };
    const { open } = await tried("ample", 100);
    expect(open).toBeGreaterThan(1);
    expect(await tried("exact", open)).toEqual({ open, solves: open });
    expect(await tried("short", open - 1)).toEqual({ open, solves: 0 });
  });

  it("pauses cleanly on --ablation after 2 comparisons with no ending or wall leak, and resumes the same Builder and its workspace", async () => {
    const name = `${STEM}-ablation`;
    const baseFlags = [...(await prepared(name)), "--patience", "6", "--ablation"];
    const change = (n: number): readonly [string, JsonObject] => [
      "bash",
      { command: `printf '\\nAblation edit ${String(n)}.\\n' >> "$HOME/harness/agent/BUILT_AGENTS.md"` },
    ];
    const examWriter = supplying(6);
    const tiedSeats = tying();
    const first = await harnessBuilder(baseFlags, {
      seated: builderScript(tiedSeats, [change(1), COMPARE, change(2), COMPARE, change(3), COMPARE, ...IDLE]),
      examine: examWriter,
    });
    expect(first.move).not.toBe("end");
    const practised = () =>
      of(name, "solve.started").flatMap(({ comparison, task }) => (comparison === undefined ? [task] : []));
    const baseline = practised();
    expect(baseline).not.toHaveLength(0);
    expect(new Set(baseline).size).toBe(baseline.length);
    expect(of(name, REPORTED)).toHaveLength(2);
    expect(of(name, CALLED).filter(({ tool }) => tool === "compare")).toHaveLength(2);
    expect(of(name, EXAMINED).every(({ ended }) => ended !== "killed")).toBe(true);
    expect(of(name, "campaign.ended")).toEqual([]);
    expect(of(name, FINISHED)).toEqual([]);
    expect(of(name, "campaign.word")).toMatchObject([
      { word: "pause", after: "ablation", why: "--ablation (2 comparisons)" },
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
    expect(practised()).toEqual(baseline);
    expect(history.split("The reference has tried each practice task once for you")).toHaveLength(2);
    expect(history).toContain("Ablation edit 1");
    expect(history).toContain("Ablation edit 2");
    expect(history).not.toContain("Ablation edit 3");
    expect(said(name, "bash").at(-1)).toContain("Ablation edit 2");
    expect(of(name, "build.started")).toHaveLength(1);
    const turns = of(name, "build.turn");
    expect(turns.map(({ turn }) => turn)).toEqual(turns.map((_, i) => i + 1));
    const times = turns.map(({ activeSeconds }) => Number(activeSeconds));
    expect(times[0]).toBeGreaterThan(0);
    expect(times).toEqual(times.toSorted((a, b) => a - b));
    expect(of(name, FINISHED)).toMatchObject([{ ended: "finished", turns: turns.length }]);
    expect(of(name, REPORTED)).toHaveLength(2);
    expect(of(name, "campaign.word")).toHaveLength(1);
  });

  it("waits 1m then 5m when comparison solves hit ENOTFOUND, ends on the third outage without Builder turns resetting the count, and resumes the same comparison ID on recovery", async () => {
    const withOutage = (base: Seated, calls: readonly Step[], failsUntil: () => boolean): Seated => {
      let n = 0;
      return (campaign, given) => {
        const by = base(campaign, given);
        return {
          ...by,
          builder: scripted(calls),
          solve: async (task, harness, kill, comparison) => {
            if (!failsUntil()) return by.solve(task, harness, kill, comparison);
            const cond = recordCondition(campaign.log, {
              side: "test",
              harness: harness.digest,
              task: task.taskId,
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
            const solve = `net-${String(++n)}`;
            const ending = {
              outcome: "non-result",
              kind: "provider",
              reason: "getaddrinfo ENOTFOUND api.example.com",
            } as const;
            append(campaign.log, "solve.started", {
              solve,
              condition: cond,
              ...(comparison === undefined ? {} : { comparison }),
            });
            append(campaign.log, "solve.finished", { solve, ending, tokens: { output: 0 } });
            return { solve, ending };
          },
        };
      };
    };

    const downName = `${STEM}-net-down`;
    const downSlept: number[] = [];
    expect(
      await harnessBuilder(await prepared(downName), {
        seated: withOutage(winning(), [CHANGE_GUIDE, COMPARE, COMPARE, COMPARE, ...IDLE], () => true),
        examine: supplying(5),
        host: {
          ...HOST,
          load: () => 0,
          sleep: async (ms: number) => {
            downSlept.push(ms);
          },
        },
      }),
    ).toMatchObject({ move: "end", ending: "environment" });
    expect(downSlept).toEqual([60_000, 300_000]);
    expect(of(downName, "campaign.waited").map(({ for: kind, ms }) => [kind, ms])).toEqual([
      ["network", 60_000],
      ["network", 300_000],
    ]);
    expect(of(downName, COMPARED)).toHaveLength(1);
    expect(of(downName, REPORTED)).toHaveLength(0);

    const recName = `${STEM}-net-recover`;
    const recSlept: number[] = [];
    expect(
      await harnessBuilder(await prepared(recName), {
        seated: withOutage(winning(), [CHANGE_GUIDE, COMPARE, COMPARE, ...IDLE], () => recSlept.length === 0),
        examine: supplying(5),
        host: {
          ...HOST,
          load: () => 0,
          sleep: async (ms: number) => {
            recSlept.push(ms);
          },
        },
      }),
    ).toMatchObject({ move: "end", ending: "finished" });
    expect(recSlept).toEqual([60_000]);
    expect(of(recName, COMPARED).map(({ session }) => session)).toEqual(["g-1"]);
    expect(of(recName, REPORTED).map(({ session }) => session)).toEqual(["g-1"]);
  });

  it("skips already-finished reference practice solves on crash before turn 1, retries non-results, and still lays delivered/ when all finished", async () => {
    const seedRefSolve = (log: string, digest: string, task: string, solve: string, ending: JsonObject) => {
      const cond = recordCondition(log, {
        side: "test",
        harness: digest,
        task,
        contract: "c",
        model: "faux/faux-solver",
        effort: "medium",
        prices: { "faux/faux-solver": { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
        runtime: { bun: "1" },
        compaction: "off",
        solverTools: "none",
        verifierTools: "none",
        sandbox: "none",
        limits: {
          wallSeconds: 1800,
          modelTurns: 50,
          turns: 24,
          shellDefaultSeconds: 300,
          shellMaxSeconds: 900,
          concurrency: 4,
        },
        host: "test",
      });
      append(log, "solve.started", { solve, condition: cond, task });
      if (ending.outcome === "pass")
        append(log, "verdict", { solve, task, kind: "pass", answer: "ok", files: [] });
      append(log, "solve.finished", { solve, ending, tokens: { output: 0 } });
    };

    const partialName = `${STEM}-ref-partial`;
    const partialFlags = await prepared(partialName);
    const partialCampaign = await openCampaign(packNamed(flagsOf(partialFlags)));
    const refDigest = (await starter(partialCampaign)).digest;
    const released = taskSets(logOf(partialName)).released;
    const [doneVersion = "", killedVersion = ""] = released;
    seedRefSolve(logFile(partialName), refDigest, doneVersion, "pre-done", { outcome: "pass" });
    seedRefSolve(logFile(partialName), refDigest, killedVersion, "pre-killed", {
      outcome: "non-result",
      kind: "killed",
    });
    await harnessBuilder([...partialFlags, "--moves", "2"], {
      seated: builderScript(tying(), [FINISH_IDLE]),
      examine: unwritten,
    });
    const partialSolves = practiceRan(logOf(partialName));
    expect(partialSolves.filter(({ under }) => under.task === doneVersion)).toHaveLength(1);
    expect(partialSolves.filter(({ under }) => under.task === killedVersion)).toHaveLength(2);
    expect(partialSolves).toHaveLength(released.length + 1);

    const allDoneName = `${STEM}-ref-all-done`;
    const allDoneFlags = await prepared(allDoneName);
    const allDoneCampaign = await openCampaign(packNamed(flagsOf(allDoneFlags)));
    const allDoneDigest = (await starter(allDoneCampaign)).digest;
    const allReleased = taskSets(logOf(allDoneName)).released;
    for (const [at, version] of allReleased.entries())
      seedRefSolve(logFile(allDoneName), allDoneDigest, version, `pre-${String(at)}`, { outcome: "pass" });
    let turn1 = "";
    await harnessBuilder([...allDoneFlags, "--moves", "2"], {
      seated: builderScript(tying(), [
        {
          wait: async (context) => {
            turn1 = JSON.stringify(context.messages);
            return ["bash", { command: "ls delivered" }];
          },
        },
        FINISH_IDLE,
      ]),
      examine: unwritten,
    });
    expect(practiceRan(logOf(allDoneName))).toHaveLength(allReleased.length);
    expect(said(allDoneName, "bash")[0]).toContain(TASKS[0]?.taskId ?? "");
    expect(turn1).toContain("The reference has tried each practice task once for you");

    const settleName = `${STEM}-ref-settle`;
    const settleFlags = await prepared(settleName);
    const settleCampaign = await openCampaign(packNamed(flagsOf(settleFlags)));
    const settleRef = await starter(settleCampaign);
    const settleLog = logFile(settleName);
    const [vPass = "", vUnruled = "", vRuled = ""] = taskSets(logOf(settleName)).released;
    seedRefSolve(settleLog, settleRef.digest, vPass, "s-pass", { outcome: "pass" });
    seedRefSolve(settleLog, settleRef.digest, vUnruled, "s-unruled", { outcome: "fail", kind: "rejected" });
    seedRefSolve(settleLog, settleRef.digest, vRuled, "s-ruled", { outcome: "fail", kind: "rejected" });
    append(settleLog, "referee.finding", {
      reader: "r-1",
      solve: "s-ruled",
      ruling: "solver-fail",
      summary: "already ruled",
    });
    const markedSeen: string[] = [];
    const auditedSeen: string[] = [];
    let practisedCalls = 0;
    const benchStub = {
      request: {
        id: "b-1",
        log: settleLog,
        contract: { rules: [], scope: "", conventions: "" },
        limits: { concurrency: 2, practiceSolves: 10 },
        practise: async () => {
          practisedCalls += 1;
          return { solve: "s-unexpected", ending: { outcome: "pass" } as const };
        },
        markPractice: async (_v: string, solve: string) => {
          markedSeen.push(solve);
          return ["Marks: 1/1 (resumed mark line)"];
        },
        auditor: async (solve: string) => {
          auditedSeen.push(solve);
          return { ruling: "solver-fail" as const, summary: "checked", probes: [] };
        },
      },
      home: "",
      staged: root,
      reference: { dir: settleRef.dir, harness: { digest: settleRef.digest, toolTree: null } },
      tasks: [vPass, vUnruled, vRuled].map((version, i) => ({
        version,
        task: { taskId: TASKS[i]?.taskId ?? version, family: "f", publicInput: {} },
      })),
      faulty: new Set<string>(),
      faults: [],
      spent: 0,
      kill: new AbortController().signal,
      halt: new AbortController(),
      fatal: null,
      within: async <T>(fn: () => Promise<T>) => fn(),
    };
    // SAFETY: referenceWork reads only this subset of Bench fields.
    const settledText = await referenceWork(benchStub as unknown as Parameters<typeof referenceWork>[0]);
    expect([practisedCalls, markedSeen, auditedSeen]).toEqual([0, ["s-pass"], ["s-unruled"]]);
    expect(settledText).toContain("resumed mark line");
  });
});
