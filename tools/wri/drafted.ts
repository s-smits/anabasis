/**
 * The drafted exam's structure and how it came to stand (lane 4), plus the Builder-visible public
 * exam view for lane 20 (`--public`):
 *
 *   bun tools/wri/drafted.ts <log> [--siblings | --public]
 */
import { withReplacedField } from "#src/audit/probe.ts";
import { openingOf } from "#src/campaign/opening.ts";
import { type Draft, draftFaults, draftOf } from "#src/examiner/draft.ts";
import { unadmitted } from "#src/kernel/acceptance.ts";
import { type AnswerFile, capturedFiles, readAnswerFiles } from "#src/kernel/answer-files.ts";
import { answerFormatFault, objectiveLine } from "#src/kernel/contract.ts";
import { writtenTasks } from "#src/kernel/history.ts";
import { eventsOf, type LogEvent, read, TRACE_KINDS } from "#src/kernel/log.ts";
import { practiceRan, verdictsOf } from "#src/kernel/solves.ts";
import { taskSets } from "#src/kernel/task.ts";
import { type Call, callsOf } from "#src/kernel/trace.ts";
import { openVerifier, spelled, type Task } from "#src/kernel/verify.ts";
import { sha256 } from "#src/meta/digest.ts";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "#src/meta/filesystem.ts";
import { resolveJsonPath } from "#src/meta/json-evidence.ts";
import { capturedJsonParse, capturedJsonStringify, parseJsonAs } from "#src/meta/json-runtime.ts";
import { asRecord, isNumber, isRecord, isString, type JsonValue } from "#src/meta/json-shape.ts";
import { join, sep } from "#src/meta/path.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import { hashJsonValue } from "#src/meta/stable-json.ts";
import { plural } from "#src/meta/text.ts";
import { contractOf, readPack, stagedExamOf } from "#tools/campaign/exam.ts";
import { archiveOf } from "#tools/runs/registry.ts";
import { logAcross } from "#tools/runs/snapshots.ts";
import { WRI } from "./findings.ts";
import { indexOf } from "./folds.ts";
import { proposedTasks } from "./tasks.ts";

const NOT_RECORDED = "not recorded";
const FELL = "The draft does not stand.";
const ACCEPTED_PREFIX = "The draft stands";
/** A fault sentence is cut here: the host's sentences run to a few hundred characters. */
const CLIP = 140;

const clip = (text: string) => (text.length <= CLIP ? text : `${text.slice(0, CLIP)}...`);
const words = (text: string) => text.split(/\s+/u).filter(Boolean).length;
const digestOf = (prompt: string) => sha256(prompt).slice(0, 12);

function putsOf(draftCalls: readonly Call[], session: string): string[] {
  return draftCalls.flatMap((call) => {
    if (call.id !== session || call.tool !== "draft_exam") return [];
    const at = `turn ${String(call.turn ?? "?")}`;
    if (call.text.startsWith(ACCEPTED_PREFIX)) return [`  ${at}: stands`];
    if (!call.text.startsWith(FELL)) return [`  ${at}: ${clip(call.text.split("\n")[0] ?? "")}`];
    const faults = call.text.split("\n").filter((line) => line.startsWith("- "));
    return [
      `  ${at}: does not stand, ${plural(faults.length, "fault")}`,
      ...faults.map((fault) => `    ${clip(fault)}`),
    ];
  });
}

function sessionRows(events: readonly LogEvent[], draftCalls: readonly Call[]): string[] {
  const count = (value: unknown, unit: string) =>
    isNumber(value) ? plural(value, unit) : `${unit}s ${NOT_RECORDED}`;
  return eventsOf(events, "draft.finished").flatMap(({ event: { data } }) => {
    if (!isString(data.session)) return [];
    const spent = [
      count(data.tries, "draft"),
      count(data.turns, "turn"),
      isNumber(data.seconds) ? `${String(Math.round(data.seconds))} s` : `seconds ${NOT_RECORDED}`,
      isNumber(data.billed) ? `$${data.billed.toFixed(2)}` : `bill ${NOT_RECORDED}`,
    ];
    const crash = isString(data.crash) ? `; crash: ${clip(data.crash)}` : "";
    return [
      `${data.session}: ended ${isString(data.ended) ? data.ended : NOT_RECORDED} after ${spent.join(", ")}${crash}`,
      ...putsOf(draftCalls, data.session),
    ];
  });
}

function standingRow(draft: Draft, session: string): string {
  const objective =
    draft.objective === undefined
      ? `none (reason given: ${Object.hasOwn(draft, "unmeasured") ? "yes" : NOT_RECORDED})`
      : `${draft.objective.direction}, a quantity of ${plural(words(draft.objective.quantity), "word")}`;
  const fields = Object.keys(asRecord(asRecord(draft.answerFormat)?.properties) ?? {}).length;
  const families = new Set(draft.tasks.map(({ family }) => family)).size;
  const rules = draft.rules.map(({ id }) => id);
  return `standing draft (${session}): ${plural(rules.length, "rule")} (${rules.join(", ")}), ${plural(draft.checks.length, "check")}, objective ${objective}, ${plural(fields, "answer field")}, ${plural(draft.tasks.length, "example")} in ${String(families)} ${families === 1 ? "family" : "families"}, controls ${String(draft.accept.length)} accepted and ${String(draft.reject.length)} refused`;
}

function checkRow(events: readonly LogEvent[]): string {
  const reading = eventsOf(events, "checker.read").at(-1)?.event;
  if (reading === undefined) return `checks: checker reading ${NOT_RECORDED}`;
  const authored = unadmitted(events, []);
  const frozen = eventsOf(events, "contract.frozen").at(-1)?.event.data;
  const admitted = Array.isArray(frozen?.admitted) ? frozen.admitted.filter(isString) : null;
  const rows = Array.isArray(reading.data.rows) ? reading.data.rows.length : 0;
  const left = admitted === null ? [] : authored.filter((id) => !admitted.includes(id));
  const admittedText =
    admitted === null
      ? `admissions ${NOT_RECORDED}`
      : `${String(admitted.length)} admitted (${admitted.join(", ") || "none"})`;
  return `checks: ${String(rows)} read, ${String(authored.length)} decided by their author; frozen with ${admittedText}${left.length === 0 ? "" : `; author-decided and not admitted: ${left.join(", ")}`}`;
}

function promptOf(events: readonly LogEvent[]): string | null {
  const opened = openingOf(events)?.prompt;
  if (isString(opened)) return opened;
  const started = eventsOf(events, "draft.started")[0]?.event.data.prompt;
  return isString(started) ? started : null;
}

export function draftRows(events: readonly LogEvent[]): string[] {
  const prompt = promptOf(events);
  const drafted = eventsOf(events, "exam.drafted").at(-1)?.event.data.session;
  const draft = draftOf(events);
  const draftCalls = callsOf(indexOf(events).traces, "draft");
  const failed = draftCalls.filter(({ isError }) => isError);
  const standing =
    draft === null
      ? ["standing draft: none"]
      : [
          standingRow(draft, isString(drafted) ? drafted : "?"),
          `shape faults in the standing draft: ${draftFaults(draft).map(clip).join("; ") || "none"}`,
        ];
  return [
    "draft: the exam's drafting as the log records it, each drafting session and each draft it put, then the standing draft's counts; ids, counts and the host's fault sentences only",
    prompt === null
      ? `prompt: ${NOT_RECORDED}`
      : `prompt: ${plural(words(prompt), "word")}, digest ${digestOf(prompt)}`,
    ...sessionRows(events, draftCalls),
    ...standing,
    checkRow(events),
    `drafting calls: ${String(draftCalls.length)}, ${String(failed.length)} failed`,
    ...failed.map(({ id, turn, tool }) => `  ${id} turn ${String(turn ?? "?")} ${tool}`),
  ];
}

/** The archived campaigns drafted from the same prompt, each with its standing draft's counts. */
export function siblingRows(prompt: string, archive: string, own: string): string[] {
  if (!existsSync(archive)) return [`siblings: no archive at ${archive}`];
  const digest = digestOf(prompt);
  const logs = readdirSync(archive, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap(({ name: host }) =>
      readdirSync(join(archive, host), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map(({ name }) => join(archive, host, name, "log.jsonl")),
    );
  const rows = logs.flatMap((log) => {
    if (log === own || !existsSync(log)) return [];
    const lines = readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line.includes('"kind":"campaign.opened"') || line.includes('"kind":"exam.drafted"'));
    const events = lines.map((line) => parseJsonAs<LogEvent>(line));
    const theirs = promptOf(events);
    if (theirs === null || digestOf(theirs) !== digest) return [];
    const draft = draftOf(events);
    const name = log.slice(archive.length + 1, -"/log.jsonl".length);
    return [`  ${name}: ${draft === null ? "no standing draft" : standingRow(draft, "last")}`];
  });
  return [`siblings, drafted from the prompt of digest ${digest}: ${String(rows.length)}`, ...rows];
}

function publicExam(events: readonly LogEvent[], bundle: string): string[] {
  const format = draftOf(events)?.answerFormat;
  const contract = contractOf(readPack(bundle).brief, format ?? null);
  const { held, released } = taskSets(events);
  const packed = new Map(readPack(bundle).tasks.map((task) => [task.taskId, task.publicInput] as const));
  const proposals = new Map(proposedTasks(events).map((proposal) => [proposal.version, proposal] as const));
  const verdicts = verdictsOf(events);
  const passes = Map.groupBy(
    practiceRan(events).filter(({ id }) => verdicts.get(id)?.kind === "pass"),
    ({ under }) => under.task,
  );
  const releasedLines = released.flatMap((version) => {
    const proposal = proposals.get(version);
    const taskId = proposal?.taskId ?? null;
    const input = proposal?.input?.publicInput ?? packed.get(taskId ?? "");
    const answers = new Map<string, { answer: string; solves: number }>();
    for (const { id } of passes.get(version) ?? []) {
      const answer = verdicts.get(id)?.answer;
      if (answer === undefined) continue;
      const digest = hashJsonValue(answer).slice(0, 8);
      const seen = answers.get(digest);
      answers.set(digest, { answer: capturedJsonStringify(answer), solves: (seen?.solves ?? 0) + 1 });
    }
    return [
      `${taskId ?? "no id"}  family ${proposal?.family ?? "none"}  version ${version.slice(0, 8)}`,
      `  public: ${input === undefined ? "not in the log or the pack" : capturedJsonStringify(input)}`,
      ...(answers.size === 0
        ? ["  no practice solve passed it"]
        : [...answers].map(
            ([digest, { answer, solves }]) =>
              `  practice pass ${digest} (${plural(solves, "solve")}): ${answer}`,
          )),
    ];
  });
  return [
    "public exam: what crosses to the Builder of this campaign's exam, and its released tasks with their practice passes",
    "rules:",
    ...contract.rules.map((rule) => `- ${rule.id}: ${rule.statement}`),
    `conventions: ${contract.conventions || "none"}`,
    `scope: ${contract.scope}`,
    `objective: ${contract.objective === undefined ? "none declared" : objectiveLine(contract.objective)}`,
    `answer format: ${capturedJsonStringify(format ?? null)}`,
    `released: ${plural(released.length, "task")}`,
    ...releasedLines,
    `held out: ${plural(held.length, "task")}, whose public input this view does not print`,
  ];
}

if (import.meta.main) {
  const args = runtimeProcess.argv.slice(2);
  const log = args.find((arg) => !arg.startsWith("--"));
  if (log === undefined) {
    throw new Error("name a log: bun tools/wri/drafted.ts <log> [--siblings | --public]");
  }
  if (args.includes("--public")) {
    const resolved = await logAcross(log, "record");
    const bundle = stagedExamOf(resolved)?.bundle;
    if (bundle === undefined) throw new Error("the campaign drafted no exam of its own");
    console.log(publicExam(read(resolved, TRACE_KINDS), bundle).join("\n"));
  } else {
    const events = read(log);
    const prompt = promptOf(events);
    const siblings =
      args.includes("--siblings") && prompt !== null
        ? siblingRows(prompt, archiveOf(import.meta.dir), log)
        : [];
    console.log([...draftRows(events), ...siblings].join("\n"));
  }
}

interface GradeOptions {
  readonly log: string;
  readonly task: string | undefined;
  readonly answer: string | undefined;
  readonly solve: string | undefined;
  readonly set: readonly string[];
  readonly answers: string | undefined;
}

interface Graded {
  readonly task: string;
  readonly answer: JsonValue;
  readonly files?: readonly AnswerFile[];
  readonly label: string | null;
  readonly recorded: string | null;
  readonly repeat: readonly string[];
}

const quoted = (word: string) => `'${word.replaceAll("'", String.raw`'\''`)}'`;

const jsonTypeOf = (value: JsonValue | undefined): string => {
  if (value === null || value === undefined) return String(value);
  if (Array.isArray(value)) return "array";
  if (isRecord(value)) return "object";
  if (isString(value)) return "string";
  return isNumber(value) ? "number" : "boolean";
};

const clipped = (value: JsonValue | undefined) => {
  const said = String(capturedJsonStringify(value));
  return said.length > 80 ? `${said.slice(0, 80)}... (${String(said.length)} characters)` : said;
};

function withSet(answer: JsonValue, sets: readonly string[]): { answer: JsonValue; said: string[] } {
  let changed = answer;
  const said = sets.map((each) => {
    const at = each.indexOf("=");
    const given = at === -1 ? each : each.slice(0, at);
    const path = given.startsWith("$") ? given : `$.${given}`;
    const held = resolveJsonPath(changed, path);
    if (at === -1 || !held.found) {
      throw new Error(
        `--set ${each}: ${path} is no field of the answer (an index goes in brackets: items[2].limit)`,
      );
    }
    let value: JsonValue;
    try {
      value = capturedJsonParse(each.slice(at + 1));
    } catch (error) {
      throw new Error(`--set ${each}: the value is not JSON (a string is quoted: '"text"')`, {
        cause: error,
      });
    }
    if (jsonTypeOf(value) !== jsonTypeOf(held.value)) {
      throw new Error(
        `--set ${each}: ${path} holds a ${jsonTypeOf(held.value)} and the value is a ${jsonTypeOf(value)}`,
      );
    }
    changed = withReplacedField(changed, path, value);
    return `set ${path}: ${clipped(held.value)} -> ${clipped(value)}`;
  });
  return { answer: changed, said };
}

function answersOf(options: GradeOptions, events: ReturnType<typeof read>): Graded[] {
  const base = ["bun", WRI, "grade", "--log", quoted(options.log)];
  if (options.answers !== undefined) {
    const dir = options.answers;
    return readdirSync(dir)
      .filter((file) => file.endsWith(".json"))
      .toSorted()
      .map((file) => {
        const bytes = readFileSync(join(dir, file), "utf8");
        const nameStem = file.slice(0, -".json".length);
        const folder = join(dir, nameStem);
        const paths =
          existsSync(folder) && statSync(folder).isDirectory()
            ? readdirSync(folder, { recursive: true, encoding: "utf8" })
                .filter((path) => !path.split(sep).some((part) => part.startsWith(".")))
                .filter((path) => lstatSync(join(folder, path)).isFile())
                .toSorted()
            : [];
        const files = paths.map((path) => ({
          path,
          base64: readFileSync(join(folder, path)).toString("base64"),
        }));
        return {
          task: nameStem.split("--")[0] ?? "",
          answer: capturedJsonParse(bytes),
          files: capturedFiles(files),
          label: `${file}  ${sha256(bytes + capturedJsonStringify(files)).slice(0, 8)}${paths.length > 0 ? ` + ${String(paths.length)} files` : ""}`,
          recorded: null,
          repeat: [...base, "--answers", quoted(dir)],
        };
      });
  }
  const sets = options.set.flatMap((each) => ["--set", quoted(each)]);
  if (options.solve !== undefined) {
    const wanted = options.solve;
    const verdict = [...verdictsOf(events).values()].find(
      ({ solve }) => solve === wanted || solve.endsWith(`-${wanted}`),
    );
    if (verdict === undefined) throw new Error(`the log holds no verdict of solve ${wanted}`);
    if (verdict.task === null || verdict.answer === undefined) {
      throw new Error(`solve ${verdict.solve}'s verdict names no task or holds no answer (${verdict.kind})`);
    }
    const held =
      verdict.checker === null
        ? `${verdict.kind}${verdict.fault === null ? "" : ` format: ${verdict.fault}`}`
        : spelled(verdict.checker);
    return [
      {
        task: verdict.task,
        answer: verdict.answer,
        files: readAnswerFiles(options.log, verdict.files ?? []),
        label: null,
        recorded: held,
        repeat: [...base, "--solve", verdict.solve, ...sets],
      },
    ];
  }
  if (options.task === undefined || options.answer === undefined) {
    throw new Error("name --task and --answer, or --solve, or --answers");
  }
  return [
    {
      task: options.task,
      answer: capturedJsonParse(readFileSync(options.answer, "utf8")),
      label: null,
      recorded: null,
      repeat: [...base, "--task", quoted(options.task), "--answer", quoted(options.answer), ...sets],
    },
  ];
}

export async function grade(options: GradeOptions): Promise<number> {
  const { log } = options;
  const staged = stagedExamOf(log);
  if (staged === null) throw new Error("the campaign drafted no exam of its own");
  const { bundle, checks } = staged;
  if (options.answers !== undefined && options.set.length > 0) {
    throw new Error("--set changes one answer, not a folder");
  }
  const events = read(log);
  const tasks = new Map<string, Task>(
    [...writtenTasks(events), ...readPack(bundle).tasks].map((task) => [task.taskId, task]),
  );
  const answerFormat = draftOf(events)?.answerFormat;
  const verify = openVerifier({ checks, tools: join(bundle, ".toolchain"), packRoots: [bundle] });
  const judged = async (task: Task, answer: JsonValue, files?: readonly AnswerFile[]) => {
    const fault = answerFormat === undefined ? null : answerFormatFault(answerFormat, answer);
    return fault === null ? spelled(await verify(task, answer, undefined, files)) : `fail format: ${fault}`;
  };
  const graded = answersOf(options, events);
  const many = options.answers !== undefined;
  for (const { task: taskId, answer, files, label, recorded } of graded) {
    const task = tasks.get(taskId);
    if (task === undefined) {
      if (!many) throw new Error(`neither the log nor the pack holds task ${taskId}`);
      console.log(`${label ?? ""}  ${taskId}  no such task in the log or the pack`);
      continue;
    }
    if (many) {
      console.log(`${label ?? ""}  ${taskId}  ${await judged(task, answer, files)}`);
      continue;
    }
    const { answer: changed, said } = withSet(answer, options.set);
    for (const line of said) console.log(line);
    const now = await judged(task, answer, files);
    const plain = recorded === null && said.length === 0 ? [now] : [];
    const lines = [
      ...plain,
      ...(recorded === null ? [] : [`recorded: ${recorded}`, `regraded: ${now}`]),
      ...(said.length === 0 ? [] : [`with the change: ${await judged(task, changed, files)}`]),
    ];
    console.log(lines.join("\n"));
  }
  console.log(`repeat: ${graded[0]?.repeat.join(" ") ?? "nothing to grade"}`);
  return 0;
}
