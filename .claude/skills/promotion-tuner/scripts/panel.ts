import type { CommandArgs } from "#skills/main/cli.ts";
import {
  hasMaterialRegression,
  isScreenLosing,
  isSignificant,
  JUDGE_STEP,
  type JudgeWeights,
  type ObjectiveRule,
  objectiveScoreDelta,
  type Paired,
  pointsOf,
  SCREEN_MIN_TASKS,
  signFlipP,
  signTestP,
  type StepTest,
  TIE_BREAK_STEP,
  TIE_TOLERANCE,
  UNMEASURED,
  upperBound,
  wholePoints,
  wilcoxonP,
} from "#src/kernel/compare.ts";
import type { LogEvent } from "#src/kernel/log.ts";
import type { ComparisonReport } from "#src/kernel/reports.ts";
import { existsSync } from "#src/meta/filesystem.ts";
import { gitText } from "#src/meta/git.ts";
import {
  asRecord,
  isBoolean,
  isFunction,
  isNumber,
  isObject,
  isString,
  keyIfDefined,
} from "#src/meta/json-shape.ts";
import { join, resolve } from "#src/meta/path.ts";
import { median } from "#src/meta/text.ts";
import { type Comparison, once, paired, recordOf, type Solve, swapped, type Task, timeOf } from "./record.ts";

export const MEASURES = ["validity", "objective", "bill"] as const;
export type Measure = (typeof MEASURES)[number];
export type Points = Readonly<Record<Measure, number>>;

interface Sides {
  readonly old: string;
  readonly fresh: string;
  readonly setting: string;
  readonly comparison: string;
  readonly halves: "mirrored";
  readonly objective?: ObjectiveRule | undefined;
  readonly judge?: JudgeWeights | undefined;
  readonly upTo?: number | undefined;
}

interface ReleaseControl {
  readonly able: boolean;
  readonly step: boolean;
  readonly level: number;
}

export interface Tree {
  readonly path: string;
  readonly commit: string;
  readonly weights: Points;
  read: (path: string) => LogEvent[];
  lastReports: (events: readonly LogEvent[]) => ComparisonReport[];
  pairsReported: (events: readonly LogEvent[], report: ComparisonReport) => Paired[];
  pairsOf: (
    events: readonly LogEvent[],
    versions: readonly string[],
    sides: Sides,
    solves: number,
  ) => Paired[];
  points: (pair: Paired) => Points;
  testP: (differences: readonly number[], method?: StepTest) => number;
  isSignificant: (
    differences: readonly number[],
    unbilled: readonly number[] | null,
    level: number,
    method?: StepTest,
  ) => boolean;
  billedBetween: (events: readonly LogEvent[], from: number, to: number) => number;
  hasMaterialRegression?: ((pairs: readonly Paired[]) => boolean) | undefined;
  releaseControls?: ((events: readonly LogEvent[]) => readonly ReleaseControl[]) | undefined;
}

function readTreeLog(log: typeof import("#src/kernel/log.ts"), file: string): LogEvent[] {
  const compact: unknown = Reflect.get(log, "readCompact");
  if (isFunction(compact)) {
    // SAFETY: trees with `readCompact` return `LogEvent[]` when passed `(file, CALL_KINDS)`.
    return Reflect.apply(compact, undefined, [file, log.CALL_KINDS ?? null]) as LogEvent[];
  }
  return log.CALL_KINDS === undefined ? log.read(file) : log.read(file, log.CALL_KINDS);
}

function releaseControlsFrom(path: string, climbData: unknown): Tree["releaseControls"] {
  if (!isFunction(climbData)) return undefined;
  return (events) => {
    const raw = asRecord(Reflect.apply(climbData, undefined, [events]))?.controls;
    if (!Array.isArray(raw)) throw new TypeError(`${path} climbReportData returned no controls array`);
    return raw.map((entry) => {
      const row = asRecord(entry);
      if (
        !isBoolean(row?.able) ||
        !isBoolean(row.step) ||
        !isNumber(row.level) ||
        !(row.level > 0 && row.level < 1)
      )
        throw new Error(`${path} climbReportData returned a malformed A/A control`);
      return { able: row.able, step: row.step, level: row.level };
    });
  };
}

export async function loadTree(path: string): Promise<Tree> {
  // SAFETY: the tree under replay is a worktree of this repository; checks below verify every export.
  const kernel = async <M>(file: string): Promise<M> =>
    (await import(join(path, "src", "kernel", file))) as M;
  const climbPath = join(path, "src", "campaign", "climb.ts");
  const [log, reports, compare, meter, trace, climb] = await Promise.all([
    kernel<typeof import("#src/kernel/log.ts")>("log.ts"),
    kernel<typeof import("#src/kernel/reports.ts")>("reports.ts"),
    kernel<typeof import("#src/kernel/compare.ts")>("compare.ts"),
    kernel<object>("meter.ts"),
    kernel<object>("trace.ts"),
    existsSync(climbPath)
      ? import(climbPath).then((mod: unknown) => (isObject(mod) ? mod : null))
      : Promise.resolve(null),
  ]);
  const billing: unknown =
    Reflect.get(meter, "billedBetween") ??
    Reflect.get(trace, "billedBetween") ??
    Reflect.get(reports, "billedBetween");
  if (!isFunction(billing)) throw new Error(`${path} has no billedBetween in its meter, trace or reports`);
  if (!isFunction(compare.pointsOf))
    throw new Error(`${path} scores no weighted measures (pointsOf): a tree from before 21 October`);
  const rawWeights = asRecord(Reflect.get(compare, "WEIGHTS"));
  const num = (key: string, fallback: number) => (isNumber(rawWeights?.[key]) ? rawWeights[key] : fallback);
  const stepOf: unknown = Reflect.get(compare, "stepOf");
  const significant: unknown = Reflect.get(compare, "isSignificant") ?? Reflect.get(compare, "readsStep");
  if (!isFunction(stepOf) && !isFunction(significant))
    throw new Error(`${path} exports neither stepOf, isSignificant, nor readsStep in src/kernel/compare.ts`);
  const legacyPairs: unknown = Reflect.get(compare, "pairsOf");
  const splitMirrored: unknown = Reflect.get(compare, "splitMirroredAA");
  const signP: unknown = Reflect.get(compare, "signTestP");
  const regressionVeto: unknown = Reflect.get(compare, "hasMaterialRegression");
  const hasPrivateVeto =
    isFunction(Reflect.get(compare, "codeGains")) && isFunction(Reflect.get(compare, "isStepResult"));
  if (!isFunction(legacyPairs) && !isFunction(splitMirrored))
    throw new Error(`${path} exports neither pairsOf nor splitMirroredAA in src/kernel/compare.ts`);
  const climbData: unknown = isObject(climb) ? Reflect.get(climb, "climbReportData") : undefined;
  const changed = gitText(path, "status", "--porcelain", "--", "src") !== "";
  return {
    path,
    commit: `${gitText(path, "rev-parse", "--short", "HEAD")}${changed ? " with uncommitted changes under src" : ""}`,
    weights: { bill: num("bill", 0), validity: num("validity", 1), objective: num("objective", 1) },
    read: (file) => readTreeLog(log, file),
    lastReports: (events) => reports.lastReports(events),
    pairsReported: (events, report) => reports.pairsReported(events, report),
    pairsOf: (events, versions, sides, solves) => {
      if (isFunction(legacyPairs)) {
        const capped = sides.upTo === undefined ? events : events.slice(0, sides.upTo + 1);
        // SAFETY: historical worktrees export `pairsOf(events, versions, sides, solves): { pairs: Paired[] }`.
        const readLegacy = legacyPairs as (
          e: readonly LogEvent[],
          v: readonly string[],
          s: Sides,
          n: number,
        ) => { readonly pairs: Paired[] };
        return readLegacy(capped, versions, sides, solves).pairs;
      }
      const { old: harness, fresh: _f, halves: _h, ...scope } = sides;
      return compare.splitMirroredAA(events, versions, { harness, ...scope }, solves).pairs;
    },
    points: (pair) => ({ bill: 0, ...compare.pointsOf(pair) }),
    testP: (differences, method = "wilcoxon") =>
      method === "sign" && isFunction(signP)
        ? Number(Reflect.apply(signP, undefined, [differences]))
        : compare.wilcoxonP(differences),
    isSignificant: (differences, unbilled, level, method = "wilcoxon") => {
      if (!isFunction(stepOf)) {
        const args = method === "sign" ? [differences, level, "sign"] : [differences, level];
        return isFunction(significant) && Reflect.apply(significant, undefined, args) === true;
      }
      try {
        const frontier = unbilled === null ? { differences } : { differences, unbilled };
        return Reflect.apply(stepOf, undefined, [{ frontier, retained: UNMEASURED }, level]) === "step";
      } catch {
        return false;
      }
    },
    billedBetween: (events, from, to) => Number(Reflect.apply(billing, undefined, [events, from, to])),
    ...keyIfDefined(
      "hasMaterialRegression",
      isFunction(regressionVeto)
        ? (pairs: readonly Paired[]): boolean => Reflect.apply(regressionVeto, undefined, [pairs]) === true
        : hasPrivateVeto
          ? hasMaterialRegression
          : undefined,
    ),
    ...keyIfDefined("releaseControls", releaseControlsFrom(path, climbData)),
  };
}

export const FROM = "v0.8.0";
const HOUR = 3600;
const POINTS = 1000;
const NEAR = 1e-9;

export interface Mechanism {
  readonly name: string;
  score: (task: Task) => number;
  test?: (
    scores: readonly number[],
    level: number,
    tasks: readonly Task[],
    method?: StepTest,
    veto?: boolean,
  ) => boolean;
  guard?: (tasks: readonly Task[]) => boolean;
  readonly screen?: number | null | undefined;
}

const RESOURCES = {
  bill: ({ billed }: Solve) => billed,
  turns: ({ turns }: Solve) => turns,
  seconds: ({ seconds }: Solve) => seconds,
} as const;
type Resource = keyof typeof RESOURCES;

const CHOICES = {
  gain: ["share", "sign", "log"],
  when: ["always", "tied", "no-objective"],
  side: ["both", "cheaper", "dearer"],
  lead: ["any", "answers"],
  test: ["flip", "sign", "rank"],
  judge: ["tree", "off", "tiebreak", "weighted"],
  retained: ["in", "out"],
  unit: ["task", "family", "first", "cap2", "cap3"],
} as const;
type Choice = keyof typeof CHOICES;
const NUMBERS = ["validity", "objective", "bill", "turns", "seconds", "room", "floor", "untied"] as const;
const OPTIONAL = ["level", "screen", "mostBill", "mostTurns", "mostSeconds"] as const;
type Knobs = Readonly<
  Record<(typeof NUMBERS)[number], number> &
    Record<(typeof OPTIONAL)[number], number | null> & { [Key in Choice]: (typeof CHOICES)[Key][number] }
>;

export const TODAY: Knobs = {
  validity: 1,
  objective: 1,
  bill: 0,
  turns: 0,
  seconds: 0,
  room: TIE_TOLERANCE,
  floor: 1.25,
  untied: 0,
  level: null,
  screen: null,
  mostBill: null,
  mostTurns: null,
  mostSeconds: null,
  gain: "share",
  when: "always",
  side: "both",
  lead: "any",
  test: "rank",
  judge: "tree",
  retained: "in",
  unit: "task",
};

export const STANDARD = [
  "test=sign",
  "test=flip",
  "screen=6",
  "screen=8",
  "screen=10",
  "judge=off",
  "judge=tiebreak",
  "judge=weighted",
  "room=0",
  "room=0.05",
  "level=0.01",
  "untied=8",
  "retained=out",
  "unit=family",
  "unit=cap2",
  "mostBill=1.5",
] as const;

interface Panel {
  readonly name: string;
  readonly steps: ReadonlySet<Comparison>;
  readonly added: readonly Comparison[];
  readonly dropped: readonly Comparison[];
  readonly classes: Readonly<Record<"ahead" | "level" | "zero" | "behind", number>>;
  readonly starter: { readonly of: number; readonly reads: number };
  readonly aa: { readonly of: number; readonly powered: number; readonly steps: number };
  readonly moved: Readonly<Record<"tasks" | "lossToWin" | "winToLoss" | "tieToWin" | "tieToLoss", number>>;
  readonly repeat: { readonly signed: number; readonly same: number };
  readonly later: Readonly<Record<"same" | "other" | "none" | "unread", number>>;
  readonly ratios: Readonly<Record<Resource, number | null>>;
  readonly untied: number | null;
  readonly dollars: number;
  readonly hours: number;
  readonly screened: number;
}

export const won = (diffs: readonly number[]): number => diffs.filter((d) => d > 0).length;
export const lost = (diffs: readonly number[]): number => diffs.filter((d) => d < 0).length;
export const formatTally = (diffs: readonly number[]): string =>
  `${String(won(diffs))}-${String(lost(diffs))}-${String(diffs.length - won(diffs) - lost(diffs))}`;

function objectiveGain(knobs: Knobs, task: Task, one: number | null, other: number | null): number {
  if (task.direction === null) return 0;
  const gain = objectiveScoreDelta(
    { direction: task.direction, ...keyIfDefined("scale", task.scale) },
    one,
    other,
  );
  if (Math.abs(gain) < knobs.room) return 0;
  if (knobs.gain === "sign") return Math.sign(gain);
  if (knobs.gain === "log") {
    return Math.sign(gain) * Math.min(1, -Math.log2(Math.max(1 - Math.abs(gain), NEAR)));
  }
  return gain;
}

function resourceGain(knobs: Knobs, fresh: number | null, old: number | null): number {
  if (fresh === null || old === null || fresh <= 0 || old <= 0) return 0;
  const ratio = Math.log2(old / fresh);
  if (Math.abs(ratio) < Math.log2(knobs.floor) - NEAR) return 0;
  if ((knobs.side === "cheaper" && ratio < 0) || (knobs.side === "dearer" && ratio > 0)) return 0;
  return Math.max(-1, Math.min(1, ratio));
}

function pairedForJudge(task: Task, mode: Knobs["judge"]): Paired {
  const base = paired(task);
  if (mode === "tree" || base.judged === undefined) return base;
  if (mode === "off") {
    const { judged: _dropped, ...plain } = base;
    return plain;
  }
  const { weights, votes } = base.judged;
  if (weights.code === 0) return base;
  const next: JudgeWeights =
    mode === "tiebreak"
      ? { code: weights.code, judge: weights.judge, step: TIE_BREAK_STEP, tieBreak: true }
      : { code: weights.code, judge: weights.judge, step: JUDGE_STEP };
  return { ...base, judged: { weights: next, votes } };
}

function partsOf(task: Task, knobs: Knobs) {
  const sums = { objective: 0, bill: 0, turns: 0, seconds: 0 };
  for (const fresh of task.fresh) {
    for (const old of task.old) {
      if (!fresh.valid || !old.valid) continue;
      sums.objective += objectiveGain(knobs, task, fresh.measure, old.measure);
      for (const [name, pick] of Object.entries(RESOURCES)) {
        // SAFETY: the keys of `RESOURCES` are `Resource`, and `sums` holds each.
        sums[name as Resource] += resourceGain(knobs, pick(fresh), pick(old));
      }
    }
  }
  const each = POINTS / Math.max(1, task.fresh.length * task.old.length);
  const pair = pairedForJudge(task, knobs.judge);
  const { validity, objective } = pointsOf(pair);
  const curved = pair.judged === undefined && (knobs.room !== TIE_TOLERANCE || knobs.gain !== "share");
  return {
    answers:
      validity * knobs.validity +
      (curved ? sums.objective * knobs.objective * each : objective * knobs.objective),
    resources: (sums.bill * knobs.bill + sums.turns * knobs.turns + sums.seconds * knobs.seconds) * each,
  };
}

function scoreOf(task: Task, knobs: Knobs): number {
  if (task.retained && knobs.retained === "out") return 0;
  const { answers, resources } = partsOf(task, knobs);
  const counts =
    knobs.when === "always" ||
    (knobs.when === "tied" && wholePoints(answers) === 0) ||
    (knobs.when === "no-objective" && task.direction === null);
  return wholePoints(answers + (counts ? resources : 0));
}

function ratioOf(tasks: readonly Task[], resource: Resource): number | null {
  const pick = RESOURCES[resource];
  const usable = tasks.filter(({ old, fresh }) =>
    [...old, ...fresh].every((s) => s.valid && pick(s) !== null),
  );
  const sum = (solves: readonly Solve[]) => solves.reduce((all, s) => all + (pick(s) ?? 0), 0);
  const [fresh, old] = [
    usable.reduce((all, t) => all + sum(t.fresh), 0),
    usable.reduce((all, t) => all + sum(t.old), 0),
  ];
  return fresh > 0 && old > 0 ? fresh / old : null;
}

function unitsOf(scores: readonly number[], tasks: readonly Task[], unit: Knobs["unit"]): number[] {
  if (unit === "task") return [...scores];
  const kin = Map.groupBy(scores, (_, at) => tasks[at]?.family ?? `task ${String(at)}`);
  if (unit === "cap2" || unit === "cap3") {
    return [...kin.values()].flatMap((each) => each.slice(0, unit === "cap2" ? 2 : 3));
  }
  return [...kin.values()].map((each) =>
    unit === "first" ? (each[0] ?? 0) : wholePoints(each.reduce((all, o) => all + o, 0) / each.length),
  );
}

export function knobbed(knobs: Knobs, name: string): Mechanism {
  const pOf = (scores: readonly number[]) =>
    knobs.test === "sign" ? signTestP(scores) : knobs.test === "flip" ? signFlipP(scores) : wilcoxonP(scores);
  const ceilings = [
    ["bill", knobs.mostBill],
    ["turns", knobs.mostTurns],
    ["seconds", knobs.mostSeconds],
  ] as const;
  return {
    name,
    score: (task) => scoreOf(task, knobs),
    test: (scores, level, tasks) => {
      const units = unitsOf(scores, tasks, knobs.unit);
      const lead =
        knobs.lead === "any" ||
        tasks.reduce((all, t) => all + Math.sign(wholePoints(partsOf(t, knobs).answers)), 0) > 0;
      return (
        units.filter((o) => o !== 0).length >= knobs.untied && pOf(units) <= (knobs.level ?? level) && lead
      );
    },
    guard: (tasks) =>
      ceilings.every(([resource, most]) => most === null || (ratioOf(tasks, resource) ?? 0) <= most),
    screen: knobs.screen,
  };
}

export function knobsOf(spec: string, die: (why: string) => never): Knobs {
  const entries = spec.split(",").map((part): [string, string | number] => {
    const [key = "", value = ""] = part.split("=");
    if (key in CHOICES) {
      // SAFETY: `key in CHOICES` holds here.
      const allowed: readonly string[] = CHOICES[key as Choice];
      if (allowed.includes(value)) return [key, value];
      return die(`${key} takes ${allowed.join(", ")}; got ${value}`);
    }
    const known: readonly string[] = [...NUMBERS, ...OPTIONAL];
    if (!known.includes(key)) {
      return die(`no knob ${key}: the knobs are ${[...known, ...Object.keys(CHOICES)].join(", ")}`);
    }
    const number = Number(value);
    if (value === "" || !Number.isFinite(number) || number < 0) {
      return die(`${key} takes a number from 0 up; got ${value}`);
    }
    return [key, number];
  });
  // SAFETY: each entry's key and value were checked above against `CHOICES`, `NUMBERS`, and `OPTIONAL`.
  return { ...TODAY, ...(Object.fromEntries(entries) as Partial<Knobs>) };
}

export function treeMechanism(tree: Tree, name: string): Mechanism {
  const answers = (task: Task) => {
    const { validity, objective } = tree.points(paired(task));
    return wholePoints(validity + objective);
  };
  return {
    name,
    score: (task) => {
      const { validity, objective, bill } = tree.points(paired(task));
      return wholePoints(validity + objective + bill);
    },
    test: (scores, level, tasks, method, veto = true) =>
      !(
        veto &&
        method === "sign" &&
        tasks.some((t) => t.judged !== undefined) &&
        tree.hasMaterialRegression?.(tasks.map(paired)) === true
      ) && tree.isSignificant(scores, tasks.map(answers), level, method),
  };
}

export function isScreenedOut(
  mechanism: Mechanism,
  tasks: readonly Task[],
  scores: readonly number[] = tasks.map(mechanism.score),
  method: StepTest = "wilcoxon",
): boolean {
  const screen = mechanism.screen;
  if (screen == null || screen <= 0) return false;
  if (tasks.length <= screen || tasks.length < SCREEN_MIN_TASKS) return false;
  return isScreenLosing(scores.slice(0, screen), method);
}

function readOf(mechanism: Mechanism, tasks: readonly Task[], level: number, method?: StepTest) {
  const test =
    mechanism.test ??
    ((scores: readonly number[], at: number, _tasks: readonly Task[], how?: StepTest) =>
      isSignificant(scores, at, how));
  const scores = tasks.map(mechanism.score);
  return {
    scores,
    screened: isScreenedOut(mechanism, tasks, scores, method),
    up: test(scores, level, tasks, method, true),
    down: test(
      scores.map((o) => -o),
      level,
      tasks.map(swapped),
      method,
      false,
    ),
  };
}

const stepsUnder = (mechanism: Mechanism, candidates: readonly Comparison[]) =>
  new Set(
    candidates.filter(({ tasks, level, test, dearer }) => {
      const read = readOf(mechanism, tasks, level, test);
      return dearer !== true && !read.screened && read.up && (mechanism.guard?.(tasks) ?? true);
    }),
  );

function repeatOf(mechanism: Mechanism, candidates: readonly Comparison[]) {
  let [signed, same] = [0, 0];
  for (const { tasks } of candidates) {
    if (tasks.length === 0 || tasks.some(({ old, fresh }) => old.length < 2 || fresh.length < 2)) continue;
    const at = (index: number) =>
      tasks.map((task): Task => ({
        ...task,
        old: task.old.slice(index, index + 1),
        fresh: task.fresh.slice(index, index + 1),
      }));
    const [one, other] = [at(0), at(1)];
    for (const [i, task] of one.entries()) {
      const [first, second] = [mechanism.score(task), mechanism.score(other[i] ?? task)];
      if (first === 0 || second === 0) continue;
      signed += 1;
      same += Math.sign(first) === Math.sign(second) ? 1 : 0;
    }
  }
  return { signed, same };
}

function panelOf(mechanism: Mechanism, base: Mechanism, comparisons: readonly Comparison[]): Panel {
  const candidates = comparisons.filter(({ kind }) => kind === "candidate");
  const starters = comparisons.filter(({ kind }) => kind === "starter");
  const controls = comparisons.filter(({ aa }) => aa.length > 0);
  const [steps, baseSteps] = [stepsUnder(mechanism, candidates), stepsUnder(base, candidates)];
  const added = candidates.filter((o) => steps.has(o) && !baseSteps.has(o));
  const poweredReads = controls.flatMap(({ aa, level, test }) => {
    const read = readOf(mechanism, aa, level, test);
    const abs = read.scores.map(Math.abs);
    const aligned = aa.map((task, at) => ((read.scores[at] ?? 0) < 0 ? swapped(task) : task));
    return (mechanism.test ? mechanism.test(abs, level, aligned, test) : isSignificant(abs, level, test))
      ? [read]
      : [];
  });
  const ratio = (resource: Resource) =>
    median([...steps].flatMap(({ tasks }) => ratioOf(tasks, resource) ?? [])) ?? null;
  let [dollars, seconds, screened] = [0, 0, 0];
  for (const { tasks, test } of candidates) {
    const cut = isScreenedOut(mechanism, tasks, undefined, test);
    if (cut) screened += 1;
    const ran = cut && mechanism.screen != null ? tasks.slice(0, mechanism.screen) : tasks;
    for (const solve of ran.flatMap(({ old, fresh }) => [...old, ...fresh])) {
      dollars += solve.billed ?? 0;
      seconds += solve.seconds ?? 0;
    }
  }
  const moved = { tasks: 0, lossToWin: 0, winToLoss: 0, tieToWin: 0, tieToLoss: 0 };
  for (const task of comparisons.flatMap(({ tasks }) => tasks)) {
    const [was, now] = [base.score(task), mechanism.score(task)];
    moved.tasks += was === now ? 0 : 1;
    moved.lossToWin += was < 0 && now > 0 ? 1 : 0;
    moved.winToLoss += was > 0 && now < 0 ? 1 : 0;
    moved.tieToWin += was === 0 && now > 0 ? 1 : 0;
    moved.tieToLoss += was === 0 && now < 0 ? 1 : 0;
  }
  const classes = { ahead: 0, level: 0, zero: 0, behind: 0 };
  const later = { same: 0, other: 0, none: 0, unread: 0 };
  for (const { tasks, fresh, after } of added) {
    const scores = tasks.map(base.score);
    const [ahead, behind] = [won(scores), lost(scores)];
    if (ahead === 0 && behind === 0) classes.zero += 1;
    else if (behind > ahead) classes.behind += 1;
    else if (behind === ahead) classes.level += 1;
    else classes.ahead += 1;
    if (after.promoted.includes(fresh)) later.same += 1;
    else if (after.promoted.length > 0) later.other += 1;
    else if (after.readings > 0) later.none += 1;
    else later.unread += 1;
  }
  return {
    name: mechanism.name,
    steps,
    added,
    dropped: candidates.filter((o) => baseSteps.has(o) && !steps.has(o)),
    classes,
    starter: {
      of: starters.length,
      reads: starters.filter(({ tasks, level, test }) => readOf(mechanism, tasks, level, test).down).length,
    },
    aa: { of: controls.length, powered: poweredReads.length, steps: poweredReads.filter((r) => r.up).length },
    moved,
    repeat: repeatOf(mechanism, candidates),
    later,
    ratios: { bill: ratio("bill"), turns: ratio("turns"), seconds: ratio("seconds") },
    untied: median([...steps].map(({ tasks }) => tasks.map(mechanism.score).filter((o) => o !== 0).length)),
    dollars,
    hours: seconds / HOUR,
    screened,
  };
}

const pad = (text: string, width: number) => text.padStart(width);
const two = (v: number | null) => (v === null ? "-" : v.toFixed(2));
const share = (some: number, of: number) => (of === 0 ? "-" : (some / of).toFixed(2));

function panelLines(panels: readonly Panel[], comparisons: readonly Comparison[]): string[] {
  const width = Math.max(10, ...panels.map(({ name }) => name.length));
  const candidates = comparisons.filter(({ kind }) => kind === "candidate").length;
  return [
    `steps of ${String(candidates)} candidate comparisons; + and - against the first row; A/A is one-sided false steps of powered A/As (of all), with the 95% exact bound; bill, turns and secs are the new side over the reference in the comparisons it steps on`,
    `${"mechanism".padEnd(width)} steps   +   - | ahead lvl 0-0 bhd | starter  A/A (powered) | repeat | bill turns  secs | $/step h/step untied`,
    ...panels.map(
      ({ name, steps, added, dropped, classes, starter, aa, repeat, ratios, untied, dollars, hours }) => {
        const per = (total: number) => (steps.size === 0 ? "-" : (total / steps.size).toFixed(1));
        return [
          `${name.padEnd(width)} ${pad(String(steps.size), 5)} ${pad(`+${String(added.length)}`, 3)} ${pad(`-${String(dropped.length)}`, 3)}`,
          `${pad(String(classes.ahead), 5)} ${pad(String(classes.level), 3)} ${pad(String(classes.zero), 3)} ${pad(String(classes.behind), 3)}`,
          `${pad(`${String(starter.reads)}/${String(starter.of)}`, 7)} ${pad(`${String(aa.steps)}/${String(aa.powered)}`, 5)} ${pad(`(${String(aa.of)})`, 5)} ${pad(`${(100 * upperBound(aa.steps, aa.powered)).toFixed(1)}%`, 6)}`,
          pad(share(repeat.same, repeat.signed), 6),
          `${pad(two(ratios.bill), 4)} ${pad(two(ratios.turns), 5)} ${pad(two(ratios.seconds), 5)}`,
          `${pad(per(dollars), 6)} ${pad(per(hours), 6)} ${pad(untied === null ? "-" : String(untied), 6)}`,
        ].join(" | ");
      },
    ),
  ];
}

function detailLines(panels: readonly Panel[], comparisons: readonly Comparison[]): string[] {
  const candidates = comparisons.filter(({ kind }) => kind === "candidate");
  const packs = [...new Set(candidates.map(({ pack }) => pack))].toSorted();
  const width = Math.max(10, ...panels.map(({ name }) => name.length));
  const settled = candidates.filter(({ confirmed }) => confirmed !== null);
  const held = (some: readonly Comparison[]) =>
    `${String(some.filter(({ confirmed }) => confirmed === true).length)}/${String(some.length)}`;
  const groups = ["all", ...packs.filter((p) => settled.some((o) => o.pack === p))];
  return [
    "",
    `steps by pack, of ${packs.map((p) => `${p} ${String(candidates.filter((o) => o.pack === p).length)}`).join(", ")}`,
    `${"mechanism".padEnd(width)} ${packs.map((p) => pad(p, Math.max(p.length, 3))).join(" ")}`,
    ...panels.map(
      ({ name, steps }) =>
        `${name.padEnd(width)} ${packs.map((p) => pad(String([...steps].filter((o) => o.pack === p).length), Math.max(p.length, 3))).join(" ")}`,
    ),
    "",
    "promotions on record with a starter read, confirmed/of: those the row steps on, then those it does not",
    `${"mechanism".padEnd(width)} ${groups.map((g) => pad(g, Math.max(g.length, 11))).join(" ")}`,
    ...panels.map(
      ({ name, steps }) =>
        `${name.padEnd(width)} ${groups
          .map((g) => {
            const some = settled.filter((o) => g === "all" || o.pack === g);
            const kept = some.filter((o) => steps.has(o));
            return pad(
              `${held(kept)} ${held(some.filter((o) => !kept.includes(o)))}`,
              Math.max(g.length, 11),
            );
          })
          .join(" ")}`,
    ),
    "",
    "tasks moved against the first row; what became of each added step (the harness promoted later, another, none though read again, nothing read after)",
    `${"mechanism".padEnd(width)}  moved  L>W  W>L  T>W  T>L | same other none unread | added shared with the row above`,
    ...panels.map(({ name, moved, later, added }, at) => {
      const above = panels[at - 1]?.added ?? [];
      return [
        `${name.padEnd(width)} ${pad(String(moved.tasks), 6)} ${pad(String(moved.lossToWin), 4)} ${pad(String(moved.winToLoss), 4)} ${pad(String(moved.tieToWin), 4)} ${pad(String(moved.tieToLoss), 4)}`,
        `${pad(String(later.same), 4)} ${pad(String(later.other), 5)} ${pad(String(later.none), 4)} ${pad(String(later.unread), 6)}`,
        `${String(added.filter((o) => above.includes(o)).length)} of ${String(added.length)} (above ${String(above.length)})`,
      ].join(" | ");
    }),
    ...(panels.some(({ screened }) => screened > 0)
      ? [
          "",
          "stage-1 futility screening against the first row's spend and solve hours",
          ...panels
            .filter(({ screened }) => screened > 0)
            .map(({ name, screened, dollars, hours, dropped }) => {
              const baseDollars = panels[0]?.dollars ?? 0;
              const savedDollars = Math.max(0, baseDollars - dollars);
              const savedHours = Math.max(0, (panels[0]?.hours ?? 0) - hours);
              const pct = baseDollars > 0 ? `${((100 * savedDollars) / baseDollars).toFixed(1)}%` : "-";
              return `  ${name.padEnd(width)} screened ${String(screened)}/${String(candidates.length)}, dropped ${String(dropped.length)} steps, saved $${savedDollars.toFixed(1)} (${pct}) and ${savedHours.toFixed(1)} h`;
            }),
        ]
      : []),
  ];
}

function splitLines(
  panels: readonly Panel[],
  comparisons: readonly Comparison[],
  time: number,
  label: string,
) {
  const candidates = comparisons.filter(({ kind }) => kind === "candidate");
  const [before, since] = [
    candidates.filter(({ opened }) => opened < time),
    candidates.filter(({ opened }) => opened >= time),
  ];
  const shared = [...new Set(candidates.map(({ pack }) => pack))].filter(
    (p) => before.some((o) => o.pack === p) && since.some((o) => o.pack === p),
  );
  const pooled = candidates.filter(({ pack }) => shared.includes(pack));
  const rate = (steps: ReadonlySet<Comparison>, side: readonly Comparison[]) => {
    let all = 0;
    for (const p of shared) {
      const mine = side.filter((o) => o.pack === p);
      const weight = pooled.filter((o) => o.pack === p).length / Math.max(1, pooled.length);
      all += (mine.filter((o) => steps.has(o)).length / Math.max(1, mine.length)) * weight;
    }
    return all;
  };
  const raw = (steps: ReadonlySet<Comparison>, side: readonly Comparison[]) =>
    share(side.filter((o) => steps.has(o)).length, side.length);
  return [
    "",
    `step rate before and from ${label} (${String(before.length)}, ${String(since.length)}), raw, then at the pooled mix of ${shared.join(", ")}`,
    ...panels.map(
      ({ name, steps }) =>
        `  ${name}: ${raw(steps, before)} ${raw(steps, since)}; ${rate(steps, before).toFixed(2)} ${rate(steps, since).toFixed(2)}`,
    ),
  ];
}

async function fileMechanisms(args: CommandArgs): Promise<Mechanism[]> {
  const found: Mechanism[] = [];
  for (const file of args.list("mechanism")) {
    // SAFETY: the check below refuses an export without a name and a score.
    const { default: exported } = (await import(resolve(file))) as { default: Mechanism | Mechanism[] };
    for (const one of Array.isArray(exported) ? exported : [exported]) {
      if (!isString(one?.name) || !isFunction(one.score))
        return args.die(`${file} must export a mechanism with a name and a score`);
      found.push(one);
    }
  }
  return found;
}

export async function panelMain(args: CommandArgs, tree: Tree, base: Mechanism): Promise<number> {
  const { comparisons: read, unread } = await recordOf({
    file: args.value("record"),
    home: args.value("logs"),
    names: args.list("name"),
    from: timeOf(args.value("from") ?? FROM),
    refresh: args.flag("refresh"),
  });
  const comparisons = once(read);
  const { die } = args;
  const tried = args
    .list("try")
    .flatMap((spec) => (spec === "standard" ? STANDARD : [spec]))
    .map((spec) => knobbed(knobsOf(spec, die), spec));
  const others = await Promise.all(
    args.list("against").map(async (path) => treeMechanism(await loadTree(resolve(path)), path)),
  );
  const asked = [...tried, ...(await fileMechanisms(args)), ...others];
  const mechanisms = [
    base,
    ...(asked.length > 0 ? asked : STANDARD.map((spec) => knobbed(knobsOf(spec, die), spec))),
  ];
  const panels = mechanisms.map((m) => panelOf(m, base, comparisons));
  const knobs = knobbed(TODAY, "knobs");
  const allTasks = comparisons.flatMap(({ tasks, aa }) => [...tasks, ...aa]);
  const differ = allTasks.filter((t) => knobs.score(t) !== base.score(t)).length;
  const otherwise = comparisons.filter(
    ({ kind, tasks, level, test, dearer, reading }) =>
      kind === "candidate" &&
      (dearer !== true && readOf(base, tasks, level, test).up) !== (reading === "step"),
  ).length;
  const split = args.value("split");
  const named = args.flag("named")
    ? panels.flatMap((panel, at) => {
        const m = mechanisms[at] ?? base;
        const row = (sign: string, { campaign, session, tasks, after }: Comparison) =>
          `  ${sign} ${campaign} ${session}: ${formatTally(tasks.map(base.score))} by the tree, ${formatTally(tasks.map(m.score))} here; later promotions ${String(after.promoted.length)}, later readings ${String(after.readings)}`;
        const rows = [...panel.added.map((o) => row("+", o)), ...panel.dropped.map((o) => row("-", o))];
        return rows.length === 0 ? [] : ["", panel.name, ...rows];
      })
    : [];
  console.log(
    [
      `tree ${tree.path} at ${tree.commit}`,
      `knobs at today's values against the tree's score: ${String(allTasks.length)} tasks, ${String(differ)} differ${differ === 0 ? "" : ": rows of knobs are not read from the tree's rule"}`,
      `candidates the tree reads otherwise than their report did, under the rule of their own day: ${String(otherwise)}`,
      `comparisons ${String(comparisons.length)} (${String(read.length - comparisons.length)} fork copies dropped), campaigns not read ${String(unread.length)}${unread.length === 0 ? "" : `: ${unread.join("; ")}`}`,
      "",
      ...panelLines(panels, comparisons),
      ...detailLines(panels, comparisons),
      ...(split === null ? [] : splitLines(panels, comparisons, timeOf(split), split)),
      ...named,
    ].join("\n"),
  );
  return 0;
}
