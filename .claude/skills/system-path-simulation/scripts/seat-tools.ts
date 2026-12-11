import type { CommandArgs } from "#skills/main/cli.ts";
import { printed } from "#skills/main/print.ts";
import { type CodexAuthState, codexAuthStatus } from "#src/agent/backends/codex-auth.ts";
import { CODEX } from "#src/agent/backends/models.ts";
import type { BuildRequest } from "#src/builder/session.ts";
import { EXAMINE } from "#src/campaign/admission.ts";
import { eventsOf, type LogEvent, read } from "#src/kernel/log.ts";
import { priceKey } from "#src/kernel/meter.ts";
import { taskSets } from "#src/kernel/task.ts";
import { existsSync, readFileSync } from "#src/meta/filesystem.ts";
import { capturedJsonStringify, parseJsonAs } from "#src/meta/json-runtime.ts";
import { asRecord, asString, isString } from "#src/meta/json-shape.ts";
import { basename, dirname, join } from "#src/meta/path.ts";
import { parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { plural } from "#src/meta/text.ts";
import { seats as seatFlags } from "#tools/runs/fresh.ts";
import { seatFlagsOf } from "#tools/runs/receipt.ts";
import { BUILDER, DRAFT, ROUND, SEED_FILE } from "#tools/runs/registry.ts";
import type { KeptSeat, Reading, readingOf } from "./live-seat.ts";

const ratioText = ({ finished, started }: { readonly finished: number; readonly started: number }) =>
  `${String(finished)}/${String(started)}`;
const hasDraft = (r: Reading) => r.drafted > 0 || Object.keys(r.audits).length > 0 || r.frozen > 0;
const hasBuild = (r: Reading) =>
  r.checkpoints > 0 || r.practice.started > 0 || r.promotions > 0 || r.reverts > 0;
const hasComp = (r: Reading) => r.comparisons.length > 0 || r.reported > 0;
const hasExam = (r: Reading) => r.proposed > 0 || Object.keys(r.gates).length > 0 || r.held > 0;

const SESSION = "tools/campaign/session.ts";
const CHECKPOINT = "tools/campaign/checkpoint.ts";
const SEATED = ["--examiner", "--examiner-effort", "--reviewer", "--reviewer-effort"] as const;
const SEAT_FLAG_RE = /^--(?:builder|examiner|reviewer|solver)(?:-effort)?(?:=|$)/u;
const CAP_FLAG_RE = /^--cap(?:=|$)/u;
const EFFORT_LETTER: Readonly<Record<string, string>> = { low: "l", medium: "m", high: "h", xhigh: "x" };
const COMMAND_SEATS: readonly (readonly [string, readonly string[]])[] = [
  [BUILDER, ["builder", "examiner", "reviewer", "solver"]],
  [DRAFT, ["examiner", "reviewer"]],
  [EXAMINE, ["examiner"]],
  [SESSION, ["builder", "reviewer"]],
  [CHECKPOINT, ["reviewer"]],
];
const NEEDS_CAP = [SESSION, CHECKPOINT] as const;
const USES_SOLVER = [BUILDER, SESSION, CHECKPOINT] as const;
const MEASURES: readonly (readonly [string, (r: Reading) => number])[] = [
  ["held", ({ held }) => held],
  ["proposed", ({ proposed }) => proposed],
];
const THIN = 6;

const expandedSeats = (model: string, effort: string | null, die: CommandArgs["die"]) => {
  const normModel = model
    .split(",")
    .map((part) => (part === "gpt-6.2-sol" ? "gpt" : part))
    .join(",");
  const normEffort =
    effort === null
      ? undefined
      : ((EFFORT_LETTER[effort] ?? (/^[lmhx]$/u.test(effort) ? effort : null))?.repeat(4) ?? effort);
  try {
    return seatFlags(normModel, normEffort).seated;
  } catch (error) {
    return die(errorMessage(error));
  }
};

export function lockedSolverOf(events: readonly LogEvent[]) {
  const solver = asRecord(eventsOf(events, "campaign.setting").at(-1)?.event.data.solver);
  const [model, effort] = [asString(solver?.model), asString(solver?.effort)];
  return model !== null && effort !== null ? { model, effort } : null;
}

export function resolveSeatArgs(
  model: string | null,
  effort: string | null,
  command: readonly string[],
  die: CommandArgs["die"],
): readonly string[] {
  if (model === null && effort === null) return [];
  if (model === null) return die("name --model alongside --effort (e.g. --model gpt-6.2-sol --effort high)");
  const allowed = COMMAND_SEATS.find(([path]) => (command[0] ?? "").endsWith(path))?.[1];
  if (allowed === undefined) {
    return die(
      "--model and --effort seat harness-builder.ts, draft.ts, examine.ts, session.ts, or checkpoint.ts",
    );
  }
  if (command.some((one) => SEAT_FLAG_RE.test(one))) {
    return die("do not repeat seat flags after -- when passing --model or --effort");
  }
  const wanted = new Set(allowed);
  const resolved = expandedSeats(model, effort, die);
  return resolved.flatMap((part, i) =>
    i % 2 === 0 && wanted.has(part.replace(/^--/u, "").replace(/-effort$/u, ""))
      ? [part, resolved[i + 1] ?? ""]
      : [],
  );
}

export function prepareSeatCommand(input: {
  readonly model: string | null;
  readonly effort: string | null;
  readonly cap?: number | undefined;
  readonly command: readonly string[];
  readonly events?: readonly LogEvent[] | undefined;
  readonly die: CommandArgs["die"];
}): readonly string[] {
  const { model, effort, cap, command, events, die } = input;
  const seatArgs = resolveSeatArgs(model, effort, command, die);
  const script = command[0] ?? "";
  const locked =
    events !== undefined && model !== null && USES_SOLVER.some((p) => script.endsWith(p))
      ? lockedSolverOf(events)
      : null;
  if (locked !== null && model !== null) {
    const flags = new Map(
      expandedSeats(model, effort, die).flatMap((part, i, arr) =>
        i % 2 === 0 ? [[part, arr[i + 1] ?? ""] as const] : [],
      ),
    );
    const [askedModel, askedEffort] = [flags.get("--solver"), flags.get("--solver-effort")];
    if (askedModel !== undefined && askedModel !== locked.model) {
      die(
        `seed locks solver ${locked.model} (${locked.effort}), conflicting with --model ${model}: cut from a ${askedModel} run`,
      );
    }
    if (askedEffort !== undefined && askedEffort !== locked.effort) {
      const prefix = ["--builder-effort", "--examiner-effort", "--reviewer-effort"]
        .map((flag) => EFFORT_LETTER[flags.get(flag) ?? ""] ?? "h")
        .join("");
      die(
        `seed locks solver ${locked.model} (${locked.effort}), not ${askedEffort}: pass --effort ${prefix}${EFFORT_LETTER[locked.effort] ?? "m"} to match the seed, or cut from a run whose solver ran at ${askedEffort}`,
      );
    }
  }
  const addCap =
    cap !== undefined &&
    NEEDS_CAP.some((p) => script.endsWith(p)) &&
    !command.some((one) => CAP_FLAG_RE.test(one));
  return [...command, ...(addCap ? ["--cap", String(cap)] : []), ...seatArgs];
}

export function requireCodexReady(
  command: readonly string[],
  die: CommandArgs["die"],
  authStatus: () => CodexAuthState = codexAuthStatus,
): void {
  if (!Object.values(seatFlagsOf(command)).some((model) => model?.startsWith(`${CODEX}/`) === true)) return;
  const status = authStatus();
  if (status !== "ready") {
    die(`Codex auth is ${status}: renew with \`codex exec\` before seating ${CODEX} models`);
  }
}

const admissionsFrom = (events: readonly LogEvent[], from: number) =>
  events.flatMap((event, index) => (index >= from && event.kind === "task.gate" ? [index] : []));
const cutAt = (events: readonly LogEvent[], from: number, limit: number | null) => {
  const last = limit === null ? undefined : admissionsFrom(events, from)[limit - 1];
  return last === undefined ? events : events.slice(0, last + 1);
};
const moneyPer = (billed: number, n: number, zero = "none") =>
  n === 0 ? zero : `$${(billed / n).toFixed(2)}`;

export function compareSeats(
  seats: readonly string[],
  limit: number | null,
  readSeat: (seat: string) => KeptSeat,
  readOf: typeof readingOf,
  die: CommandArgs["die"],
): number {
  if (seats.length < 2) die("name two seats' prefixes or more");
  const readings = seats.map((seat) => {
    const { log, from, commit } = readSeat(seat);
    return { seat: basename(seat), commit, r: readOf(cutAt(read(log), from, limit), from, []) };
  });
  const row = (label: string, pick: (r: Reading) => number | string) => [
    label,
    ...readings.map(({ r }) => String(pick(r))),
  ];
  const counts = (prefix: string, pick: (r: Reading) => Readonly<Record<string, number>>) =>
    [...new Set(readings.flatMap(({ r }) => Object.keys(pick(r))))]
      .toSorted()
      .map((key) => row(`${prefix}${key}`, (r) => pick(r)[key] ?? 0));
  const any = (fn: (r: Reading) => boolean) => readings.some(({ r }) => fn(r));
  const rows = [
    ["commit", ...readings.map(({ commit }) => commit)],
    row("minutes", ({ minutes }) => minutes.toFixed(0)),
    row("billed", ({ billed }) => `$${billed.toFixed(2)}`),
    ...(any(hasDraft)
      ? [
          row("exam drafted", ({ drafted }) => drafted),
          ...counts("audit ", ({ audits }) => audits),
          row("frozen", ({ frozen }) => frozen),
        ]
      : []),
    ...(any(hasBuild)
      ? [
          row("checkpoints", ({ checkpoints }) => checkpoints),
          row("practice", ({ practice }) => ratioText(practice)),
          row("promoted", ({ promotions }) => promotions),
          ...(any(({ reverts }) => reverts > 0) ? [row("reverted", ({ reverts }) => reverts)] : []),
        ]
      : []),
    ...(any(hasComp)
      ? [
          row("solves", ({ solves }) => ratioText(solves)),
          row("reported", ({ reported }) => reported),
          ...counts("ruling ", ({ rulings }) => rulings),
        ]
      : []),
    ...(any(hasExam)
      ? [
          row("proposed", ({ proposed }) => proposed),
          ...counts("gate ", ({ gates }) => gates),
          row("held", ({ held }) => held),
          row("per held", ({ held, billed }) => moneyPer(billed, held, "none held")),
        ]
      : []),
    ...(any(({ campaignEnded }) => campaignEnded.length > 0)
      ? [row("ended", ({ campaignEnded }) => campaignEnded.join(", ") || "none")]
      : []),
  ];
  if (limit !== null) console.log(`each cut after its first ${plural(limit, "task admission")}`);
  console.log(printed(["seat", ...readings.map(({ seat }) => seat)], rows));
  return 0;
}

export function pairSeats(
  specs: readonly string[],
  limit: number | null,
  readSeat: (seat: string) => KeptSeat,
  readOf: typeof readingOf,
  die: CommandArgs["die"],
): number {
  if (specs.length === 0) die("name each pair as <control>,<arm>");
  const loadSeat = (seat: string) => {
    const kept = readSeat(seat);
    const seedPath = join(dirname(kept.log), SEED_FILE);
    const seed = existsSync(seedPath)
      ? parseJsonAs<{ from: string; events: number }>(readFileSync(seedPath, "utf8"))
      : null;
    const who = SEATED.map((flag) => {
      const at = kept.command.indexOf(flag);
      return at === -1 ? "default" : (kept.command[at + 1] ?? "default");
    }).join(" ");
    return {
      ...kept,
      seat: basename(seat),
      events: read(kept.log),
      who,
      cut: seed === null ? "no seed" : `${basename(seed.from)} at event ${String(seed.events)}`,
    };
  };
  const pairs = specs.map((spec) => {
    const [first, second, ...rest] = spec.split(",");
    if (first === undefined || second === undefined || rest.length > 0) die(`${spec} is no <control>,<arm>`);
    const [control, arm] = [loadSeat(first ?? ""), loadSeat(second ?? "")];
    if (control.who !== arm.who) {
      die(`${spec}: the two seats differ in who sits (${control.who}; ${arm.who})`);
    }
    if (control.cut !== arm.cut) {
      die(`${spec}: the two seeds differ (${control.cut}; ${arm.cut})`);
    }
    const horizon = Math.min(
      limit ?? Infinity,
      admissionsFrom(control.events, control.from).length,
      admissionsFrom(arm.events, arm.from).length,
    );
    return {
      name: `${control.seat},${arm.seat}`,
      model: arm.who.split(" ").slice(0, 2).join(" "),
      horizon,
      before: readOf(cutAt(control.events, control.from, horizon), control.from, []),
      after: readOf(cutAt(arm.events, arm.from, horizon), arm.from, []),
    };
  });
  console.log(
    printed(
      ["pair", "examiner", "task admissions", ...MEASURES.map(([label]) => label), "$ per task admission"],
      pairs.map(({ name, model, horizon, before, after }) => [
        name,
        model,
        horizon < THIN ? `${String(horizon)} thin` : String(horizon),
        ...MEASURES.map(([, of]) => `${String(of(before))} / ${String(of(after))}`),
        `${moneyPer(before.billed, horizon)} / ${moneyPer(after.billed, horizon)}`,
      ]),
    ),
  );
  for (const model of new Set(pairs.map((p) => p.model))) {
    const own = pairs.filter((p) => p.model === model && p.horizon >= THIN);
    const thin = pairs.filter((p) => p.model === model && p.horizon < THIN).map(({ name }) => name);
    const sum = (side: "before" | "after") => own.reduce((total, p) => total + p[side].billed, 0);
    const admitted = own.reduce((total, { horizon }) => total + horizon, 0);
    console.log(
      `\n${model}, the arm against its control over ${plural(own.length, "pair")} of ${String(THIN)} task admissions or more:`,
    );
    console.log(
      printed(
        ["measure", "comparison"],
        [
          ...MEASURES.map(([label, of]) => {
            const moved = own.map(({ before, after }) => Math.sign(of(after) - of(before)));
            const n = (sign: number) => String(moved.filter((s) => s === sign).length);
            return [label, `more in ${n(1)}, fewer in ${n(-1)}, the same in ${n(0)}`];
          }),
          [
            "$ per task admission",
            `${moneyPer(sum("before"), admitted)} against ${moneyPer(sum("after"), admitted)}`,
          ],
        ],
      ),
    );
    if (thin.length > 0) console.log(`thin, not counted: ${thin.join(" ")}`);
  }
  return 0;
}

interface PrintableMode {
  readonly system: string;
  readonly opening: string;
  readonly tools: readonly {
    readonly name: string;
    readonly description: string;
    readonly parameters?: unknown;
  }[];
  readonly nudge: string;
  readonly finish: string;
}

function printMode(mode: PrintableMode, log: string, before: number, name: string): never {
  const parts = [
    `=== SYSTEM\n${mode.system}`,
    `=== OPENING\n${mode.opening}`,
    ...mode.tools.map(
      (t) =>
        `=== TOOL ${t.name}\n${t.description}${
          t.parameters === undefined
            ? ""
            : `\n=== SCHEMA ${t.name}\n${capturedJsonStringify(t.parameters, null, 2)}`
        }`,
    ),
    `=== NUDGE ${mode.nudge}\n=== FINISH ${mode.finish}`,
  ];
  console.log(parts.join("\n\n"));
  const wrote = read(log).length - before;
  if (wrote !== 0) {
    console.error(`${name}: composing wrote ${String(wrote)} events`);
    return runtimeProcess.exit(1);
  }
  return runtimeProcess.exit(0);
}

async function composeBuilder(input: {
  readonly tree: string;
  readonly name: string;
  readonly log: string;
  readonly before: number;
  readonly script: string;
  readonly flags: readonly string[];
}): Promise<never> {
  const { tree, name, log, before, script, flags } = input;
  // SAFETY: dynamically imports the target worktree's Builder and campaign modules for cross-tree prompt diffing.
  const [builderMod, campMod, roundMod, termsMod, actionsMod] = (await Promise.all([
    import(join(tree, "src/builder/session.ts")),
    import(join(tree, "tools/campaign/campaign.ts")),
    import(join(tree, ROUND)),
    import(join(tree, "tools/campaign/campaign-terms.ts")),
    import(join(tree, "tools/campaign/campaign-actions.ts")),
  ])) as [
    typeof import("#src/builder/session.ts"),
    typeof import("#tools/campaign/campaign.ts"),
    typeof import("#tools/campaign/round.ts"),
    typeof import("#tools/campaign/campaign-terms.ts"),
    typeof import("#tools/campaign/campaign-actions.ts"),
  ];
  const events = read(log);
  const led = script === BUILDER ? termsMod.flagsOf([...flags, "--name", name, "--dry-run"]) : null;
  const parsed =
    led ??
    parseArgs({
      args: [...flags, "--name", name],
      options: { ...roundMod.SESSION_OPTIONS, ...campMod.FORK_OPTIONS },
    }).values;
  const setting = campMod.settingAsked(parsed, campMod.recordedSetting(events));
  const campaign = await campMod.openCampaign({ ...campMod.packNamed(parsed), ...setting.named });
  const [parent, reference] = await Promise.all([
    campMod.resolveCheckpoint(
      campaign,
      "--parent",
      "parent" in parsed ? (asString(parsed.parent) ?? "latest") : "latest",
    ),
    campMod.resolveCheckpoint(campaign, "--reference", campMod.PROMOTED),
  ]);
  const opening = led === null ? null : termsMod.opened(log, led, "scripted");
  const model = campMod.modelNamed(
    asString(parsed.builder) ?? opening?.seats.builder?.model ?? "claude/claude-opus-5-5",
  );
  const forked = campMod.seatFork(log, "build", model, {
    "fork-from": parsed["fork-from"],
    "at-turn": parsed["at-turn"],
    nudge: parsed.nudge,
  });
  const seconds = Number(parsed.minutes ?? roundMod.SESSION_OPTIONS.minutes.default) * 60;
  const packageOf = roundMod.packaged(campaign);
  const request: BuildRequest = {
    id: "session" in parsed ? (asString(parsed.session) ?? "b-prompt") : "b-prompt",
    parent: parent.dir,
    reference: reference.dir,
    states: campaign.states,
    memory: campaign.memory,
    tasks: taskSets(events).released.map((version) => ({ version, task: packageOf(version) })),
    contract: campaign.contract,
    resources: campaign.resources,
    model,
    models: campaign.builder,
    // SAFETY: effort flag matches pi's thinking levels in the target worktree.
    effort: (isString(parsed["builder-effort"])
      ? parsed["builder-effort"]
      : "high") as BuildRequest["effort"],
    limits: {
      ...setting.named.limits,
      wallSeconds: seconds,
      turns: Number(parsed.turns ?? roundMod.SESSION_OPTIONS.turns.default),
      practiceSolves: Number(roundMod.SESSION_OPTIONS["practice-solves"].default),
      ...campMod.commandSeconds(seconds),
    },
    solve: setting.named.limits,
    solver: { model: priceKey(campaign.test.model), effort: campaign.test.effort },
    log,
    repoRoot: campaign.repo,
    otherTrees: campaign.trees,
    practise: async () => {
      throw new Error("prompt composition never executes practise");
    },
    resumeWith: forked?.resumeWith,
    ...(led !== null && opening !== null
      ? {
          campaign: actionsMod.campaignTools(
            {
              log,
              values: led,
              opening,
              seats: { seated: roundMod.solved },
              held: roundMod.solved,
              campaign,
              setting,
              paid: "scripted",
              maxMoves: 1,
              used: 0,
              began: before,
              failed: null,
            },
            "starts-nothing",
          ),
        }
      : {}),
  };
  return printMode(await builderMod.building(request), log, before, name);
}

export async function composePrompt(input: {
  readonly tree: string;
  readonly name: string;
  readonly log: string;
  readonly command: readonly string[];
  readonly die: CommandArgs["die"];
}): Promise<number> {
  const { tree, name, log, command, die } = input;
  const [script, ...flags] = command;
  if (script !== EXAMINE && script !== DRAFT && script !== BUILDER && script !== SESSION) {
    return die(
      `prompt composes Examiner, draft, or Builder: -- ${EXAMINE} | ${DRAFT} | ${BUILDER} | ${SESSION}`,
    );
  }
  const before = read(log).length;
  const show = (mode: PrintableMode, resumeWith: string | undefined) =>
    printMode({ ...mode, opening: resumeWith ?? mode.opening }, log, before, name);
  runtimeProcess.chdir(tree);
  if (script === BUILDER || script === SESSION) {
    return await composeBuilder({ tree, name, log, before, script, flags });
  }
  if (script === DRAFT) {
    // SAFETY: target worktree exports draftCommand and drafting.
    const [{ draftCommand }, { drafting }] = (await Promise.all([
      import(join(tree, script)),
      import(join(tree, "src/examiner/draft.ts")),
    ])) as [typeof import("#tools/eval/draft.ts"), typeof import("#src/examiner/draft.ts")];
    await draftCommand(
      [...flags, "--name", name],
      (request) =>
        show(
          drafting(request, async (action) => await action(), undefined),
          request.resumeWith,
        ),
      null,
    );
    return 0;
  }
  // SAFETY: target worktree exports examineCommand and writing.
  const [{ examineCommand }, { writing }] = (await Promise.all([
    import(join(tree, script)),
    import(join(tree, "src/examiner/write.ts")),
  ])) as [typeof import("#tools/eval/examine.ts"), typeof import("#src/examiner/write.ts")];
  await examineCommand([...flags, "--name", name], (request) =>
    show(writing(request, undefined), request.resumeWith),
  );
  return 0;
}
