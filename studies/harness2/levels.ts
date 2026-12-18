import { installedPrograms } from "#src/harness/programs.ts";
import { TOOL_TREE_DIR } from "#src/meta/bundle-layout.ts";
import { testOf } from "#src/kernel/compare.ts";
import { sha256 } from "#src/meta/digest.ts";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "#src/meta/filesystem.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { asRecord, isNumber, isString, type JsonObject } from "#src/meta/json-shape.ts";
import { basename, dirname, join } from "#src/meta/path.ts";
import { isContainedRegularFile } from "#src/meta/path-containment.ts";
import { CONDITION_LOCK_FILE } from "../../tools/runs/bench-contract.ts";
import { isTerminalSolverOutcome } from "../../tools/runs/bench-store.ts";
import { HARNESS_DIR } from "../shared/bundle.ts";

const TOOLCHAIN_PATHS = [join(HARNESS_DIR, TOOL_TREE_DIR), "scripts/toolchain"] as const;

const SUFFIX = "judge.json";
const UNITS = 100;

interface Rubric {
  readonly index: number;
  readonly weight: number;
  readonly score: number;
  readonly passed: number;
  readonly criteria: number;
}
interface Shell {
  readonly commands: number;
  readonly named: number;
  readonly looks: number;
  readonly listed: boolean;
}
const LOOKS = new Set([
  "ls",
  "cat",
  "head",
  "tail",
  "find",
  "tree",
  "file",
  "wc",
  "grep",
  "rg",
  "sed",
  "stat",
  "du",
  "which",
  "echo",
  "test",
  "[",
]);
const NEXT_COMMAND = /&&|\|\||[;|\n]/u;
export interface Graded {
  readonly points: number;
  readonly most: number;
  readonly rubrics: readonly Rubric[];
  readonly shell: Shell | null;
}
type Arm = ReadonlyMap<string, Graded>;
interface Asked {
  readonly label: { readonly a: string; readonly b: string };
  readonly a: Arm;
  readonly b: Arm;
  readonly salt: string | null;
  readonly unseal: boolean;
  readonly blind?: boolean;
}

function numberAt(record: JsonObject, key: string): number {
  const value = record[key];
  if (!isNumber(value)) throw new Error(`a grading has no number at ${key}`);
  return value;
}

function rubricOf(entry: unknown): Rubric {
  const rubric = asRecord(entry) ?? {};
  const result = asRecord(rubric.result) ?? {};
  return {
    index: numberAt(rubric, "index"),
    weight: numberAt(rubric, "weight"),
    score: numberAt(result, "score"),
    passed: numberAt(result, "criteria_passed"),
    criteria: numberAt(result, "criteria_count"),
  };
}

const headOf = (part: string): string =>
  part
    .trim()
    .split(/\s+/u)
    .find((word) => !/^\w+=/u.test(word)) ?? "";

const stampOf = (name: string): string => name.replace(/^.*_attempt\d+_/u, "");

function commandsIn(path: string): string[] {
  const out: string[] = [];
  for (const raw of readFileSync(path, "utf8").replaceAll("\0", "").split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("{")) continue;
    let parsed: JsonObject | null;
    try {
      parsed = asRecord(capturedJsonParse(line));
    } catch {
      continue;
    }
    if (parsed === null) continue;
    if (parsed.kind === "solve.call") {
      const data = asRecord(parsed.data);
      const args = asRecord(data?.args ?? data?.input);
      if (isString(args?.command)) out.push(args.command);
      continue;
    }
    if (parsed.type !== "assistant") continue;
    const content = asRecord(parsed.message)?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const rec = asRecord(block);
      const command = asRecord(rec?.input)?.command;
      if (rec?.type === "tool_use" && isString(command)) out.push(command);
    }
  }
  return out;
}

function shellIn(folder: string, programs: ReadonlySet<string> | null): Shell | null {
  const newest = existsSync(folder)
    ? readdirSync(folder)
        .filter((name) => name.endsWith(".jsonl"))
        .toSorted((one, other) => stampOf(one).localeCompare(stampOf(other)))
        .at(-1)
    : undefined;
  if (newest === undefined) return null;
  const commands = commandsIn(join(folder, newest));
  const parts = commands.map((command) =>
    command
      .split(NEXT_COMMAND)
      .filter(
        (part) =>
          TOOLCHAIN_PATHS.some((prefix) => part.includes(prefix)) ||
          programs?.has(basename(headOf(part))) === true,
      ),
  );
  const named = parts.filter((reached) => reached.length > 0);
  return {
    commands: commands.length,
    named: named.length,
    looks: named.filter((reached) => reached.every((part) => LOOKS.has(headOf(part)))).length,
    listed: programs !== null,
  };
}

function gradedIn(file: string, trajectories: string, programs: ReadonlySet<string> | null): Graded {
  const record = asRecord(capturedJsonParse(readFileSync(file, "utf8"))) ?? {};
  const { rubrics } = record;
  return {
    points: numberAt(record, "total_score"),
    most: numberAt(record, "max_score"),
    rubrics: Array.isArray(rubrics) ? rubrics.map(rubricOf) : [],
    shell: shellIn(trajectories, programs),
  };
}

function foldersIn(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .toSorted();
}

export function armOf(dataset: string, arm: string, treeOverride?: string | null): Map<string, Graded> {
  const graded = new Map<string, Graded>();
  if (!existsSync(dataset)) return graded;
  const tree = treeOverride === null ? null : (treeOverride ?? join(dirname(dataset), "trees", arm));
  const programs =
    tree !== null &&
    statSync(tree, { throwIfNoEntry: false })?.isDirectory() === true &&
    readdirSync(tree).length > 0
      ? new Set(
          TOOLCHAIN_PATHS.flatMap((rel) => installedPrograms(join(tree, rel))).filter(
            (name) => !/^(?:python|pip)[\d.]*$/u.test(name),
          ),
        )
      : null;
  for (const group of foldersIn(dataset)) {
    for (const task of foldersIn(join(dataset, group))) {
      const folder = join(dataset, group, task, "eval_result", `eval_${arm}__${group}__${task}`);
      if (!existsSync(folder) || lstatSync(folder).isSymbolicLink()) continue;
      const records = readdirSync(folder).filter((name) => name.endsWith(SUFFIX));
      if (records.length > 1) throw new Error(`${group}/${task} holds ${String(records.length)} gradings`);
      const [record] = records;
      if (record === undefined) continue;
      const full = join(folder, record);
      if (!isContainedRegularFile(folder, full)) {
        throw new Error(`${group}/${task} holds a symlinked or non-regular grading`);
      }
      const trajectories = join(dataset, group, task, "model_traj", `${arm}__${group}__${task}`);
      graded.set(`${group}/${task}`, gradedIn(full, trajectories, programs));
    }
  }
  const judgedDir = join(dirname(dataset), "judged", arm);
  if (existsSync(judgedDir) && !lstatSync(judgedDir).isSymbolicLink()) {
    for (const file of readdirSync(judgedDir)
      .filter((name) => name.endsWith(".json") && name !== CONDITION_LOCK_FILE)
      .toSorted()) {
      const full = join(judgedDir, file);
      if (!isContainedRegularFile(judgedDir, full)) continue;
      const record = asRecord(capturedJsonParse(readFileSync(full, "utf8")));
      if (record === null) continue;
      const { task, delivered, terminalOutcome, points, total } = record;
      if (
        !isString(task) ||
        graded.has(task) ||
        delivered !== false ||
        !isTerminalSolverOutcome(terminalOutcome) ||
        points !== 0 ||
        !isNumber(total) ||
        total <= 0
      ) {
        continue;
      }
      const [group = "", taskName = ""] = task.split("/");
      const trajectories = join(dataset, group, taskName, "model_traj", `${arm}__${group}__${taskName}`);
      graded.set(task, { points: 0, most: total, rubrics: [], shell: shellIn(trajectories, programs) });
    }
  }
  return graded;
}

export function partOf(a: Arm, b: Arm, only: readonly string[]): { a: Arm; b: Arm } {
  const absent = only.filter((task) => !a.has(task) && !b.has(task));
  if (absent.length > 0) throw new Error(`graded for neither arm: ${absent.join(", ")}`);
  const kept = (arm: Arm) => new Map([...arm].filter(([task]) => only.includes(task)));
  return { a: kept(a), b: kept(b) };
}

export function sealOf(tasks: readonly string[], salt: string) {
  const sealed = (task: string) => Number.parseInt(sha256(`${salt}\n${task}`).slice(0, 1), 16) >= 8;
  const sorted = tasks.toSorted();
  return { open: sorted.filter((task) => !sealed(task)), sealed: sorted.filter(sealed) };
}

export const passedAll = (graded: Graded): number =>
  graded.rubrics.reduce((sum, rubric) => sum + rubric.passed, 0);
const criteriaAll = (graded: Graded) => graded.rubrics.reduce((sum, rubric) => sum + rubric.criteria, 0);
const oneShort = (graded: Graded) =>
  graded.rubrics.filter((rubric) => rubric.score === 0 && rubric.criteria - rubric.passed === 1).length;
const partial = (graded: Graded) =>
  graded.rubrics.filter((rubric) => rubric.score !== 0 && rubric.score !== rubric.weight).length;

function shellOf(sides: readonly Graded[]): string {
  const read = sides.flatMap(({ shell }) => (shell === null ? [] : [shell]));
  const sum = (pick: (shell: Shell) => number) => read.reduce((total, shell) => total + pick(shell), 0);
  const unread = sides.length - read.length;
  const notes = [
    ...(unread === 0 ? [] : [`${String(unread)} rollouts unread`]),
    ...(read.every(({ listed }) => listed) ? [] : ["no tree lists its programs"]),
  ];
  const rest = notes.length === 0 ? "" : ` (${notes.join("; ")})`;
  return `${String(sum(({ named }) => named))} name it, ${String(sum(({ looks }) => looks))} of them only to look, of ${String(sum(({ commands }) => commands))}${rest}`;
}

export function bothWays(
  name: string,
  label: { a: string; b: string },
  differences: readonly number[],
): string {
  const forA = testOf(differences.map((difference) => Math.round(difference * UNITS)));
  const forB = testOf(differences.map((difference) => Math.round(-difference * UNITS)));
  return `${name} by task: ${label.a} above on ${String(forA.wins)}, ${label.b} above on ${String(forA.losses)}, tied on ${String(forA.ties)}; p ${label.a} above ${forA.p.toFixed(4)}, p ${label.b} above ${forB.p.toFixed(4)}`;
}

function splitLines(label: { a: string; b: string }, tasks: readonly string[], a: Arm, b: Arm): string[] {
  const won = { a: { count: 0, points: 0 }, b: { count: 0, points: 0 } };
  const lines: string[] = [];
  let rubrics = 0;
  for (const task of tasks) {
    const other = new Map((b.get(task)?.rubrics ?? []).map((rubric) => [rubric.index, rubric]));
    for (const rubric of a.get(task)?.rubrics ?? []) {
      rubrics += 1;
      const rival = other.get(rubric.index);
      if (rival === undefined || rival.score === rubric.score) continue;
      const side = rubric.score > rival.score ? won.a : won.b;
      side.count += 1;
      side.points += Math.abs(rubric.score - rival.score);
      lines.push(
        `  ${task} rubric ${String(rubric.index)} weight ${String(rubric.weight)}: ${label.a} ${String(rubric.score)} (${String(rubric.passed)}/${String(rubric.criteria)}), ${label.b} ${String(rival.score)} (${String(rival.passed)}/${String(rival.criteria)})`,
      );
    }
  }
  return [
    `rubrics split: ${String(lines.length)} of ${String(rubrics)}; ${label.a} won ${String(won.a.count)} for ${String(won.a.points)} points, ${label.b} won ${String(won.b.count)} for ${String(won.b.points)} points`,
    ...lines,
  ];
}

function blockLines(
  label: { a: string; b: string },
  tasks: readonly string[],
  a: Arm,
  b: Arm,
  blind = false,
): string[] {
  const pairs = tasks.flatMap((task) => {
    const [one, other] = [a.get(task), b.get(task)];
    if (one === undefined || other === undefined) return [];
    if (one.most !== other.most) {
      throw new Error(`${task}: disagreeing task maxima (${String(one.most)} v ${String(other.most)})`);
    }
    return [{ task, one, other }];
  });
  const sum = (read: (pair: (typeof pairs)[number]) => number) =>
    pairs.reduce((total, pair) => total + read(pair), 0);
  const rows = pairs.map(
    ({ task, one, other }) =>
      `  ${task}: points ${String(one.points)} of ${String(one.most)} v ${String(other.points)} of ${String(other.most)}; criteria ${String(passedAll(one))}/${String(criteriaAll(one))} v ${String(passedAll(other))}/${String(criteriaAll(other))}; one short ${String(oneShort(one))} v ${String(oneShort(other))}`,
  );
  return [
    `${String(pairs.length)} tasks, ${label.a} v ${label.b}`,
    ...rows,
    `points: ${String(sum(({ one }) => one.points))} v ${String(sum(({ other }) => other.points))} of ${String(sum(({ one }) => one.most))}`,
    `criteria: ${String(sum(({ one }) => passedAll(one)))} v ${String(sum(({ other }) => passedAll(other)))} of ${String(sum(({ one }) => criteriaAll(one)))}`,
    `rubrics one criterion short of scoring: ${String(sum(({ one }) => oneShort(one)))} v ${String(sum(({ other }) => oneShort(other)))}`,
    `rubrics scored in part: ${String(sum(({ one }) => partial(one)))} v ${String(sum(({ other }) => partial(other)))}`,
    ...(blind
      ? []
      : [
          `shell commands and the harness's programs, by folder or name: ${shellOf(pairs.map(({ one }) => one))} v ${shellOf(pairs.map(({ other }) => other))}`,
        ]),
    bothWays(
      "points",
      label,
      pairs.map(({ one, other }) => one.points - other.points),
    ),
    bothWays(
      "criteria",
      label,
      pairs.map(({ one, other }) => passedAll(one) - passedAll(other)),
    ),
    ...splitLines(label, tasks, a, b),
  ];
}

export function levelLines({ label, a, b, salt, unseal, blind = false }: Asked): string[] {
  const both = [...a.keys()].filter((task) => b.has(task)).toSorted();
  const short = [...new Set([...a.keys(), ...b.keys()])].filter((task) => !both.includes(task)).toSorted();
  const head = [
    `graded on both: ${String(both.length)}; ${label.a} ${String(a.size)}, ${label.b} ${String(b.size)}; left out as short on one side: ${short.join(", ") || "none"}`,
  ];
  if (salt === null) return [...head, ...blockLines(label, both, a, b, blind)];
  const { open, sealed } = sealOf(both, salt);
  return [
    ...head,
    `sealed by ${salt}: ${sealed.join(", ") || "none"}`,
    "",
    "open half",
    ...blockLines(label, open, a, b, blind),
    ...(unseal ? ["", "sealed half, read once, not pooled", ...blockLines(label, sealed, a, b, blind)] : []),
  ];
}
