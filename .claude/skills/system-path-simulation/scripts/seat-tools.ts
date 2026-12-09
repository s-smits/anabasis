import { type CodexAuthState, codexAuthStatus } from "#src/agent/backends/codex-auth.ts";
import { CODEX } from "#src/agent/backends/models.ts";
import type { CommandArgs } from "#skills/main/cli.ts";
import type { building as Building, BuildRequest } from "#src/builder/session.ts";
import { EXAMINE } from "#src/campaign/admission.ts";
import type { drafting as Drafting } from "#src/examiner/draft.ts";
import type { writing as Writing } from "#src/examiner/write.ts";
import { type LogEvent, read } from "#src/kernel/log.ts";
import { priceKey } from "#src/kernel/meter.ts";
import { taskSets } from "#src/kernel/task.ts";
import { existsSync, readFileSync } from "#src/meta/filesystem.ts";
import { capturedJsonStringify, parseJsonAs } from "#src/meta/json-runtime.ts";
import { isString } from "#src/meta/json-shape.ts";
import { basename, dirname, join } from "#src/meta/path.ts";
import { parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { plural } from "#src/meta/text.ts";
import type {
  commandSeconds as CommandSeconds,
  FORK_OPTIONS as ForkOptions,
  modelNamed as ModelNamed,
  openCampaign as OpenCampaign,
  packNamed as PackNamed,
  recordedSetting as RecordedSetting,
  resolveCheckpoint as ResolveCheckpoint,
  seatFork as SeatFork,
  settingAsked as SettingAsked,
} from "#tools/campaign/campaign.ts";
import type { campaignTools as CampaignTools } from "#tools/campaign/campaign-actions.ts";
import type { flagsOf as FlagsOf, opened as Opened } from "#tools/campaign/campaign-terms.ts";
import type {
  packaged as Packaged,
  SESSION_OPTIONS as SessionOptions,
  solved as Solved,
} from "#tools/campaign/round.ts";
import type { draftCommand as DraftCommand } from "#tools/eval/draft.ts";
import type { examineCommand as ExamineCommand } from "#tools/eval/examine.ts";
import { seats as seatFlags } from "#tools/runs/fresh.ts";
import { seatFlagsOf } from "#tools/runs/receipt.ts";
import { BUILDER, DRAFT, ROUND, SEED_FILE } from "#tools/runs/registry.ts";
import type { KeptSeat, Reading, readingOf } from "./live-seat.ts";

const hasDraft = (r: Reading) => r.drafted > 0 || Object.keys(r.audits).length > 0 || r.frozen > 0;
const hasBuild = (r: Reading) =>
  r.checkpoints > 0 || r.practice.started > 0 || r.promotions > 0 || r.reverts > 0;
const hasComp = (r: Reading) => r.comparisons.length > 0 || r.reported > 0;
const hasExam = (r: Reading) => r.proposed > 0 || Object.keys(r.gates).length > 0 || r.held > 0;
const ratio = ({ finished, started }: { readonly finished: number; readonly started: number }) =>
  `${String(finished)}/${String(started)}`;

const SESSION = "tools/campaign/session.ts";
const CHECKPOINT = "tools/campaign/checkpoint.ts";
const SEATED = ["--examiner", "--examiner-effort", "--reviewer", "--reviewer-effort"] as const;
const SEAT_FLAG_RE = /^--(?:builder|examiner|reviewer|solver)(?:-effort)?(?:=|$)/u;
const EFFORT_WORDS: Readonly<Record<string, string>> = { low: "l", medium: "m", high: "h", xhigh: "x" };
const COMMAND_SEATS: readonly (readonly [string, readonly string[]])[] = [
  [BUILDER, ["builder", "examiner", "reviewer", "solver"]],
  [DRAFT, ["examiner", "reviewer"]],
  [EXAMINE, ["examiner"]],
  [SESSION, ["builder", "reviewer"]],
  [CHECKPOINT, ["reviewer"]],
];
const THIN = 6;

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
  const normModel = model
    .split(",")
    .map((part) => (part === "gpt-6.2-sol" ? "gpt" : part))
    .join(",");
  const normEffort =
    effort === null
      ? undefined
      : ((EFFORT_WORDS[effort] ?? (/^[lmhx]$/u.test(effort) ? effort : null))?.repeat(4) ?? effort);
  let resolved: readonly string[];
  try {
    resolved = seatFlags(normModel, normEffort).seated;
  } catch (error) {
    return die(errorMessage(error));
  }
  const wanted = new Set(allowed);
  return resolved.flatMap((part, i) =>
    i % 2 === 0 && wanted.has(part.replace(/^--/u, "").replace(/-effort$/u, ""))
      ? [part, resolved[i + 1] ?? ""]
      : [],
  );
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

const MEASURES: readonly (readonly [string, (reading: Reading) => number | null])[] = [
  ["held", ({ held }) => held],
  ["proposed", ({ proposed }) => proposed],
];

const admissionsFrom = (events: readonly LogEvent[], from: number) =>
  events.flatMap((event, index) => (index >= from && event.kind === "task.gate" ? [index] : []));

function cutAt(events: readonly LogEvent[], from: number, limit: number | null): readonly LogEvent[] {
  const last = limit === null ? undefined : admissionsFrom(events, from)[limit - 1];
  return last === undefined ? events : events.slice(0, last + 1);
}

function columns(rows: readonly (readonly string[])[]): string[] {
  const widths: number[] = [];
  for (const row of rows) {
    for (const [at, cell] of row.entries()) widths[at] = Math.max(widths[at] ?? 0, cell.length);
  }
  return rows.map((row) =>
    row
      .map((cell, at) => cell.padEnd((widths[at] ?? 0) + 2))
      .join("")
      .trimEnd(),
  );
}

type Row = readonly [string, readonly string[]];

function compareRows(
  readings: readonly { readonly seat: string; readonly commit: string; readonly reading: Reading }[],
): readonly Row[] {
  const row = (label: string, pick: (reading: Reading) => number | string): Row => [
    label,
    readings.map(({ reading }) => String(pick(reading))),
  ];
  const perHeld = ({ held, billed }: Reading) =>
    held === 0 ? "none held" : `$${(billed / held).toFixed(2)}`;
  const countRows = (prefix: string, pick: (reading: Reading) => Readonly<Record<string, number>>) =>
    [...new Set(readings.flatMap(({ reading }) => Object.keys(pick(reading))))]
      .toSorted()
      .map((key) => row(`${prefix}${key}`, (reading) => pick(reading)[key] ?? 0));
  const any = (predicate: (reading: Reading) => boolean) =>
    readings.some(({ reading }) => predicate(reading));
  const rows: Row[] = [
    ["seat", readings.map(({ seat }) => basename(seat))],
    ["commit", readings.map(({ commit }) => commit)],
    row("minutes", ({ minutes }) => minutes.toFixed(0)),
    row("billed", ({ billed }) => `$${billed.toFixed(2)}`),
  ];
  if (any(hasDraft)) {
    rows.push(
      row("exam drafted", ({ drafted }) => drafted),
      ...countRows("  audit ", ({ audits }) => audits),
      row("frozen", ({ frozen }) => frozen),
    );
  }
  if (any(hasBuild)) {
    rows.push(
      row("checkpoints", ({ checkpoints }) => checkpoints),
      row("practice", ({ practice }) => ratio(practice)),
      row("promoted", ({ promotions }) => promotions),
    );
    if (any(({ reverts }) => reverts > 0)) rows.push(row("reverted", ({ reverts }) => reverts));
  }
  if (any(hasComp)) {
    rows.push(
      row("solves", ({ solves }) => ratio(solves)),
      row("reported", ({ reported }) => reported),
      ...countRows("  ruling ", ({ rulings }) => rulings),
    );
  }
  if (any(hasExam)) {
    rows.push(
      row("proposed", ({ proposed }) => proposed),
      ...countRows("  ", ({ gates }) => gates),
      row("held", ({ held }) => held),
      row("per held", perHeld),
    );
  }
  if (any(({ campaignEnded }) => campaignEnded.length > 0)) {
    rows.push(row("ended", ({ campaignEnded }) => campaignEnded.join(", ") || "none"));
  }
  return rows;
}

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
    return { seat, commit, reading: readOf(cutAt(read(log), from, limit), from, []) };
  });
  if (limit !== null) console.log(`each cut after its first ${plural(limit, "task admission")}`);
  console.log(columns(compareRows(readings).map(([label, cells]) => [label, ...cells])).join("\n"));
  return 0;
}

function pairOf(
  spec: string,
  limit: number | null,
  io: {
    readonly readSeat: (seat: string) => KeptSeat;
    readonly readOf: typeof readingOf;
    readonly die: CommandArgs["die"];
  },
) {
  const { readSeat, readOf, die } = io;
  const [first, second, ...rest] = spec.split(",");
  if (first === undefined || second === undefined || rest.length > 0) {
    return die(`${spec} is no <control>,<arm>`);
  }
  const seatAt = (seat: string) => {
    const kept = readSeat(seat);
    const folder = dirname(kept.log);
    const seed = existsSync(join(folder, SEED_FILE))
      ? parseJsonAs<{ from: string; events: number }>(readFileSync(join(folder, SEED_FILE), "utf8"))
      : null;
    return {
      ...kept,
      seat: basename(seat),
      events: read(kept.log),
      who: SEATED.map((flag) => {
        const at = kept.command.indexOf(flag);
        return at === -1 ? "default" : (kept.command[at + 1] ?? "default");
      }).join(" "),
      cut: seed === null ? "no seed" : `${basename(seed.from)} at event ${String(seed.events)}`,
    };
  };
  const [control, arm] = [seatAt(first), seatAt(second)];
  if (control.who !== arm.who) die(`${spec}: the two seats differ in who sits (${control.who}; ${arm.who})`);
  if (control.cut !== arm.cut) die(`${spec}: the two seeds differ (${control.cut}; ${arm.cut})`);
  const count = ({ events, from }: typeof arm) => admissionsFrom(events, from).length;
  const horizon = Math.min(limit ?? Infinity, count(control), count(arm));
  const readAt = ({ events, from }: typeof arm) => readOf(cutAt(events, from, horizon), from, []);
  return {
    name: `${control.seat},${arm.seat}`,
    model: arm.who.split(" ").slice(0, 2).join(" "),
    horizon,
    before: readAt(control),
    after: readAt(arm),
  };
}

export function pairSeats(
  specs: readonly string[],
  limit: number | null,
  readSeat: (seat: string) => KeptSeat,
  readOf: typeof readingOf,
  die: CommandArgs["die"],
): number {
  if (specs.length === 0) die("name each pair as <control>,<arm>");
  const readPairs = specs.map((spec) => pairOf(spec, limit, { readSeat, readOf, die }));
  const shown = (value: number | null) => (value === null ? "none" : String(value));
  const perAdm = (billed: number, n: number) => (n === 0 ? "none" : `$${(billed / n).toFixed(2)}`);
  const rows = readPairs.map(({ name, model, horizon, before, after }) => [
    name,
    model,
    horizon < THIN ? `${String(horizon)} thin` : String(horizon),
    ...MEASURES.map(([, of]) => `${shown(of(before))} / ${shown(of(after))}`),
    `${perAdm(before.billed, horizon)} / ${perAdm(after.billed, horizon)}`,
  ]);
  console.log(
    columns([
      ["pair", "examiner", "task admissions", ...MEASURES.map(([label]) => label), "$ per task admission"],
      ...rows,
    ]).join("\n"),
  );
  for (const model of new Set(readPairs.map((pair) => pair.model))) {
    const own = readPairs.filter((pair) => pair.model === model && pair.horizon >= THIN);
    const thin = readPairs
      .filter((pair) => pair.model === model && pair.horizon < THIN)
      .map(({ name }) => name);
    const signs = MEASURES.map(([label, of]) => {
      const moved = own.flatMap(({ before, after }) => {
        const [was, is] = [of(before), of(after)];
        return was === null || is === null ? [] : [Math.sign(is - was)];
      });
      const n = (sign: number) => String(moved.filter((each) => each === sign).length);
      return [`  ${label}`, `more in ${n(1)}, fewer in ${n(-1)}, the same in ${n(0)}`];
    });
    const sum = (side: "before" | "after") => own.reduce((total, pair) => total + pair[side].billed, 0);
    const admitted = own.reduce((total, { horizon }) => total + horizon, 0);
    console.log(
      `\n${model}, the arm against its control over ${plural(own.length, "pair")} of ${String(THIN)} task admissions or more:`,
    );
    console.log(
      columns([
        ...signs,
        [
          "  $ per task admission",
          `${perAdm(sum("before"), admitted)} against ${perAdm(sum("after"), admitted)}`,
        ],
      ]).join("\n"),
    );
    if (thin.length > 0) console.log(`  thin, not counted: ${thin.join(" ")}`);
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
  console.log(`=== SYSTEM\n${mode.system}\n\n=== OPENING\n${mode.opening}`);
  for (const tool of mode.tools) {
    console.log(`\n=== TOOL ${tool.name}\n${tool.description}`);
    if (tool.parameters !== undefined) {
      console.log(`=== SCHEMA ${tool.name}\n${capturedJsonStringify(tool.parameters, null, 2)}`);
    }
  }
  console.log(`\n=== NUDGE ${mode.nudge}\n=== FINISH ${mode.finish}`);
  const wrote = read(log).length - before;
  if (wrote !== 0) {
    console.error(`${name}: composing wrote ${String(wrote)} events`);
    return runtimeProcess.exit(1);
  }
  return runtimeProcess.exit(0);
}

async function loadBuilderModules(tree: string) {
  // SAFETY: targets current Anabasis trees exporting `building`, `campaignTools`, and campaign helpers.
  return (await Promise.all([
    import(join(tree, "src/builder/session.ts")),
    import(join(tree, "tools/campaign/campaign.ts")),
    import(join(tree, ROUND)),
    import(join(tree, "tools/campaign/campaign-terms.ts")),
    import(join(tree, "tools/campaign/campaign-actions.ts")),
  ])) as [
    { building?: typeof Building },
    {
      openCampaign: typeof OpenCampaign;
      packNamed: typeof PackNamed;
      resolveCheckpoint: typeof ResolveCheckpoint;
      PROMOTED: string;
      recordedSetting: typeof RecordedSetting;
      settingAsked: typeof SettingAsked;
      seatFork: typeof SeatFork;
      modelNamed: typeof ModelNamed;
      commandSeconds: typeof CommandSeconds;
      FORK_OPTIONS: typeof ForkOptions;
    },
    { packaged: typeof Packaged; SESSION_OPTIONS: typeof SessionOptions; solved: typeof Solved },
    { flagsOf: typeof FlagsOf; opened: typeof Opened },
    { campaignTools: typeof CampaignTools },
  ];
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
  const [builderMod, campMod, roundMod, termsMod, actionsMod] = await loadBuilderModules(tree);
  if (builderMod.building === undefined) {
    throw new Error(`${tree} predates Builder prompt composition (src/builder/session.ts:building)`);
  }
  const events = read(log);
  const ledValues = script === BUILDER ? termsMod.flagsOf([...flags, "--name", name, "--dry-run"]) : null;
  const parsed =
    ledValues ??
    parseArgs({
      args: [...flags, "--name", name],
      options: { ...roundMod.SESSION_OPTIONS, ...campMod.FORK_OPTIONS },
    }).values;
  const setting = campMod.settingAsked(parsed, campMod.recordedSetting(events));
  const campaign = await campMod.openCampaign({ ...campMod.packNamed(parsed), ...setting.named });
  const parentName = "parent" in parsed && isString(parsed.parent) ? parsed.parent : "latest";
  const [parent, reference] = await Promise.all([
    campMod.resolveCheckpoint(campaign, "--parent", parentName),
    campMod.resolveCheckpoint(campaign, "--reference", campMod.PROMOTED),
  ]);
  const opening = ledValues === null ? null : termsMod.opened(log, ledValues, "scripted");
  const builderSeat =
    (isString(parsed.builder) ? parsed.builder : undefined) ??
    opening?.seats.builder?.model ??
    "claude/claude-opus-5-5";
  const model = campMod.modelNamed(builderSeat);
  const forked = campMod.seatFork(log, "build", model, {
    "fork-from": parsed["fork-from"],
    "at-turn": parsed["at-turn"],
    nudge: parsed.nudge,
  });
  const seconds = Number(parsed.minutes ?? roundMod.SESSION_OPTIONS.minutes.default) * 60;
  const packageOf = roundMod.packaged(campaign);
  const request: BuildRequest = {
    id: "session" in parsed && isString(parsed.session) ? parsed.session : "b-prompt",
    parent: parent.dir,
    reference: reference.dir,
    states: campaign.states,
    memory: campaign.memory,
    tasks: taskSets(events).released.map((version) => ({ version, task: packageOf(version) })),
    contract: campaign.contract,
    resources: campaign.resources,
    model,
    models: campaign.builder,
    // SAFETY: effort string matches pi's thinking levels in the target tree.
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
    ...(ledValues !== null && opening !== null
      ? {
          campaign: actionsMod.campaignTools(
            {
              log,
              values: ledValues,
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
  if (
    script === undefined ||
    (script !== EXAMINE && script !== DRAFT && script !== BUILDER && script !== SESSION)
  ) {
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
    // SAFETY: targets current Anabasis trees exporting `drafting(terms, within, home?)`.
    const [{ draftCommand }, { drafting }] = (await Promise.all([
      import(join(tree, script)),
      import(join(tree, "src/examiner/draft.ts")),
    ])) as [{ draftCommand: typeof DraftCommand }, { drafting: typeof Drafting }];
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
  // SAFETY: these paths are modules of an Anabasis tree; a tree whose signatures differ fails below.
  const [{ examineCommand }, { writing }, { solved }] = (await Promise.all([
    import(join(tree, script)),
    import(join(tree, "src/examiner/write.ts")),
    import(join(tree, ROUND)),
  ])) as [{ examineCommand: typeof ExamineCommand }, { writing: typeof Writing }, { solved: typeof Solved }];
  // SAFETY: a tree before v0.14 takes its seats third, and the session exits before its first turn.
  await (examineCommand as (...given: unknown[]) => Promise<void>)(
    [...flags, "--name", name],
    (request: Parameters<typeof writing>[0] & { readonly resumeWith?: string }) =>
      show(writing(request, undefined), request.resumeWith),
    solved,
  );
  return 0;
}
