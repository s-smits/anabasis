import { type CommandArgs, runCommand } from "#skills/main/cli.ts";
import { passAgreement, settledPassLabels } from "#src/audit/agreement.ts";
import { draftRecord, stagedExamOf } from "#src/campaign/opening.ts";
import { frozenChecker } from "#src/kernel/acceptance.ts";
import { DELIVERABLES, manifestOf } from "#src/kernel/answer-files.ts";
import {
  checkerVerdict,
  examinerSessions,
  isExcludedRejection,
  labelsIn,
  proposalsOf,
  rejected,
  solvesIn,
} from "#src/kernel/solves.ts";
import { eventsOf, type LogEvent, read, TRACE_KINDS } from "#src/kernel/log.ts";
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
import {
  asArray,
  asRecord,
  asString,
  isNumber,
  isString,
  type JsonObject,
  type JsonValue,
  textOf,
} from "#src/meta/json-shape.ts";
import { dirname, join } from "#src/meta/path.ts";
import { errorMessage } from "#src/meta/process.ts";
import { hashJsonValue } from "#src/meta/digest.ts";
import { countBy, median, plural, pushTo } from "#src/meta/text.ts";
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

const USAGE = "usage: bun tools/wri/rejections.ts <log | campaign folder | name> [--solve <id>]";
const NOT_RECORDED = "not recorded";
const STANDS = ["solver-fail", "check-defect", "unclear", "unread"] as const;

const said = textOf;
const shown = (v: JsonValue | undefined) => (v === undefined ? NOT_RECORDED : capturedJsonStringify(v));
const shortDigest = (d: string | null | undefined) => (isString(d) ? d.slice(0, 8) : NOT_RECORDED);
const verdictText = (v: JsonValue | undefined) => {
  const rec = asRecord(v);
  const verdict = rec === null ? null : checkerVerdict(rec);
  return verdict === null ? NOT_RECORDED : spelled(verdict);
};

function probeDelta(p: JsonObject): { readonly cleared: string[]; readonly introduced: string[] } | null {
  const [orig, next] = [asRecord(p.original), asRecord(p.changed)];
  const [before, after] = [
    orig === null ? null : checkerVerdict(orig),
    next === null ? null : checkerVerdict(next),
  ];
  if (
    before === null ||
    after === null ||
    [before.kind, after.kind].some((k) => k === "faulty" || k === "non-result")
  )
    return null;
  const origSet = new Set(before.kind === "fail" ? before.blocking : []);
  const nextSet = new Set(after.kind === "fail" ? after.blocking : []);
  return {
    cleared: [...origSet].filter((c) => !nextSet.has(c)).toSorted(),
    introduced: [...nextSet].filter((c) => !origSet.has(c)).toSorted(),
  };
}

function askedOf(log: Index): (s: Solve) => Asked {
  const [examiner, counted] = [
    examinerSessions(log.events),
    new Set(log.compared.flatMap(({ scoring }) => scoring.map(({ id }) => id))),
  ];
  return (s) =>
    counted.has(s.id)
      ? "scored"
      : s.comparison === null
        ? "practice"
        : examiner.has(s.comparison)
          ? "examiner"
          : "scored";
}

function sideOf(log: Index): (s: Solve) => string {
  const reports = new Map(log.compared.map(({ session, own }) => [session, own]));
  const compOf = new Map(
    log.compared.flatMap(({ session, scoring }) => scoring.map(({ id }) => [id, session] as const)),
  );
  return (s) => {
    const session = compOf.get(s.id) ?? s.comparison ?? "";
    const own = log.starts.get(session) ?? reports.get(session);
    return own === undefined
      ? "-"
      : s.harness === own.fresh
        ? "new"
        : s.harness === own.old
          ? "reference"
          : "other";
  };
}

export function rejectionRows(events: readonly LogEvent[]): string[] {
  const log = indexOf(events);
  const [asked, side, labels] = [askedOf(log), sideOf(log), labelsIn(events)];
  const kernel = new Map(solvesIn(events).map((s) => [s.id, s] as const));
  const rows = log.solves.filter((s) => rejected(kernel.get(s.id)?.ending));
  const ending = new Set(rows.map(({ id }) => id));
  const probesOf = (f: JsonObject | undefined) => {
    if (f === undefined) return "-";
    const cited = new Set(items(f.probes).filter(isNumber));
    if (!Array.isArray(f.probeRows)) return `${String(cited.size)}/${NOT_RECORDED}`;
    const cleared = items(f.probeRows).filter((r) => {
      const p = asRecord(r);
      return isNumber(p?.id) && cited.has(p.id) && (probeDelta(p)?.cleared.length ?? 0) > 0;
    }).length;
    return `${String(cited.size)}/${String(cleared)}`;
  };
  const lines = rows.map((s) => {
    const [f, scored, own, blocking] = [
      log.rulings.get(s.id),
      asked(s) === "scored",
      kernel.get(s.id),
      blockingOf(log.verdicts.get(s.id)?.checker),
    ];
    return [
      s.id,
      log.verdicts.get(s.id)?.task ?? s.version.slice(0, 8),
      asked(s),
      s.comparison ?? "-",
      scored ? side(s) : "-",
      s.harness.slice(0, 8),
      blocking.join(",") || "no check named",
      f === undefined ? "unread" : said(f.ruling, "no ruling"),
      probesOf(f),
      labels.get(s.id) ?? "-",
      log.stands.get(s.id) ?? "unread",
      scored && own !== undefined ? (isExcludedRejection(events, own) ? "yes" : "no") : "-",
      ...(f !== undefined && unprobedEarned(f) ? ["earned, no probe cited"] : []),
    ].join("  ");
  });
  const byAsked = Map.groupBy(rows, asked);
  const totals = (["scored", "examiner", "practice"] as const).map((k) => {
    const of = byAsked.get(k) ?? [];
    return `${k} ${String(of.length)}${k === "scored" ? ` (${tally(countBy(of, (s) => log.stands.get(s.id) ?? "unread"))})` : ""}`;
  });
  const otherwise = refusals(log).filter((s) => !ending.has(s.id));
  return [
    `rejections: one row a solve whose ending is a rejection, ${String(rows.length)} of ${String(log.solves.length)} solves`,
    "solve  task  asked  comparison  side  harness  blocking  ruling  probes cited/cleared  label  stands  aside",
    ...lines,
    `totals: ${totals.join(", ")}; labelled ${String(rows.filter((s) => labels.has(s.id)).length)}`,
    `refused verdicts on solves that ended otherwise, no rejection: ${String(otherwise.length)}${otherwise.length === 0 ? "" : ` (${tally(countBy(otherwise, (s) => s.kind ?? s.outcome ?? "no ending"))})`}`,
  ];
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
        const p = asRecord(row);
        if (p === null) return [];
        const delta = probeDelta(p);
        const dir =
          delta === null
            ? ""
            : `; cleared ${delta.cleared.join(",") || "none"}; introduced ${delta.introduced.join(",") || "none"}`;
        return [
          `  probe ${shown(p.id)}${isNumber(p.id) && cited.has(p.id) ? " (cited)" : ""}: original ${verdictText(p.original)}; changed ${verdictText(p.changed)}; moved ${strings(p.moved).join(",") || "none"}${dir}`,
          ...items(p.changes).map((c) => {
            const { path, value, edit } = asRecord(c) ?? {};
            const how = asRecord(edit);
            return how === null
              ? `    ${text(path)} = ${said(value, "null")}`
              : `    ${text(path)} edited: ${String(text(how.find).length)} characters rewritten as ${String(text(how.replace).length)}`;
          }),
          ...items(p.texts).map((sz) => {
            const { path, was, now } = asRecord(sz) ?? {};
            return `    ${text(path)}: was ${shown(was)}, now ${shown(now)}`;
          }),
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
  try {
    const checks = stagedExamOf(log)?.checks ?? join(dirname(log), "checks");
    return existsSync(join(checks, CHECK_BRIEF))
      ? { where: checks, version: hashJsonValue(checkProgramVersion(checks)), brief: readBrief(checks) }
      : { where: `${checks} (not on disk)`, version: null, brief: null };
  } catch (error) {
    return { where: errorMessage(error), version: null, brief: null };
  }
}

export function checkRows(events: readonly LogEvent[], disk: OnDisk): string[] {
  const log = indexOf(events);
  const frozen = frozenChecker(events)?.checks ?? null;
  const readings = log.of("checker.read");
  const reading = readings.findLast((d) => d.checks === frozen) ?? readings.at(-1);
  const program = asString(reading?.checks);
  const indexedReadings = eventsOf(events, "checker.read").flatMap(({ index, event: { data } }) =>
    isString(data.checks) ? [{ index, checks: data.checks }] : [],
  );
  const bound = new Map(proposalsOf(events).map(({ version, task }) => [version, task?.checker]));
  const programOf = (s: Solve) =>
    bound.get(s.version) ?? indexedReadings.findLast(({ index }) => index < s.index)?.checks ?? null;
  const [asked, side, labels] = [askedOf(log), sideOf(log), labelsIn(events)];
  const under = (s: Solve) => program !== null && programOf(s) === program;
  const rowsRead = new Map(
    items(reading?.rows).flatMap((row) => {
      const r = asRecord(row);
      return r !== null && r.id !== OBJECTIVE.id ? [[text(r.id), r] as const] : [];
    }),
  );
  const declaredBy = new Map((disk.brief?.truthChecks ?? []).map((c) => [c.id, c] as const));
  const totals = refusalsByCheck(log);
  const refusedBy = new Map<string, Solve[]>();
  for (const s of refusals(log)) {
    for (const id of blockingOf(log.verdicts.get(s.id)?.checker)) {
      pushTo(refusedBy, id, s);
    }
  }
  const lines = [...new Set([...rowsRead.keys(), ...Object.keys(totals)])].map((id) => {
    const [row, declared, mine] = [rowsRead.get(id), declaredBy.get(id), refusedBy.get(id) ?? []];
    const here = mine.filter(under);
    const byAsk = Map.groupBy(here, asked);
    const scored = byAsk.get("scored") ?? [];
    const [bySide, stood] = [countBy(scored, side), countBy(scored, (s) => log.stands.get(s.id) ?? "unread")];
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
      STANDS.map((e) => String(stood[e] ?? 0)).join("/"),
      String(scored.filter((s) => labels.has(s.id)).length),
      row?.passed === undefined ? NOT_RECORDED : `${String(count(row.passed))}/${String(count(row.refused))}`,
    ].join("  ");
  });
  const judged = log.solves.filter((s) => log.verdicts.has(s.id));
  const underJudged = Map.groupBy(judged.filter(under), asked);
  const verdicts = (["scored", "examiner", "practice"] as const).map((k) => {
    const ks = countBy(underJudged.get(k) ?? [], (s) => log.verdicts.get(s.id)?.kind ?? "none");
    return `${k} pass ${String(ks.pass ?? 0)} fail ${String(ks.fail ?? 0)}`;
  });
  const scoredJudged = underJudged.get("scored") ?? [];
  const scoredPasses = scoredJudged.filter((s) => log.verdicts.get(s.id)?.kind === "pass").length;
  const pass = passAgreement(settledPassLabels(events));
  const elsewhere =
    Object.entries(
      countBy(
        judged.filter((s) => !under(s)),
        (s) => shortDigest(programOf(s)),
      ),
    )
      .map(([a, n]) => `${a} ${String(n)}`)
      .join(", ") || "none";
  const [at, idle] = [text(reading?.checks), asRecord(reading?.doNothing)];
  return [
    `checks: rows of the check program read at ${shortDigest(at || null)}, ${frozen === null ? "none frozen" : at === frozen ? "the frozen one" : `not the frozen ${shortDigest(frozen)}`}; on disk ${disk.version === null ? disk.where : `${disk.where} at ${shortDigest(disk.version)}${disk.version === at ? ", the same" : ", another"}`}; ${String(eventsOf(events, "exam.drafted").length)} exam.drafted, ${String(readings.length)} checker.read`,
    "id  instrument  rules  evidence  controls caught/named  refused in all  scored ref/new  examiner  practice  under another program  scored stands earned/defect/unclear/unread  labelled  every control passed/refused",
    ...lines,
    `verdicts under ${shortDigest(program)}: ${verdicts.join(", ")}; scored pass rate ${scoredJudged.length === 0 ? "none" : `${String(scoredPasses)}/${String(scoredJudged.length)} (${String(Math.round((100 * scoredPasses) / scoredJudged.length))}%)`}; under another program or before any reading: ${elsewhere}`,
    pass.total === 0
      ? "pass soundness: 0 labelled passes (uncalibrated by a human)"
      : `pass soundness: ${String(pass.total)} labelled (sound ${String(pass.counts.sound)}, wrong ${String(pass.counts.wrong)}, unclear ${String(pass.counts.unclear)}), wrong rate ${pass.wrongRate === null ? "none" : `${(pass.wrongRate * 100).toFixed(1)}%`}, bar ${pass.clears ? "clears" : "unmet"}`,
    `controls read: ${reading?.controls === undefined ? NOT_RECORDED : String(count(reading.controls))}; the do-nothing answer: ${idle === null ? NOT_RECORDED : `refused on ${String(count(idle.rejected))} of ${String(count(idle.tasks))} tasks`}`,
    ...(strings(reading?.faults).length > 0
      ? [`the reading's faults: ${String(strings(reading?.faults).length)}`]
      : []),
  ];
}

const DELIVERABLE_CODE_RE = /\bfiles\s*[.[]|deliverables\b|workspace\b/u;
const SUBMITTED_CODE_RE =
  /(?:["'}`]\s*\/\s*["']?submitted\b|(?:\bdir["']?\]|\.dir\b)\)?\s*(?:,|\/)\s*["']submitted["'/])/u;

function draftDeliverableInfo(events: readonly LogEvent[]) {
  const draft = draftRecord(events);
  const countFiles = (list: JsonValue | undefined) =>
    asArray(list).filter((e) => asArray(asRecord(e)?.files).length > 0).length;
  return {
    evaluatorUsesFiles:
      draft !== null &&
      ((isString(draft.domain) && draft.answerFormat === undefined) ||
        (isString(draft.evaluator) &&
          (DELIVERABLE_CODE_RE.test(draft.evaluator) ||
            (draft.submittedDir === "submitted" && SUBMITTED_CODE_RE.test(draft.evaluator))))),
    acceptWithFiles: countFiles(draft?.accept),
    rejectWithFiles: countFiles(draft?.reject),
  };
}

export function draftExpectsDeliverables(events: readonly LogEvent[]): boolean {
  const info = draftDeliverableInfo(events);
  return info.evaluatorUsesFiles || info.acceptWithFiles > 0 || info.rejectWithFiles > 0;
}

function capturedText(verdicts: readonly JsonObject[]): string {
  const captures = verdicts.map(({ kind, files }) => ({ pass: kind === "pass", files: manifestOf(files) }));
  const held = captures.filter(({ files }) => files.length > 0);
  const bare = captures.filter(({ files }) => files.length === 0);
  const bytes = held.map(({ files }) => files.reduce((sum, file) => sum + file.bytes, 0));
  const total = held.reduce((sum, { files }) => sum + files.length, 0);
  const atBound = held.filter(
    ({ files }, at) => files.length >= DELIVERABLES.count || (bytes[at] ?? 0) >= DELIVERABLES.bytes,
  ).length;
  const passed = (of: typeof captures) =>
    `${String(of.filter(({ pass }) => pass).length)}/${String(of.length)}`;
  return `${String(held.length)}/${String(captures.length)} with files (${plural(total, "file")}${held.length === 0 ? "" : `, med ${String(Math.round(median(bytes) ?? 0))}B max ${String(Math.max(...bytes))}B`}${atBound === 0 ? "" : `, ${String(atBound)} at bound`}; pass w/ ${passed(held)}, w/o ${passed(bare)})`;
}

export function deliverableRows(events: readonly LogEvent[]): string[] {
  const [log, draft] = [indexOf(events), draftDeliverableInfo(events)];
  const [asked, side] = [askedOf(log), sideOf(log)];
  const verdicts = log.of("verdict");
  const known = verdicts.flatMap((verdict) => {
    const solve = log.solveById.get(text(verdict.solve));
    return solve === undefined ? [] : [{ verdict, solve }];
  });
  const byRole = Map.groupBy(known, ({ solve }) => asked(solve));
  const byArm = Map.groupBy(byRole.get("scored") ?? [], ({ solve }) => solve.comparison);
  const captured = (rows: typeof known) => capturedText(rows.map(({ verdict }) => verdict));
  const findings = log.of("referee.finding");
  const fileProbed = findings.filter((f) =>
    items(f.probeRows).some((r) =>
      items(asRecord(r)?.changes).some((c) => text(asRecord(c)?.path).startsWith("file:")),
    ),
  ).length;
  if (
    draft.acceptWithFiles + draft.rejectWithFiles + fileProbed === 0 &&
    !draft.evaluatorUsesFiles &&
    verdicts.every(({ files }) => manifestOf(files).length === 0)
  )
    return [
      `deliverables: none (draft does not reference files and 0/${String(verdicts.length)} verdicts carried files)`,
    ];
  return [
    `deliverables: ${capturedText(verdicts)}; referee file:* probes ${String(fileProbed)}/${String(findings.length)}`,
    `draft deliverables: evaluator ${draft.evaluatorUsesFiles ? "reads files" : "no file read"}, controls with files ${String(draft.acceptWithFiles)} accept / ${String(draft.rejectWithFiles)} reject`,
    ...[...byArm].flatMap(([comparison, rows]) => {
      const arm = (fresh: boolean) => captured(rows.filter(({ solve }) => (side(solve) === "new") === fresh));
      return comparison === null ? [] : [`${comparison} deliverables: ref ${arm(false)}; new ${arm(true)}`];
    }),
    ...(["scored", "practice", "examiner"] as const).flatMap((role) => {
      const rows = byRole.get(role);
      return rows === undefined ? [] : [`  role ${role}: ${captured(rows)}`];
    }),
  ];
}

async function main(args: CommandArgs): Promise<number> {
  const events = read(await logAcross(args.positionals[0] ?? args.required("log"), "record"), TRACE_KINDS);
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
