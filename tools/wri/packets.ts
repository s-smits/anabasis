/**
 * Blind grading packets across campaigns (lane 1) and offline `wri.ts grade` re-grading.
 *
 *   bun tools/wri/wri.ts packets --log <log>,<log>[,...] --out <dir> [--graders 2]
 *   bun tools/wri/wri.ts packets --out <dir> --join
 *   bun tools/wri/wri.ts grade --log <log> (--task <id> --answer <file> | --solve <id> | --answers <dir>)
 */
import { withReplacedField } from "#src/audit/probe.ts";
import { starterIn } from "#src/campaign/climb.ts";
import { draftOf } from "#src/examiner/draft.ts";
import { type AnswerFile, capturedFiles, readAnswerFiles } from "#src/kernel/answer-files.ts";
import { answerFormatFault } from "#src/kernel/contract.ts";
import { writtenTasks } from "#src/kernel/history.ts";
import { type LogEvent, read } from "#src/kernel/log.ts";
import { passed, solvesIn, verdictsOf } from "#src/kernel/solves.ts";
import { openVerifier, spelled, type Task } from "#src/kernel/verify.ts";
import { sha256 } from "#src/meta/digest.ts";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { resolveJsonPath } from "#src/meta/json-evidence.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { asRecord, isNumber, isRecord, isString, type JsonValue } from "#src/meta/json-shape.ts";
import { dirname, join, resolve, sep } from "#src/meta/path.ts";
import { readPack, stagedExamOf } from "../campaign/exam.ts";
import { catalogueText, type Lane, lanesOf, WRI } from "./findings.ts";
import { LAUNCH } from "./index.ts";
import { stem } from "./investigation.ts";
import { scoredTasks, VALUE_BYTES } from "./tasks.ts";
import { diffOf, madeOf, weightOf } from "./trajectory.ts";

const DIFF_LINES = 3000;
const ANCHORS = 6;
/** The grade from which a task the Starter answers every time is regraded: specialist work. */
const HIGH = 5;

interface Campaign {
  readonly name: string;
  readonly log: string;
  readonly events: readonly LogEvent[];
}

interface Key {
  readonly campaigns: Record<
    string,
    { readonly name: string; readonly log: string; readonly grader: string }
  >;
  readonly graders: Record<
    string,
    {
      readonly tasks: readonly string[];
      readonly versions: readonly string[];
      readonly anchors: readonly string[];
    }
  >;
}

interface Packed {
  readonly key: string;
  readonly text: string;
}

const graderName = (index: number) => String.fromCodePoint(97 + index);
function blindLane(): Lane {
  const found = lanesOf(catalogueText()).find(({ blind }) => blind);
  if (found === undefined) throw new Error("the catalogue holds no blind grading lane");
  return found;
}
const reportOf = (out: string, grader: string, laneNumber: number) =>
  join(out, "lanes", `${stem(laneNumber)}${grader}-report.md`);
const salted = <T>(items: readonly T[], salt: string, key: (item: T) => string): T[] =>
  items.toSorted((a, b) => sha256(`${salt}${key(a)}`).localeCompare(sha256(`${salt}${key(b)}`)));

function shown(value: JsonValue | undefined): string {
  const text = JSON.stringify(value) ?? "null";
  if (text.length <= VALUE_BYTES) return text;
  return `${text.slice(0, VALUE_BYTES)} [cut after ${String(VALUE_BYTES)} of ${String(text.length)} characters]`;
}

function tasksOf({ events }: Campaign, label: string): Packed[] {
  return scoredTasks(events).flatMap(({ taskId, family, input }) => {
    if (taskId === null) return [];
    const fields = Object.entries(
      asRecord(input?.publicInput) ?? { public: input?.publicInput ?? "none in the log" },
    );
    const body = fields.map(([field, value]) => `  ${field}: ${shown(value)}`);
    return [
      {
        key: `${label}\t${taskId}`,
        text: [`task ${label} ${taskId}`, `  family: ${family ?? "none"}`, ...body].join("\n"),
      },
    ];
  });
}

function versionsOf({ log, events }: Campaign, label: string): Packed[] {
  const starter = starterIn(events);
  const states = join(dirname(log), "states");
  const fresh = [
    ...new Set(events.flatMap(({ kind, data }) => (kind === "comparison.started" ? [data.fresh] : []))),
  ].filter((digest): digest is string => isString(digest) && digest !== starter);
  return fresh.flatMap((digest) => {
    const state = join(states, digest);
    if (!existsSync(state)) return [];
    const parent = madeOf(events, digest, starter ?? "").parent ?? starter;
    const named = parent ?? "none";
    const lines = diffOf(join(states, named), state);
    const weight = weightOf(state);
    const cut =
      lines.length > DIFF_LINES ? [`[cut after ${String(DIFF_LINES)} of ${String(lines.length)} lines]`] : [];
    return [
      {
        key: `${label}\t${digest.slice(0, 8)}`,
        text: [
          `### version ${label} ${digest.slice(0, 8)} (parent ${named.slice(0, 8)}): guide ${String(weight?.guide)} lines, ${String(weight?.files)} own program files, ${String(weight?.lines)} lines`,
          ...lines.slice(0, DIFF_LINES),
          ...cut,
        ].join("\n"),
      },
    ];
  });
}

function between(text: string, from: string, to: string, laneNumber: number): string {
  const start = text.indexOf(from);
  const stop = text.indexOf(to, start);
  if (start === -1 || stop === -1) {
    throw new Error(`lane ${String(laneNumber)}'s text no longer holds "${from}"`);
  }
  return text.slice(start, stop).trim();
}

function graderPrompt(out: string, grader: string, tasks: number, versions: number, lane: Lane): string {
  return `# Blind grades for lane ${String(lane.number)} of a whole-run investigation

You grade tasks and harness versions. A harness is a guide and programs that a fixed solver model uses to answer a domain's tasks. Your grades are a reviewer's reading: they change no verdict, reading, promotion or move, and no seat is told them.

## Stay blind

Grades must not follow a result or a campaign's age. Campaigns appear under opaque labels.

- Read only \`${join(out, `packet-${grader}-tasks.md`)}\` and \`${join(out, `packet-${grader}-versions.md`)}\`.
- Do not read any other file of this folder, any log, \`data/derived\`, \`data/runs\`, any \`.ana\` folder or git history.
- Do not try to work out which campaign a label is.

## Hard rules

- Quote nothing in the report: no task text and no line of a harness. A sentence names parts, kinds and counts.
- Write one file only, \`${reportOf(out, grader, lane.number)}\`. Start no solve, session or check. Launch no subagent.
- Open the report early and write each grade as it settles, so nothing is lost if you run out of room.

## Tasks

${between(lane.body, "**Reach** measures how difficult", "Define domain-specific criteria", lane.number)}

The tasks packet shows each task's public part, shuffled across campaigns. Grade all ${String(tasks)}, once, on what each asks. Use the top of the scale when a task earns it and the bottom when it does.

## Harness versions

${between(lane.body, "**Soundness** measures whether", "Place grading tables under", lane.number)}

The versions packet shows each of ${String(versions)} versions' diff against its parent, leaving out what it installed. A cut diff says so: grade what you can read, and name the cut in the sentence.

## The report

In this shape and order, with real tabs in the rows:

\`\`\`
# Lane ${String(lane.number)}: ${lane.title}

Verdict: no finding

## Checked

<how many tasks and versions you graded, and anything you could not read>

## Grade features

<the features of these tasks that place one at each grade you use>

## Version sentences

<label digest: soundness, one sentence>

## Findings

## Grade rows

task<TAB>label<TAB>id<TAB>grade
version<TAB>label<TAB>digest<TAB>grade
\`\`\`

End your reply with one line naming the report and how many rows it holds.
`;
}

function launch(
  out: string,
  file: string,
  sessions: readonly { readonly grader: string; readonly prompt: string }[],
  laneNumber: number,
): void {
  const manifest = {
    workdir: process.cwd(),
    sandbox: "workspace-write",
    search: false,
    sessions: sessions.map(({ grader, prompt }) => ({
      name: `grader_${grader}`,
      task: `Read \`${prompt}\` and do exactly what it says.`,
      ownedPaths: [reportOf(out, grader, laneNumber)],
    })),
  };
  writeFileSync(join(out, file), `${JSON.stringify(manifest, null, 2)}\n`);
}

export function buildPackets(campaigns: readonly Campaign[], outDir: string, count: number): string[] {
  const out = resolve(outDir);
  if (!Number.isInteger(count) || count < 2) {
    throw new Error("--graders takes a whole number from 2: one grader has no one to differ from");
  }
  const lane = blindLane();
  mkdirSync(join(out, "lanes"), { recursive: true });
  const inOrder = campaigns.toSorted((a, b) => (a.events[0]?.at ?? "").localeCompare(b.events[0]?.at ?? ""));
  const width = String(campaigns.length).length;
  const labelled = salted(campaigns, out, ({ name }) => name).map((campaign, index) => ({
    campaign,
    label: `r${String(index + 1).padStart(width, "0")}`,
    grader: graderName(inOrder.indexOf(campaign) % count),
  }));
  const tasks = new Map(labelled.map(({ campaign, label }) => [label, tasksOf(campaign, label)]));
  const key: Key = { campaigns: {}, graders: {} };
  const graders = Array.from({ length: count }, (_, index) => graderName(index));
  const lines = graders.map((grader) => {
    const mine = labelled.filter((one) => one.grader === grader);
    const others = labelled.filter((one) => one.grader !== grader);
    const own = mine.flatMap(({ label }) => tasks.get(label) ?? []);
    const anchors = salted(
      others.flatMap(({ label }) => tasks.get(label) ?? []),
      `${out}${grader}`,
      ({ key: row }) => row,
    ).slice(0, ANCHORS);
    const versions = salted(mine, `${out}${grader}`, ({ label }) => label).flatMap(({ campaign, label }) =>
      versionsOf(campaign, label),
    );
    const shuffled = salted([...own, ...anchors], `${out}${grader}`, ({ key: row }) => row);
    writeFileSync(
      join(out, `packet-${grader}-tasks.md`),
      `${shuffled.map(({ text }) => text).join("\n\n")}\n`,
    );
    writeFileSync(
      join(out, `packet-${grader}-versions.md`),
      `${versions.map(({ text }) => text).join("\n\n")}\n`,
    );
    writeFileSync(
      join(out, `grader-${grader}.md`),
      graderPrompt(out, grader, shuffled.length, versions.length, lane),
    );
    key.graders[grader] = {
      tasks: own.map((row) => row.key),
      versions: versions.map((row) => row.key),
      anchors: anchors.map((row) => row.key),
    };
    for (const { campaign, label } of mine) {
      key.campaigns[label] = { name: campaign.name, log: campaign.log, grader };
    }
    const held = [...shuffled, ...versions].reduce((sum, { text }) => sum + text.length, 0);
    return `grader ${grader}: ${String(mine.length)} campaigns, ${String(own.length)} tasks and ${String(anchors.length)} anchors, ${String(versions.length)} versions, about ${String(Math.round(held / 4000))} thousand tokens`;
  });
  writeFileSync(join(out, "key.json"), `${JSON.stringify(key, null, 1)}\n`);
  launch(
    out,
    LAUNCH,
    graders.map((grader) => ({ grader, prompt: join(out, `grader-${grader}.md`) })),
    lane.number,
  );
  return lines;
}

function rowsIn(text: string, kind: string): Map<string, number> {
  return new Map(
    text.split("\n").flatMap((line) => {
      const [row, label, id, rawGrade] = line.split("\t");
      const value = Number(rawGrade);
      return row === kind && rawGrade !== "" && Number.isFinite(value) ? [[`${label}\t${id}`, value]] : [];
    }),
  );
}

function starterAnswers(events: readonly LogEvent[]): Set<string> {
  const starter = starterIn(events);
  const tally = new Map<string, { valid: number; results: number }>();
  for (const solve of solvesIn(events)) {
    const task = solve.start.task;
    const result = passed(solve);
    if (!isString(task) || solve.end?.harness !== starter || result === null) continue;
    const one = tally.get(task) ?? { valid: 0, results: 0 };
    tally.set(task, { valid: one.valid + (result ? 1 : 0), results: one.results + 1 });
  }
  return new Set(
    [...tally].flatMap(([task, { valid, results }]) => (results >= 2 && valid === results ? [task] : [])),
  );
}

function regradePrompt(out: string, grader: string, owed: readonly string[], laneNumber: number): string {
  return `# Regrade, once, for lane ${String(laneNumber)}

Each task below is one you graded high, and the Starter, the plainest harness, answered it validly on every solve. That says the grade may be too high for this solver. Read each again in \`${join(out, `packet-${grader}-tasks.md`)}\`, on that reason alone, and keep the grade where the reason does not move it.

${owed.map((row) => `- ${row.replace("\t", " ")}`).join("\n")}

Append one row each to \`${reportOf(out, grader, laneNumber)}\`, changing nothing above it: \`regrade<TAB>label<TAB>id<TAB>grade\`. The hard rules of \`${join(out, `grader-${grader}.md`)}\` hold. Read nothing else.
`;
}

export function joinPackets(outDir: string, readLog: (log: string) => readonly LogEvent[]): string[] {
  const out = resolve(outDir);
  const laneNumber = blindLane().number;
  // SAFETY: `buildPackets` above is the one writer of `key.json`, in this shape.
  const key = JSON.parse(readFileSync(join(out, "key.json"), "utf8")) as Key;
  const reports = new Map(
    Object.keys(key.graders).map((grader) => {
      const path = reportOf(out, grader, laneNumber);
      return [grader, existsSync(path) ? readFileSync(path, "utf8") : ""];
    }),
  );
  const tasksBy = new Map([...reports].map(([grader, text]) => [grader, rowsIn(text, "task")]));
  const lines: string[] = [];
  const rows: string[] = [];
  const answered = new Map(
    Object.entries(key.campaigns).map(([label, { log }]) => [label, starterAnswers(readLog(log))]),
  );
  const regrades: { grader: string; prompt: string }[] = [];
  for (const [grader, held] of Object.entries(key.graders)) {
    const text = reports.get(grader) ?? "";
    const tasks = tasksBy.get(grader) ?? new Map<string, number>();
    const versions = rowsIn(text, "version");
    const regraded = rowsIn(text, "regrade");
    const nameOf = (row: string) => key.campaigns[row.split("\t")[0] ?? ""]?.name;
    const owed = held.tasks.filter((row) => {
      const [label = "", id = ""] = row.split("\t");
      return (tasks.get(row) ?? 0) >= HIGH && !regraded.has(row) && answered.get(label)?.has(id) === true;
    });
    for (const row of held.tasks) {
      const score = regraded.get(row) ?? tasks.get(row);
      if (score !== undefined) {
        rows.push(`task\t${String(nameOf(row))}\t${row.split("\t")[1]}\t${String(score)}`);
      }
    }
    for (const row of held.versions) {
      const score = versions.get(row);
      if (score !== undefined) {
        rows.push(`version\t${String(nameOf(row))}\t${row.split("\t")[1]}\t${String(score)}`);
      }
    }
    const missing = [...held.tasks, ...held.anchors].filter((row) => !tasks.has(row)).length;
    const pairs = held.anchors.flatMap((row) => {
      const owner = key.campaigns[row.split("\t")[0] ?? ""]?.grader ?? "";
      const mine = tasks.get(row);
      const theirs = tasksBy.get(owner)?.get(row);
      return mine === undefined || theirs === undefined ? [] : [mine - theirs];
    });
    const near = pairs.filter((gap) => Math.abs(gap) <= 1).length;
    const mean =
      pairs.length === 0 ? "-" : (pairs.reduce((sum, gap) => sum + gap, 0) / pairs.length).toFixed(2);
    lines.push(
      `grader ${grader}: ${String(tasks.size)} task rows, ${String(missing)} missing, ${String(versions.size)} of ${String(held.versions.length)} versions, ${String(regraded.size)} regraded; on ${String(pairs.length)} anchors ${String(pairs.filter((gap) => gap === 0).length)} exact, ${String(near)} within one, mean difference from their grader ${mean}; owes ${String(owed.length)} regrades`,
    );
    if (owed.length > 0) {
      const prompt = join(out, `regrade-${grader}.md`);
      writeFileSync(prompt, regradePrompt(out, grader, owed, laneNumber));
      regrades.push({ grader, prompt });
    }
  }
  writeFileSync(join(out, "grades.tsv"), `${rows.join("\n")}\n`);
  if (regrades.length > 0) launch(out, "launch-regrade.json", regrades, laneNumber);
  return [
    ...lines,
    `${String(rows.length)} rows in ${join(out, "grades.tsv")}; ${String(regrades.length)} regrade sessions owed, in launch-regrade.json`,
  ];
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
