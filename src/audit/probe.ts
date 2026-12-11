import { Type } from "typebox";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { AgentTool } from "../agent/session.ts";
import {
  type AnswerFile,
  capturedFiles,
  DELIVERABLES,
  fileRowBytes,
  keepAnswerFiles,
  readAnswerFiles,
} from "../kernel/answer-files.ts";
import { answerFormatFault, type Contract } from "../kernel/contract.ts";
import { extract, headOf } from "../kernel/extract.ts";
import {
  blockingOf,
  checkProgramFiles,
  decides,
  faultyOf,
  formatFailureDetails,
  formatScores,
} from "../kernel/verify.ts";
import type { Task, Verifier, VerifyResult } from "../kernel/verify.ts";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../meta/filesystem.ts";
import { jsonPathTokens, resolveJsonPath } from "../meta/json-evidence.ts";
import { capturedJsonParse, capturedJsonStringify } from "../meta/json-runtime.ts";
import { asRecord, isString, type JsonValue } from "../meta/json-shape.ts";
import { dirname, join } from "../meta/path.ts";
import { compareCodeUnits, hashJsonValue } from "../meta/stable-json.ts";
import { plural } from "../meta/text.ts";
import { installedPrograms } from "../harness/programs.ts";
import { BUILT_COMMAND_SCRATCH_ROOT } from "../sandbox/policy.ts";
import { text, tool } from "../tools/answer.ts";
import { CODING_TOOLS, codingTools, directCodingTools } from "../tools/coding.ts";
import { inExamSandbox, networkReach, networkSentence, solveDirs } from "../tools/command.ts";
import type { ExaminerSandboxPolicy } from "../tools/command.ts";
import { sandboxedEnv } from "../tools/env.ts";

export type ProbeSnapshot = {
  readonly answer: JsonValue;
  readonly files: readonly { readonly path: string; readonly bytes: number; readonly sha256: string }[];
};

export type ProbeRow = {
  readonly id: number;
  readonly changes: readonly { readonly path: string; readonly value: string | null }[];
  readonly texts: readonly {
    readonly path: string;
    readonly was: { readonly lines: number; readonly bytes: number } | null;
    readonly now: { readonly lines: number; readonly bytes: number } | null;
  }[];
  readonly original: VerifyResult;
  readonly changed: VerifyResult;
  readonly moved: readonly string[];
};

export type DraftProbeRow = ProbeRow & {
  readonly task: string;
  readonly taskDigest?: string;
  readonly snapshot?: ProbeSnapshot;
};

interface AuditCaseTarget {
  readonly slot: string;
  readonly task: Task;
  readonly answer: JsonValue;
  readonly files: readonly AnswerFile[];
  readonly extras?: Readonly<
    Record<
      string,
      {
        readonly answer?: JsonValue;
        readonly files?: readonly AnswerFile[];
        readonly meta?: JsonValue;
      }
    >
  >;
}

interface AuditWorkspace {
  readonly cwd: string;
  readonly home?: string;
  readonly env: ExecutionEnv;
  readonly tools: readonly AgentTool[];
  readonly resetWork: () => void;
}

type TextSize = NonNullable<ProbeRow["texts"][number]["now"]>;
export const FILE = "file:";
const ANSWER_FILE = "answer.json";
const PROBE_BUDGET = 16;

export const conclusive = (row: ProbeRow): boolean => decides(row.original) && decides(row.changed);

export const throwsIn = (row: ProbeRow): string | null =>
  decides(row.original) ? (faultyOf(row.changed)?.check ?? null) : null;

export const inFile = (path: string, file: string): boolean =>
  path === `${FILE}${file}` || path.startsWith(`${FILE}${file}/`);

export const taskContentDigest = (task: Task): string =>
  hashJsonValue({ family: task.family, publicInput: task.publicInput, hidden: task.hidden });

export function reaches(path: string, declared: readonly string[]): boolean {
  if (path.startsWith(FILE)) {
    return declared.some((field) => field === path || path.startsWith(`${field}/`) || field === `${FILE}$`);
  }
  const probed = jsonPathTokens(path);
  return (
    probed !== null &&
    declared.some((field) => {
      const tokens = jsonPathTokens(field);
      return (
        tokens !== null &&
        probed.length >= tokens.length &&
        tokens.every((token, index) => token === probed[index])
      );
    })
  );
}

export function withReplacedField(answer: JsonValue, path: string, value: JsonValue): JsonValue {
  const tokens = jsonPathTokens(path);
  if (tokens === null || !resolveJsonPath(answer, path).found) {
    throw new Error(`${path} is not an existing field of the answer`);
  }
  return patchJsonPath(answer, tokens, value, path);
}

export function formedOnly(contract: Contract, verify: Verifier): Verifier {
  return async (task, answer, signal, files) =>
    answer !== undefined && answerFormatFault(contract.answerFormat, answer) !== null
      ? { kind: "non-result", reason: "the changed answer violates the contract answerFormat" }
      : verify(task, answer, signal, files);
}

function movedChecks(original: VerifyResult, changed: VerifyResult): string[] {
  return [...new Set(blockingOf(original)).symmetricDifference(new Set(blockingOf(changed)))].toSorted();
}

function sizeOf(content: string): TextSize {
  const lines = content === "" ? 0 : content.split("\n").length - (content.endsWith("\n") ? 1 : 0);
  return { lines, bytes: Buffer.byteLength(content) };
}

function sideText(label: string, verdict: VerifyResult): string {
  if (verdict.kind === "pass") {
    const items = verdict.scores === undefined ? "" : `: ${formatScores(verdict.scores)}`;
    const measured =
      verdict.objective === undefined ? "" : ` (objective ${String(verdict.objective)}${items})`;
    return `  ${label}: pass${measured}`;
  }
  if (verdict.kind === "fail") {
    return `  ${label}: fail${verdict.blocking.length === 0 ? "" : `, blocked by ${verdict.blocking.join(", ")}`}${formatFailureDetails(verdict)}`;
  }
  const fault = faultyOf(verdict);
  return `  ${label}: ${verdict.kind}: ${fault === null ? verdict.reason : `${fault.check} ${fault.reason}`}`;
}

function formatChange(path: string, value: string | null): string {
  if (!path.startsWith(FILE)) return `  ${path} -> ${String(value)}`;
  return value?.trim() === "null" ? `  ${path} removed` : `  ${path} changed`;
}

function rowText(row: ProbeRow): string {
  const size = ({ lines, bytes }: TextSize) => `${plural(lines, "line")}, ${plural(bytes, "byte")}`;
  const withText = new Set(row.texts.map(({ path }) => path));
  return [
    `probe ${String(row.id)}:`,
    ...row.changes
      .filter(({ path }) => !withText.has(path))
      .map(({ path, value }) => formatChange(path, value)),
    ...row.texts.map(({ path, was, now }) =>
      was === null
        ? `  ${path} added (${size(now ?? { lines: 0, bytes: 0 })})`
        : now === null
          ? `  ${path} removed (was ${size(was)})`
          : `  ${path} changed (${size(was)} -> ${size(now)})`,
    ),
    sideText("original", row.original),
    sideText("changed", row.changed),
    row.moved.length === 0
      ? "  no check changed its verdict"
      : `  ${plural(row.moved.length, "check")} moved: ${row.moved.join(", ")}`,
    ...(conclusive(row)
      ? []
      : throwsIn(row) === null
        ? ["  inconclusive: one side reached no verdict"]
        : [`  changed answer made check ${String(throwsIn(row))} throw`]),
  ].join("\n");
}

function writeDeliverables(
  root: string,
  files: readonly AnswerFile[],
  extractMode: "with-binary-extract" | "raw-only",
): void {
  const folder = join(root, DELIVERABLES.folder);
  mkdirSync(folder, { recursive: true });
  for (const file of files) {
    const dest = join(folder, file.path);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, Buffer.from(file.base64, "base64"));
    if (extractMode === "with-binary-extract" && file.text === undefined) {
      const ext = extract(file);
      writeFileSync(
        join(root, `${file.path.replaceAll("/", "__")}.extracted.txt`),
        [...headOf(ext), ext.text].join("\n"),
      );
    }
  }
}

function unpackPublicInput(publicInput: JsonValue, inputDir: string): JsonValue {
  const record = asRecord(publicInput);
  if (record === null || !Array.isArray(record.files)) return publicInput;
  mkdirSync(inputDir, { recursive: true });
  const listed = record.files.map((entry) => {
    const row = asRecord(entry);
    if (row === null || !isString(row.path)) return entry;
    const bytes = fileRowBytes(row);
    if (bytes === null) return entry;
    const dest = join(inputDir, row.path);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, bytes);
    return { path: row.path, bytes: bytes.length, unpacked: `input/${row.path}` };
  });
  return { ...record, files: listed };
}

function resetWorkSlot(workSlot: string, answer: JsonValue, files: readonly AnswerFile[]): void {
  rmSync(workSlot, { recursive: true, force: true });
  mkdirSync(workSlot, { recursive: true });
  writeFileSync(join(workSlot, ANSWER_FILE), `${capturedJsonStringify(answer)}\n`);
  writeDeliverables(workSlot, files, "raw-only");
}

function writeSlot(
  dir: string,
  slot: { readonly answer?: JsonValue; readonly files?: readonly AnswerFile[]; readonly meta?: JsonValue },
): void {
  mkdirSync(dir, { recursive: true });
  if (slot.answer !== undefined) {
    writeFileSync(join(dir, ANSWER_FILE), `${capturedJsonStringify(slot.answer)}\n`);
  }
  if (slot.files !== undefined) writeDeliverables(dir, slot.files, "with-binary-extract");
  if (slot.meta !== undefined) {
    writeFileSync(join(dir, "meta.json"), `${capturedJsonStringify(slot.meta)}\n`);
  }
}

function stageTargets(
  cwd: string,
  checks: string,
  contract: Contract,
  targets: readonly AuditCaseTarget[],
  singleSlot: boolean,
): void {
  const checksDir = join(cwd, "case", "checks");
  mkdirSync(checksDir, { recursive: true });
  for (const rel of checkProgramFiles(checks)) {
    const dest = join(checksDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(checks, rel), dest);
  }
  writeFileSync(join(cwd, "case", "contract.json"), `${capturedJsonStringify(contract)}\n`);
  for (const target of targets) {
    const caseSlot = singleSlot ? join(cwd, "case") : join(cwd, "case", target.slot);
    mkdirSync(caseSlot, { recursive: true });
    writeFileSync(
      join(caseSlot, "task.json"),
      `${capturedJsonStringify({
        taskId: target.task.taskId,
        family: target.task.family,
        publicInput: unpackPublicInput(target.task.publicInput, join(caseSlot, "input")),
        hidden: target.task.hidden,
      })}\n`,
    );
    writeSlot(join(caseSlot, "original"), { answer: target.answer, files: target.files });
    for (const [name, extra] of Object.entries(target.extras ?? {})) writeSlot(join(caseSlot, name), extra);
    resetWorkSlot(
      singleSlot ? join(cwd, "work") : join(cwd, "work", target.slot),
      target.answer,
      target.files,
    );
  }
}

function collectDeliverables(dir: string, prefix = ""): { readonly path: string; readonly base64: string }[] {
  if (!existsSync(dir)) return [];
  const out: { readonly path: string; readonly base64: string }[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).toSorted((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectDeliverables(full, rel));
    else if (entry.isFile()) out.push({ path: rel, base64: readFileSync(full).toString("base64") });
  }
  return out;
}

function diffJson(before: JsonValue, after: JsonValue, path = "$"): ProbeRow["changes"][number][] {
  if (hashJsonValue(before) === hashJsonValue(after)) return [];
  if (Array.isArray(before) && Array.isArray(after) && before.length === after.length) {
    return before.flatMap((one, index) => diffJson(one, after[index] ?? null, `${path}[${String(index)}]`));
  }
  const [left, right] = [asRecord(before), asRecord(after)];
  if (left !== null && right !== null) {
    const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].toSorted();
    return keys.flatMap((key) => {
      const at = /^[A-Za-z_][A-Za-z0-9_-]*$/u.test(key)
        ? `${path}.${key}`
        : `${path}[${capturedJsonStringify(key)}]`;
      if (!Object.hasOwn(left, key)) return [{ path: at, value: capturedJsonStringify(right[key] ?? null) }];
      if (!Object.hasOwn(right, key)) return [{ path: at, value: "null" }];
      return diffJson(left[key] ?? null, right[key] ?? null, at);
    });
  }
  return [{ path, value: capturedJsonStringify(after) }];
}

function diffFiles(
  before: readonly AnswerFile[],
  after: readonly AnswerFile[],
): { readonly changes: ProbeRow["changes"][number][]; readonly texts: ProbeRow["texts"][number][] } {
  const prev = new Map(before.map((file) => [file.path, file]));
  const next = new Map(after.map((file) => [file.path, file]));
  const changes: ProbeRow["changes"][number][] = [];
  const texts: ProbeRow["texts"][number][] = [];
  for (const path of [...new Set([...prev.keys(), ...next.keys()])].toSorted()) {
    const [was, now] = [prev.get(path), next.get(path)];
    if (was?.base64 === now?.base64) continue;
    const key = `${FILE}${path}`;
    changes.push({ path: key, value: now === undefined ? "null" : "<file>" });
    const wasText = was === undefined ? undefined : (was.text ?? extract(was).text);
    const nowText = now === undefined ? undefined : (now.text ?? extract(now).text);
    texts.push({
      path: key,
      was: wasText === undefined ? null : sizeOf(wasText),
      now: nowText === undefined ? null : sizeOf(nowText),
    });
  }
  return { changes, texts };
}

export function verifyDirTool(given: {
  readonly cwd: string;
  readonly verify: Verifier;
  readonly targets: readonly AuditCaseTarget[];
  readonly singleSlot: boolean;
  readonly workspace?: boolean;
  readonly budget?: number;
  readonly log?: string;
  readonly onRow: (task: Task, row: ProbeRow, snapshot?: ProbeSnapshot) => void;
  readonly used: () => number;
}): AgentTool {
  const {
    cwd,
    verify,
    targets,
    singleSlot,
    workspace = false,
    budget = PROBE_BUDGET,
    log,
    onRow,
    used,
  } = given;
  const bySlot = new Map(targets.map((target) => [target.slot, target]));
  const originals = new Map<string, Promise<VerifyResult>>();
  const slotPath = singleSlot ? "work/" : "work/<task>/";
  const keepField = Type.Optional(
    Type.Boolean({
      description: `Keep edits in ${slotPath} after verifying; default false resets to original.`,
    }),
  );
  const parameters = singleSlot
    ? Type.Object({ keep: keepField })
    : Type.Object({
        task: Type.String({
          description: `Case id to verify (${targets.map(({ slot }) => slot).join(", ")}).`,
        }),
        keep: keepField,
      });
  return tool({
    name: "verify_dir",
    description: workspace
      ? `Run the host's check program on your edited ${slotPath}${DELIVERABLES.folder}/, diff against the immutable original, and record a probe (up to ${String(budget)}). Resets ${slotPath} afterward unless keep: true.`
      : `Run the host's check program on your edited ${slotPath}${ANSWER_FILE} and ${slotPath}${DELIVERABLES.folder}/, diff against the immutable original, and record a probe (up to ${String(budget)}). Resets ${slotPath} afterward unless keep: true.`,
    parameters,
    execute: async (args, _api, context) => {
      if (used() >= budget) throw new Error(`at most ${String(budget)} probes per review`);
      const parsed = asRecord(args);
      const slot = singleSlot ? (targets[0]?.slot ?? "") : isString(parsed?.task) ? parsed.task : "";
      const target = bySlot.get(slot);
      if (target === undefined) {
        throw new Error(`unknown task ${slot}; choose one of ${[...bySlot.keys()].join(", ")}`);
      }
      const workSlot = singleSlot ? join(cwd, "work") : join(cwd, "work", slot);
      const mutatedFiles = capturedFiles(collectDeliverables(join(workSlot, DELIVERABLES.folder)));
      let mutatedAnswer: JsonValue;
      if (workspace) {
        const deleted = asRecord(target.answer)?.deleted;
        mutatedAnswer = {
          files: mutatedFiles.map(({ path }) => path).toSorted(compareCodeUnits),
          ...(Array.isArray(deleted) && deleted.length > 0 ? { deleted } : {}),
        };
      } else {
        const answerPath = join(workSlot, ANSWER_FILE);
        if (!existsSync(answerPath)) throw new Error(`${answerPath} is missing`);
        try {
          mutatedAnswer = capturedJsonParse(readFileSync(answerPath, "utf8"));
        } catch {
          throw new Error("work/answer.json is not valid JSON");
        }
      }
      const answerChanges = workspace ? [] : diffJson(target.answer, mutatedAnswer);
      const fileDiff = diffFiles(target.files, mutatedFiles);
      const changes = [...answerChanges, ...fileDiff.changes];
      let before: VerifyResult;
      try {
        const pending =
          originals.get(slot) ?? verify(target.task, target.answer, context.abortSignal, target.files);
        originals.set(slot, pending);
        before = await pending;
        if (!decides(before)) originals.delete(slot);
      } catch (error) {
        originals.delete(slot);
        throw error;
      }
      if (changes.length === 0) {
        const left = budget - used();
        return text(
          [
            ...(singleSlot ? [] : [`task ${slot}`]),
            "baseline (work/ unchanged, 0 probes used):",
            sideText("original", before),
            `  probe ${String(used())} of ${String(budget)}: ${left === 0 ? "none left" : `${plural(left, "probe")} left`}`,
          ].join("\n"),
        );
      }
      const after = await verify(target.task, mutatedAnswer, context.abortSignal, mutatedFiles);
      const row: ProbeRow = {
        id: used() + 1,
        changes,
        texts: fileDiff.texts,
        original: before,
        changed: after,
        moved: movedChecks(before, after),
      };
      const snapshot: ProbeSnapshot | undefined =
        log === undefined ? undefined : { answer: mutatedAnswer, files: keepAnswerFiles(log, mutatedFiles) };
      onRow(target.task, row, snapshot);
      const kept = parsed?.keep === true;
      if (!kept) resetWorkSlot(workSlot, target.answer, target.files);
      const left = budget - used();
      const budgetNote =
        left === 0
          ? `  probe ${String(used())} of ${String(budget)}: none left`
          : `  probe ${String(used())} of ${String(budget)}: ${plural(left, "probe")} left`;
      return text(
        `${singleSlot ? "" : `task ${slot}\n`}${rowText(row)}\n${budgetNote}${kept ? "" : "\n  work/ reset to original"}`,
      );
    },
  });
}

function patchJsonPath(
  current: JsonValue,
  tokens: readonly string[],
  value: JsonValue | undefined,
  path: string,
): JsonValue {
  const [head, ...rest] = tokens;
  if (head === undefined) {
    if (value === undefined) throw new Error(`${path} missing in snapshot`);
    return structuredClone(value);
  }
  if (head.startsWith("[")) {
    const index = Number(head.slice(1, -1));
    if (!Array.isArray(current) || index >= current.length) {
      throw new Error(`${path} array slot missing in current answer`);
    }
    return current.with(index, patchJsonPath(current[index] ?? null, rest, value, path));
  }
  const key = head.slice(1);
  const record = asRecord(current);
  if (record === null) throw new Error(`${path} parent is not an object in current answer`);
  if (rest.length === 0) {
    if (value === undefined) {
      const { [key]: _removed, ...kept } = record;
      return kept;
    }
    return { ...record, [key]: structuredClone(value) };
  }
  if (!Object.hasOwn(record, key)) throw new Error(`${path} parent missing in current answer`);
  return { ...record, [key]: patchJsonPath(record[key] ?? null, rest, value, path) };
}

function filesEqual(left: readonly AnswerFile[], right: readonly AnswerFile[]): boolean {
  if (left.length !== right.length) return false;
  const byPath = new Map(left.map((file) => [file.path, file.base64]));
  return right.every((file) => byPath.get(file.path) === file.base64);
}

export async function replayProbeRow(given: {
  readonly row: DraftProbeRow;
  readonly verify: Verifier;
  readonly task: Task;
  readonly answer: JsonValue;
  readonly files: readonly AnswerFile[];
  readonly original: () => Promise<VerifyResult>;
  readonly log?: string;
}): Promise<ProbeRow> {
  const { row, verify, task, answer, files, original, log } = given;
  if (row.changes.length === 0) throw new Error("probe row has no recorded changes");
  let mutatedAnswer: JsonValue = answer;
  let mutatedFiles: readonly AnswerFile[] = files;
  if (row.snapshot === undefined) {
    if (row.changes.some(({ path }) => path.startsWith(FILE))) {
      throw new Error("legacy file probe without snapshot cannot be replayed");
    }
    for (const change of row.changes) {
      if (change.value === null) {
        throw new Error("legacy text-edit probe without snapshot cannot be replayed");
      }
      mutatedAnswer = withReplacedField(mutatedAnswer, change.path, capturedJsonParse(change.value));
    }
  } else {
    const fileChanges = row.changes.filter(({ path }) => path.startsWith(FILE));
    for (const { path } of row.changes) {
      if (path.startsWith(FILE)) continue;
      const tokens = jsonPathTokens(path);
      if (tokens === null) throw new Error(`${path} is not a valid JSON path`);
      const resolved = resolveJsonPath(row.snapshot.answer, path);
      mutatedAnswer = patchJsonPath(mutatedAnswer, tokens, resolved.found ? resolved.value : undefined, path);
    }
    if (fileChanges.length > 0) {
      const needed = new Set(
        fileChanges.flatMap(({ path, value }) => (value?.trim() === "null" ? [] : [path.slice(FILE.length)])),
      );
      const snapByPath = new Map<string, AnswerFile>();
      if (needed.size > 0) {
        if (log === undefined) throw new Error("snapshot file replay requires log path");
        const manifests = row.snapshot.files.filter(({ path }) => needed.has(path));
        for (const file of readAnswerFiles(log, manifests)) snapByPath.set(file.path, file);
      }
      const byPath = new Map(files.map((file) => [file.path, file]));
      for (const { path, value } of fileChanges) {
        const rel = path.slice(FILE.length);
        if (value?.trim() === "null") {
          byPath.delete(rel);
          continue;
        }
        const replacement = snapByPath.get(rel);
        if (replacement === undefined) throw new Error(`${path} missing in probe snapshot`);
        byPath.set(rel, replacement);
      }
      mutatedFiles = [...byPath.values()];
      const rec = asRecord(mutatedAnswer);
      if (
        fileChanges.length === row.changes.length &&
        rec !== null &&
        Array.isArray(rec.files) &&
        Object.keys(rec).every((key) => key === "files" || key === "deleted")
      ) {
        mutatedAnswer = {
          files: mutatedFiles.map(({ path }) => path).toSorted(compareCodeUnits),
          ...(Array.isArray(rec.deleted) && rec.deleted.length > 0 ? { deleted: rec.deleted } : {}),
        };
      }
    }
    if (hashJsonValue(mutatedAnswer) === hashJsonValue(answer) && filesEqual(files, mutatedFiles)) {
      throw new Error("rebased probe leaves the current control unchanged");
    }
  }
  const before = await original();
  const after = await verify(task, mutatedAnswer, undefined, mutatedFiles);
  return {
    id: 1,
    changes: row.changes,
    texts: row.texts,
    original: before,
    changed: after,
    moved: movedChecks(before, after),
  };
}

export async function inAuditWorkspace<T>(
  given: {
    readonly id: string;
    readonly checks: string;
    readonly contract: Contract;
    readonly targets: readonly AuditCaseTarget[];
    readonly singleSlot: boolean;
    readonly sandbox?: ExaminerSandboxPolicy | undefined;
  },
  run: (workspace: AuditWorkspace) => Promise<T>,
): Promise<T> {
  const { id, checks, contract, targets, singleSlot, sandbox } = given;
  const resetAll = (baseDir: string) => {
    for (const target of targets) {
      resetWorkSlot(
        singleSlot ? join(baseDir, "work") : join(baseDir, "work", target.slot),
        target.answer,
        target.files,
      );
    }
  };
  if (sandbox !== undefined) {
    const dirs = solveDirs(`audit-${id}-${crypto.randomUUID()}`);
    return inExamSandbox(
      { dirs, sandbox, who: "an Auditor", limits: { shellDefaultSeconds: 60, shellMaxSeconds: 300 } },
      async ({ shell }) => {
        stageTargets(dirs.home, checks, contract, targets, singleSlot);
        const network = await networkReach(shell);
        const engines = installedPrograms(shell.toolTree);
        const note = ` ${networkSentence(network)}${engines.length === 0 ? "" : ` The exam's declared engines are installed and run by name: ${engines.join(", ")}.`} Write scratch files under your working directory or $TMPDIR (never /tmp — writes under /tmp are denied). Use bash freely to inspect, transform, or edit files under work/ (and install packages into your workspace if needed); verify_dir runs the host's immutable checker.`;
        const env = sandboxedEnv(shell);
        try {
          return await run({
            cwd: dirs.home,
            home: join(dirs.host, "model"),
            env,
            resetWork: () => resetAll(dirs.home),
            tools: codingTools(shell, CODING_TOOLS).map((each) =>
              each.name === "bash" ? { ...each, description: `${each.description}${note}` } : each,
            ),
          });
        } finally {
          await env.cleanup(BACKGROUND_CONTEXT);
        }
      },
    );
  }
  mkdirSync(BUILT_COMMAND_SCRATCH_ROOT, { recursive: true });
  const root = mkdtempSync(join(BUILT_COMMAND_SCRATCH_ROOT, `audit-${id}-`));
  try {
    stageTargets(root, checks, contract, targets, singleSlot);
    return await run({
      cwd: root,
      env: new NodeExecutionEnv({ cwd: root }),
      resetWork: () => resetAll(root),
      tools: directCodingTools(["read", "edit", "write"]),
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
