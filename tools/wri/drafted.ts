import { DRAFT_NOTES_HEADING, draftOf, openingOf, stagedExamOf } from "#src/campaign/opening.ts";
import { type Draft, draftFaults } from "#src/examiner/draft.ts";
import { unadmitted } from "#src/kernel/acceptance.ts";
import { type AnswerFile, capturedFiles, readAnswerFiles } from "#src/kernel/answer-files.ts";
import { answerFormatFault } from "#src/kernel/answer-schema.ts";
import { objectiveLine } from "#src/kernel/contract.ts";
import { practiceRan, ranUnder, solvesIn, verdictsOf, writtenTasks } from "#src/kernel/solves.ts";
import { eventsOf, type LogEvent, read, TRACE_KINDS } from "#src/kernel/log.ts";
import { taskSets } from "#src/kernel/task.ts";
import { callsOf } from "#src/kernel/trace.ts";
import { spelled, type Task } from "#src/kernel/verify.ts";
import { sha256 } from "#src/meta/digest.ts";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "#src/meta/filesystem.ts";
import {
  capturedJsonParse,
  capturedJsonStringify,
  jsonPathTokens,
  parseJsonAs,
  resolveJsonPath,
} from "#src/meta/json-runtime.ts";
import {
  asArray,
  asRecord,
  asString,
  isNumber,
  isString,
  type JsonValue,
  textOf,
  typeName,
} from "#src/meta/json-shape.ts";
import { join, sep } from "#src/meta/path.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import { hashJsonValue } from "#src/meta/stable-json.ts";
import { plural } from "#src/meta/text.ts";
import { contractOf, readPack, taskCheckers } from "#tools/campaign/exam.ts";
import { archiveOf } from "#tools/runs/registry.ts";
import { logAcross } from "#tools/runs/snapshots.ts";
import { WRI } from "./findings.ts";
import { indexOf } from "./folds.ts";
import { proposedTasks } from "./tasks.ts";

const NOT_RECORDED = "not recorded";
const CLIP = 140;
const clip = (t: string) => (t.length <= CLIP ? t : `${t.slice(0, CLIP)}...`);
const words = (t: string) => t.split(/\s+/u).filter(Boolean).length;
const digestOf = (p: string) => sha256(p).slice(0, 12);
const quoted = (w: string) => `'${w.replaceAll("'", String.raw`'\''`)}'`;

function promptOf(events: readonly LogEvent[]): string | null {
  const p = openingOf(events)?.prompt ?? eventsOf(events, "draft.started")[0]?.event.data.prompt;
  return asString(p);
}

function standingRow(draft: Draft, session: string): string {
  const obj =
    draft.objective === undefined
      ? `none (reason given: ${Object.hasOwn(draft, "unmeasured") ? "yes" : NOT_RECORDED})`
      : `${draft.objective.direction}, a quantity of ${plural(words(draft.objective.quantity), "word")}`;
  const fields = Object.keys(asRecord(asRecord(draft.answerFormat)?.properties) ?? {}).length;
  const fams = new Set(draft.tasks.map(({ family }) => family)).size;
  const base =
    draft.baseline === undefined || draft.baseline.length === 0
      ? ""
      : `, ${String(draft.baseline.length)} baseline`;
  return `standing draft (${session}): ${plural(draft.rules.length, "rule")} (${draft.rules.map(({ id }) => id).join(", ")}), ${plural(draft.checks.length, "check")}, objective ${obj}, ${plural(fields, "answer field")}, ${plural(draft.tasks.length, "example")} in ${String(fams)} ${fams === 1 ? "family" : "families"}, controls ${String(draft.accept.length)} accepted${base} and ${String(draft.reject.length)} refused`;
}

export function draftRows(events: readonly LogEvent[]): string[] {
  const [prompt, draft, draftCalls] = [
    promptOf(events),
    draftOf(events),
    callsOf(indexOf(events).traces, "draft"),
  ];
  const drafted = eventsOf(events, "exam.drafted").at(-1)?.event.data.session;
  const reading = eventsOf(events, "checker.read").at(-1)?.event;
  const frozen = eventsOf(events, "contract.frozen").at(-1)?.event.data;
  const authored = reading === undefined ? [] : unadmitted(events, []);
  const admitted = Array.isArray(frozen?.admitted) ? frozen.admitted.filter(isString) : null;
  const left = admitted === null ? [] : authored.filter((id) => !admitted.includes(id));
  const checkLine =
    reading === undefined
      ? `checks: checker reading ${NOT_RECORDED}`
      : `checks: ${String(asArray(reading.data.rows).length)} read, ${String(authored.length)} decided by their author; frozen with ${admitted === null ? `admissions ${NOT_RECORDED}` : `${String(admitted.length)} admitted (${admitted.join(", ") || "none"})`}${left.length === 0 ? "" : `; author-decided and not admitted: ${left.join(", ")}`}`;
  const sessions = eventsOf(events, "draft.finished").flatMap(({ event: { data } }) => {
    if (!isString(data.session)) return [];
    const cnt = (v: unknown, u: string) => (isNumber(v) ? plural(v, u) : `${u}s ${NOT_RECORDED}`);
    const spent = [
      cnt(data.tries, "draft"),
      cnt(data.turns, "turn"),
      isNumber(data.seconds) ? `${String(Math.round(data.seconds))} s` : `seconds ${NOT_RECORDED}`,
      isNumber(data.billed) ? `$${data.billed.toFixed(2)}` : `bill ${NOT_RECORDED}`,
    ];
    const puts = draftCalls.flatMap((c) => {
      if (c.id !== data.session || c.tool !== "draft_exam") return [];
      const at = `turn ${String(c.turn ?? "?")}`;
      if (c.text.startsWith("The draft stands")) return [`  ${at}: stands`];
      if (!c.text.startsWith("The draft does not stand."))
        return [`  ${at}: ${clip(c.text.split("\n")[0] ?? "")}`];
      const [faultSection = "", noteSection = ""] = c.text.split(`\n${DRAFT_NOTES_HEADING}\n`, 2);
      const faults = faultSection.split("\n").filter((l) => l.startsWith("- "));
      const notes = noteSection.split("\n").filter((l) => l.startsWith("- "));
      return [
        `  ${at}: does not stand, ${plural(faults.length, "fault")}${notes.length === 0 ? "" : `, ${plural(notes.length, "note")}`}`,
        ...faults.map((f) => `    ${clip(f)}`),
        ...notes.map((n) => `    note: ${clip(n.slice(2))}`),
      ];
    });
    return [
      `${data.session}: ended ${textOf(data.ended, NOT_RECORDED)} after ${spent.join(", ")}${isString(data.crash) ? `; crash: ${clip(data.crash)}` : ""}`,
      ...puts,
    ];
  });
  const extensions = eventsOf(events, "checker.admitted").flatMap(({ event: { data } }) =>
    isString(data.digest) ? [data.digest] : [],
  );
  const failed = draftCalls.filter(({ isError }) => isError);
  return [
    "draft: the exam's drafting as the log records it, each drafting session and each draft it put, then the standing draft's counts; ids, counts and the host's fault sentences only",
    prompt === null
      ? `prompt: ${NOT_RECORDED}`
      : `prompt: ${plural(words(prompt), "word")}, digest ${digestOf(prompt)}`,
    ...sessions,
    ...(draft === null
      ? ["standing draft: none"]
      : [
          standingRow(draft, textOf(drafted, "?")),
          `shape faults in the standing draft (under current rules): ${draftFaults(draft).map(clip).join("; ") || "none"}`,
        ]),
    checkLine,
    ...(extensions.length === 0
      ? []
      : [
          `extended checkers: ${String(extensions.length)} admitted (${extensions.map((d) => d.slice(0, 8)).join(", ")})`,
        ]),
    `drafting calls: ${String(draftCalls.length)}, ${String(failed.length)} failed`,
    ...failed.map(({ id, turn, tool }) => `  ${id} turn ${String(turn ?? "?")} ${tool}`),
  ];
}

export function siblingRows(prompt: string, archive: string, own: string): string[] {
  if (!existsSync(archive)) return [`siblings: no archive at ${archive}`];
  const digest = digestOf(prompt);
  const dirs = (dir: string) => readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory());
  const logs = dirs(archive).flatMap(({ name: host }) =>
    dirs(join(archive, host)).map(({ name }) => join(archive, host, name, "log.jsonl")),
  );
  const rows = logs.flatMap((log) => {
    if (log === own || !existsSync(log)) return [];
    const events = readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => l.includes('"kind":"campaign.opened"') || l.includes('"kind":"exam.drafted"'))
      .map((l) => parseJsonAs<LogEvent>(l));
    const theirs = promptOf(events);
    if (theirs === null || digestOf(theirs) !== digest) return [];
    const draft = draftOf(events);
    return [
      `  ${log.slice(archive.length + 1, -"/log.jsonl".length)}: ${draft === null ? "no standing draft" : standingRow(draft, "last")}`,
    ];
  });
  return [`siblings, drafted from the prompt of digest ${digest}: ${String(rows.length)}`, ...rows];
}

function publicExam(events: readonly LogEvent[], bundle: string): string[] {
  const format = draftOf(events)?.answerFormat;
  const pack = readPack(bundle);
  const contract = contractOf(pack.brief, format);
  const { held, released } = taskSets(events);
  const packed = new Map(pack.tasks.map((t) => [t.taskId, t.publicInput] as const));
  const proposals = new Map(proposedTasks(events).map((p) => [p.version, p] as const));
  const verdicts = verdictsOf(events);
  const passes = Map.groupBy(
    practiceRan(events).filter(({ id }) => verdicts.get(id)?.kind === "pass"),
    ({ under }) => under.task,
  );
  const releasedLines = released.flatMap((version) => {
    const p = proposals.get(version);
    const input = p?.input?.publicInput ?? packed.get(p?.taskId ?? "");
    const answers = new Map<string, { answer: string; solves: number }>();
    for (const { id } of passes.get(version) ?? []) {
      const a = verdicts.get(id)?.answer;
      if (a === undefined) continue;
      const d = hashJsonValue(a).slice(0, 8);
      answers.set(d, { answer: capturedJsonStringify(a), solves: (answers.get(d)?.solves ?? 0) + 1 });
    }
    return [
      `${p?.taskId ?? "no id"}  family ${p?.family ?? "none"}  version ${version.slice(0, 8)}`,
      `  public: ${input === undefined ? "not in the log or the pack" : capturedJsonStringify(input)}`,
      ...(answers.size === 0
        ? ["  no practice solve passed it"]
        : [...answers].map(
            ([d, { answer, solves }]) => `  practice pass ${d} (${plural(solves, "solve")}): ${answer}`,
          )),
    ];
  });
  return [
    "public exam: what crosses to the Builder of this campaign's exam, and its released tasks with their practice passes",
    "rules:",
    ...contract.rules.map((r) => `- ${r.id}: ${r.statement}`),
    `conventions: ${contract.conventions || "none"}`,
    `scope: ${contract.scope}`,
    `objective: ${contract.objective === undefined ? "none declared" : objectiveLine(contract.objective)}`,
    `answer format: ${capturedJsonStringify(format ?? null)}`,
    `released: ${plural(released.length, "task")}`,
    ...releasedLines,
    `held out: ${plural(held.length, "task")}, whose public input this view does not print`,
  ];
}

interface GradeOptions {
  readonly log: string;
  readonly task: string | undefined;
  readonly answer: string | undefined;
  readonly solve: string | undefined;
  readonly set: readonly string[];
  readonly answers: string | undefined;
  readonly emit?: (line: string) => void;
}

const clipped = (v: JsonValue | undefined) => {
  const s = String(capturedJsonStringify(v));
  return s.length > 80 ? `${s.slice(0, 80)}... (${String(s.length)} characters)` : s;
};

function withSet(answer: JsonValue, sets: readonly string[]) {
  let changed = answer;
  const said = sets.map((each) => {
    const at = each.indexOf("=");
    const given = at === -1 ? each : each.slice(0, at);
    const path = given.startsWith("$") ? given : `$.${given}`;
    const held = resolveJsonPath(changed, path);
    if (at === -1 || !held.found)
      throw new Error(
        `--set ${each}: ${path} is no field of the answer (an index goes in brackets: items[2].limit)`,
      );
    let value: JsonValue;
    try {
      value = capturedJsonParse(each.slice(at + 1));
    } catch (error) {
      throw new Error(`--set ${each}: the value is not JSON (a string is quoted: '"text"')`, {
        cause: error,
      });
    }
    if (typeName(value) !== typeName(held.value))
      throw new Error(
        `--set ${each}: ${path} holds a ${typeName(held.value)} and the value is a ${typeName(value)}`,
      );
    changed = withReplacedField(changed, path, value);
    return `set ${path}: ${clipped(held.value)} -> ${clipped(value)}`;
  });
  return { answer: changed, said };
}

function patchJsonPath(
  current: JsonValue | undefined,
  tokens: readonly string[],
  value: JsonValue,
): JsonValue {
  const [head, ...rest] = tokens;
  if (head === undefined) return structuredClone(value);
  if (Array.isArray(current)) {
    const index = Number(head.slice(1, -1));
    return current.with(index, patchJsonPath(current[index], rest, value));
  }
  const record = asRecord(current) ?? {};
  return { ...record, [head.slice(1)]: patchJsonPath(record[head.slice(1)], rest, value) };
}

export function withReplacedField(answer: JsonValue, path: string, value: JsonValue): JsonValue {
  const tokens = jsonPathTokens(path);
  if (tokens === null || !resolveJsonPath(answer, path).found) {
    throw new Error(`${path} is not an existing field of the answer`);
  }
  return patchJsonPath(answer, tokens, value);
}

type Graded = {
  readonly task: string;
  readonly version?: string | null;
  readonly answer: JsonValue;
  readonly files?: readonly AnswerFile[];
  readonly label: string | null;
  readonly recorded: string | null;
  readonly repeat: readonly string[];
};

function answersOf(options: GradeOptions, events: ReturnType<typeof read>): Graded[] {
  const base = ["bun", WRI, "grade", "--log", quoted(options.log)];
  if (options.answers !== undefined) {
    const dir = options.answers;
    return readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .toSorted()
      .map((file) => {
        const [bytes, stem] = [readFileSync(join(dir, file), "utf8"), file.slice(0, -".json".length)];
        const folder = join(dir, stem);
        const files =
          existsSync(folder) && statSync(folder).isDirectory()
            ? readdirSync(folder, { recursive: true, encoding: "utf8" })
                .filter(
                  (p) =>
                    !p.split(sep).some((part) => part.startsWith(".")) && lstatSync(join(folder, p)).isFile(),
                )
                .toSorted()
                .map((path) => ({ path, base64: readFileSync(join(folder, path)).toString("base64") }))
            : [];
        return {
          task: stem.split("--")[0] ?? "",
          answer: capturedJsonParse(bytes),
          files: capturedFiles(files),
          label: `${file}  ${sha256(bytes + capturedJsonStringify(files)).slice(0, 8)}${files.length > 0 ? ` + ${String(files.length)} files` : ""}`,
          recorded: null,
          repeat: [...base, "--answers", quoted(dir)],
        };
      });
  }
  const sets = options.set.flatMap((e) => ["--set", quoted(e)]);
  if (options.solve !== undefined) {
    const v = [...verdictsOf(events).values()].find(
      ({ solve }) => solve === options.solve || solve.endsWith(`-${options.solve ?? ""}`),
    );
    if (v === undefined) throw new Error(`the log holds no verdict of solve ${options.solve}`);
    if (v.task === null || v.answer === undefined)
      throw new Error(`solve ${v.solve}'s verdict names no task or holds no answer (${v.kind})`);
    const version = ranUnder(events, solvesIn(events)).find(({ id }) => id === v.solve)?.under.task ?? null;
    const recorded =
      v.checker === null ? `${v.kind}${v.fault === null ? "" : ` format: ${v.fault}`}` : spelled(v.checker);
    return [
      {
        task: v.task,
        version,
        answer: v.answer,
        files: readAnswerFiles(options.log, v.files ?? []),
        label: null,
        recorded,
        repeat: [...base, "--solve", v.solve, ...sets],
      },
    ];
  }
  if (options.task === undefined || options.answer === undefined)
    throw new Error("name --task and --answer, or --solve, or --answers");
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
  const events = read(options.log);
  const staged = stagedExamOf(options.log, events);
  if (staged === null) throw new Error("the campaign drafted no exam of its own");
  if (options.answers !== undefined && options.set.length > 0)
    throw new Error("--set changes one answer, not a folder");
  const { answerFormat } = staged.draft;
  const { verify, tasks: examples } = taskCheckers({
    ...staged,
    log: options.log,
    events,
    packRoots: [staged.bundle],
  });
  const byTaskId = new Map<string, Task>([...writtenTasks(events), ...examples].map((t) => [t.taskId, t]));
  const judged = async (task: Task, answer: JsonValue, files?: readonly AnswerFile[]) => {
    const fault = answerFormatFault(answerFormat, answer);
    return fault === null ? spelled(await verify(task, answer, undefined, files)) : `fail format: ${fault}`;
  };
  const emit = options.emit ?? console.log;
  const graded = answersOf(options, events);
  const many = options.answers !== undefined;
  for (const { task: taskId, answer, files, label, recorded } of graded) {
    const task = byTaskId.get(taskId);
    if (task === undefined) {
      if (!many) throw new Error(`neither the log nor the pack holds task ${taskId}`);
      emit(`${label ?? ""}  ${taskId}  no such task in the log or the pack`);
      continue;
    }
    if (many) {
      emit(`${label ?? ""}  ${taskId}  ${await judged(task, answer, files)}`);
      continue;
    }
    const { answer: changed, said } = withSet(answer, options.set);
    for (const line of said) emit(line);
    const now = await judged(task, answer, files);
    emit(
      [
        ...(recorded === null && said.length === 0 ? [now] : []),
        ...(recorded === null ? [] : [`recorded: ${recorded}`, `regraded: ${now}`]),
        ...(said.length === 0 ? [] : [`with the change: ${await judged(task, changed, files)}`]),
      ].join("\n"),
    );
  }
  emit(`repeat: ${graded[0]?.repeat.join(" ") ?? "nothing to grade"}`);
  return 0;
}

if (import.meta.main) {
  const args = runtimeProcess.argv.slice(2);
  const log = args.find((a) => !a.startsWith("--"));
  if (log === undefined)
    throw new Error("name a log: bun tools/wri/drafted.ts <log> [--siblings | --public]");
  if (args.includes("--public")) {
    const resolved = await logAcross(log, "record");
    const bundle = stagedExamOf(resolved)?.bundle;
    if (bundle === undefined) throw new Error("the campaign drafted no exam of its own");
    console.log(publicExam(read(resolved, TRACE_KINDS), bundle).join("\n"));
  } else {
    const events = read(log);
    const prompt = promptOf(events);
    console.log(
      [
        ...draftRows(events),
        ...(args.includes("--siblings") && prompt !== null
          ? siblingRows(prompt, archiveOf(import.meta.dir), log)
          : []),
      ].join("\n"),
    );
  }
}
