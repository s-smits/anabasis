/**
 * A campaign's setting: solver, limits, target and rollouts recorded once in the log so every
 * command runs under the same condition.
 */
import { clampThinkingLevel, type ThinkingLevel } from "@earendil-works/pi-ai";
import { THINKING_LEVELS } from "@earendil-works/pi-ai/providers/model-schema";
import type { Limits } from "#src/kernel/condition.ts";
import { STARTED } from "#src/campaign/comparison.ts";
import { append, eventsOf, type LogEvent } from "#src/kernel/log.ts";
import { SIZE } from "#src/kernel/size.ts";
import type { solverLast } from "#src/kernel/solves.ts";
import { asRecord, isNumber, isString } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { sameJsonValue } from "#src/meta/stable-json.ts";
import { modelNamed } from "../m0/stored-sweep.ts";
import { LIMITS } from "./campaign.ts";

export interface NamedSolver {
  readonly model: string;
  readonly effort: ThinkingLevel;
  readonly window?: number;
}

export interface Recorded {
  readonly solver: { readonly model: string; readonly effort: string; readonly window?: number } | null;
  readonly minutes: number;
  readonly modelTurns: number | null;
  readonly target: number;
  readonly solves: number;
}

type SettingFlags = Readonly<Partial<Record<keyof typeof SETTING_OPTIONS | "target", string | undefined>>>;

export interface AskedSetting {
  readonly named: { readonly solver: NamedSolver | undefined; readonly limits: Limits };
  readonly target: number;
  readonly solves: number;
  readonly record: Recorded | null;
}

const KIND = "campaign.setting";
const UNLIMITED = "unlimited";

export const SETTING_OPTIONS = {
  solver: { type: "string" },
  "solver-effort": { type: "string" },
  "solver-window": { type: "string" },
  "solve-minutes": { type: "string" },
  "solve-model-turns": { type: "string" },
  solves: { type: "string" },
} as const;

const { modelTurns: budgeted, ...UNTURNED } = LIMITS;
const SETTING_DEFAULTS = {
  "solver-effort": "high",
  "solve-minutes": String(LIMITS.wallSeconds / 60),
  "solve-model-turns": String(budgeted),
} as const;

const PARTS: readonly {
  readonly of: keyof Recorded;
  readonly flag: string;
  readonly said: (record: Recorded) => string | null;
}[] = [
  {
    of: "solver",
    flag: "--solver",
    said: ({ solver }) =>
      solver === null
        ? null
        : `--solver ${solver.model} --solver-effort ${solver.effort}${solver.window === undefined ? "" : ` --solver-window ${String(solver.window)}`}`,
  },
  { of: "minutes", flag: "--solve-minutes", said: ({ minutes }) => `--solve-minutes ${String(minutes)}` },
  {
    of: "modelTurns",
    flag: "--solve-model-turns",
    said: ({ modelTurns }) => (modelTurns === null ? null : `--solve-model-turns ${String(modelTurns)}`),
  },
  { of: "target", flag: "--target", said: ({ target }) => `--target ${String(target)}` },
  { of: "solves", flag: "--solves", said: ({ solves }) => `--solves ${String(solves)}` },
];

const wholeNamed = (name: string, flag: string | undefined, why: string): number => {
  const count = Number(flag);
  if (!Number.isInteger(count) || count < 1) throw new Error(`--${name} ${String(flag)}: ${why}`);
  return count;
};

export const targetNamed = (flag: string): number =>
  wholeNamed("target", flag, "the tasks to score are a whole number of at least one");

const defined = (values: SettingFlags): SettingFlags =>
  Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));

export function settingNamed(values: SettingFlags): AskedSetting["named"] {
  const given = { ...SETTING_DEFAULTS, ...defined(values) };
  const minutes = wholeNamed(
    "solve-minutes",
    given["solve-minutes"],
    "a solve's wall is a whole number of minutes, at least one",
  );
  const named = given["solve-model-turns"];
  const modelTurns =
    named === UNLIMITED
      ? undefined
      : wholeNamed(
          "solve-model-turns",
          named,
          `a solve's model turns are a whole number of at least one, or ${UNLIMITED}`,
        );
  const window =
    given["solver-window"] === undefined
      ? undefined
      : wholeNamed(
          "solver-window",
          given["solver-window"],
          "a solver's compaction window is a whole number of tokens",
        );
  const asked = THINKING_LEVELS.find((level) => level === given["solver-effort"]);
  if (asked === undefined) {
    throw new Error(`--solver-effort ${given["solver-effort"]}: one of ${THINKING_LEVELS.join(", ")}`);
  }
  const wallSeconds = minutes * 60;
  const clamped = given.solver === undefined ? asked : clampThinkingLevel(modelNamed(given.solver), asked);
  return {
    solver:
      given.solver === undefined
        ? undefined
        : {
            model: given.solver,
            effort: clamped === "off" ? asked : clamped,
            ...keyIfDefined("window", window),
          },
    limits: {
      ...UNTURNED,
      wallSeconds,
      ...commandSeconds(wallSeconds),
      ...keyIfDefined("modelTurns", modelTurns),
    },
  };
}

export function recordedSetting(events: readonly LogEvent[]): Recorded | null {
  const { solver, minutes, turns, modelTurns, target, solves } =
    eventsOf(events, KIND).at(-1)?.event.data ?? {};
  const by = asRecord(solver);
  if (isNumber(turns) && turns !== LIMITS.turns) {
    throw new Error(
      `the campaign's setting was recorded with ${String(turns)} prompts a solve, and this source gives every solve ${String(LIMITS.turns)}: no tally on record speaks for it. Run it from the commit it was recorded at`,
    );
  }
  const whole =
    isNumber(minutes) &&
    isNumber(target) &&
    (modelTurns === null || isNumber(modelTurns)) &&
    (solver === null ||
      (isString(by?.model) && isString(by.effort) && (by.window === undefined || isNumber(by.window))));
  if (!whole) return null;
  const lastSolves = eventsOf(events, STARTED).at(-1)?.event.data.solves;
  return {
    solver:
      isString(by?.model) && isString(by.effort)
        ? {
            model: by.model,
            effort: by.effort,
            ...keyIfDefined("window", isNumber(by.window) ? by.window : undefined),
          }
        : null,
    minutes,
    modelTurns,
    target,
    solves: isNumber(solves) ? solves : isNumber(lastSolves) ? lastSolves : SIZE.solves,
  };
}

export function settingAsked(values: SettingFlags, recorded: Recorded | null): AskedSetting {
  const flags: SettingFlags =
    recorded === null
      ? defined(values)
      : {
          ...keyIfDefined("solver", recorded.solver?.model),
          ...keyIfDefined("solver-effort", recorded.solver?.effort),
          ...keyIfDefined(
            "solver-window",
            recorded.solver?.window === undefined ? undefined : String(recorded.solver.window),
          ),
          "solve-minutes": String(recorded.minutes),
          "solve-model-turns": recorded.modelTurns === null ? UNLIMITED : String(recorded.modelTurns),
          target: String(recorded.target),
          solves: String(recorded.solves),
          ...defined(values),
        };
  const named = settingNamed(flags);
  const asked: Recorded = {
    solver: named.solver === undefined ? null : { ...named.solver },
    minutes: named.limits.wallSeconds / 60,
    modelTurns: named.limits.modelTurns ?? null,
    target: targetNamed(flags.target ?? String(SIZE.tasks)),
    solves: wholeNamed(
      "solves",
      flags.solves ?? String(SIZE.solves),
      "the solves a side are a whole number of at least one",
    ),
  };
  const moved = recorded === null ? [] : PARTS.filter(({ of }) => !sameJsonValue(asked[of], recorded[of]));
  if (recorded !== null && moved.length > 0) {
    const was = moved.flatMap(({ said }) => said(recorded) ?? []);
    const without = moved.flatMap(({ flag, said }) => (said(recorded) === null ? [flag] : []));
    const recordedAs = [
      ...(was.length === 0 ? [] : [`as ${was.join(", ")}`]),
      ...(without.length === 0 ? [] : [`with no ${without.join(", ")}`]),
    ].join(" and ");
    throw new Error(
      `${moved.flatMap(({ said }) => said(asked) ?? []).join(", ")} names another setting than the campaign's, which was recorded ${recordedAs}. A campaign's setting is recorded once and every command runs under it: drop the flag. Another setting is another campaign`,
    );
  }
  return { named, target: asked.target, solves: asked.solves, record: recorded === null ? asked : null };
}

export function keepSetting(log: string, { record }: Pick<AskedSetting, "record">): void {
  if (record === null) return;
  const { solver, ...rest } = record;
  append(log, KIND, { ...rest, solver: solver === null ? null : { ...solver } });
}

export function commandSeconds(wallSeconds: number): Pick<Limits, "shellDefaultSeconds" | "shellMaxSeconds"> {
  const held = (most: number, share: number) => Math.max(1, Math.min(most, Math.floor(wallSeconds / share)));
  return {
    shellDefaultSeconds: held(LIMITS.shellDefaultSeconds, 4),
    shellMaxSeconds: held(LIMITS.shellMaxSeconds, 2),
  };
}

export function firstRecord(
  asked: Pick<AskedSetting, "record">,
  named: {
    readonly solver?: { readonly model: string; readonly effort: string } | undefined;
    readonly limits: Limits;
  },
  ran: ReturnType<typeof solverLast>,
): string | undefined {
  if (asked.record === null || ran === null) return undefined;
  const { solver, limits } = named;
  if (
    (solver === undefined || (solver.model === ran.model && solver.effort === ran.effort)) &&
    limits.wallSeconds === ran.limits.wallSeconds &&
    limits.modelTurns === ran.limits.modelTurns
  ) {
    return undefined;
  }
  const was = [
    `--solver ${ran.model} --solver-effort ${ran.effort}`,
    `--solve-minutes ${String(ran.limits.wallSeconds / 60)}`,
    ...(ran.limits.modelTurns === undefined ? [] : [`--solve-model-turns ${String(ran.limits.modelTurns)}`]),
  ].join(" ");
  return `the campaign's log records no setting yet, and this command names another than its last test-side solves ran under, which was ${was}. Name that setting, which is then recorded as the campaign's; another setting is another campaign (tools/campaign/setting.ts)`;
}
