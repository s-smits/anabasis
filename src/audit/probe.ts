import { createTwoFilesPatch } from "diff";
import { type Static, Type } from "typebox";
import { Compile } from "typebox/compile";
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
import { answerFormatFault, type Contract, isWorkspaceContract } from "../kernel/contract.ts";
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
import { sha256 } from "../meta/digest.ts";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "../meta/filesystem.ts";
import { jsonPathTokens, resolveJsonPath } from "../meta/json-evidence.ts";
import { capturedJsonParse, capturedJsonStringify } from "../meta/json-runtime.ts";
import { asRecord, isString, type JsonValue } from "../meta/json-shape.ts";
import { keyIfDefined } from "../meta/optional-key.ts";
import { dirname, join, resolve } from "../meta/path.ts";
import { containsPath } from "../meta/path-containment.ts";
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

const PROBE_EXPECT = Type.Union(
  [Type.Literal("compliant"), Type.Literal("violation"), Type.Literal("degraded")],
  {
    description:
      'Declared pre-verification intent: "compliant" (valid alternative expected to pass), "violation" (breaks a published rule; expected to fail), or "degraded" (valid inferior answer expected to pass with a worse objective score).',
  },
);
const CHECK_PROBE_EXPECT = Compile(PROBE_EXPECT);
type ProbeExpect = Static<typeof PROBE_EXPECT>;
const isProbeExpect = (value: unknown): value is ProbeExpect => CHECK_PROBE_EXPECT.Check(value);

export type ProbeRow = {
  readonly id: number;
  readonly expect?: ProbeExpect;
  readonly candidateDigest?: string;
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

interface SlotContent {
  readonly answer: JsonValue;
  readonly files: readonly AnswerFile[];
}

interface AuditCaseTarget extends SlotContent {
  readonly slot: string;
  readonly task: Task;
  readonly extras?: Readonly<Record<string, SlotContent>>;
}

interface PriorDraftSnapshot {
  readonly checks: string;
  readonly contract: Contract;
  readonly tasks: readonly Task[];
  readonly summary: string | null;
  readonly toolsDigest?: string | undefined;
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
const DIFF_MAX_CHARS = 24_000;

export const conclusive = (row: ProbeRow): boolean => decides(row.original) && decides(row.changed);
export const throwsIn = (row: ProbeRow): string | null =>
  decides(row.original) ? (faultyOf(row.changed)?.check ?? null) : null;
export const inFile = (path: string, file: string): boolean =>
  path === `${FILE}${file}` || path.startsWith(`${FILE}${file}/`);
export const taskContentDigest = (task: Task): string =>
  hashJsonValue({ family: task.family, publicInput: task.publicInput, hidden: task.hidden });

export const probeCandidateDigest = (
  answer: JsonValue,
  files: readonly Pick<AnswerFile, "path" | "base64">[],
): string =>
  hashJsonValue({
    answer,
    files: [...files]
      .toSorted((a, b) => compareCodeUnits(a.path, b.path))
      .map(({ path, base64 }) => [path, sha256(Buffer.from(base64, "base64"))]),
  });

export function reaches(path: string, declared: readonly string[]): boolean {
  if (path.startsWith(FILE)) {
    return declared.some((field) => field === path || path.startsWith(`${field}/`) || field === `${FILE}$`);
  }
  const probed = jsonPathTokens(path);
  return (
    probed !== null &&
    declared.some((field) => {
      const tokens = jsonPathTokens(field);
      return tokens !== null && probed.length >= tokens.length && tokens.every((t, i) => t === probed[i]);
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

const movedChecks = (original: VerifyResult, changed: VerifyResult): string[] =>
  [...new Set(blockingOf(original)).symmetricDifference(new Set(blockingOf(changed)))].toSorted();
const isRemoved = (value: string | null): boolean => value?.trim() === "null";
const deliverableDir = (slotDir: string, workspace: boolean): string =>
  workspace ? slotDir : join(slotDir, DELIVERABLES.folder);
const sizeOf = (content: string): TextSize => ({
  lines: content === "" ? 0 : content.split("\n").length - (content.endsWith("\n") ? 1 : 0),
  bytes: Buffer.byteLength(content),
});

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

function formatTextChange({ path, was, now }: ProbeRow["texts"][number]): string {
  const size = ({ lines, bytes }: TextSize) => `${plural(lines, "line")}, ${plural(bytes, "byte")}`;
  if (was === null) return now === null ? `  ${path} changed` : `  ${path} added (${size(now)})`;
  if (now === null) return `  ${path} removed (was ${size(was)})`;
  return `  ${path} changed (${size(was)} -> ${size(now)})`;
}

function rowText(row: ProbeRow): string {
  const withText = new Set(row.texts.map(({ path }) => path));
  const lines = [
    `probe ${String(row.id)}${row.expect === undefined ? "" : ` (${row.expect})`}:`,
    ...row.changes
      .filter(({ path }) => !withText.has(path))
      .map(({ path, value }) =>
        path.startsWith(FILE)
          ? `  ${path} ${isRemoved(value) ? "removed" : "changed"}`
          : `  ${path} -> ${String(value)}`,
      ),
    ...row.texts.map(formatTextChange),
    sideText("original", row.original),
    sideText("changed", row.changed),
    row.moved.length === 0
      ? "  no check changed its verdict"
      : `  ${plural(row.moved.length, "check")} moved: ${row.moved.join(", ")}`,
  ];
  if (!conclusive(row)) {
    const threw = throwsIn(row);
    lines.push(
      threw === null
        ? "  inconclusive: one side reached no verdict"
        : `  changed answer made check ${threw} throw`,
    );
  }
  return lines.join("\n");
}

function writeSlot(dir: string, slot: SlotContent, workspace: boolean, withExtracts: boolean): void {
  const folder = deliverableDir(dir, workspace);
  mkdirSync(folder, { recursive: true });
  if (!workspace) writeFileSync(join(dir, ANSWER_FILE), `${capturedJsonStringify(slot.answer)}\n`);
  const extractDir = !withExtracts ? null : workspace ? `${dir}-extracted` : dir;
  for (const file of slot.files) {
    const dest = join(folder, file.path);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, Buffer.from(file.base64, "base64"));
    if (extractDir !== null && file.text === undefined) {
      const ext = extract(file);
      mkdirSync(extractDir, { recursive: true });
      writeFileSync(
        join(extractDir, `${file.path.replaceAll("/", "__")}.extracted.txt`),
        [...headOf(ext), ext.text].join("\n"),
      );
    }
  }
}

function unpackPublicInput(publicInput: JsonValue, inputDir: string): JsonValue {
  const record = asRecord(publicInput);
  if (record === null || !Array.isArray(record.files)) return publicInput;
  mkdirSync(inputDir, { recursive: true });
  return {
    ...record,
    files: record.files.map((entry) => {
      const row = asRecord(entry);
      if (row === null || !isString(row.path)) return entry;
      const bytes = fileRowBytes(row);
      if (bytes === null) return entry;
      const dest = join(inputDir, row.path);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, bytes);
      return { path: row.path, bytes: bytes.length, unpacked: `input/${row.path}` };
    }),
  };
}

function renderDraftDiff(
  prev: PriorDraftSnapshot,
  curr: {
    readonly checks: string;
    readonly contract: Contract;
    readonly tasks: readonly Task[];
    readonly toolsDigest?: string | undefined;
  },
): string {
  const readText = (dir: string, rel: string) =>
    existsSync(join(dir, rel)) ? readFileSync(join(dir, rel), "utf8") : "";
  const pairs: [string, string, string][] = [
    ...[...new Set([...checkProgramFiles(prev.checks), ...checkProgramFiles(curr.checks)])]
      .toSorted()
      .map((rel): [string, string, string] => [
        `checks/${rel}`,
        readText(prev.checks, rel),
        readText(curr.checks, rel),
      ]),
    [
      "contract.json",
      `${capturedJsonStringify(prev.contract, null, 2)}\n`,
      `${capturedJsonStringify(curr.contract, null, 2)}\n`,
    ],
  ];
  const patches = pairs.flatMap(([rel, a, b]) =>
    a === b ? [] : [createTwoFilesPatch(`prev/${rel}`, `curr/${rel}`, a, b)],
  );
  const prevDigests = new Map(prev.tasks.map((t) => [t.taskId, taskContentDigest(t)]));
  const currIds = new Set(curr.tasks.map((t) => t.taskId));
  const changed = curr.tasks
    .filter((t) => prevDigests.get(t.taskId) !== taskContentDigest(t))
    .map((t) => t.taskId);
  const removed = prev.tasks.filter((t) => !currIds.has(t.taskId)).map((t) => t.taskId);
  const notices: string[] = [
    ...(prev.summary === null ? [] : [`Prior audit summary: ${prev.summary}`]),
    ...(prev.toolsDigest !== undefined &&
    curr.toolsDigest !== undefined &&
    prev.toolsDigest !== curr.toolsDigest
      ? ["Changed verifier tools or external pinned engines (inspect staged .toolchain/ and declared tools)"]
      : []),
    ...(changed.length > 0 ? [`Changed example tasks: ${changed.join(", ")}`] : []),
    ...(removed.length > 0 ? [`Removed example tasks: ${removed.join(", ")}`] : []),
  ];
  const header = notices.length === 0 ? "" : `${notices.join("\n")}\n\n`;
  const body =
    patches.length === 0 && notices.length <= (prev.summary === null ? 0 : 1)
      ? "(no check, contract, verifier tool, or example task changes)\n"
      : patches.join("\n");
  const full = `${header}${body}`;
  return full.length > DIFF_MAX_CHARS ? `${full.slice(0, DIFF_MAX_CHARS)}\n... (truncated)\n` : full;
}

function stageTargets(
  cwd: string,
  given: {
    readonly checks: string;
    readonly contract: Contract;
    readonly targets: readonly AuditCaseTarget[];
    readonly singleSlot: boolean;
    readonly previous?: PriorDraftSnapshot | undefined;
    readonly toolsDigest?: string | undefined;
  },
): void {
  const { checks, contract, targets, singleSlot, previous, toolsDigest } = given;
  const workspace = isWorkspaceContract(contract);
  const caseDir = join(cwd, "case");
  mkdirSync(join(caseDir, "checks"), { recursive: true });
  for (const rel of checkProgramFiles(checks)) {
    const dest = join(caseDir, "checks", rel);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(checks, rel), dest);
  }
  writeFileSync(join(caseDir, "contract.json"), `${capturedJsonStringify(contract)}\n`);
  if (previous !== undefined) {
    writeFileSync(
      join(caseDir, "changes.diff"),
      renderDraftDiff(previous, { checks, contract, tasks: targets.map(({ task }) => task), toolsDigest }),
    );
  }
  for (const target of targets) {
    const caseSlot = singleSlot ? caseDir : join(caseDir, target.slot);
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
    writeSlot(join(caseSlot, "original"), target, workspace, true);
    for (const [name, extra] of Object.entries(target.extras ?? {})) {
      writeSlot(join(caseSlot, name), extra, workspace, true);
    }
  }
}

function collectDeliverables(dir: string, prefix = ""): { readonly path: string; readonly base64: string }[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .toSorted((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => {
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) return collectDeliverables(full, rel);
      return entry.isFile() ? [{ path: rel, base64: readFileSync(full).toString("base64") }] : [];
    });
}

function diffJson(before: JsonValue, after: JsonValue, path = "$"): ProbeRow["changes"][number][] {
  if (hashJsonValue(before) === hashJsonValue(after)) return [];
  if (Array.isArray(before) && Array.isArray(after) && before.length === after.length) {
    return before.flatMap((one, index) => diffJson(one, after[index] ?? null, `${path}[${String(index)}]`));
  }
  const [left, right] = [asRecord(before), asRecord(after)];
  if (left === null || right === null) return [{ path, value: capturedJsonStringify(after) }];
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].toSorted().flatMap((key) => {
    const at = /^[A-Za-z_][A-Za-z0-9_-]*$/u.test(key)
      ? `${path}.${key}`
      : `${path}[${capturedJsonStringify(key)}]`;
    if (!Object.hasOwn(left, key)) return [{ path: at, value: capturedJsonStringify(right[key] ?? null) }];
    if (!Object.hasOwn(right, key)) return [{ path: at, value: "null" }];
    return diffJson(left[key] ?? null, right[key] ?? null, at);
  });
}

function diffFiles(before: readonly AnswerFile[], after: readonly AnswerFile[]) {
  const [prev, next] = [new Map(before.map((f) => [f.path, f])), new Map(after.map((f) => [f.path, f]))];
  const changes: ProbeRow["changes"][number][] = [];
  const texts: ProbeRow["texts"][number][] = [];
  for (const path of [...new Set([...prev.keys(), ...next.keys()])].toSorted()) {
    const [was, now] = [prev.get(path), next.get(path)];
    if (was?.base64 === now?.base64) continue;
    const key = `${FILE}${path}`;
    changes.push({ path: key, value: now === undefined ? "null" : "<file>" });
    const textOf = (file: AnswerFile | undefined) =>
      file === undefined ? null : sizeOf(file.text ?? extract(file).text);
    texts.push({ path: key, was: textOf(was), now: textOf(now) });
  }
  return { changes, texts };
}

const workspaceAnswer = (files: readonly AnswerFile[], original: JsonValue): JsonValue => {
  const deleted = asRecord(original)?.deleted;
  return {
    files: files.map(({ path }) => path).toSorted(compareCodeUnits),
    ...(Array.isArray(deleted) && deleted.length > 0 ? { deleted } : {}),
  };
};

function readProbeSlot(given: {
  readonly cwd: string;
  readonly defaultSlot: string;
  readonly target: AuditCaseTarget;
  readonly rawDir: string | undefined;
  readonly workspace: boolean;
}) {
  const { cwd, defaultSlot, target, rawDir, workspace } = given;
  const raw = rawDir?.trim() ?? "";
  let dir = defaultSlot;
  if (raw !== "") {
    const probeRoot = join(cwd, "probes");
    dir = resolve(probeRoot, raw.replace(/^(?:\.\/|probes\/)+/u, ""));
    if (!containsPath(dir, probeRoot) || dir === probeRoot) {
      throw new Error(`probe dir ${raw} must lie inside probes/`);
    }
    if (statSync(dir, { throwIfNoEntry: false })?.isDirectory() !== true) {
      throw new Error(`probe dir ${raw} does not exist under probes/`);
    }
  }
  const files = capturedFiles(collectDeliverables(deliverableDir(dir, workspace)));
  let answer: JsonValue;
  if (workspace) {
    answer = workspaceAnswer(files, target.answer);
  } else {
    const answerPath = join(dir, ANSWER_FILE);
    if (!existsSync(answerPath)) throw new Error(`${answerPath} is missing`);
    try {
      answer = capturedJsonParse(readFileSync(answerPath, "utf8"));
    } catch {
      throw new Error("work/answer.json is not valid JSON");
    }
  }
  const fileDiff = diffFiles(target.files, files);
  return {
    dir,
    custom: raw !== "",
    answer,
    files,
    changes: [...(workspace ? [] : diffJson(target.answer, answer)), ...fileDiff.changes],
    texts: fileDiff.texts,
  };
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
  const soleSlot = targets[0]?.slot ?? "";
  const shared = {
    dir: Type.Optional(
      Type.String({
        minLength: 1,
        description: `Optional probes/ subdir (e.g. "p1"); leaves ${slotPath} intact.`,
      }),
    ),
    keep: Type.Optional(
      Type.Boolean({ description: `Keep edits in ${slotPath} after verifying; default resets.` }),
    ),
  };
  return tool({
    name: "verify_dir",
    description: `Verify ${workspace ? slotPath : `${slotPath}${ANSWER_FILE} and ${slotPath}${DELIVERABLES.folder}/`} against original (up to ${String(budget)} probes). Resets ${slotPath} unless keep: true or dir is set.`,
    parameters: singleSlot
      ? Type.Object(shared)
      : Type.Object({
          task: Type.String({ description: `Case id (${targets.map(({ slot }) => slot).join(", ")}).` }),
          expect: PROBE_EXPECT,
          ...shared,
        }),
    execute: async (args, _api, context) => {
      if (used() >= budget) throw new Error(`at most ${String(budget)} probes per review`);
      const rawTask = "task" in args ? args.task : undefined;
      const slot = singleSlot ? soleSlot : isString(rawTask) ? rawTask : "";
      const target = bySlot.get(slot);
      if (target === undefined) {
        throw new Error(`unknown task ${slot}; choose one of ${[...bySlot.keys()].join(", ")}`);
      }
      const rawExpect = "expect" in args ? args.expect : undefined;
      const expect = singleSlot ? undefined : isProbeExpect(rawExpect) ? rawExpect : null;
      if (expect === null) {
        throw new Error('verify_dir requires expect: "compliant", "violation", or "degraded"');
      }
      const { dir, custom, answer, files, changes, texts } = readProbeSlot({
        cwd,
        defaultSlot: singleSlot ? join(cwd, "work") : join(cwd, "work", slot),
        target,
        rawDir: args.dir,
        workspace,
      });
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
      const budgetNote = () => {
        const left = budget - used();
        return `  probe ${String(used())} of ${String(budget)}: ${left === 0 ? "none left" : `${plural(left, "probe")} left`}`;
      };
      const head = singleSlot ? [] : [`task ${slot}`];
      if (changes.length === 0) {
        return text(
          [
            ...head,
            "baseline (work/ unchanged, 0 probes used):",
            sideText("original", before),
            budgetNote(),
          ].join("\n"),
        );
      }
      const after = await verify(target.task, answer, context.abortSignal, files);
      const row: ProbeRow = {
        id: used() + 1,
        ...keyIfDefined("expect", expect),
        ...keyIfDefined("candidateDigest", singleSlot ? undefined : probeCandidateDigest(answer, files)),
        changes,
        texts,
        original: before,
        changed: after,
        moved: movedChecks(before, after),
      };
      onRow(target.task, row, log === undefined ? undefined : { answer, files: keepAnswerFiles(log, files) });
      const kept = custom || args.keep === true;
      if (!kept) {
        rmSync(dir, { recursive: true, force: true });
        writeSlot(dir, target, workspace, false);
      }
      return text(
        [...head, rowText(row), budgetNote(), ...(kept ? [] : ["  work/ reset to original"])].join("\n"),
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
  return { ...record, [key]: patchJsonPath(record[key] ?? null, rest, value, path) };
}

function rebaseFiles(
  fileChanges: readonly ProbeRow["changes"][number][],
  files: readonly AnswerFile[],
  snap: ProbeSnapshot,
  log: string | undefined,
): readonly AnswerFile[] {
  const needed = new Set(
    fileChanges.flatMap(({ path, value }) => (isRemoved(value) ? [] : [path.slice(FILE.length)])),
  );
  const snapByPath = new Map<string, AnswerFile>();
  if (needed.size > 0) {
    if (log === undefined) throw new Error("snapshot file replay requires log path");
    for (const file of readAnswerFiles(
      log,
      snap.files.filter(({ path }) => needed.has(path)),
    )) {
      snapByPath.set(file.path, file);
    }
  }
  const byPath = new Map(files.map((f) => [f.path, f]));
  for (const { path, value } of fileChanges) {
    const rel = path.slice(FILE.length);
    if (isRemoved(value)) {
      byPath.delete(rel);
      continue;
    }
    const replacement = snapByPath.get(rel);
    if (replacement === undefined) throw new Error(`${path} missing in probe snapshot`);
    byPath.set(rel, replacement);
  }
  return [...byPath.values()];
}

export async function replayProbeRow(given: {
  readonly row: DraftProbeRow;
  readonly verify: Verifier;
  readonly task: Task;
  readonly answer: JsonValue;
  readonly files: readonly AnswerFile[];
  readonly workspace?: boolean;
  readonly original: () => Promise<VerifyResult>;
  readonly log?: string;
}): Promise<ProbeRow> {
  const { row, verify, task, answer, files, workspace, original, log } = given;
  if (row.changes.length === 0) throw new Error("probe row has no recorded changes");
  const snapshot = row.snapshot;
  const fileChanges = row.changes.filter(({ path }) => path.startsWith(FILE));
  if (snapshot === undefined && fileChanges.length > 0) {
    throw new Error("legacy file probe without snapshot cannot be replayed");
  }
  let mutatedAnswer: JsonValue = answer;
  for (const { path, value } of row.changes) {
    if (path.startsWith(FILE)) continue;
    if (snapshot === undefined) {
      if (value === null) throw new Error("legacy text-edit probe without snapshot cannot be replayed");
      mutatedAnswer = withReplacedField(mutatedAnswer, path, capturedJsonParse(value));
      continue;
    }
    const tokens = jsonPathTokens(path);
    if (tokens === null) throw new Error(`${path} is not a valid JSON path`);
    const resolved = resolveJsonPath(snapshot.answer, path);
    mutatedAnswer = patchJsonPath(mutatedAnswer, tokens, resolved.found ? resolved.value : undefined, path);
  }
  let mutatedFiles: readonly AnswerFile[] = files;
  if (snapshot !== undefined) {
    if (fileChanges.length > 0) {
      mutatedFiles = rebaseFiles(fileChanges, files, snapshot, log);
      if (workspace === true) {
        mutatedAnswer = workspaceAnswer(mutatedFiles, mutatedAnswer);
      }
    }
    if (
      hashJsonValue(mutatedAnswer) === hashJsonValue(answer) &&
      diffFiles(files, mutatedFiles).changes.length === 0
    ) {
      throw new Error("rebased probe leaves the current control unchanged");
    }
  }
  const [before, after] = [await original(), await verify(task, mutatedAnswer, undefined, mutatedFiles)];
  return {
    id: 1,
    ...keyIfDefined("expect", row.expect),
    ...keyIfDefined(
      "candidateDigest",
      row.candidateDigest === undefined ? undefined : probeCandidateDigest(mutatedAnswer, mutatedFiles),
    ),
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
    readonly previous?: PriorDraftSnapshot | undefined;
    readonly toolsDigest?: string | undefined;
    readonly sandbox?: ExaminerSandboxPolicy | undefined;
  },
  run: (workspace: AuditWorkspace) => Promise<T>,
): Promise<T> {
  const { id, contract, targets, singleSlot, sandbox } = given;
  const workspace = isWorkspaceContract(contract);
  const resetAll = (baseDir: string) => {
    for (const target of targets) {
      const slot = singleSlot ? join(baseDir, "work") : join(baseDir, "work", target.slot);
      rmSync(slot, { recursive: true, force: true });
      writeSlot(slot, target, workspace, false);
    }
  };
  if (sandbox === undefined) {
    mkdirSync(BUILT_COMMAND_SCRATCH_ROOT, { recursive: true });
    const root = mkdtempSync(join(BUILT_COMMAND_SCRATCH_ROOT, `audit-${id}-`));
    try {
      stageTargets(root, given);
      resetAll(root);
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
  const dirs = solveDirs(`audit-${id}-${crypto.randomUUID()}`);
  return inExamSandbox(
    { dirs, sandbox, who: "an Auditor", limits: { shellDefaultSeconds: 60, shellMaxSeconds: 300 } },
    async ({ shell }) => {
      stageTargets(dirs.home, given);
      resetAll(dirs.home);
      const [network, engines] = [await networkReach(shell), installedPrograms(shell.toolTree)];
      const note = ` ${networkSentence(network)}${engines.length === 0 ? "" : ` Declared engines: ${engines.join(", ")}.`} Use bash freely in working dir or $TMPDIR (never /tmp); stage batch perturbations under probes/<name>/ and call verify_dir to run the immutable checker.`;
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
