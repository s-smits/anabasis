import { Type } from "typebox";
import { builderAdvice } from "#tools/campaign/campaign-actions.ts";
import { type CommandArgs, printed } from "#skills/main/cli.ts";
import { CODEX, type CodexAuthState, codexAuthStatus } from "#src/agent/backends/antigravity-auth.ts";
import { CLAUDE_API_PROVIDER } from "#src/agent/backends/claude.ts";
import { type BuildRequest, practiceDocument } from "#src/builder/session.ts";
import { EXAMINE, namesOf } from "#src/campaign/admission.ts";
import { openingOf, pendingSignals } from "#src/campaign/opening.ts";
import { withAdvice } from "#src/examiner/session.ts";
import { harnessInventory } from "#src/harness/programs.ts";
import { countLogLines, eventsOf, type LogEvent, read } from "#src/kernel/log.ts";
import { priceKey } from "#src/kernel/meter.ts";
import { taskSets } from "#src/kernel/task.ts";
import { boundText, hasText, plural } from "#src/meta/text.ts";
import { AGENT_DIR, GUIDE_FILE } from "#src/meta/bundle-layout.ts";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "#src/meta/filesystem.ts";
import { capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { asRecord, asString, isString, textOf } from "#src/meta/json-shape.ts";
import { tmpdir } from "#src/meta/os.ts";
import { errorMessage, parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { basename, dirname, join } from "#src/meta/path.ts";
import { compareCodeUnits } from "#src/meta/digest.ts";
import { directCodingTools, ENVIRONMENT_NOTES } from "#src/tools/answer.ts";
import { seats as seatFlags } from "#tools/runs/fresh.ts";
import { type Env, TOKEN } from "#tools/runs/logins.ts";
import { seatFlagsOf } from "#tools/runs/receipt.ts";
import { BUILDER, DRAFT, ROUND } from "#tools/runs/registry.ts";
import type { KeptSeat, Reading, readingOf } from "./live-seat.ts";

export const ratioText = ({ finished, started }: { readonly finished: number; readonly started: number }) =>
  `${String(finished)}/${String(started)}`;
const hasDraft = (r: Reading) => r.drafted > 0 || Object.keys(r.audits).length > 0 || r.frozen > 0;
const hasBuild = (r: Reading) =>
  r.checkpoints > 0 || r.practice.started > 0 || r.promotions > 0 || r.reverts > 0;
const hasComp = (r: Reading) => r.comparisons.length > 0 || r.reported > 0;
const hasExam = (r: Reading) => r.proposed > 0 || Object.keys(r.gates).length > 0 || r.held > 0;

const SESSION = "tools/campaign/session.ts";
const CHECKPOINT = "tools/campaign/checkpoint.ts";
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
const HOME_LIST_LIMIT = 30;
const SKIP_HOME_DIRS = new Set([".git", ".venv", ".cache", "node_modules", "__pycache__", "tmp"]);
const PRIVATE_FILE_RE = /^(?:\.env(?:\..+)?|auth\.json|.*\.(?:pem|key))$/iu;
const GUIDE_PREVIEW_BYTES = 4096;
const PRACTICE_PREVIEW_COUNT = 3;
const PRACTICE_PREVIEW_BYTES = 800;
const ACTOR_BRIEF = [
  "You are inhabiting this seat verbatim for a blinded model-free behavioural walkthrough.",
  "Operate strictly from === SYSTEM, === OPENING, === HOME SNAPSHOT, and the === TOOL / === SCHEMA contracts below.",
  "Do not assume facts outside this packet.",
  "On each turn, state brief in-character reasoning and emit concrete JSON tool call(s) matching === SCHEMA, then stop and wait for host tool results.",
  "Stay strictly in character until told to step out of role for debrief.",
].join("\n");

const MODEL_ALIASES = new Map<string, string>([
  ["gpt-6.2-sol", "gpt"],
  ["gpt-6.3-astra", "astra"],
]);

export const modelAlias = (part: string): string => MODEL_ALIASES.get(part) ?? part;

const expandedSeats = (
  model: string,
  effort: string | null,
  command: readonly string[],
  die: CommandArgs["die"],
) => {
  const allowed = COMMAND_SEATS.find(([path]) => (command[0] ?? "").endsWith(path))?.[1];
  if (allowed === undefined) {
    return die(
      "--model and --effort seat harness-builder.ts, draft.ts, examine.ts, session.ts, or checkpoint.ts",
    );
  }
  if (command.some((one) => SEAT_FLAG_RE.test(one))) {
    return die("do not repeat seat flags after -- when passing --model or --effort");
  }
  const normModel = model.split(",").map(modelAlias).join(",");
  const normEffort =
    effort === null
      ? undefined
      : ((EFFORT_LETTER[effort] ?? (/^[lmhx]$/u.test(effort) ? effort : null))?.repeat(4) ?? effort);
  try {
    return { allowed: new Set(allowed), full: seatFlags(normModel, normEffort).seated };
  } catch (error) {
    return die(errorMessage(error));
  }
};

export function lockedSolverOf(events: readonly LogEvent[]) {
  const solver =
    asRecord(eventsOf(events, "campaign.setting").at(-1)?.event.data.solver) ?? openingOf(events)?.solver;
  const [model, effort] = [asString(solver?.model), asString(solver?.effort)];
  return model !== null && effort !== null ? { model, effort } : null;
}

export const seatedSolver = (command: readonly string[], events: readonly LogEvent[]): string | null =>
  [DRAFT, ...USES_SOLVER].some((path) => command[0]?.endsWith(path) === true)
    ? (seatFlagsOf(command).solver ?? lockedSolverOf(events)?.model ?? null)
    : null;

export function prepareSeatCommand(input: {
  readonly model: string | null;
  readonly effort: string | null;
  readonly cap?: number | undefined;
  readonly command: readonly string[];
  readonly events?: readonly LogEvent[] | undefined;
  readonly die: CommandArgs["die"];
}): readonly string[] {
  const { model, effort, cap, command, events, die } = input;
  const script = command[0] ?? "";
  let seatArgs: readonly string[] = [];
  if (model !== null || effort !== null) {
    if (model === null)
      return die("name --model alongside --effort (e.g. --model gpt-6.2-sol --effort high)");
    const { allowed, full } = expandedSeats(model, effort, command, die);
    seatArgs = full.flatMap((part, i) =>
      i % 2 === 0 && allowed.has(part.replace(/^--/u, "").replace(/-effort$/u, ""))
        ? [part, full[i + 1] ?? ""]
        : [],
    );
    const locked =
      events !== undefined && USES_SOLVER.some((p) => script.endsWith(p)) ? lockedSolverOf(events) : null;
    if (locked !== null) {
      const flags = new Map(
        full.flatMap((part, i) => (i % 2 === 0 ? [[part, full[i + 1] ?? ""] as const] : [])),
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
  }
  const addCap =
    cap !== undefined &&
    NEEDS_CAP.some((p) => script.endsWith(p)) &&
    !command.some((one) => CAP_FLAG_RE.test(one));
  return [...command, ...(addCap ? ["--cap", String(cap)] : []), ...seatArgs];
}

const KEY_OF: ReadonlyMap<string, string> = new Map([
  ["claude", TOKEN],
  [CLAUDE_API_PROVIDER, "ANTHROPIC_API_KEY"],
]);

export function requireLogins(
  command: readonly string[],
  env: Env,
  die: CommandArgs["die"],
  authStatus: () => CodexAuthState = codexAuthStatus,
): void {
  const providers = new Set(
    Object.values(seatFlagsOf(command)).flatMap((model) => model?.split("/", 1) ?? []),
  );
  for (const provider of providers) {
    const key = KEY_OF.get(provider);
    if (key !== undefined && !hasText(env[key])) {
      die(`${provider} seats need ${key}: start under bun --env-file=<the file that holds it>`);
    }
  }
  if (!providers.has(CODEX)) return;
  const status = authStatus();
  if (status !== "ready") {
    die(`Codex auth is ${status}: renew with \`codex exec\` before seating ${CODEX} models`);
  }
}

export function compareSeats(
  seats: readonly string[],
  readSeat: (seat: string) => KeptSeat,
  readOf: typeof readingOf,
  die: CommandArgs["die"],
): number {
  if (seats.length < 2) die("name two seats' prefixes or more");
  const readings = seats.map((seat) => {
    const { log, from, commit } = readSeat(seat);
    return { seat: basename(seat), commit, r: readOf(read(log), from, []) };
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
          row("reference solves", ({ trial }) => ratioText(trial)),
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
        ]
      : []),
    ...(any(({ campaignEnded }) => campaignEnded.length > 0)
      ? [row("ended", ({ campaignEnded }) => campaignEnded.join(", ") || "none")]
      : []),
  ];
  console.log(printed(["seat", ...readings.map(({ seat }) => seat)], rows));
  return 0;
}

function dirSnapshot(root: string, limit = HOME_LIST_LIMIT): string[] {
  if (!existsSync(root)) return ["(none)"];
  const entries: string[] = [];
  let truncated = false;
  const walk = (dir: string, prefix: string): void => {
    for (const item of readdirSync(dir, { withFileTypes: true }).toSorted((a, b) =>
      compareCodeUnits(a.name, b.name),
    )) {
      if (item.isSymbolicLink()) continue;
      if (item.isDirectory()) {
        if (SKIP_HOME_DIRS.has(item.name)) continue;
        walk(join(dir, item.name), prefix === "" ? item.name : `${prefix}/${item.name}`);
        if (truncated) return;
      } else if (item.isFile()) {
        if (PRIVATE_FILE_RE.test(item.name)) continue;
        if (entries.length >= limit) {
          truncated = true;
          return;
        }
        const full = join(dir, item.name);
        const rel = prefix === "" ? item.name : `${prefix}/${item.name}`;
        const size = lstatSync(full, { throwIfNoEntry: false })?.size ?? 0;
        entries.push(`${rel} (${String(size)} B)`);
      }
    }
  };
  walk(root, "");
  if (entries.length === 0) return ["(empty)"];
  return truncated ? [...entries, "… (more files omitted)"] : entries;
}

function builderHomeSnapshot(
  request: Pick<BuildRequest, "parent" | "states" | "tasks" | "resources">,
  events: readonly LogEvent[],
): string {
  const { parent: parentDir, states: statesDir, tasks, resources } = request;
  const parentDigest = basename(parentDir);
  const inv = harnessInventory(parentDir);
  const guidePath = join(parentDir, AGENT_DIR, GUIDE_FILE);
  const guideRaw = existsSync(guidePath) ? readFileSync(guidePath, "utf8").trim() : "";
  const guide = guideRaw === "" ? "(empty)" : boundText(guideRaw, GUIDE_PREVIEW_BYTES).shown;
  const kept = [...namesOf(events).keys()]
    .filter((digest) => digest !== parentDigest && existsSync(join(statesDir, digest)))
    .map((digest) => digest.slice(0, 8));
  const lines = [
    `parent harness: ${parentDigest}`,
    ...(inv === null
      ? ["harness inventory: unavailable"]
      : [
          `harness inventory: programs [${inv.programs.join(", ") || "none"}], hook ${inv.hook ? "before_submit" : "none"}, docs [${inv.docs.join(", ") || "none"}], guide ${String(inv.guideLines ?? 0)} lines (${String(inv.guideBytes)} B), lib ${String(inv.libFiles)} files (${String(inv.libLines)} lines), tree ${String(inv.treeFiles)} files`,
        ]),
    `shared/resources.json: ${plural(resources.length, "resource")}${resources.length > 0 ? ` (${resources.map(({ name }) => name).join(", ")})` : ""}`,
    `kept/: ${kept.length === 0 ? "(empty)" : kept.join(", ")}`,
    "standing home files: HARNESS.md, opening.md, shared/contract.json (MEMORY.md does not exist until written; prior notes appear in === OPENING)",
    `shared/practice/: ${plural(tasks.length, "released task")}`,
    ...tasks.slice(0, 8).flatMap(({ task }, idx) => {
      const { files, json } = practiceDocument(task);
      const fileList = [...files.keys()].toSorted(compareCodeUnits).join(", ");
      const head = `  - ${task.taskId} (family ${task.family})${fileList === "" ? "" : `; files: ${fileList}`}`;
      if (idx >= PRACTICE_PREVIEW_COUNT) return [head];
      const preview = boundText(json, PRACTICE_PREVIEW_BYTES).shown;
      return [head, preview];
    }),
    ...(tasks.length > 8 ? [`  … ${String(tasks.length - 8)} more released tasks`] : []),
    `--- harness/${AGENT_DIR}${GUIDE_FILE} ---`,
    guide,
  ];
  return lines.join("\n");
}

function examinerHomeSnapshot(log: string, events: readonly LogEvent[], syncedHome?: string): string {
  const homeDir = join(dirname(log), "examiner-home");
  const seedDir = openingOf(events)?.seedDir;
  const synced = syncedHome === undefined ? [] : dirSnapshot(syncedHome).filter((line) => line !== "(empty)");
  const persisted = dirSnapshot(homeDir);
  const homeEntries =
    synced.length === 0
      ? persisted
      : [
          ...synced,
          ...persisted.filter(
            (line) =>
              line !== "(none)" &&
              line !== "(empty)" &&
              !synced.some((one) => one.split(" (")[0] === line.split(" (")[0]),
          ),
        ];
  return [
    "$HOME (examiner-home/):",
    ...homeEntries.map((line) => `  ${line}`),
    ...(seedDir === undefined ? [] : ["seeds/:", ...dirSnapshot(seedDir).map((line) => `  ${line}`)]),
  ].join("\n");
}

function examinerActorMode(mode: PrintableMode): PrintableMode {
  const finishSchema = {
    name: "finish",
    description: mode.finish,
    parameters: Type.Object({ note: Type.String({ minLength: 1 }), environment_notes: ENVIRONMENT_NOTES }),
  };
  const coding = directCodingTools(["bash", "read", "write"]).map(({ name, description, parameters }) => ({
    name,
    description,
    parameters,
  }));
  return { ...mode, tools: [...mode.tools, ...coding, finishSchema] };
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

function printMode(
  mode: PrintableMode,
  log: string,
  before: number,
  name: string,
  actorHome?: string,
): never {
  const parts = [
    ...(actorHome === undefined ? [] : [`=== ACTOR SIMULATION BRIEF\n${ACTOR_BRIEF}`]),
    `=== SYSTEM\n${mode.system}`,
    `=== OPENING\n${mode.opening}`,
    ...(actorHome === undefined ? [] : [`=== HOME SNAPSHOT\n${actorHome}`]),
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
  const wrote = countLogLines(log) - before;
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
  readonly mode: "prompt" | "actor";
}): Promise<never> {
  const { tree, name, log, before, script, flags, mode } = input;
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
    led ?? parseArgs({ args: [...flags, "--name", name], options: roundMod.SESSION_OPTIONS }).values;
  const setting = campMod.settingAsked(parsed, campMod.recordedSetting(events));
  const campaign = await campMod.openCampaign({ ...campMod.packNamed(parsed), ...setting.named });
  const [parent, reference] = await Promise.all([
    campMod.resolveCheckpoint(
      campaign,
      "--parent",
      "parent" in parsed ? textOf(parsed.parent, "latest") : "latest",
    ),
    campMod.resolveCheckpoint(campaign, "--reference", campMod.PROMOTED),
  ]);
  const budget = pendingSignals(events).filter(({ kind }) => kind === "budget");
  const opening = led === null ? null : termsMod.opened(log, led, "scripted", budget);
  const externalWebSearch = (opening ?? openingOf(events))?.externalWebSearch;
  const model = campMod.modelNamed(
    asString(parsed.builder) ?? opening?.seats.builder?.model ?? "claude/claude-opus-5-5",
  );
  const seconds = Number(parsed.minutes ?? roundMod.SESSION_OPTIONS.minutes.default) * 60;
  const packageOf = roundMod.packaged(campaign);
  const standalone = "practice-solves" in parsed ? parsed : undefined;
  const request: BuildRequest = {
    cap: standalone === undefined ? undefined : roundMod.capNamed(standalone, "scripted"),
    id: "session" in parsed ? textOf(parsed.session, "b-prompt") : "b-prompt",
    parent: parent.dir,
    reference: reference.dir,
    states: campaign.states,
    memory: campaign.memory,
    tasks: taskSets(events).released.map((version) => ({ version, task: packageOf(version) })),
    contract: campaign.contract,
    resources: campaign.resources,
    model,
    models: campaign.seat,
    ...(externalWebSearch === true ? { externalWebSearch: true as const } : {}),
    // SAFETY: effort flag matches pi's thinking levels in the target worktree.
    effort: (isString(parsed["builder-effort"])
      ? parsed["builder-effort"]
      : "high") as BuildRequest["effort"],
    limits: {
      ...setting.named.limits,
      wallSeconds: seconds,
      turns: Number(parsed.turns ?? roundMod.SESSION_OPTIONS.turns.default),
      practiceSolves: Number(
        standalone?.["practice-solves"] ?? roundMod.SESSION_OPTIONS["practice-solves"].default,
      ),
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
  const actorHome = mode === "actor" ? builderHomeSnapshot(request, events) : undefined;
  const preview = opening === null ? undefined : { opening, advice: builderAdvice(log) };
  return printMode(await builderMod.building(request, preview), log, before, name, actorHome);
}

export async function composePrompt(input: {
  readonly tree: string;
  readonly name: string;
  readonly log: string;
  readonly command: readonly string[];
  readonly die: CommandArgs["die"];
  readonly mode?: "prompt" | "actor" | undefined;
}): Promise<number> {
  const { tree, name, log, command, die, mode = "prompt" } = input;
  const [script, ...flags] = command;
  if (script !== EXAMINE && script !== DRAFT && script !== BUILDER && script !== SESSION) {
    return die(
      `${mode} composes Examiner, draft, or Builder: -- ${EXAMINE} | ${DRAFT} | ${BUILDER} | ${SESSION}`,
    );
  }
  const events = read(log);
  const before = events.length;
  runtimeProcess.chdir(tree);
  if (script === BUILDER || script === SESSION) {
    return await composeBuilder({ tree, name, log, before, script, flags, mode });
  }
  const scratchHome = mode === "actor" ? mkdtempSync(join(tmpdir(), "ana-actor-home-")) : undefined;
  const show = (printable: PrintableMode, resumeWith: string | undefined) => {
    const actorHome = mode === "actor" ? examinerHomeSnapshot(log, events, scratchHome) : undefined;
    if (scratchHome !== undefined) rmSync(scratchHome, { recursive: true, force: true });
    const shaped = mode === "actor" ? examinerActorMode(printable) : printable;
    return printMode({ ...shaped, opening: resumeWith ?? shaped.opening }, log, before, name, actorHome);
  };
  try {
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
            drafting(request, async (action) => await action(), scratchHome),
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
    await examineCommand([...flags, "--name", name], (request) => {
      const writer = writing(request, undefined, { home: scratchHome });
      const tools = [...writer.tools, ...(request.messaging === undefined ? [] : [request.messaging])];
      return show({ ...writer, tools }, withAdvice(request.resumeWith ?? writer.opening, request));
    });
    return 0;
  } finally {
    if (scratchHome !== undefined) rmSync(scratchHome, { recursive: true, force: true });
  }
}
