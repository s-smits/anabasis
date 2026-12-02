/**
 * The drafted exam's structure and how it came to stand (lane 4), plus the Builder-visible public
 * exam view for lane 20 (`--public`):
 *
 *   bun tools/wri/drafted.ts <log> [--siblings | --public]
 */
import { openingOf } from "#src/campaign/opening.ts";
import { type Draft, draftFaults, draftOf } from "#src/examiner/draft.ts";
import { unadmitted } from "#src/kernel/acceptance.ts";
import { objectiveLine } from "#src/kernel/contract.ts";
import { eventsOf, type LogEvent, read, TRACE_KINDS } from "#src/kernel/log.ts";
import { practiceRan, verdictsOf } from "#src/kernel/solves.ts";
import { taskSets } from "#src/kernel/task.ts";
import { type Call, callsOf } from "#src/kernel/trace.ts";
import { sha256 } from "#src/meta/digest.ts";
import { existsSync, readdirSync, readFileSync } from "#src/meta/filesystem.ts";
import { capturedJsonStringify, parseJsonAs } from "#src/meta/json-runtime.ts";
import { asRecord, isNumber, isString } from "#src/meta/json-shape.ts";
import { join } from "#src/meta/path.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import { hashJsonValue } from "#src/meta/stable-json.ts";
import { plural } from "#src/meta/text.ts";
import { contractOf, readPack, stagedExamOf } from "#tools/campaign/exam.ts";
import { archiveOf } from "#tools/runs/registry.ts";
import { logAcross } from "#tools/runs/snapshots.ts";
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
