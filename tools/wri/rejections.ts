/**
 * Rejections, per-check audit rows, and deliverable artifact capture readers (lane 4).
 *
 *   bun tools/wri/rejections.ts <log | campaign folder | name> [--solve <id>]
 */
import { type CommandArgs, runCommand } from "#skills/main/cli.ts";
import { passAgreement, settledPassLabels } from "#src/audit/agreement.ts";
import { draftDeliverableInfo } from "#src/examiner/draft.ts";
import { frozenChecker } from "#src/kernel/acceptance.ts";
import { DELIVERABLES, manifestOf } from "#src/kernel/answer-files.ts";
import { eventsOf, type LogEvent, read, TRACE_KINDS } from "#src/kernel/log.ts";
import {
  checkerVerdict,
  examinerSessions,
  labelsIn,
  rejected,
  rejectionAside,
  solvesIn,
} from "#src/kernel/solves.ts";
import {
  blockingOf,
  type Brief,
  checkProgramVersion,
  OBJECTIVE,
  readBrief,
  spelled,
} from "#src/kernel/verify.ts";
import { CHECK_BRIEF } from "#src/meta/bundle-layout.ts";
import { existsSync } from "#src/meta/filesystem.ts";
import { capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { asRecord, isNumber, isString, type JsonObject, type JsonValue } from "#src/meta/json-shape.ts";
import { dirname, join } from "#src/meta/path.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { hashJsonValue } from "#src/meta/stable-json.ts";
import { countBy, median } from "#src/meta/tally.ts";
import { plural } from "#src/meta/text.ts";
import { stagedExamOf } from "#tools/campaign/exam.ts";
import { logAcross } from "#tools/runs/snapshots.ts";
import {
  count,
  type Index,
  indexOf,
  items,
  refusals,
  refusalsByCheck,
  type Solve,
  strings,
  tally,
  text,
  unprobedEarned,
} from "./folds.ts";

type Asked = "scored" | "examiner" | "practice";
interface OnDisk {
  readonly where: string;
  readonly version: string | null;
  readonly brief: Brief | null;
}
interface DeliverableBucket {
  verdicts: number;
  withFiles: number;
  totalFiles: number;
  atBound: number;
  passWith: number;
  passWithout: number;
  readonly bytes: number[];
}

const USAGE = "usage: bun tools/wri/rejections.ts <log | campaign folder | name> [--solve <id>]";
const NOT_RECORDED = "not recorded";
const STANDS = ["solver-fail", "check-defect", "unclear", "unread"] as const;

const said = (value: JsonValue | undefined, fallback: string): string => (isString(value) ? value : fallback);
const shown = (value: JsonValue | undefined): string =>
  value === undefined ? NOT_RECORDED : capturedJsonStringify(value);
const shortDigest = (digest: string | null | undefined) =>
  isString(digest) ? digest.slice(0, 8) : NOT_RECORDED;

function askedOf(log: Index): (solve: Solve) => Asked {
  const examiner = examinerSessions(log.events);
  const counted = new Set(log.compared.flatMap(({ scoring }) => scoring.map(({ id }) => id)));
  return (solve) => {
    if (counted.has(solve.id)) return "scored";
    if (solve.comparison === null) return "practice";
    return examiner.has(solve.comparison) ? "examiner" : "scored";
  };
}

function sideOf(log: Index): (solve: Solve) => string {
  const sides = new Map<string, JsonObject>(log.compared.map(({ session, own }) => [session, own]));
  for (const data of log.of("comparison.started")) if (isString(data.session)) sides.set(data.session, data);
  const comparisonOf = new Map(
    log.compared.flatMap(({ session, scoring }) => scoring.map(({ id }) => [id, session] as const)),
  );
  return (solve) => {
    const own = sides.get(comparisonOf.get(solve.id) ?? solve.comparison ?? "");
    if (own === undefined) return "-";
    if (solve.harness === own.fresh) return "new";
    return solve.harness === own.old ? "reference" : "other";
  };
}

function probesOf(finding: JsonObject | undefined): string {
  if (finding === undefined) return "-";
  const cited = new Set(items(finding.probes).filter(isNumber));
  if (!Array.isArray(finding.probeRows)) return `${String(cited.size)}/${NOT_RECORDED}`;
  const moved = items(finding.probeRows).filter((row) => {
    const probe = asRecord(row);
    return isNumber(probe?.id) && cited.has(probe.id) && items(probe.moved).length > 0;
  }).length;
  return `${String(cited.size)}/${String(moved)}`;
}

export function rejectionRows(events: readonly LogEvent[]): string[] {
  const log = indexOf(events);
  const [asked, side, labels] = [askedOf(log), sideOf(log), labelsIn(events)];
  const kernel = new Map(solvesIn(events).map((solve) => [solve.id, solve] as const));
  const rows = log.solves.filter((solve) => rejected(kernel.get(solve.id)?.ending));
  const ending = new Set(rows.map(({ id }) => id));
  const lines = rows.map((solve) => {
    const finding = log.rulings.get(solve.id);
    const ruling = finding === undefined ? "unread" : said(finding.ruling, "no ruling");
    const stands = log.stands.get(solve.id) ?? "unread";
    const scored = asked(solve) === "scored";
    const own = kernel.get(solve.id);
    const asideAnswer = own !== undefined && rejectionAside(events, own) ? "yes" : "no";
    const aside = scored && own !== undefined ? asideAnswer : "-";
    const blocking = blockingOf(log.verdicts.get(solve.id)?.checker);
    return [
      solve.id,
      log.verdicts.get(solve.id)?.task ?? solve.version.slice(0, 8),
      asked(solve),
      solve.comparison ?? "-",
      scored ? side(solve) : "-",
      solve.harness.slice(0, 8),
      blocking.length === 0 ? "no check named" : blocking.join(","),
      ruling,
      probesOf(finding),
      labels.get(solve.id) ?? "-",
      stands,
      aside,
      ...(finding !== undefined && unprobedEarned(finding) ? ["earned, no probe cited"] : []),
    ].join("  ");
  });
  const byAsked = Map.groupBy(rows, asked);
  const totals = (["scored", "examiner", "practice"] as const).map((each) => {
    const of = byAsked.get(each) ?? [];
    const stood =
      each === "scored" ? ` (${tally(countBy(of, (solve) => log.stands.get(solve.id) ?? "unread"))})` : "";
    return `${each} ${String(of.length)}${stood}`;
  });
  const otherwise = refusals(log).filter((solve) => !ending.has(solve.id));
  return [
    `rejections: one row a solve whose ending is a rejection, ${String(rows.length)} of ${String(log.solves.length)} solves`,
    "solve  task  asked  comparison  side  harness  blocking  ruling  probes cited/moved  label  stands  aside",
    ...lines,
    `totals: ${totals.join(", ")}; labelled ${String(rows.filter((solve) => labels.has(solve.id)).length)}`,
    `refused verdicts on solves that ended otherwise, no rejection: ${String(otherwise.length)}${otherwise.length === 0 ? "" : ` (${tally(countBy(otherwise, (solve) => solve.kind ?? solve.outcome ?? "no ending"))})`}`,
  ];
}

function verdictText(value: JsonValue | undefined): string {
  const record = asRecord(value);
  const verdict = record === null ? null : checkerVerdict(record);
  return verdict === null ? NOT_RECORDED : spelled(verdict);
}

function probeLines(events: readonly LogEvent[], wanted: string): string[] {
  const log = indexOf(events);
  const solve = log.solves.find(({ id }) => id === wanted || id.endsWith(`-${wanted}`));
  if (solve === undefined) return [`no solve ${wanted} in the log`];
  const finding = log.rulings.get(solve.id);
  const head = `${solve.id}: blocking ${blockingOf(log.verdicts.get(solve.id)?.checker).join(",") || "none"}; stands ${log.stands.get(solve.id) ?? "unread"}`;
  if (finding === undefined) return [head, "no referee.finding for this solve"];
  const cited = new Set(items(finding.probes).filter(isNumber));
  const rows = Array.isArray(finding.probeRows)
    ? items(finding.probeRows).flatMap((row) => {
        const probe = asRecord(row);
        if (probe === null) return [];
        const changes = items(probe.changes).map((change) => {
          const { path, value, edit } = asRecord(change) ?? {};
          const how = asRecord(edit);
          return how === null
            ? `    ${text(path)} = ${said(value, "null")}`
            : `    ${text(path)} edited: ${String(text(how.find).length)} characters rewritten as ${String(text(how.replace).length)}`;
        });
        const sizes = items(probe.texts).map((size) => {
          const { path, was, now } = asRecord(size) ?? {};
          return `    ${text(path)}: was ${shown(was)}, now ${shown(now)}`;
        });
        return [
          `  probe ${shown(probe.id)}${isNumber(probe.id) && cited.has(probe.id) ? " (cited)" : ""}: original ${verdictText(probe.original)}; changed ${verdictText(probe.changed)}; moved ${strings(probe.moved).join(",") || "none"}`,
          ...changes,
          ...sizes,
        ];
      })
    : [`  probe rows ${NOT_RECORDED}: the finding predates them`];
  return [
    head,
    `ruling ${said(finding.ruling, "none")}; check ${said(finding.check, "-")}; rule ${said(finding.rule, "-")}; field ${said(finding.field, "-")}; replay ${verdictText(finding.replay)}; walled ${shown(finding.walled)}; turns ${shown(finding.turns)}`,
    `reason: ${said(finding.reason, NOT_RECORDED)}`,
    `probes cited: ${[...cited].join(",") || "none"}`,
    ...rows,
  ];
}

export function programOnDisk(log: string): OnDisk {
  let checks: string;
  try {
    checks = stagedExamOf(log)?.checks ?? join(dirname(log), "checks");
  } catch (error) {
    return { where: errorMessage(error), version: null, brief: null };
  }
  if (!existsSync(join(checks, CHECK_BRIEF))) {
    return { where: `${checks} (not on disk)`, version: null, brief: null };
  }
  return { where: checks, version: hashJsonValue(checkProgramVersion(checks)), brief: readBrief(checks) };
}

function programsOf(events: readonly LogEvent[]): (solve: Solve) => string | null {
  const readings = eventsOf(events, "checker.read").flatMap(({ index, event: { data } }) =>
    isString(data.checks) ? [{ index, checks: data.checks }] : [],
  );
  return (solve) => readings.findLast(({ index }) => index < solve.index)?.checks ?? null;
}

export function checkRows(events: readonly LogEvent[], disk: OnDisk): string[] {
  const log = indexOf(events);
  const frozen = frozenChecker(events)?.checks ?? null;
  const readings = log.of("checker.read");
  const reading = readings.findLast((data) => data.checks === frozen) ?? readings.at(-1);
  const program = isString(reading?.checks) ? reading.checks : null;
  const [asked, side, programOf, labels] = [askedOf(log), sideOf(log), programsOf(events), labelsIn(events)];
  const under = (solve: Solve) => program !== null && programOf(solve) === program;
  const rowsRead = new Map<string, JsonObject>();
  for (const row of items(reading?.rows)) {
    const record = asRecord(row);
    if (record !== null && record.id !== OBJECTIVE.id) rowsRead.set(text(record.id), record);
  }
  const declaredBy = new Map((disk.brief?.truthChecks ?? []).map((check) => [check.id, check] as const));
  const totals = refusalsByCheck(log);
  const refusedBy = new Map<string, Solve[]>();
  for (const solve of refusals(log)) {
    for (const id of blockingOf(log.verdicts.get(solve.id)?.checker)) {
      const list = refusedBy.get(id);
      if (list === undefined) refusedBy.set(id, [solve]);
      else list.push(solve);
    }
  }
  const ids = [...new Set([...rowsRead.keys(), ...Object.keys(totals)])];
  const lines = ids.map((id) => {
    const row = rowsRead.get(id);
    const declared = declaredBy.get(id);
    const mine = refusedBy.get(id) ?? [];
    const here = mine.filter(under);
    const byAsk = Map.groupBy(here, asked);
    const scored = byAsk.get("scored") ?? [];
    const bySide = countBy(scored, side);
    const stood = countBy(scored, (solve) => log.stands.get(solve.id) ?? "unread");
    return [
      id,
      row === undefined ? "not in the reading" : text(row.instrument) || NOT_RECORDED,
      declared === undefined ? NOT_RECORDED : declared.citedDecisionIds.join(",") || "none",
      declared?.execution.evidence?.kind ?? NOT_RECORDED,
      row === undefined ? "-" : `${String(count(row.caught))}/${String(count(row.named))}`,
      String(totals[id] ?? 0),
      `${String(bySide.reference ?? 0)}/${String(bySide.new ?? 0)}`,
      String(byAsk.get("examiner")?.length ?? 0),
      String(byAsk.get("practice")?.length ?? 0),
      String(mine.length - here.length),
      STANDS.map((each) => String(stood[each] ?? 0)).join("/"),
      String(scored.filter((solve) => labels.has(solve.id)).length),
      row === undefined || row.passed === undefined
        ? NOT_RECORDED
        : `${String(count(row.passed))}/${String(count(row.refused))}`,
    ].join("  ");
  });
  const judged = log.solves.filter((solve) => log.verdicts.has(solve.id));
  const underJudged = Map.groupBy(judged.filter(under), asked);
  const verdicts = (["scored", "examiner", "practice"] as const).map((each) => {
    const kinds = countBy(underJudged.get(each) ?? [], (solve) => log.verdicts.get(solve.id)?.kind ?? "none");
    return `${each} pass ${String(kinds.pass ?? 0)} fail ${String(kinds.fail ?? 0)}`;
  });
  const elsewhere = countBy(
    judged.filter((solve) => !under(solve)),
    (solve) => shortDigest(programOf(solve)),
  );
  const passSummary = passAgreement(settledPassLabels(events));
  const passLine =
    passSummary.total === 0
      ? "pass soundness: 0 labelled passes (uncalibrated by a human)"
      : `pass soundness: ${String(passSummary.total)} labelled (sound ${String(passSummary.counts.sound)}, wrong ${String(passSummary.counts.wrong)}, unclear ${String(passSummary.counts.unclear)}), wrong rate ${passSummary.wrongRate === null ? "none" : `${(passSummary.wrongRate * 100).toFixed(1)}%`}, bar ${passSummary.clears ? "clears" : "unmet"}`;
  const scoredJudged = underJudged.get("scored") ?? [];
  const scoredPasses = scoredJudged.filter((solve) => log.verdicts.get(solve.id)?.kind === "pass").length;
  const passRate =
    scoredJudged.length === 0
      ? "none"
      : `${String(scoredPasses)}/${String(scoredJudged.length)} (${String(Math.round((100 * scoredPasses) / scoredJudged.length))}%)`;
  const elsewhereText =
    Object.entries(elsewhere)
      .map(([at, n]) => `${at} ${String(n)}`)
      .join(", ") || "none";
  const at = text(reading?.checks);
  const against =
    frozen === null
      ? "none frozen"
      : at === frozen
        ? "the frozen one"
        : `not the frozen ${shortDigest(frozen)}`;
  const onDisk =
    disk.version === null
      ? disk.where
      : `${disk.where} at ${shortDigest(disk.version)}${disk.version === at ? ", the same" : ", another"}`;
  const idle = asRecord(reading?.doNothing);
  const met =
    idle === null
      ? NOT_RECORDED
      : `refused on ${String(count(idle.rejected))} of ${String(count(idle.tasks))} tasks`;
  const controls = reading?.controls === undefined ? NOT_RECORDED : String(count(reading.controls));
  return [
    `checks: rows of the check program read at ${shortDigest(at || null)}, ${against}; on disk ${onDisk}; ${String(eventsOf(events, "exam.drafted").length)} exam.drafted, ${String(readings.length)} checker.read`,
    "id  instrument  rules  evidence  controls caught/named  refused in all  scored ref/new  examiner  practice  under another program  scored stands earned/defect/unclear/unread  labelled  every control passed/refused",
    ...lines,
    `verdicts under ${shortDigest(program)}: ${verdicts.join(", ")}; scored pass rate ${passRate}; under another program or before any reading: ${elsewhereText}`,
    passLine,
    `controls read: ${controls}; the do-nothing answer: ${met}`,
    ...(strings(reading?.faults).length > 0
      ? [`the reading's faults: ${String(strings(reading?.faults).length)}`]
      : []),
  ];
}

const emptyBucket = (): DeliverableBucket => ({
  verdicts: 0,
  withFiles: 0,
  totalFiles: 0,
  atBound: 0,
  passWith: 0,
  passWithout: 0,
  bytes: [],
});

function recordVerdict(bucket: DeliverableBucket, data: JsonObject): void {
  bucket.verdicts += 1;
  const pass = data.kind === "pass";
  const files = data.files === undefined ? [] : manifestOf(data.files);
  if (files.length === 0) {
    if (pass) bucket.passWithout += 1;
    return;
  }
  bucket.withFiles += 1;
  bucket.totalFiles += files.length;
  if (pass) bucket.passWith += 1;
  const totalBytes = files.reduce((sum, entry) => sum + entry.bytes, 0);
  bucket.bytes.push(totalBytes);
  if (files.length >= DELIVERABLES.count || totalBytes >= DELIVERABLES.bytes) bucket.atBound += 1;
}

function formatBucket(bucket: DeliverableBucket): string {
  const med = median(bucket.bytes);
  const max = bucket.bytes.length === 0 ? 0 : Math.max(...bucket.bytes);
  const without = bucket.verdicts - bucket.withFiles;
  const bytesPart =
    bucket.withFiles === 0 ? "" : `, med ${String(Math.round(med ?? 0))}B max ${String(max)}B`;
  const boundPart = bucket.atBound === 0 ? "" : `, ${String(bucket.atBound)} at bound`;
  return `${String(bucket.withFiles)}/${String(bucket.verdicts)} with files (${plural(bucket.totalFiles, "file")}${bytesPart}${boundPart}; pass w/ ${String(bucket.passWith)}/${String(bucket.withFiles)}, w/o ${String(bucket.passWithout)}/${String(without)})`;
}

export function deliverableRows(events: readonly LogEvent[]): string[] {
  const log = indexOf(events);
  const draft = draftDeliverableInfo(events);
  const [asked, side] = [askedOf(log), sideOf(log)];
  const solvesById = new Map(log.solves.map((solve) => [solve.id, solve]));
  const byRole: Record<Asked, DeliverableBucket> = {
    scored: emptyBucket(),
    practice: emptyBucket(),
    examiner: emptyBucket(),
  };
  const byArm = new Map<string, { ref: DeliverableBucket; cand: DeliverableBucket }>();
  const all = emptyBucket();
  for (const data of log.of("verdict")) {
    recordVerdict(all, data);
    const solve = isString(data.solve) ? solvesById.get(data.solve) : undefined;
    if (solve === undefined) continue;
    const role = asked(solve);
    recordVerdict(byRole[role], data);
    if (role !== "scored" || solve.comparison === null) continue;
    const arm = byArm.get(solve.comparison) ?? { ref: emptyBucket(), cand: emptyBucket() };
    byArm.set(solve.comparison, arm);
    recordVerdict(side(solve) === "new" ? arm.cand : arm.ref, data);
  }
  const findings = log.of("referee.finding");
  const fileProbed = findings.filter((finding) =>
    items(finding.probeRows).some((row) =>
      items(asRecord(row)?.changes).some((change) => text(asRecord(change)?.path).startsWith("file:")),
    ),
  ).length;
  const draftUses = draft.evaluatorUsesFiles || draft.acceptWithFiles > 0 || draft.rejectWithFiles > 0;
  if (all.withFiles === 0 && !draftUses && fileProbed === 0) {
    return [
      `deliverables: none (draft does not reference files and 0/${String(all.verdicts)} verdicts carried files)`,
    ];
  }
  return [
    `deliverables: ${formatBucket(all)}; referee file:* probes ${String(fileProbed)}/${String(findings.length)}`,
    `draft deliverables: evaluator ${draft.evaluatorUsesFiles ? "reads files" : "no file read"}, controls with files ${String(draft.acceptWithFiles)} accept / ${String(draft.rejectWithFiles)} reject`,
    ...[...byArm].map(
      ([comparison, { ref, cand }]) =>
        `${comparison} deliverables: ref ${formatBucket(ref)}; new ${formatBucket(cand)}`,
    ),
    ...Object.entries(byRole)
      .filter(([, bucket]) => bucket.verdicts > 0)
      .map(([role, bucket]) => `  role ${role}: ${formatBucket(bucket)}`),
  ];
}

async function main(args: CommandArgs): Promise<number> {
  const named = args.positionals[0] ?? args.required("log");
  const events = read(await logAcross(named, "record"), TRACE_KINDS);
  const solve = args.value("solve");
  console.log((solve === null ? rejectionRows(events) : probeLines(events, solve)).join("\n"));
  return 0;
}

if (import.meta.main) {
  await runCommand(
    { name: "rejections", usage: USAGE, options: { log: "text", solve: "text" }, positionals: [0, 1] },
    main,
  );
}
