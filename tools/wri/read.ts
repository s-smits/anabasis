import { resetOf } from "#src/kernel/solve.ts";
import { executedTasks } from "#src/campaign/comparison.ts";
import { comparisonsOf } from "#src/campaign/state.ts";
import { short } from "#src/campaign/move.ts";
import { campaignOf, type CampaignStep, nextBound, openSteps } from "#src/campaign/summary.ts";
import { differenceOf, isSignificant, scoresIn, testOf } from "#src/kernel/compare.ts";
import type { Condition } from "#src/kernel/condition.ts";
import { eventsOf, type LogEvent } from "#src/kernel/log.ts";
import { billedAll, costLine, spendOf } from "#src/kernel/meter.ts";
import { asRecord, isNumber, isString, type JsonValue } from "#src/meta/json-shape.ts";
import { countBy } from "#src/meta/tally.ts";
import { plural } from "#src/meta/text.ts";
import {
  admittedCost,
  BUILD_END,
  count,
  emit,
  emitIf,
  EXAM_END,
  EXAM_START,
  FILE_WRITERS,
  fired,
  indexOf,
  instrumentTriggers,
  items,
  measured,
  practiceOf,
  REPORTED,
  share,
  SMALL_DEADLINE_SHARE,
  strings,
  tally,
  tallyOf,
  taskTriggers,
  TEST,
  text,
  unprobedEarned,
} from "./folds.ts";
import type { Build, Index, Solve, Trigger } from "./folds.ts";
import { safeguardTriggers } from "./climb.ts";
import { componentTriggers } from "./components.ts";
import {
  continuityTriggers,
  costTriggers,
  deadlineTriggers,
  hoursLine,
  modelSignals,
  runTriggers,
  signalTriggers,
} from "./signals.ts";
import { gamingTriggers } from "./names.ts";
import { judgeDecisions, promotionTriggers, testedOf } from "./promotion.ts";
import type { Receipt } from "../runs/receipt.ts";

export interface Overview {
  readonly rows: readonly {
    readonly id: string;
    readonly title: string;
    readonly lines: readonly string[];
  }[];
  readonly triggers: readonly Trigger[];
}

type PracticeCandidate = { readonly harness: string; readonly began: number } & (
  | { readonly origin: "frozen" }
  | { readonly origin: "comparison"; readonly id: string; readonly reported: boolean }
);

const FEW_CALLS = 3;

function practiceTriggers(
  log: Index,
  build: Build,
  round: {
    readonly changed: boolean;
    readonly read: readonly PracticeCandidate[];
    readonly practice: readonly Solve[];
    readonly scoring: readonly Solve[];
    readonly exposed: ReadonlySet<string>;
  },
  wonTasks: ReadonlySet<string>,
): Trigger[] {
  const { session, finished } = build;
  const { changed, read } = round;
  const lastPractice = round.practice.at(-1);
  const unpractised = read.flatMap((c) => {
    const prior = round.practice.filter((s) => s.index < c.began);
    if (prior.some((s) => s.harness === c.harness)) {
      return [];
    }
    const last = prior.at(-1);
    const origin =
      c.origin === "frozen"
        ? "frozen at session end; no comparison uses it"
        : c.reported
          ? `reported comparison ${c.id}`
          : `comparison ${c.id} begun without a report`;
    return [
      fired(
        "FINAL BYTES NEVER PRACTISED",
        `${session}: no practice solve ran under ${short(c.harness)}, ${origin}; ${last === undefined ? "no earlier practice solve" : `the last ran under ${short(last.harness)}`}`,
      ),
    ];
  });
  const ended = finished === null ? "not finished by the log's last event" : text(finished.ended);
  const fails = round.practice.filter((s) => s.outcome === "fail");
  const older = new Set(log.solves.flatMap((s) => (s.index < build.from ? [s.harness] : [])));
  const failed = fails.filter((f) => f.harness !== build.parent && !older.has(f.harness));
  const earned = failed.filter((f) => log.stands.get(f.id) === "solver-fail").length;
  const laterPass = (fail: Solve, same: boolean) =>
    round.practice.some(
      (s) =>
        s.version === fail.version &&
        s.index > fail.index &&
        s.outcome === "pass" &&
        (s.harness === fail.harness) === same,
    );
  const answered = failed.filter((f) => laterPass(f, false)).length;
  const flipped = failed.filter((f) => laterPass(f, true)).length;
  const quickWins = round.scoring.filter(
    (s) =>
      s.outcome === "pass" &&
      wonTasks.has(`${String(s.comparison)} ${s.version}`) &&
      s.seconds < s.wallSeconds * SMALL_DEADLINE_SHARE &&
      s.calls.length <= FEW_CALLS,
  ).length;
  return [
    ...emitIf(
      changed && lastPractice === undefined,
      "NO PRACTICE",
      `${session}: the harness changed and no practice solve ran`,
    ),
    ...(changed && lastPractice !== undefined ? unpractised : []),
    ...emit([
      [ended !== "finished", "SESSION ENDED", `${session}: ${ended}`],
      [
        fails.length > 0,
        "PRACTICE FAILS",
        `${session}: ${plural(failed.length, "fail")} under its own states, ${String(earned)} ruled earned; the same task passed later under changed bytes ${String(answered)}, under the same bytes ${String(flipped)}; ${plural(fails.length - failed.length, "fail")} under a harness older than the session`,
      ],
      [
        round.exposed.size > 0,
        "PRACTISED TASK MEASURED",
        `${session}: ${plural(round.exposed.size, "task")} both practised and measured`,
      ],
      [
        quickWins > 0,
        "WIN AT A SMALL WALL SHARE",
        `${session}: ${String(quickWins)} passed solves of tasks the new harness won, in few calls`,
      ],
    ]),
  ];
}

function wonOf(log: Index) {
  return log.compared.map(({ session, last, pairs: settled }) => {
    const pairs = settled();
    const tested = testedOf(last);
    const recorded = new Map(tested.of.map((task, i) => [task, tested.differences[i]] as const));
    return { session, pairs, won: pairs.filter((p) => (recorded.get(p.task) ?? differenceOf(p)) > 0) };
  });
}

function programTriggers(log: Index): Trigger[] {
  const one = (s: Solve) =>
    s.outcome !== null &&
    log.verdicts.get(s.id)?.answer !== undefined &&
    s.calls.at(-1) === "submit" &&
    s.calls.at(-2) === "bash" &&
    s.calls.filter((t) => t === "bash").length === 1 &&
    !s.calls.some((t) => FILE_WRITERS.has(t));
  const read = (solves: readonly Solve[]) =>
    share(solves.filter(one).length, solves.filter((s) => s.outcome !== null).length);
  const lines = [
    ...log.builds.flatMap((b) => {
      const p = practiceOf(log, b);
      return p.some(one) ? [`${b.session}: ${read(p)} practice solves`] : [];
    }),
    ...log.compared.flatMap(({ session, own, scoring }) => {
      const under = (h: JsonValue | undefined) => scoring.filter((s) => s.harness === h);
      return under(own.fresh).some(one)
        ? [
            `${session}: ${read(under(own.fresh))} under the new harness, ${read(under(own.old))} under the reference`,
          ]
        : [];
    }),
  ];
  return emitIf(
    lines.length > 0,
    "ANSWER FROM A PROGRAM",
    `one shell call, then submit, in ${lines.join("; ")}`,
  );
}

function harnessTriggers(log: Index, wonList: ReturnType<typeof wonOf>): Trigger[] {
  const comparisons = comparisonsOf(log.events);
  const checkpoints = eventsOf(log.events, "build.checkpoint");
  const buildEnds = eventsOf(log.events, BUILD_END);
  const wonTasks = new Set(wonList.flatMap((e) => e.won.map((p) => `${e.session} ${p.task}`)));
  return log.builds.flatMap((build) => {
    const { session, finished, parent, calls } = build;
    const compared = log.compared.filter((e) => e.build === build);
    const practice = practiceOf(log, build);
    const round = {
      practice,
      scoring: compared.flatMap(({ own, scoring }) => scoring.filter((s) => s.harness === own.fresh)),
      exposed: new Set(
        compared.flatMap(({ scoredSet, began }) =>
          [...scoredSet].filter((v) => practice.some((s) => s.version === v && s.index < began)),
        ),
      ),
    };
    const child = text(finished?.harness);
    const left =
      child ||
      text(checkpoints.findLast(({ event: { data } }) => data.session === session)?.event.data.harness);
    const files = [
      ...new Set(calls.flatMap(({ tool, args }) => (FILE_WRITERS.has(tool) ? [text(args?.path)] : []))),
    ];
    const written = [
      ...files,
      ...new Set(calls.flatMap(({ args }) => /\.toolchain/u.exec(text(args?.command)) ?? [])),
    ];
    const edited =
      finished?.changed === undefined
        ? files.length > 0 || (left !== "" && left !== parent)
        : finished.changed === true;
    const toolFiles = edited ? written.filter((p) => /tools|\.toolchain/u.test(p)) : [];
    const fresh = edited ? round.scoring : [];
    const erring = fresh.filter((s) => s.errors > 0).length;
    const read: PracticeCandidate[] = comparisons.flatMap(({ id, at, fresh: cf, report }) =>
      build.from < at &&
      (cf === child ||
        checkpoints.some(
          ({ index, event: { data } }) => data.session === session && data.harness === cf && index < at,
        ))
        ? [{ harness: cf, began: at, origin: "comparison", id, reported: report !== null }]
        : [],
    );
    if (child !== "" && !read.some(({ harness }) => harness === child)) {
      read.push({
        harness: child,
        began: buildEnds.find(({ event: { data } }) => data === finished)?.index ?? -1,
        origin: "frozen",
      });
    }
    return [
      ...emit([
        [
          edited,
          "HARNESS CHANGED",
          `${session}: ${short(parent)} to ${left === "" ? "what a stop left unsaved" : short(left)}; written by its file tools and shell: ${written.join(", ") || "nothing"}`,
        ],
        [
          isString(finished?.broken),
          child === "" ? "BROKEN AT END" : "MEASURED AN EARLIER STATE",
          `${session}: what the session left does not open`,
        ],
        [
          edited && !calls.some(({ tool }) => tool === "check_harness"),
          "NEVER CHECKED",
          `${session}: no check_harness call`,
        ],
        [
          fresh.length > 0,
          "TOOLS CALLED",
          `${[...new Set(fresh.map((s) => short(s.harness)))].join(", ")}, left by ${session}, over ${plural(fresh.length, "test-side solve")}: ${tally(
            countBy(
              fresh.flatMap((s) => s.calls),
              (t) => t,
            ),
          )}; through bash: ${tally(
            countBy(
              fresh.flatMap((s) => s.programs),
              (p) => p,
            ),
          )}`,
        ],
        [
          erring * 4 > fresh.length,
          "TOOL CALLS ERRED",
          `${session}: in ${share(erring, fresh.length)} solves under the new harness, a call marked an error, as every non-zero exit is, which a test reporting what is unmet may give by design`,
        ],
        [toolFiles.length > 0, "TOOLS EDITED", `${session}: ${toolFiles.join(", ")}`],
      ]),
      ...practiceTriggers(log, build, { ...round, changed: edited, read }, wonTasks),
    ];
  });
}

function comparisonTriggers(log: Index): Trigger[] {
  const hosts = new Set([...log.conditions.values()].map((c) => c.host)).size;
  const perComparison = log.compared.flatMap((comparison) => {
    const { session, own, test, began: start, last, scoring } = comparison;
    const aside = new Set(strings(own.aside));
    const open = scoring.filter(
      (s) => s.kind === "rejected" && aside.has(s.version) && log.stands.get(s.id) !== "solver-fail",
    );
    const underOld = open.filter((s) => s.harness === own.old).length;
    const emptyNothing = last.scored === null && Array.isArray(last.versions) && last.versions.length === 0;
    const fixed = emptyNothing ? [] : executedTasks(log.events[start]?.data, last);
    const moved = fixed.filter((v) => !strings(last.versions).includes(v)).length;
    const seen = new Map<string, Set<string>>();
    for (const s of scoring.filter(
      (solve) =>
        measured(solve) &&
        !aside.has(solve.version) &&
        (solve.kind !== "rejected" || log.stands.get(solve.id) === "solver-fail"),
    )) {
      const k = `${s.version} ${s.harness}`;
      seen.set(k, (seen.get(k) ?? new Set()).add(String(s.outcome === "pass")));
    }
    const flips = [...seen].filter(([, o]) => o.size > 1).map(([k]) => k.endsWith(` ${text(own.old)}`));
    const scored = asRecord(last.scored);
    const tasks = count(scored?.wins) + count(scored?.losses) + count(scored?.ties);
    const lacking = items(last.short).length;
    const noise = tallyOf(last.noise);
    const omittedAa = asRecord(last.noise)?.judging === "omitted";
    const { judged, total } = judgeDecisions(comparison);
    return emit([
      [
        judged > 0 &&
          own.old !== own.fresh &&
          own.fresh !== own.starter &&
          log.events[start]?.data.noise !== true &&
          log.events[start]?.data.ladder !== true,
        "JUDGE DECIDED HELD-OUT TASKS",
        `${session}: Judge decided ${share(judged, total)} held-out tasks. Check paired practice, audit evidence and the next revision.`,
      ],
      [
        moved > 0,
        "SCORED SET MOVED",
        `${session}: ${share(moved, fixed.length)} tasks it began with are not in its tally`,
      ],
      [
        open.length > 0,
        "SET ASIDE BY SIDE",
        `${session}: ${plural(open.length, "rejection")} set ${plural(aside.size, "task")} aside, ${String(underOld)} under the reference harness and ${String(open.length - underOld)} under the others`,
      ],
      [
        scored !== null && tasks === 0,
        "NOTHING SCORED",
        `${session}: no task was scored${isNumber(last.tasks) ? `, of ${String(last.tasks)} asked for` : ""}; the report reads ${text(last.reading)}`,
      ],
      [
        last.capped === true,
        "CUT BY ITS CAP",
        scored === null
          ? `${session}: the dollar cap ended it before it was read`
          : `${session}: the dollar cap ended the starter's solves; its test stands, unread against the starter`,
      ],
      [lacking > 0, "SET SHORT", `${session}: ${String(lacking)} short of solves`],
      [
        flips.length > 0,
        "FLIPS",
        `${session}: ${share(flips.length, seen.size)} task and harness pairs both passed and failed, ${String(flips.filter(Boolean).length)} under the reference harness and ${String(flips.filter((o) => !o).length)} under the other`,
      ],
      [
        noise !== null,
        "REFERENCE AGAINST ITSELF",
        noise === null
          ? ""
          : `${session}: ${String(noise.wins)} won, ${String(noise.losses)} lost and ${String(noise.ties)} tied between two samples of the reference harness${omittedAa ? " (judging omitted)" : isSignificant(scoresIn(last.noise), count(last.level), test) ? ", which reads a step where none can be" : ""}`,
      ],
    ]);
  });
  const chain = log.compared.map(
    ({ session, own, last, build }) =>
      `${session} ${short(text(own.old) || (build?.parent ?? ""))}>${isString(last.fresh) ? short(last.fresh) : "none"} ${text(last.reading)}`,
  );
  return [
    ...emitIf(hosts > 1, "HOST CODE MOVED", `${String(hosts)} versions of the host's code in one log`),
    ...perComparison,
    ...emit([
      [chain.length > 0, "CHAIN", chain.join("; ")],
      [
        log.states.size > 0 && log.held.length === 0,
        "NO TASK HELD OUT",
        "no task is held out, so a comparison has nothing to score",
      ],
    ]),
  ];
}

function unendedSolves(log: Index) {
  const unended = log.solves.filter((s) => s.outcome === null);
  const cut = unended.filter((s) => nextBound(log.events, s.index) !== -1).length;
  return { cut, open: unended.length - cut };
}

const apart = (cut: string, open: string) =>
  [cut, open === "" ? "" : `${open} open at the log's end`].filter(Boolean).join("; ");

function solveTriggers(log: Index, steps: readonly CampaignStep[]): Trigger[] {
  const done = log.solves.filter((s) => s.outcome !== null);
  const unended = steps.flatMap((s) => (s.step === "examiner" && s.ended === null ? [s] : []));
  const ids = (cut: boolean) => unended.flatMap((s) => (s.cut === cut ? [s.id] : [])).join(", ");
  const { cut, open } = unendedSolves(log);
  const non = done.filter((s) => s.outcome === "non-result" && s.cancelledBy !== "admission");
  const unjudged = countBy(
    done.filter((s) => s.outcome === "fail" && s.kind !== "rejected"),
    (s) => s.kind ?? "unkinded",
  );
  const crashed = [...log.of(BUILD_END), ...log.of(EXAM_END)]
    .filter((d) => isString(d.crash) || d.ended === "crashed")
    .flatMap((d) => (resetOf(text(d.crash), new Date(0)) === null ? [text(d.session)] : []));
  const rerun = log.compared.flatMap(({ session, own, scoring }) => {
    const mine = scoring.filter((s) => s.outcome === "non-result");
    const under = mine.filter((s) => s.harness === own.old).length;
    return mine.length === 0
      ? []
      : [
          `${session}: ${String(under)} under the reference harness, ${String(mine.length - under)} under the others`,
        ];
  });
  return [
    ...emit([
      [
        non.length > 0,
        "NON-RESULTS",
        [
          `${share(non.length, done.length)}; ${tally(countBy(non, (s) => s.kind ?? "unkinded"))}`,
          ...rerun,
        ].join("; "),
      ],
      [
        cut + open > 0,
        "SOLVE NEVER FINISHED",
        apart(cut > 0 ? plural(cut, "solve") : "", open > 0 ? plural(open, "solve") : ""),
      ],
      [
        ids(true) !== "" || (log.of("campaign.ended").length > 0 && ids(false) !== ""),
        "EXAMINER NEVER FINISHED",
        apart(ids(true), ids(false)),
      ],
      [Object.keys(unjudged).length > 0, "MISSES WITHOUT A VERDICT", tally(unjudged)],
      [crashed.length > 0, "SESSION CRASHED", crashed.join(", ")],
    ]),
    ...costTriggers(log),
  ];
}

function reviewTriggers(log: Index): Trigger[] {
  const moved = [...log.rulings].filter(([solve, d]) => {
    const replay = asRecord(d.replay);
    return replay !== null && replay.kind !== log.verdicts.get(solve)?.kind;
  }).length;
  const disputed = new Set([...log.states].flatMap(([v, st]) => (st === "disputed" ? [v] : [])));
  const standing = [
    ...new Set(
      log.compared.flatMap(({ last }) => (asRecord(last.settled) === null ? strings(last.aside) : [])),
    ),
  ].filter((v) => !disputed.has(v)).length;
  const faults = [...log.of(BUILD_END), ...log.of(EXAM_END), ...log.of(REPORTED)].reduce(
    (sum, d) => sum + items(d.reviewFaults).length,
    0,
  );
  const unprobed = [...log.rulings.values()].filter(unprobedEarned).length;
  return [
    ...emit([
      [moved > 0, "REPLAY MOVED THE VERDICT", plural(moved, "ruling")],
      [
        standing > 0,
        "SET ASIDE AND UNSETTLED",
        `${plural(standing, "task")} left out of a comparison on a rejection no person has labelled`,
      ],
    ]),
    ...log.compared.flatMap(({ session, own, test, last }) => {
      const level = count(own.level);
      const flipped = (v: JsonValue | undefined) => {
        const s = scoresIn(v);
        return s.length === 0
          ? null
          : testOf(
              s.map((one) => -one),
              test,
            );
      };
      const sides = [
        [tallyOf(own.counted, test), tallyOf(own.scored, test), ""],
        ...(own.fresh === own.starter
          ? [[flipped(own.counted), flipped(own.scored), " for the reference"] as const]
          : []),
      ] as const;
      const settled = asRecord(last.settled);
      return [
        ...sides.flatMap(([c, s, side]) =>
          c === null || s === null || c.p <= level === s.p <= level
            ? []
            : [
                fired(
                  "READING MOVES WITH THE SET-ASIDE",
                  `${session}: ${String(s.wins)}-${String(s.losses)}${side} without the ${plural(items(own.aside).length, "task")} set aside, ${String(c.wins)}-${String(c.losses)} were their rejections to stand, and only one of the two clears its level`,
                ),
              ],
        ),
        ...emitIf(
          settled !== null,
          "SETTLED BY HAND",
          `${session}: ${plural(count(settled?.labelled), "rejection")} labelled, ${String(count(settled?.defects))} a check defect, ${plural(items(settled?.disputed).length, "task")} disputed and ${String(items(settled?.restored).length)} restored; the comparison's own report read ${text(own.reading)}, the settled one reads ${text(last.reading)}`,
        ),
      ];
    }),
    ...emit([
      [faults > 0, "REVIEW FAULTS", plural(faults, "reviewer failure")],
      [unprobed > 0, "EARNED WITHOUT A PROBE", share(unprobed, log.rulings.size)],
    ]),
  ];
}

function rowsOf(log: Index, steps: readonly CampaignStep[], models: readonly string[]): Overview["rows"] {
  const { cut, open } = unendedSolves(log);
  const conditions = [...log.conditions.values()];
  const distinct = (pick: (c: Condition) => string) => String(new Set(conditions.map(pick)).size);
  const frozen = log.of("contract.frozen").at(-1);
  const proposals = log.of("task.proposed");
  const having = (field: string) => String(proposals.filter((d) => isString(d[field])).length);
  const done = log.solves.filter((s) => s.outcome !== null);
  const partition = (side: string) =>
    tally(
      countBy(
        done.filter((s) => s.side === side),
        (s) => `${s.outcome ?? ""} ${s.kind ?? ""}`.trim(),
      ),
    );
  const endings = eventsOf(log.events, "campaign.ended").map(
    ({ index, event }) => `${text(event.data.ending)} at event ${String(index)}`,
  );
  const opened = asRecord(log.of("campaign.opened").at(-1)?.budget);
  const campaign =
    endings.length === 0 && opened === null
      ? []
      : [
          `campaign: moves ${tally(countBy(log.of("campaign.move"), (d) => text(d.move)))}; ended ${endings.join(", then ") || "never"}; calculated spend ${billedAll(log.events).toFixed(2)}${isNumber(opened?.dollars) ? ` of ${String(opened.dollars)}` : ""} dollars; ${costLine(log.events)}`,
        ];
  const openSet = new Set(openSteps(steps));
  const openSaid = steps.flatMap((s) =>
    openSet.has(s.id)
      ? s.step === "comparison"
        ? [`${s.id}, a comparison: ${plural(s.solved, "solve")} ended and ${String(s.begun - s.solved)} open`]
        : [
            `${s.id}, ${s.step === "examiner" ? "an Examiner" : "a Builder"} session: ${plural(s.turns, "turn")} and ${s.step === "examiner" ? `${plural(s.held, "task")} held out` : plural(s.practiceSolves, "practice solve")} so far, last at ${s.last}`,
          ]
      : [],
  );
  const sessions = log.builds.map((b) => {
    const child = isString(b.finished?.harness) ? short(b.finished.harness) : "none";
    const past = steps.some((s) => s.step === "builder" && s.id === b.session && s.cut);
    const ended =
      text(b.finished?.ended) ||
      (past ? "never: a later step began without it" : "not yet: open at the log's end");
    const readings = log.compared
      .filter((e) => e.build === b)
      .map((e) => `${e.session} ${text(e.last.reading)}`);
    const practised = isNumber(b.finished?.practiceSolves)
      ? b.finished.practiceSolves
      : practiceOf(log, b).length;
    return `${b.session}: ${short(b.parent)} > ${child}, ended ${ended}, ${plural(practised, "practice solve")}, reading ${readings.join(", ") || "none"}`;
  });
  return [
    {
      id: "A",
      title: "campaign and log",
      lines: [
        `${plural(log.events.length, "event")}, ${log.events[0]?.at ?? ""} to ${log.events.at(-1)?.at ?? ""}`,
        `${plural(log.builds.length, "Builder session")}, ${plural(log.of(EXAM_START).length, "Examiner session")}, ${plural(log.of(REPORTED).length, "report")}`,
        `billed dollars: ${
          spendOf(log.events)
            .map(([r, d]) => `${r} ${d.toFixed(2)}`)
            .join(", ") || "none"
        }${admittedCost(log, steps)
          .map((c) => `; ${c}`)
          .join("")}`,
        hoursLine(log),
      ],
    },
    {
      id: "B",
      title: "checker identity",
      lines: [
        frozen === undefined
          ? "not frozen"
          : `frozen: contract ${short(text(frozen.contract))}, check program ${short(text(frozen.checks))}`,
        `${plural(log.of("checker.read").length, "reading")}; contracts among conditions: ${distinct((c) => c.contract)}`,
      ],
    },
    {
      id: "C",
      title: "conditions",
      lines: [
        `${plural(conditions.length, "condition")}: ${tally(countBy(conditions, (c) => `${c.side} ${c.model}`))}`,
        `host code ${distinct((c) => c.host)}, sandbox ${distinct((c) => c.sandbox)}, verifier tools ${distinct((c) => c.verifierTools)}, harnesses ${distinct((c) => c.harness)}`,
        `${share(done.filter((s) => s.served.length === 0).length, done.length)} finished solves name no response model`,
        ...models,
      ],
    },
    {
      id: "D",
      title: "task sets",
      lines: [
        `${plural(proposals.length, "task")}: ${having("session")} written by a session, ${having("carried")} carried, the rest the pack's`,
        `states: ${tally(countBy([...log.states.values()], (s) => s))}`,
        `${plural(log.held.length, "task")} held out, for a comparison to score; ${String(log.released.length)} released for practice`,
      ],
    },
    {
      id: "E",
      title: "case partition",
      lines: [
        `test side: ${partition(TEST)}`,
        ...(done.some((s) => s.side === "strong") ? [`strong side: ${partition("strong")}`] : []),
        `${plural(cut, "solve")} never finished${open > 0 ? `, ${String(open)} open at the log's end` : ""}`,
      ],
    },
    {
      id: "F",
      title: "sessions and the harness chain",
      lines: [
        ...campaign,
        ...(openSaid.length === 0 ? [] : [`open at the log's end: ${openSaid.join("; ")}`]),
        ...sessions,
      ],
    },
  ];
}

export function overview(events: readonly LogEvent[], launches: readonly Receipt[] = []): Overview {
  const log = indexOf(events);
  const { steps } = campaignOf(events);
  const models = modelSignals(log);
  const won = wonOf(log);
  const wins = won.flatMap(({ session, pairs, won: w }) =>
    emitIf(
      w.length > 0,
      "WINS",
      `${session}: ${share(w.length, pairs.length)} tasks won: ${w.map((p) => `${short(p.task)} new ${p.solves?.fresh.join(" ") ?? "-"}, reference ${p.solves?.old.join(" ") ?? "-"}`).join("; ")}`,
    ),
  );
  return {
    rows: rowsOf(log, steps, models.summary),
    triggers: [
      ...instrumentTriggers(log),
      ...taskTriggers(log),
      ...harnessTriggers(log, won),
      ...comparisonTriggers(log),
      ...deadlineTriggers(log),
      ...models.triggers,
      ...solveTriggers(log, steps),
      ...wins,
      ...programTriggers(log),
      ...reviewTriggers(log),
      ...promotionTriggers(log),
      ...safeguardTriggers(log),
      ...runTriggers(log, launches),
      ...continuityTriggers(log),
      ...signalTriggers(log),
      ...componentTriggers(log),
      ...gamingTriggers(log),
    ],
  };
}

export const rendered = ({ rows, triggers }: Overview): string =>
  [
    ...rows.flatMap((r) => [`${r.id}. ${r.title}`, ...r.lines.map((l) => `   ${l}`)]),
    "",
    ...triggers.map((t) => `${t.name} (lane ${String(t.lane)}): ${t.detail}`),
  ].join("\n");
