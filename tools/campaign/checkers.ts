import { Check } from "typebox/value";
import type { AuditorConfig } from "#src/audit/auditor.ts";
import { draftContentDigest, formatDraftFinding, reviewDraft } from "#src/audit/draft-audit.ts";
import { openingOf } from "#src/campaign/opening.ts";
import {
  CHECKER_EXTENSION,
  type CheckerExtension,
  checkerFields,
  type Draft,
  draftFaults,
  isPythonEvaluator,
} from "#src/examiner/draft.ts";
import { authoredFaults, checkerDigest, frozenChecker, liveChecker } from "#src/kernel/acceptance.ts";
import { proposalsOf } from "#src/kernel/history.ts";
import { append, type LogEvent, read, TRACE_KINDS } from "#src/kernel/log.ts";
import { requireBetweenDraws } from "#src/kernel/reports.ts";
import { taskVersion } from "#src/kernel/task.ts";
import { checkProgramVersion, openVerifier, type Task, type Verifier } from "#src/kernel/verify.ts";
import { EVALUATOR_FILE, EVALUATOR_PY_FILE } from "#src/meta/bundle-layout.ts";
import { sha256 } from "#src/meta/digest.ts";
import { isString, type JsonObject } from "#src/meta/json-shape.ts";
import { dirname, join } from "#src/meta/path.ts";
import { hashJsonValue, requireJsonValue } from "#src/meta/stable-json.ts";
import { contractOf, draftReading, packageOf, packControls, readPack, stageExam } from "./exam.ts";

interface Exam {
  readonly log: string;
  readonly draft: Draft;
  readonly bundle: string;
  readonly checks: string;
  readonly events: readonly LogEvent[];
  readonly packRoots?: readonly string[];
  readonly otherTrees?: readonly string[];
}

function extended(draft: Draft, change: CheckerExtension): Draft {
  const { baseline: _baseline, ...shared } = draft;
  return { ...shared, ...checkerFields(change) };
}

function authority(events: readonly LogEvent[]) {
  requireBetweenDraws(events);
  const opening = openingOf(events);
  const frozen = frozenChecker(events);
  if (!opening || opening.attended || !frozen)
    throw new Error("Checker extensions require an authorised unattended frozen exam.");
  const { admitted, faults, despite } = events.findLast((e) => e.kind === "contract.frozen")?.data ?? {};
  if (faults !== undefined || despite !== undefined || !Array.isArray(admitted))
    throw new Error("Missing clean checker approval");
  return { opening, frozen, admitted: new Set(admitted.filter(isString)) };
}

function open(exam: Exam, { bundle, checks }: Pick<Exam, "bundle" | "checks">) {
  const tools = join(exam.bundle, ".toolchain");
  const { brief, tasks } = readPack(bundle, checks);
  const contract = contractOf(brief, exam.draft.answerFormat);
  const tree = { checks, tools };
  const checker = liveChecker(contract, tree);
  const verify = openVerifier({ ...tree, otherTrees: exam.otherTrees, packRoots: exam.packRoots });
  if (verify.identity?.checks !== checker.checks || verify.identity.tools !== checker.tools)
    throw new Error("Check program or verifier tools changed while opening verifier");
  return { checks, verify, checker, brief, tasks, contract };
}

function approved(exam: Exam, data: JsonObject, prior: readonly LogEvent[]) {
  const { digest, source, session } = data;
  if (
    !isString(digest) ||
    !Check(CHECKER_EXTENSION, source) ||
    session !== `checker-${hashJsonValue(source)}`
  )
    throw new Error("Invalid checker admission");
  const { frozen, admitted } = authority(prior);
  const proposal = extended(exam.draft, source);
  const staged = stageExam(dirname(exam.log), proposal);
  const { checker, tasks, verify, checks } = open(exam, staged);
  const instrument = checkerDigest(checker);
  const audit = prior.findLast((e) => e.kind === "referee.draft" && e.data.session === session)?.data;
  if (
    frozen.contract !== checker.contract ||
    frozen.tools !== checker.tools ||
    digest !== checker.checks ||
    checkProgramVersion(staged.checks)[isPythonEvaluator(proposal) ? EVALUATOR_PY_FILE : EVALUATOR_FILE] !==
      sha256(proposal.evaluator) ||
    audit?.verdict !== "sound" ||
    isString(audit.error) ||
    !Array.isArray(audit.probeRows) ||
    audit.probeRows.length === 0 ||
    proposal.checks.some((c) => !admitted.has(c.id)) ||
    audit.instrumentDigest !== instrument ||
    audit.draftDigest !== draftContentDigest(instrument, tasks, packControls(staged.bundle))
  )
    throw new Error("Unapproved or changed checker");
  return { checks, verify, digest };
}

export function taskCheckers(exam: Exam) {
  const { log, draft, bundle, events, otherTrees } = exam;
  const tools = join(bundle, ".toolchain");
  const base = open(exam, exam);
  const known = new Map<string, ReturnType<typeof approved>>();
  const resolve = (digest: string | undefined) => {
    if (digest === undefined) return base;
    const selected = known.get(digest);
    if (!selected || hashJsonValue(checkProgramVersion(selected.checks)) !== digest)
      throw new Error("Unknown or changed task checker");
    return selected;
  };
  const pack = (task: Task) => packageOf(resolve(task.checker).checks, task);
  for (const [index, event] of events.entries()) {
    if (event.kind === "checker.admitted") {
      const entry = approved(exam, event.data, events.slice(0, index));
      if (known.has(entry.digest)) throw new Error("Duplicate checker admission");
      known.set(entry.digest, entry);
    }
    if (event.kind === "task.proposed" && (known.size > 0 || event.data.checker !== undefined)) {
      const row = proposalsOf([event])[0];
      if (!row?.task || row.version !== taskVersion(pack(row.task)))
        throw new Error("Task version does not match its checker");
    }
  }
  const route: Verifier = (task, ...args) => resolve(task.checker).verify(task, ...args);
  const verify: Verifier = Object.assign(route, base.verify);
  async function admit(
    reader: AuditorConfig,
    repoRoot: string,
    source: string | CheckerExtension,
    signal: AbortSignal,
  ) {
    const { opening, frozen, admitted } = authority(read(log, TRACE_KINDS));
    if (isString(source)) {
      resolve(source);
      return source;
    }
    const next = extended(draft, source);
    const faults = draftFaults(next, opening.judged ? "judged" : "code-only", 2);
    if (faults.length > 0) throw new Error(faults.join("\n"));
    const result = await draftReading(dirname(log), next, 2, undefined, bundle);
    const seen = result.read;
    if (!seen || result.faults.length > 0) throw new Error(result.faults.join("\n"));
    const missing = authoredFaults(seen.reading.checks, admitted);
    if (missing.length > 0) throw new Error(missing.join("\n"));
    const digest = seen.checker.checks;
    if (
      frozen.contract !== seen.checker.contract ||
      frozen.tools !== seen.checker.tools ||
      frozen.checks !== base.checker.checks
    )
      throw new Error("Frozen contract or verifier changed");
    if (known.has(digest)) return digest;
    if (digest === frozen.checks) throw new Error("Use the opening checker without an extension.");
    const session = `checker-${hashJsonValue(source)}`;
    const review = await reviewDraft(
      { ...reader, kill: signal },
      {
        session,
        prompt: opening.prompt ?? "",
        contract: seen.contract,
        checks: seen.checks,
        verify: seen.verify,
        tasks: seen.tasks,
        controls: seen.controls,
        notes: seen.reading.notes,
        log,
        canJudge: opening.judged,
        sandbox: { repoRoot, otherTrees: otherTrees ?? [], engines: { checks: seen.checks, tools } },
      },
    );
    if (review.verdict !== "sound")
      throw new Error([review.summary, ...review.findings.map((x) => formatDraftFinding(x))].join("\n"));
    signal.throwIfAborted();
    const data = { session, digest, source: requireJsonValue(source) };
    const entry = approved(exam, data, read(log, TRACE_KINDS));
    if (!known.has(digest)) {
      append(log, "checker.admitted", data);
      known.set(digest, entry);
    }
    return digest;
  }
  return { ...base, verify, pack, admit };
}
