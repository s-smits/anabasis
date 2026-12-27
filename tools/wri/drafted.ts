import { DRAFT_NOTES_HEADING, draftOf, openingOf, stagedExamOf } from "#src/campaign/opening.ts";
import { type Draft, draftFaults, type Witness, witnessOf } from "#src/examiner/draft.ts";
import { unadmitted } from "#src/kernel/acceptance.ts";
import { readAnswerFiles } from "#src/kernel/answer-files.ts";
import { verdictsOf, writtenTasks } from "#src/kernel/solves.ts";
import { eventsOf, type LogEvent, read } from "#src/kernel/log.ts";
import { callsOf } from "#src/kernel/trace.ts";
import { spelled, type Task } from "#src/kernel/verify.ts";
import { sha256 } from "#src/meta/digest.ts";
import { lstatSync, readdirSync, readFileSync } from "#src/meta/filesystem.ts";
import { capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { asArray, asString, isNumber, isString, textOf } from "#src/meta/json-shape.ts";
import { join, sep } from "#src/meta/path.ts";
import { plural } from "#src/meta/text.ts";
import { taskCheckers } from "#tools/campaign/exam.ts";
import { indexOf } from "./folds.ts";

const NOT_RECORDED = "not recorded";
const CLIP = 140;
const clip = (t: string) => (t.length <= CLIP ? t : `${t.slice(0, CLIP)}...`);
const words = (t: string) => t.split(/\s+/u).filter(Boolean).length;
const digestOf = (p: string) => sha256(p).slice(0, 12);

function promptOf(events: readonly LogEvent[]): string | null {
  const p = openingOf(events)?.prompt ?? eventsOf(events, "draft.started")[0]?.event.data.prompt;
  return asString(p);
}

function standingRow(draft: Draft, session: string): string {
  const obj =
    draft.objective === undefined
      ? `none (reason given: ${Object.hasOwn(draft, "unmeasured") ? "yes" : NOT_RECORDED})`
      : `${draft.objective.direction}, a quantity of ${plural(words(draft.objective.quantity), "word")}`;
  const fams = new Set(draft.tasks.map(({ family }) => family)).size;
  const base =
    draft.baseline === undefined || draft.baseline.length === 0
      ? ""
      : `, ${String(draft.baseline.length)} baseline`;
  return `standing draft (${session}): ${plural(draft.rules.length, "rule")} (${draft.rules.map(({ id }) => id).join(", ")}), ${plural(draft.checks.length, "check")}, objective ${obj}, ${plural(draft.tasks.length, "example")} in ${String(fams)} ${fams === 1 ? "family" : "families"}, controls ${String(draft.accept.length)} accepted${base} and ${String(draft.reject.length)} refused`;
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
          draft.evaluatorLanguage === "python" && !Object.hasOwn(draft, "answerFormat")
            ? `shape faults in the standing draft (under current rules): ${draftFaults(draft).map(clip).join("; ") || "none"}`
            : "shape faults in the standing draft: not read, because it has the form that exams had until December 2026",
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

interface GradeOptions {
  readonly log: string;
  readonly solve: string | undefined;
  readonly answers: string | undefined;
  readonly emit?: (line: string) => void;
}

interface Graded extends Witness {
  readonly task: string;
  readonly label: string;
  readonly recorded: string | null;
}

function folderAnswers(dir: string): Graded[] {
  const names = (under: string, recursive: boolean) =>
    readdirSync(under, { recursive, encoding: "utf8" })
      .filter((path) => !path.split(sep).some((part) => part.startsWith(".")))
      .toSorted();
  return names(dir, false)
    .filter((name) => lstatSync(join(dir, name)).isDirectory())
    .map((name) => {
      const folder = join(dir, name);
      const files = names(folder, true)
        .filter((path) => lstatSync(join(folder, path)).isFile())
        .map((path) => ({ path, base64: readFileSync(join(folder, path)).toString("base64") }));
      return {
        task: name.split("--")[0] ?? "",
        ...witnessOf(files),
        label: `${name}  ${sha256(capturedJsonStringify(files)).slice(0, 8)}  ${plural(files.length, "file")}`,
        recorded: null,
      };
    });
}

function solveAnswer(log: string, events: readonly LogEvent[], named: string): Graded {
  const verdict = [...verdictsOf(events).values()].find(
    ({ solve }) => solve === named || solve.endsWith(`-${named}`),
  );
  if (verdict === undefined) throw new Error(`the log holds no verdict of solve ${named}`);
  const { solve, task, answer, kind, checker, files } = verdict;
  if (task === null || answer === undefined)
    throw new Error(`solve ${solve}'s verdict names no task or holds no answer (${kind})`);
  return {
    task,
    answer,
    files: readAnswerFiles(log, files ?? []),
    label: solve,
    recorded: checker === null ? kind : spelled(checker),
  };
}

export async function grade({ log, solve, answers, emit = console.log }: GradeOptions): Promise<number> {
  const events = read(log);
  const staged = stagedExamOf(log, events);
  if (staged === null) throw new Error("the campaign drafted no exam of its own");
  const { verify, tasks } = taskCheckers({ ...staged, log, events, packRoots: [staged.bundle] });
  const byTaskId = new Map<string, Task>([...writtenTasks(events), ...tasks].map((t) => [t.taskId, t]));
  const graded =
    solve !== undefined
      ? [solveAnswer(log, events, solve)]
      : answers !== undefined
        ? folderAnswers(answers)
        : null;
  if (graded === null) throw new Error("name --solve, or --answers");
  for (const { task: taskId, answer, files, label, recorded } of graded) {
    const task = byTaskId.get(taskId);
    const now =
      task === undefined
        ? "no such task in the log or the pack"
        : spelled(await verify(task, answer, undefined, files));
    emit(`${label}  ${taskId}  ${recorded === null ? "" : `recorded: ${recorded}, regraded: `}${now}`);
  }
  return 0;
}
