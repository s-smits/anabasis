import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  type FauxResponseFactory,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { AuditorConfig } from "#src/audit/auditor.ts";
import { examine, type Examined, type Session } from "#src/examiner/session.ts";
import { openHarness } from "#src/harness/programs.ts";
import type { Control } from "#src/kernel/acceptance.ts";
import { type Contract, isWorkspaceContract, pointsFault } from "#src/kernel/contract.ts";
import { ANSWER_FILE, DELIVERABLES, readAnswerFiles } from "#src/kernel/answer-files.ts";
import { calibrationsOf, examinerSessions, proposalsOf, verdictsOf } from "#src/kernel/solves.ts";
import { eventsOf, LOG_FILE, read, readCompact, TRACE_KINDS } from "#src/kernel/log.ts";
import type { Task } from "#src/kernel/verify.ts";
import { existsSync, readFileSync } from "#src/meta/filesystem.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import {
  asRecord,
  isFunction,
  isString,
  type JsonObject,
  keyIfDefined,
  textOf,
} from "#src/meta/json-shape.ts";
import { dirname, join, resolve } from "#src/meta/path.ts";
import { parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { hashJsonValue } from "#src/meta/digest.ts";
import { shellQuote } from "#src/sandbox/isolation.ts";
import { selectedCodingTools } from "#src/tools/answer.ts";
import { campaignLog, starter } from "../campaign/campaign.ts";
import { checkpointCommand } from "../campaign/checkpoint.ts";
import { packControls, stagedExamOf } from "../campaign/exam.ts";
import { harnessBuilder } from "../campaign/harness-builder.ts";
import type { Seated } from "../campaign/round.ts";
import { sessionCommand } from "../campaign/session.ts";
import { codeLine } from "./manage.ts";
import { Misused, SEED_FILE } from "./registry.ts";

const ENDS = ["pass", "fail", "none"] as const;
type End = (typeof ENDS)[number];
interface Sides {
  readonly old: End;
  readonly fresh: End;
}
interface Script {
  readonly held: Sides;
  readonly starter: End;
}

const COPY = "rehearsal_copy";
const OWN = new Set(["held", "starter", "supply", "no-comparison"]);
const TOOL_USE = { stopReason: "toolUse" } as const;
const PRICE = { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 };
const GUIDE = "harness/agent/BUILT_AGENTS.md";
const SUMMARISER = "You are a context summarization assistant.";
const VOTES_IN_FLIGHT = 16;

const STAND_INS = ["first", "second"].map(
  (nth) => `Rehearsal stand-in: the archived task names no ${nth} point for the Judge.`,
);

const contentOf = ({ family, publicInput, hidden }: Task): string => {
  const record = asRecord(publicInput);
  const own =
    record === null
      ? publicInput
      : Object.fromEntries(Object.entries(record).filter(([key]) => key !== COPY));
  const kept = asRecord(hidden);
  const facts =
    kept === null
      ? hidden
      : Object.fromEntries(Object.entries(kept).filter(([key]) => key !== "judge_points"));
  return hashJsonValue({ family, publicInput: own, hidden: facts });
};

const endOf = (word: string): End | undefined => ENDS.find((end) => end === word);

export function sidesOf(flag: string): Sides {
  const [old, fresh, ...more] = flag.split(":").map(endOf);
  if (old === undefined || fresh === undefined || more.length > 0) {
    throw new Error(
      `${flag}: say how a solve ends under the reference harness and the new, each pass, fail or none, as none:pass`,
    );
  }
  return { old, fresh };
}

function answersOf(graded: readonly Control[], log: string | null) {
  const trial = new Set(log === null ? [] : calibrationsOf(read(log)).map(({ id }) => id));
  const solved =
    log === null
      ? []
      : [...verdictsOf(read(log)).values()].flatMap(({ solve, task, answer, files, checker }) =>
          trial.has(solve) ||
          task === null ||
          answer === undefined ||
          checker === null ||
          checker.kind === "faulty"
            ? []
            : [
                {
                  taskId: task,
                  answer,
                  files: readAnswerFiles(log, files ?? []),
                  refusedBy: checker.kind === "pass" ? null : "a check",
                },
              ],
        );
  const known = new Map<string, Partial<Record<"pass" | "fail", Control>>>();
  for (const control of [...graded, ...solved]) {
    const end = control.refusedBy === null ? "pass" : "fail";
    known.set(control.taskId, { [end]: control, ...known.get(control.taskId) });
  }
  return known;
}

function scripted(calls: readonly (readonly [string, JsonObject] | FauxResponseFactory)[], asked: number) {
  const faux = fauxProvider({ models: [{ id: "script", contextWindow: 200_000, cost: PRICE }] });
  let next = 0;
  const answer: FauxResponseFactory = (context, ...rest) => {
    faux.appendResponses([answer]);
    if (
      context.messages.some(
        ({ role, content }) => role === "system" && textOf(content).startsWith(SUMMARISER),
      )
    ) {
      return fauxAssistantMessage("A scripted session holds nothing to summarise.");
    }
    const at = next;
    next += 1;
    const call = calls[at];
    if (call !== undefined) {
      return isFunction(call)
        ? call(context, ...rest)
        : fauxAssistantMessage(fauxToolCall(call[0], call[1]), TOOL_USE);
    }
    if (at < calls.length + asked) return fauxAssistantMessage("The script holds no further call.");
    throw new Error("No more faux responses queued");
  };
  faux.setResponses([answer]);
  const models = createModels();
  models.setProvider(faux.provider);
  return { model: faux.getModel(), models: () => models };
}

function scriptedBuilder() {
  let [changed, compared, examined] = [false, false, false];
  const choose: FauxResponseFactory = (context) => {
    const last = JSON.stringify(context.messages.at(-1));
    const comparing = context.messages.some(
      (m) => m.role === "system" && m.toolsAdded?.some(({ name }) => name === "compare") === true,
    );
    if (compared && (last.includes("Call examine") || last.includes("refused the compare")) && !examined) {
      [changed, compared, examined] = [true, false, true];
      return fauxAssistantMessage(fauxToolCall("examine", {}), TOOL_USE);
    }
    if (compared && last.includes("call compare again")) {
      return fauxAssistantMessage(fauxToolCall("compare", {}), TOOL_USE);
    }
    const finish =
      compared ||
      (changed && !comparing) ||
      last.includes("no Examiner") ||
      last.includes("call finish again");
    const name = finish ? "finish" : changed ? "compare" : "bash";
    [changed, compared] = name === "bash" ? [true, false] : [false, name === "compare"];
    if (name === "finish") examined = false;
    const args =
      name === "bash"
        ? { command: `printf '\\nA rehearsal added this line.\\n' >> "$HOME/${GUIDE}"` }
        : { note: "The scripted Builder has no further action." };
    return fauxAssistantMessage(fauxToolCall(name, args), TOOL_USE);
  };
  return scripted(
    Array.from({ length: 300 }, () => choose),
    0,
  );
}

function scriptedJudge(): AuditorConfig {
  const faux = fauxProvider({ models: [{ id: "script-judge", contextWindow: 200_000, cost: PRICE }] });
  const vote: FauxResponseFactory = (context) => {
    faux.appendResponses([vote]);
    const shown = JSON.stringify(context.messages);
    const after = (label: string) => shown.indexOf(label) + label.length;
    const [one, other] = [
      hashJsonValue(shown.slice(after("Answer A:"), shown.indexOf("Answer B:"))),
      hashJsonValue(shown.slice(after("Answer B:"), shown.indexOf("Criteria to judge:"))),
    ];
    const better = one === other ? "neither" : one < other ? "A" : "B";
    const ids = [
      ...shown.slice(after("Criteria to judge:")).matchAll(/(?:\\n|\n)- ([a-z][a-z0-9-]*):/gu),
    ].map(([, id = ""]) => id);
    const payload = Object.fromEntries(
      ids.flatMap((id) => Object.entries({ [`${id}_reason`]: "scripted", [id]: better })),
    );
    return fauxAssistantMessage(fauxToolCall("record_vote", payload), TOOL_USE);
  };
  faux.setResponses(Array.from({ length: VOTES_IN_FLIGHT }, () => vote));
  const models = createModels();
  models.setProvider(faux.provider);
  return { model: faux.getModel(), effort: "medium", models: () => models };
}

export function scriptedSeats(script: Script, graded: readonly Control[], strayed: string[]): Seated {
  return (campaign, { reference }) => {
    const folder = dirname(campaign.log);
    if (!existsSync(join(folder, SEED_FILE))) {
      throw new Error(
        `${folder} is no seed: a rehearsal writes scripted solves, which a campaign's next round would count. Copy it first with bun run runs seed`,
      );
    }
    const answers = answersOf(graded, campaign.log);
    const least = starter(campaign);
    const writers = new Map<string, Promise<readonly string[]>>();
    const selectedOf = (dir: string) => {
      const known = writers.get(dir) ?? openHarness(dir).then(({ presets }) => selectedCodingTools(presets));
      writers.set(dir, known);
      return known;
    };
    const sideOf = async (dir: string) =>
      dir === reference ? "old" : dir === (await least).dir ? "starter" : "new";
    return {
      builder: scriptedBuilder(),
      judge: scriptedJudge(),
      setting: campaign.setting({ ...campaign.test, ...scripted([], 0) }),
      solve: async (task, harness, kill, comparison) => {
        const side = await sideOf(harness.dir);
        const wanted = examinerSessions(readCompact(campaign.log, TRACE_KINDS)).has(comparison)
          ? script.held.old
          : { old: script.held.old, new: script.held.fresh, starter: script.starter }[side];
        const copied = asRecord(asRecord(task.publicInput)?.[COPY])?.of;
        const known = {
          ...(isString(copied) ? answers.get(copied) : undefined),
          ...answers.get(task.taskId),
          ...answers.get(contentOf(task)),
        };
        const control = wanted === "none" ? undefined : known[wanted];
        const answer = asRecord(control?.answer);
        const missing = wanted !== "none" && answer === null;
        if (missing) {
          strayed.push(
            `${task.taskId} has no answer on record that the checks ${wanted === "pass" ? "accepted" : "rejected"}, so the script gave none`,
          );
        }
        const bash = (await selectedOf(harness.dir)).includes("bash");
        const put = (path: string, content: string): readonly [string, JsonObject] =>
          bash
            ? ["bash", { command: `printf %s ${shellQuote(content)} > ${path}` }]
            : ["write", { path, content }];
        const workspace = isWorkspaceContract(campaign.contract);
        const delivered = (control?.files ?? []).flatMap(({ path, text, base64 }) => {
          const at = workspace ? path : `${DELIVERABLES.folder}/${path}`;
          if (!bash) return text === undefined ? [] : [put(at, text)];
          const chunks = (base64.match(/.{1,65536}/gsu) ?? []).map(
            (chunk) => `printf %s ${shellQuote(chunk)} | base64 -d >> ${shellQuote(at)}`,
          );
          return [`mkdir -p "$(dirname ${shellQuote(at)})" && : > ${shellQuote(at)}`, ...chunks].map(
            (command) => ["bash", { command }] as const,
          );
        });
        const by = scripted(
          [
            ...(answer === null
              ? []
              : workspace
                ? delivered
                : [...delivered, put(ANSWER_FILE, JSON.stringify(answer))]),
            ...(wanted === "none" ? [] : [["submit", {}] as const]),
          ],
          campaign.limits.turns + 1,
        );
        const done = await campaign.solveOnce(task, harness, { ...campaign.test, ...by }, kill, comparison);
        const failed: readonly string[] = {
          pass: [],
          fail: ["rejected"],
          none: ["no-answer", "turns-ended"],
        }[wanted];
        const held =
          failed.length === 0
            ? done.ending.outcome === "pass"
            : done.ending.outcome === "fail" && failed.includes(done.ending.kind);
        if (!held && !missing) {
          strayed.push(
            `${done.solve}: ${task.taskId} under the ${side === "starter" ? "starter" : `${side === "old" ? "reference" : "new"} harness`} was scripted to ${wanted === "none" ? "give no answer" : wanted} and ended ${JSON.stringify(done.ending)}`,
          );
        }
        return done;
      },
    };
  };
}

function draftedSource(name: string) {
  const log = campaignLog(name);
  const staged = stagedExamOf(log);
  if (staged === null) {
    throw new Error(
      `campaign ${name} holds no exam of its own, and a rehearsal scripts answers from a drafted exam`,
    );
  }
  const seed = asRecord(capturedJsonParse(readFileSync(join(dirname(log), SEED_FILE), "utf8")));
  const sourceLog = isString(seed?.from) ? join(seed.from, LOG_FILE) : null;
  const source = sourceLog === null ? [] : read(sourceLog);
  const proposals = proposalsOf(source);
  const asked = new Map(
    proposals.flatMap(({ task }) => (task === null ? [] : [[task.taskId, contentOf(task)]])),
  );
  const passes = [...verdictsOf(source).values()].flatMap(({ task, answer, files, checker }) => {
    const content = task === null ? undefined : asked.get(task);
    return content !== undefined && answer !== undefined && checker?.kind === "pass" && sourceLog !== null
      ? [{ taskId: content, answer, files: readAnswerFiles(sourceLog, files ?? []), refusedBy: null }]
      : [];
  });
  const logEvents = readCompact(log, TRACE_KINDS);
  const admitted = new Set(
    eventsOf(logEvents, "checker.admitted").flatMap(({ event: { data } }) =>
      isString(data.digest) ? [data.digest] : [],
    ),
  );
  const unsupported = proposals.find(({ task }) => task?.checker !== undefined && !admitted.has(task.checker))
    ?.task?.checker;
  if (unsupported !== undefined) {
    throw new Misused(
      `source campaign uses task checker ${unsupported.slice(0, 8)} not admitted in this rehearsal log; replay is unsupported`,
    );
  }
  const held = new Set(proposalsOf(logEvents).map(({ version }) => version));
  const passed = new Set(passes.map(({ taskId }) => taskId));
  return {
    graded: [...packControls(staged.bundle), ...passes],
    later: proposals.flatMap(({ version, task, session }) =>
      task !== null && session !== null && !held.has(version) ? [task] : [],
    ),
    answered: proposals.flatMap(({ task }) => (task !== null && passed.has(contentOf(task)) ? [task] : [])),
  };
}

function scriptedExaminer(
  later: Task[],
  answered: readonly Task[],
  supply: number,
  graded: readonly Control[],
): Session<"write"> {
  const answers = answersOf(graded, null);
  let copies = 0;
  const callsFor = (wanted: number, contract: Contract): (readonly [string, JsonObject])[] => {
    const workspace = isWorkspaceContract(contract);
    const own = later.splice(0, wanted);
    const copied: Task[] = [];
    while (own.length + copied.length < wanted && copies < supply && answered.length > 0) {
      const source = answered[copies % answered.length];
      if (source === undefined) break;
      copies += 1;
      copied.push({
        ...source,
        publicInput: { ...asRecord(source.publicInput), [COPY]: { of: source.taskId, n: copies } },
      });
    }
    const all = [...own, ...copied];
    const pairs = all.map((task) => ({
      task,
      instance: {
        family: task.family,
        public_input: task.publicInput,
        hidden:
          pointsFault(contract.objective, task.hidden) === null
            ? (task.hidden ?? null)
            : { ...asRecord(task.hidden), judge_points: STAND_INS },
      },
    }));
    const groups = Map.groupBy(pairs, ({ task }) => task.checker);
    return [
      ...pairs.flatMap(({ task, instance }): (readonly [string, JsonObject])[] => {
        const source = asRecord(asRecord(task.publicInput)?.[COPY])?.of;
        const answer =
          answers.get(contentOf(task))?.pass ?? (isString(source) ? answers.get(source)?.pass : undefined);
        if (answer === undefined) return [];
        const files = (answer.files ?? []).map((f) =>
          f.text !== undefined ? { path: f.path, text: f.text } : { path: f.path, base64: f.base64 },
        );
        return [
          [
            "try_answer",
            workspace
              ? { ...instance, ...keyIfDefined("checker", task.checker), files }
              : {
                  ...instance,
                  ...keyIfDefined("checker", task.checker),
                  answer: answer.answer,
                  ...(files.length === 0 ? {} : { files }),
                },
          ],
        ];
      }),
      ...[...groups.entries()].map(
        ([checker, list]) =>
          [
            "update_taskset",
            { add: list.map(({ instance }) => instance), ...keyIfDefined("checker", checker) },
          ] as const,
      ),
      [
        "finish",
        { note: pairs.length === 0 ? "The source holds no further task." : "The source's next tasks." },
      ] as const,
    ];
  };
  return (request, wall) => {
    const queue = callsFor(request.wanted, request.contract);
    const pull: FauxResponseFactory = () => {
      const call = queue.shift();
      if (call === undefined) throw new Error("No more faux responses queued");
      return fauxAssistantMessage(fauxToolCall(call[0], call[1]), TOOL_USE);
    };
    const turns = queue.map(() => pull);
    const { rest } = request;
    const woken =
      rest === undefined
        ? undefined
        : async (examined: Examined) => {
            const ask = await rest(examined);
            if (ask !== null) {
              queue.splice(0, queue.length, ...callsFor(ask.wanted, ask.contract));
              turns.push(...queue.map(() => pull));
            }
            return ask;
          };
    return examine({ ...request, ...scripted(turns, 0), rest: woken }, wall);
  };
}

export async function rehearse(args: readonly string[]): Promise<void> {
  const { values, tokens } = parseArgs({
    args: [...args],
    strict: false,
    tokens: true,
    options: {
      held: { type: "string", default: "none:pass" },
      starter: { type: "string", default: "none" },
      supply: { type: "string", default: "0" },
      "no-comparison": { type: "boolean", default: false },
      id: { type: "string" },
      name: { type: "string" },
      builder: { type: "string" },
      solver: { type: "string" },
      reviewer: { type: "string" },
    },
  });
  const least = isString(values.starter) ? endOf(values.starter) : undefined;
  const seated = (["builder", "solver", "reviewer"] as const).filter((seat) => values[seat] !== undefined);
  if (seated.length > 0) throw new Error(`a rehearsal seats no model: drop --${seated.join(", --")}`);
  if (!isString(values.held) || least === undefined || !isString(values.name)) throw new Misused();
  const drafted = draftedSource(values.name);
  const seeded = dirname(campaignLog(values.name));
  if (existsSync(join(seeded, SEED_FILE))) {
    console.log(codeLine(resolve(import.meta.dir, "..", ".."), seeded));
  }
  const strayed: string[] = [];
  const seats = scriptedSeats({ held: sidesOf(values.held), starter: least }, drafted.graded, strayed);
  const dropped = new Set(
    tokens.flatMap((t) =>
      t.kind === "option" && OWN.has(t.name)
        ? t.inlineValue === false
          ? [t.index, t.index + 1]
          : [t.index]
        : [],
    ),
  );
  const flags = args.filter((_, index) => !dropped.has(index));
  try {
    if (values["no-comparison"] !== true && !isString(values.id)) {
      const left = await harnessBuilder(flags, {
        seated: seats,
        unreviewed: true,
        examine: scriptedExaminer(drafted.later, drafted.answered, Number(values.supply), drafted.graded),
      });
      if (left.move === "end" && left.ending === "environment") {
        strayed.push(`campaign ended environment (${left.why}) instead of finishing as scripted`);
      }
    } else if (isString(values.id)) await checkpointCommand(flags, seats);
    else if ((await sessionCommand(flags, seats)) === null) {
      strayed.push("the Builder's script left the harness as it was");
    }
  } catch (error) {
    for (const each of strayed) console.error(`⚠ ${each}`);
    throw error;
  }
  if (strayed.length === 0) return console.log("the rehearsal went as scripted");
  for (const each of strayed) console.error(`⚠ ${each}`);
  console.error("the rehearsal did not go as scripted: read each named solve's trace in the log");
  runtimeProcess.exitCode = 1;
}
