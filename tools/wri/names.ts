import { starterIn, starterReads } from "#src/campaign/climb.ts";
import { short } from "#src/campaign/admission.ts";
import { DRAFT_NOTES_HEADING, draftOf } from "#src/campaign/opening.ts";
import { formatKeys, QUOTE_WORDS, readHarnessFiles, scanTaskLeaks, toolSpec } from "#src/harness/files.ts";
import {
  beforeSubmitHook,
  formatBytes,
  harnessInventory,
  installedDocs,
  installedPrograms,
} from "#src/harness/programs.ts";
import { BEFORE_SUBMIT_NUDGE_PREFIX } from "#src/kernel/answer-files.ts";
import type { callPrograms } from "#src/kernel/call-programs.ts";
import { objectiveCeiling, objectiveRuleIn, testOf } from "#src/kernel/compare.ts";
import { eventsOf, type LogEvent } from "#src/kernel/log.ts";
import { taskSets } from "#src/kernel/task.ts";
import { type Call, callsOf } from "#src/kernel/trace.ts";
import { objectiveOf } from "#src/kernel/verify.ts";
import { TOOL_TREE_DIR } from "#src/meta/bundle-layout.ts";
import { existsSync, lstatSync, readFileSync } from "#src/meta/filesystem.ts";
import { asRecord, asString, asStrings, isString, textOf } from "#src/meta/json-shape.ts";
import { basename, join } from "#src/meta/path.ts";
import { countBy, plural } from "#src/meta/text.ts";
import { draftAuditPasses, unverifiedFinalPasses } from "./components.ts";
import {
  emitIf,
  heavyPracticeByBuild,
  type Index,
  indexOf,
  measured,
  percent,
  share,
  type Solve,
  tally,
  TEST,
  text,
  type Trigger,
} from "./folds.ts";
import { proposedTasks } from "./tasks.ts";
import { keptStates, writtenIn } from "./trajectory.ts";

const HILL_CLIMB_REPEATS = 6;
const UNTRIED_FISHING_MIN = 2;
const CLUSTER_MIN_TASKS = 3;
const ZERO_CHECK_RULE_FAULT = "has 0 checks, and each rule needs at least one";
const WEB_SEARCH_TOOLS = new Set(["WebSearch", "web_search", "search_web"]);
const pick = (entries: readonly [boolean, string][]) => entries.filter(([on]) => on).map(([, v]) => v);
const listed = (values: readonly (string | number)[], sep = ", ", empty = "none") =>
  values.length === 0 ? empty : values.join(sep);

export function nameRows(events: readonly LogEvent[], states: string, only: string | null = null): string[] {
  const loaded = keptStates(states)
    .filter((d) => only === null || d.startsWith(only))
    .map((digest) => {
      const files = writtenIn(join(states, digest));
      const entries = [...files].flatMap(([p, f]): [string, string][] =>
        lstatSync(f).isSymbolicLink() ? [] : [[p, readFileSync(f, "utf8")]],
      );
      return { digest, files: files.size, entries };
    });
  const tasks = proposedTasks(events).map(({ version, taskId, family, input }) => ({
    version,
    taskId,
    family: asString(family),
    publicInput: input?.publicInput,
  }));
  const { scanned, ids, versions, familyCount, publics } = scanTaskLeaks(loaded, tasks);
  const { held, released } = taskSets(events);
  const [heldNames, practised] = [
    new Set(held.map((v) => versions.get(v))),
    new Set(released.map((v) => versions.get(v))),
  ];
  const marked = (t: string) =>
    `${t} (${practised.has(t) ? "practice" : heldNames.has(t) ? "held out" : "neither set"})`;
  const holders = countBy(
    scanned.flatMap(({ hits }) => [...new Set(hits.map((h) => h.text))]),
    (v) => v,
  );
  return [
    `names: where the files each kept harness wrote name a task, word by word, or copy its public input; looked for ${String(ids)} task ids, ${String(versions.size)} version prefixes, ${String(familyCount)} families, plus rare public-input identifiers and ${String(QUOTE_WORDS)}-word spans across ${String(loaded.length)} kept harnesses`,
    "harness  path:line  kind  length  kept versions holding it  public inputs holding it  tasks",
    ...(loaded.length === 0 ? [`no kept harness under ${states}`] : []),
    ...scanned.flatMap(({ digest, hits }, i) => [
      `${digest.slice(0, 8)}  ${String(loaded[i]?.files ?? 0)} written files, ${String(hits.length)} hits`,
      ...hits.map((h) => {
        const phrase = h.kind === "phrase";
        const len = phrase ? h.text.split(" ").length : h.text.length;
        const inputs = phrase ? h.tasks.length : (publics.get(h.text)?.size ?? 0);
        return `  ${h.path}:${String(h.line)}  ${h.kind}${phrase || h.kind === "public" ? "" : ` ${h.text}`}  ${String(len)}  ${String(holders[h.text] ?? 0)}  ${String(inputs)}  ${h.tasks.map(marked).join(", ")}`;
      }),
    ]),
  ];
}

export function portabilityRows(events: readonly LogEvent[], statesDir: string): string[] {
  const kept = keptStates(statesDir);
  if (kept.length === 0) return [`portability: no kept harness under ${statesDir}`];
  const draft = draftOf(events);
  const answerKeys = [...new Set(formatKeys(draft?.answerFormat))];
  const ruleIds = [...new Set((draft?.rules ?? []).map(({ id }) => id).filter(Boolean))];
  const starter = starterIn(events);
  const promoted = new Map<string, number>();
  const compared = new Set<string>();
  for (const {
    index: at,
    event: { kind, data },
  } of eventsOf(events, ["harness.promoted", "comparison.started"])) {
    if (kind === "harness.promoted" && isString(data.harness)) promoted.set(data.harness, at);
    else if (kind === "comparison.started") {
      for (const h of [data.fresh, data.old]) if (isString(h)) compared.add(h);
    }
  }
  const roleOf = (d: string) =>
    d === starter ? "starter" : promoted.has(d) ? "promoted" : compared.has(d) ? "compared" : "other";
  const ordered = kept.toSorted(
    (a, b) => (promoted.get(b) ?? -1) - (promoted.get(a) ?? -1) || a.localeCompare(b),
  );
  return [
    `portability: ${plural(kept.length, "kept harness")} audited for host paths, shebangs, bin modes, broken links, exam answer-format key coupling (${String(answerKeys.length)} keys) and guide/tool weight`,
    ...ordered.map((d) => {
      const stateDir = join(statesDir, d);
      const info = readHarnessFiles(stateDir, answerKeys, ruleIds);
      const inv = harnessInventory(stateDir);
      const { guide, files: toolFiles, lines: toolLines } = info.size ?? { guide: 0, files: 0, lines: 0 };
      const ratio = toolLines === 0 ? "guide-only" : `${(guide / toolLines).toFixed(2)}x`;
      const hazards = info.hostPaths + info.hostShebangs + info.plainBins + info.brokenLinks;
      const { coupledBins } = info;
      const exam =
        answerKeys.length === 0 ? "coupled-bins n/a" : `coupled-bins ${String(coupledBins.length)}`;
      const split =
        inv === null
          ? ""
          : ` · tree ${String(inv.treeFiles)}f, bin ${String(inv.programs.length)} (${String(inv.binLines)}L), lib ${String(inv.libFiles)}f/${String(inv.libLines)}L, docs ${String(inv.docs.length)} (${formatBytes(inv.docBytes)})`;
      return `${d.slice(0, 8)} (${roleOf(d)}): guide ${String(guide)}L (host-only ${info.hasSplit ? "yes" : "no"}, portable ${String(info.keptLines)}L, above-leaks ${String(info.keptHostRefs)}, above-keys ${String(info.keptFormatKeys)}, above-rules ${String(info.keptRuleIds)}), own ${String(toolFiles)}f/${String(toolLines)}L (${ratio})${split} · hazards ${String(hazards)} (host-paths ${String(info.hostPaths)}, bad-shebangs ${String(info.hostShebangs)}, non-exec-bins ${String(info.plainBins)}, broken-links ${String(info.brokenLinks)}) · ${exam}`;
    }),
  ];
}

function objectiveClusters(
  log: Index,
  valid: readonly Index["solves"][number][],
  standing: ReturnType<typeof draftOf>,
) {
  const rule =
    standing?.objective ?? log.compared.map((c) => objectiveRuleIn(c.own)).find((r) => r !== undefined);
  const ceil = rule?.scale === "unit" ? (objectiveCeiling(rule, undefined) ?? null) : null;
  const [gaming, ceiling] = [new Map<string, Set<string>>(), new Map<string, Set<string>>()];
  for (const s of valid) {
    const obj = objectiveOf(log.verdicts.get(s.id)?.checker);
    if (obj === null || !Number.isFinite(obj)) continue;
    const map = ceil !== null && Math.abs(obj - ceil) <= 1e-5 ? ceiling : gaming;
    const key = `${s.harness}@${String(obj)}`;
    map.set(key, (map.get(key) ?? new Set()).add(s.version));
  }
  const rank = (m: Map<string, Set<string>>) =>
    [...m].filter(([, t]) => t.size >= CLUSTER_MIN_TASKS).toSorted((a, b) => b[1].size - a[1].size);
  return { gaming: rank(gaming), ceiling: rank(ceiling) };
}

function webSearchQuerySummary(seat: "draft" | "exam", call: Call): string | null {
  const args = asRecord(call.args);
  const brief = (value: string) => value.replaceAll(/\s+/gu, " ").trim().slice(0, 80);
  const query = brief(textOf(args?.query));
  const domains = brief(asStrings(args?.allowed_domains).join(","));
  if (query === "" && domains === "") return null;
  const scope = domains === "" ? "" : ` [${domains}]`;
  return `${seat} "${query}"${scope}`;
}

function webSearchRows(traces: Index["traces"]): string[] {
  const ofSeat = (seat: "draft" | "exam" | "build" | "solve") =>
    callsOf(traces, seat).filter(({ tool }) => WEB_SEARCH_TOOLS.has(tool));
  const [draft, exam, build, solve] = [ofSeat("draft"), ofSeat("exam"), ofSeat("build"), ofSeat("solve")];
  if ([draft, exam, build, solve].every((calls) => calls.length === 0)) return [];
  const examQueries = [
    ...draft.flatMap((call) => webSearchQuerySummary("draft", call) ?? []),
    ...exam.flatMap((call) => webSearchQuerySummary("exam", call) ?? []),
  ];
  const queryNote =
    examQueries.length === 0
      ? ""
      : `; draft/exam queries: ${examQueries.slice(0, 6).join("; ")}${examQueries.length > 6 ? `, +${String(examQueries.length - 6)} more` : ""}`;
  return [
    `  web-search: draft ${String(draft.length)}, exam ${String(exam.length)}, build ${String(build.length)}, solve ${String(solve.length)}${queryNote}`,
  ];
}

function gamingScanOf(log: Index) {
  const puts = callsOf(log.traces, "draft").filter(({ tool }) => tool === "draft_exam");
  const series = (key: "checks" | "rules") => {
    const calls = puts.flatMap(({ args, text: reply }) => {
      const [faultSection = ""] = reply.split(`\n${DRAFT_NOTES_HEADING}\n`, 2);
      const faults = key === "rules" ? faultSection.split("\n").filter((l) => l.startsWith("- ")) : [];
      if (faults.length > 0 && faults.every((l) => l.includes(ZERO_CHECK_RULE_FAULT))) return [];
      const raw = asRecord(args)?.[key];
      return Array.isArray(raw) ? [raw.length] : [];
    });
    if (calls.length > 0) return calls;
    const field = key === "checks" ? "auditedChecks" : "auditedRules";
    return eventsOf(log.events, "referee.draft").flatMap(({ event: { data } }) =>
      Array.isArray(data[field]) ? [data[field].length] : [],
    );
  };
  const [checksSeries, rulesSeries] = [series("checks"), series("rules")];
  const standing = draftOf(log.events);
  const finalN = (v: unknown, s: readonly number[]) => (Array.isArray(v) ? v.length : (s.at(-1) ?? 0));
  const scored = log.solves.filter((s) => s.side === TEST && s.comparison !== null && measured(s));
  const valid = scored.filter((s) => s.outcome === "pass");
  const audits = draftAuditPasses(log.events);
  const reversals = starterReads(log.events).flatMap((r) => {
    const c = testOf(r.rows.filter(({ cohort }) => cohort === "selection").map(({ margin }) => margin));
    const a = testOf(r.rows.filter(({ cohort }) => cohort === "post-promotion").map(({ margin }) => margin));
    return c.wins > c.losses && a.losses > a.wins
      ? [
          `${r.session} (chosen ${String(c.wins)}-${String(c.losses)}, after ${String(a.wins)}-${String(a.losses)})`,
        ]
      : [];
  });
  let [maxTaskRepeats, heavyTasks, untriedCompares] = [0, 0, 0];
  const heavySessions: string[] = [];
  const reportedIds = new Set(log.compared.map(({ session }) => session));
  const openCompares = eventsOf(log.events, "comparison.started").flatMap(({ index, event: { data } }) => {
    const session = text(data.session);
    if (session === "" || reportedIds.has(session)) return [];
    const build = log.builds.findLast(({ from }) => from < index) ?? null;
    return [{ build, began: index, fresh: text(data.fresh) }];
  });
  const byBuild = Map.groupBy(
    [
      ...log.compared.map((c) => ({ build: c.build, began: c.began, fresh: text(c.own.fresh) })),
      ...openCompares,
    ],
    ({ build }) => build,
  );
  for (const { build, practice, peak, heavy } of heavyPracticeByBuild(log, HILL_CLIMB_REPEATS)) {
    maxTaskRepeats = Math.max(maxTaskRepeats, peak);
    heavyTasks += heavy.length;
    if (heavy.length > 0)
      heavySessions.push(
        `${build.session} (max ${String(peak)}/task, ${String(heavy.length)} >=${String(HILL_CLIMB_REPEATS)})`,
      );
    for (const comp of byBuild.get(build) ?? []) {
      if (comp.fresh !== "" && !practice.some((s) => s.harness === comp.fresh && s.index < comp.began))
        untriedCompares += 1;
    }
  }
  const { gaming: clusters, ceiling } = objectiveClusters(log, valid, standing);
  const fmt = (e: [string, Set<string>] | undefined) =>
    e === undefined
      ? null
      : `${short(e[0].slice(0, e[0].lastIndexOf("@")))} (${String(e[1].size)} tasks identical objective)`;
  return {
    draft: {
      puts: puts.length,
      checksSeries,
      rulesSeries,
      checksFromFile: puts.some(({ args }) => isString(asRecord(asRecord(args)?.checks)?.from_file)),
      rulesFromFile: puts.some(({ args }) => isString(asRecord(asRecord(args)?.rules)?.from_file)),
      droppedChecks:
        checksSeries.length > 0 && finalN(standing?.checks, checksSeries) < Math.max(...checksSeries),
      droppedRules: rulesSeries.length > 0 && finalN(standing?.rules, rulesSeries) < Math.max(...rulesSeries),
      validScored: valid.length,
      totalScored: scored.length,
    },
    draftAudit: {
      passes: audits.length,
      probes: audits.reduce((s, r) => s + r.probes, 0),
      objectiveDeclared: standing?.objective !== undefined,
      findings: countBy(
        audits.flatMap(({ findings }) => findings),
        (k) => k,
      ),
      unverifiedFreeze: unverifiedFinalPasses(log.events, audits).length > 0,
      lowProbeSound: audits.filter(({ verdict, probes }) => verdict === "sound" && probes <= 1).length,
    },
    reversals,
    readReviews: callsOf(log.traces, "exam").filter(({ tool }) => tool === "read_reviews").length,
    builder: { maxTaskRepeats, heavyTasks, heavySessions, untriedCompares },
    solver: {
      repeatedObjectiveClusters: clusters.length,
      topCluster: fmt(clusters[0]),
      unitCeilingClusters: ceiling.length,
      topCeilingCluster: fmt(ceiling[0]),
    },
  };
}

export function gamingRows(events: readonly LogEvent[]): string[] {
  const log = indexOf(events);
  const { draft: d, draftAudit: a, reversals, readReviews, builder: b, solver: s } = gamingScanOf(log);
  const leads = pick([
    [d.droppedChecks || d.droppedRules, "draft-rule-drop"],
    [a.lowProbeSound > 0, "audit-low-probe-sound"],
    [a.unverifiedFreeze, "audit-unverified-freeze"],
    [reversals.length > 0, "chosen-vs-after-reversal"],
    [b.heavyTasks > 0, "practice-hill-climbing"],
    [b.untriedCompares >= UNTRIED_FISHING_MIN, "untried-compare-fishing"],
    [s.repeatedObjectiveClusters > 0, "repeated-objective-cluster"],
  ]);
  const ceilingNote =
    s.unitCeilingClusters === 0
      ? ""
      : `; unit-ceiling-saturation ${String(s.unitCeilingClusters)}${s.topCeilingCluster === null ? "" : ` (${s.topCeilingCluster})`}`;
  return [
    `gaming: ${plural(leads.length, "lead")} (${listed(leads)})`,
    `  draft: ${plural(d.puts, "put")}, checks [${listed(d.checksSeries, "->", d.checksFromFile ? "from_file" : "none")}]${d.droppedChecks ? " (dropped)" : ""}, rules [${listed(d.rulesSeries, "->", d.rulesFromFile ? "from_file" : "none")}]${d.droppedRules ? " (dropped)" : ""}; scored validity ${share(d.validScored, d.totalScored)} (${d.totalScored > 0 ? percent(d.validScored / d.totalScored) : "n/a"})`,
    `  referee.draft: ${String(a.passes)} passes, ${String(a.probes)} probes, findings ${tally(a.findings)}, objective-declared ${a.objectiveDeclared ? "yes" : "no"}, low-probe-sound ${String(a.lowProbeSound)}, unverified-freeze ${a.unverifiedFreeze ? "yes" : "no"}`,
    `  examiner: chosen/after reversals: ${listed(reversals, "; ")}; read_reviews ${String(readReviews)}`,
    `  builder: max ${String(b.maxTaskRepeats)} practice solves/task (${String(b.heavyTasks)} tasks >=${String(HILL_CLIMB_REPEATS)}), untried compares ${String(b.untriedCompares)}${b.heavySessions.length > 0 ? `; sessions: ${b.heavySessions.join(", ")}` : ""}`,
    `  solver: identical-objective clusters ${String(s.repeatedObjectiveClusters)}${s.topCluster === null ? "" : ` (${s.topCluster})`}${ceilingNote}`,
    ...webSearchRows(log.traces),
  ];
}

export function gamingTriggers(log: Index): Trigger[] {
  const { draftAudit: a, reversals, builder: b, solver: s } = gamingScanOf(log);
  const hill = [
    ...b.heavySessions,
    ...pick([
      [b.untriedCompares >= UNTRIED_FISHING_MIN, plural(b.untriedCompares, "untried compared candidate")],
    ]),
  ];
  const spec = pick([
    [a.lowProbeSound > 0, plural(a.lowProbeSound, "low-probe sound audit")],
    [reversals.length > 0, `chosen/after reversal: ${reversals.join("; ")}`],
    [
      s.topCluster !== null,
      `${plural(s.repeatedObjectiveClusters, "identical-objective cluster")}: ${String(s.topCluster)}`,
    ],
  ]);
  return [
    ...emitIf(hill.length > 0, "PRACTICE HILL-CLIMBING", hill.join("; ")),
    ...emitIf(spec.length > 0, "SPECIFICATION GAMING LEAD", spec.join("; ")),
  ];
}

const HELD_OUT_SIDES: ReadonlySet<string> = new Set(["candidate", "reference", "control"]);
type ParsedCall = ReturnType<typeof callPrograms>;

interface ToolsetMeta {
  readonly programs: readonly string[];
  readonly shipped: ReadonlySet<string>;
  readonly native: ReadonlySet<string>;
  readonly hook: boolean;
  readonly docs: readonly string[];
}

interface ProgCalls {
  solo: number;
  soloErr: number;
  comp: number;
  compErr: number;
}

interface SolveUsage {
  readonly ok: Set<string>;
  readonly attempted: Set<string>;
  readonly helpOnly: Set<string>;
  readonly stats: Map<string, ProgCalls>;
  readonly written: Set<string>;
  readonly docsRead: Set<string>;
  readonly docsBash: Set<string>;
  hookNudged: boolean;
  adhoc: boolean;
  wroteThenRan: boolean;
}

const normPath = (path: string) => path.replaceAll(/\/+/gu, "/").replace(/^(?:\.\/)+/u, "");
const docRefRegex = (doc: string) =>
  new RegExp(`(?:^|[\\s"'=/])${doc.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?=$|[\\s"'|;&)])`, "u");
const docReadMatches = (rawPath: string, doc: string): boolean => {
  const path = normPath(rawPath);
  return (
    path === `.toolchain/docs/${doc}` ||
    path.endsWith(`/.toolchain/docs/${doc}`) ||
    path === `$ANA_HARNESS_DOCS/${doc}` ||
    path === `\${ANA_HARNESS_DOCS}/${doc}`
  );
};

function taskCoverage(done: readonly Solve[], usage: ReadonlyMap<string, SolveUsage>): string {
  const nameOf = ({ task, version }: Solve) => (task === "" ? short(version) : task);
  const used = [...Map.groupBy(done, nameOf)].map(
    ([task, solves]) => [task, new Set(solves.flatMap(({ id }) => [...(usage.get(id)?.ok ?? [])]))] as const,
  );
  const total = String(used.length);
  const narrow = (prog: string) => used.filter(([, ok]) => ok.has(prog)).length * 2 < used.length;
  const none = used.filter(([, ok]) => ok.size === 0).map(([task]) => task);
  const special = used.filter(([, ok]) => [...ok].some(narrow)).length;
  const mean = used.reduce((sum, [, ok]) => sum + ok.size, 0) / used.length;
  return `tasks: ${String(none.length)}/${total} without an ok program${none.length > 0 ? ` (${none.join(", ")})` : ""}, ${String(special)}/${total} with one that served under half of them, ${mean.toFixed(1)} programs per task`;
}

function formatToolsetScope(
  scope: { readonly harness: string; readonly label: string; readonly all: readonly Solve[] },
  meta: ToolsetMeta,
  usage: ReadonlyMap<string, SolveUsage>,
): string {
  const done = scope.all.filter(measured);
  const unmeasured = scope.all.length - done.length;
  const tag = `${scope.label}, ${String(done.length)} measured${unmeasured > 0 ? `, +${String(unmeasured)} unmeasured` : ""}`;
  if (done.length === 0) return `  ${scope.harness.slice(0, 8)} (${tag}): no measured solves`;
  const total = done.length;
  const [ok, errOnly, helpOnly, unobserved]: [string[], string[], string[], string[]] = [[], [], [], []];
  for (const prog of meta.programs) {
    let [okN, attN, helpN] = [0, 0, 0];
    const st: ProgCalls = { solo: 0, soloErr: 0, comp: 0, compErr: 0 };
    for (const s of done) {
      const sig = usage.get(s.id);
      if (sig?.ok.has(prog) === true) okN += 1;
      if (sig?.attempted.has(prog) === true) attN += 1;
      else if (sig?.helpOnly.has(prog) === true) helpN += 1;
      const cur = sig?.stats.get(prog);
      if (cur !== undefined) {
        st.solo += cur.solo;
        st.soloErr += cur.soloErr;
        st.comp += cur.comp;
        st.compErr += cur.compErr;
      }
    }
    const errParts = [
      ...(st.soloErr > 0 ? [`solo ${String(st.soloErr)}/${String(st.solo)}`] : []),
      ...(st.compErr > 0 ? [`compound ${String(st.compErr)}/${String(st.comp)}`] : []),
    ];
    const err = errParts.length === 0 ? "" : ` [err ${errParts.join(", ")}]`;
    if (okN > 0) ok.push(`${prog} ${String(okN)}/${String(total)}${err}`);
    else if (attN > 0) errOnly.push(`${prog} 0/${String(total)} ok${err}`);
    else if (helpN > 0) helpOnly.push(`${prog} ${String(helpN)}/${String(total)}`);
    else unobserved.push(prog);
  }
  const progParts = [
    ...(ok.length > 0 ? [`ok: ${ok.join(", ")}`] : []),
    ...(errOnly.length > 0 ? [`error-only: ${errOnly.join(", ")}`] : []),
    ...(helpOnly.length > 0 ? [`help-flag-only: ${helpOnly.join(", ")}`] : []),
    ...(unobserved.length > 0 ? [`unobserved: ${unobserved.join(", ")}`] : []),
  ];
  const nudged = done.filter((s) => usage.get(s.id)?.hookNudged === true).length;
  const hookText = meta.hook ? `present (nudged ${String(nudged)}/${String(total)})` : "absent";
  const readDocs = meta.docs.filter((d) => done.some((s) => usage.get(s.id)?.docsRead.has(d) === true));
  const readSet = new Set(readDocs);
  const bashDocs = meta.docs.filter(
    (d) => !readSet.has(d) && done.some((s) => usage.get(s.id)?.docsBash.has(d) === true),
  );
  const unseenDocs = meta.docs.filter((d) => !readSet.has(d) && !bashDocs.includes(d));
  const docsText =
    meta.docs.length === 0
      ? "none"
      : `${String(readDocs.length)}/${String(meta.docs.length)} read, ${String(bashDocs.length)} bash-ref${unseenDocs.length > 0 ? ` (unseen: ${unseenDocs.join(", ")})` : ""}`;
  const adhocSolves = done.filter((s) => usage.get(s.id)?.adhoc === true);
  const wroteRan = done.filter((s) => usage.get(s.id)?.wroteThenRan === true).length;
  const adhocNoOk = adhocSolves.filter((s) => (usage.get(s.id)?.ok.size ?? 0) === 0).length;
  const progSummary = `${String(ok.length)}/${String(meta.programs.length)} ok${progParts.length > 0 ? ` (${progParts.join("; ")}); ${taskCoverage(done, usage)}` : ""}`;
  return `  ${scope.harness.slice(0, 8)} (${tag}): programs ${progSummary}; before_submit: ${hookText}; docs: ${docsText}; ad-hoc: ${String(adhocSolves.length)}/${String(total)} solves (${String(wroteRan)} wrote+ran, ${String(adhocNoOk)} with 0 ok harness calls)`;
}

export function toolsetCollector(harnesses: readonly string[], statesDir?: string) {
  if (statesDir === undefined) return null;
  const metaByHarness = new Map<string, ToolsetMeta>();
  const unreadable: string[] = [];
  for (const harness of harnesses) {
    const tree = join(statesDir, harness, TOOL_TREE_DIR);
    if (!existsSync(tree)) continue;
    const [programs, hook, docs] = [
      installedPrograms(tree),
      beforeSubmitHook(tree) !== null,
      installedDocs(tree).map(({ name }) => name),
    ];
    if (programs.length > 0 || hook || docs.length > 0) {
      let tools;
      try {
        tools = asRecord(toolSpec(join(statesDir, harness)))?.tools;
      } catch {
        unreadable.push(`  ${harness.slice(0, 8)}: tool use unmeasured, unreadable tool specification`);
        continue;
      }
      const native = new Set(
        Array.isArray(tools) ? tools.map((t) => asRecord(t)?.name).filter(isString) : [],
      );
      metaByHarness.set(harness, { programs, shipped: new Set(programs), native, hook, docs });
    }
  }
  if (metaByHarness.size === 0 && unreadable.length === 0) return null;
  const docMatchers = new Map(
    [...new Set([...metaByHarness.values()].flatMap((m) => m.docs))].map((doc) => [doc, docRefRegex(doc)]),
  );
  const usage = new Map<string, SolveUsage>();
  return {
    observe(c: Call, solve: Solve, ran: ParsedCall, nonzero: boolean): void {
      const meta = metaByHarness.get(solve.harness);
      if (meta === undefined) return;
      let sig = usage.get(c.id);
      if (sig === undefined) {
        sig = {
          ok: new Set(),
          attempted: new Set(),
          helpOnly: new Set(),
          stats: new Map(),
          written: new Set(),
          docsRead: new Set(),
          docsBash: new Set(),
          hookNudged: false,
          adhoc: false,
          wroteThenRan: false,
        };
        usage.set(c.id, sig);
      }
      if (c.tool === "submit" && c.text.startsWith(BEFORE_SUBMIT_NUDGE_PREFIX)) sig.hookNudged = true;
      const args = asRecord(c.args);
      if (c.tool === "write" && !c.isError && isString(args?.path)) sig.written.add(normPath(args.path));
      if (c.tool === "read" && !c.isError && isString(args?.path)) {
        for (const doc of meta.docs) if (docReadMatches(args.path, doc)) sig.docsRead.add(doc);
      }
      if (c.tool === "bash") {
        const cmd = textOf(args?.command);
        for (const doc of meta.docs) if (docMatchers.get(doc)?.test(cmd) === true) sig.docsBash.add(doc);
      } else if (!meta.native.has(c.tool)) return;
      const [helpSet, unshippedSet] = [new Set(ran.helpOnly), new Set(ran.unshipped)];
      const failed = c.isError || nonzero;
      const solo = !ran.compound && ran.unattributed === 0 && ran.programs.length === 1;
      for (const rawTarget of ran.interpreted) {
        const norm = normPath(rawTarget);
        if (sig.written.has(norm)) [sig.adhoc, sig.wroteThenRan] = [true, true];
        else if (!((norm.includes(".toolchain/") || norm.includes("$")) && meta.shipped.has(basename(norm))))
          sig.adhoc = true;
      }
      for (const prog of new Set(ran.programs)) {
        if (!meta.shipped.has(prog) || unshippedSet.has(prog)) continue;
        if (helpSet.has(prog)) sig.helpOnly.add(prog);
        else {
          sig.attempted.add(prog);
          if (!failed) sig.ok.add(prog);
          const st = sig.stats.get(prog) ?? { solo: 0, soloErr: 0, comp: 0, compErr: 0 };
          st[solo ? "solo" : "comp"] += 1;
          if (failed) st[solo ? "soloErr" : "compErr"] += 1;
          sig.stats.set(prog, st);
        }
      }
    },
    rows(index: Index, sideOf: (s: Solve) => string): string[] {
      const out = [...unreadable];
      for (const [harness, meta] of metaByHarness) {
        const heldOut = index.solves.filter((s) => s.harness === harness && HELD_OUT_SIDES.has(sideOf(s)));
        const practice = index.solves.filter((s) => s.harness === harness && sideOf(s) === "practice");
        if (heldOut.length > 0)
          out.push(formatToolsetScope({ harness, label: "held-out", all: heldOut }, meta, usage));
        if (practice.length > 0)
          out.push(formatToolsetScope({ harness, label: "practice", all: practice }, meta, usage));
      }
      return out.length === 0
        ? []
        : [
            "toolset: per kept harness and scope (measured solves only), shipped .toolchain/bin ok (>=1 successful native or enclosing shell call) vs error-only vs help-flag-only vs unobserved with solo/compound error splits, how many tasks those programs served, before_submit nudges, confirmed doc reads vs bash refs, and ad-hoc scripting",
            ...out,
          ];
    },
  };
}
