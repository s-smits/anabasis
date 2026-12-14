import { pairSwapStatus } from "../kernel/compare.ts";
import { eventsOf, type LogEvent } from "../kernel/log.ts";
import { lastReports } from "../kernel/reports.ts";
import { effectiveRulings, ranUnder, solvesIn } from "../kernel/solves.ts";
import { boundText } from "../meta/bounded-text.ts";
import { asNumber, asRecord, asString, isNumber, isString, recordOf } from "../meta/json-shape.ts";
import type { JsonObject } from "../meta/json-shape.ts";
import { plural } from "../meta/text.ts";

type Source = "pair" | "finding" | "draft";

interface Review {
  readonly source: Source;
  readonly outcomes: readonly string[];
  readonly text: string;
}

const [PAIR, FINDING, DRAFT] = ["referee.pair", "referee.finding", "referee.draft"] as const;

const REASON_BYTES = 600;
const HOLISTIC = "holistic";

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter(isString) : []);
const fmt = (value: number): string => String(Number(Math.abs(value).toPrecision(4)));
const clip = (value: unknown): string => boundText(asString(value) ?? "", REASON_BYTES).shown;
const named = (row: JsonObject, keys: readonly string[], join: string): string[] =>
  keys.flatMap((key) => (isString(row[key]) ? [`${key}${join}${row[key]}`] : []));

function relation(score: unknown, holistic: unknown): "aligned" | "opposed" | "tie" | null {
  if (!isNumber(score) || !isNumber(holistic)) return null;
  if (score === 0 || holistic === 0) return "tie";
  return Math.sign(score) === Math.sign(holistic) ? "aligned" : "opposed";
}

function mirrored(harnessOf: ReadonlyMap<string, string>, data: JsonObject): boolean {
  const [solve, old] = [asString(data.solve), asString(data.old)];
  if (solve === null || old === null) return false;
  const left = harnessOf.get(solve);
  return solve === old || (left !== undefined && left === harnessOf.get(old));
}

function probeOf(raw: unknown): { readonly id: unknown; readonly text: string } | null {
  const row = asRecord(raw);
  if (row === null) return null;
  const moved = strings(row.moved);
  const [before, after] = [
    asString(asRecord(row.original)?.kind) ?? "?",
    asString(asRecord(row.changed)?.kind) ?? "?",
  ];
  const id = isNumber(row.id) ? String(row.id) : "?";
  return {
    id: row.id,
    text: `probe #${id}: ${before}->${after}${moved.length === 0 ? "" : ` moved=[${moved.join(", ")}]`}`,
  };
}

function extractNote(data: JsonObject): string {
  const ext = recordOf(data.extracts, asNumber);
  if (ext === null) return "";
  return ` | extracts: ${String(ext.files ?? 0)} files (${String(ext.empty ?? 0)} empty, ${String(ext.faults ?? 0)} faults, ${String(ext.truncated ?? 0)} truncated)`;
}

function pairReview(data: JsonObject, kind: "mirror" | "cross"): Review {
  const [judge, holistic] = [data.judge, data.holistic];
  const complete = isNumber(judge) && isNumber(holistic);
  const criteria = asRecord(data.criteria) ?? {};
  const voted = strings(data.readers).flatMap((id) => {
    const parts = id.split(":");
    return parts.length < 3 ? [] : [parts.at(-2) ?? ""];
  });
  const opposed: string[] = [];
  const swapStatus = pairSwapStatus(data);
  const lines = [...new Set([...Object.keys(criteria), ...voted])].map((item) => {
    const score = criteria[item];
    const vs = item === HOLISTIC ? null : relation(score, holistic);
    if (vs === "opposed") opposed.push(item);
    const gap = score === 0 ? "tie" : isNumber(score) ? `gap=${fmt(score)}` : "incomplete";
    const swap = `swap-${pairSwapStatus(data, item)}`;
    return `  - ${item}: ${gap}, ${swap}${vs === null ? "" : `, holistic=${vs}`}`;
  });
  const status = complete
    ? `judge-gap=${fmt(judge)} holistic-gap=${fmt(holistic)} (${relation(judge, holistic) ?? "tie"})`
    : "incomplete";
  return {
    source: "pair",
    outcomes: [
      complete ? "complete" : "incomplete",
      kind,
      ...(swapStatus === "disagreed" ? ["disagreed"] : []),
      ...(swapStatus === "skipped" ? ["swap-skipped"] : []),
      ...(opposed.length > 0 ? ["holistic-oppose"] : []),
    ],
    text: [
      `[pair] ${asString(data.comparison) ?? "unknown"} | task=${asString(data.task) ?? "unknown"} | ${kind} | ${status}${extractNote(data)}`,
      ...lines,
    ].join("\n"),
  };
}

function findingReview(data: JsonObject, comparison: string, standing: string, reusedBy: number): Review {
  const ruling = asString(data.ruling) ?? "unruled";
  const reused = isString(data.reusedFrom);
  const evidence = `${reused ? "reused" : "replayed"}${reusedBy > 0 ? ` (+${String(reusedBy)} reused)` : ""}`;
  const meta = [
    `ruling=${ruling}`,
    ...(standing === ruling ? [] : [`standing=${standing}`]),
    ...named(data, ["check", "rule", "field"], "="),
    `evidence=${evidence}`,
  ];
  const reason =
    reused || /^reused\b/u.test(asString(data.reason) ?? "")
      ? `reused ${ruling}${isString(data.check) ? ` on ${data.check}` : ""} in ${comparison}`
      : clip(data.reason);
  const probes = (Array.isArray(data.probeRows) ? data.probeRows : []).flatMap((row) => {
    const probe = probeOf(row);
    return probe === null ? [] : [`  ${probe.text}`];
  });
  return {
    source: "finding",
    outcomes: [
      standing,
      ...(standing === ruling ? [] : [`originally-${ruling}`]),
      reused ? "reused" : "replayed",
    ],
    text: [
      `[finding] ${comparison} | task=${asString(data.task) ?? "unknown"} | ${meta.join(" | ")}`,
      ...(reason === "" ? [] : [`  reason: ${reason}`]),
      ...probes,
    ].join("\n"),
  };
}

function draftReview(data: JsonObject): Review {
  const verdict = asString(data.verdict) ?? "unknown";
  const rows = Array.isArray(data.probeRows) ? data.probeRows : [];
  const probes = new Map(
    rows.flatMap((row) => {
      const probe = probeOf(row);
      return probe === null || !isNumber(probe.id) ? [] : [[probe.id, probe.text] as const];
    }),
  );
  const findings = (Array.isArray(data.findings) ? data.findings : []).flatMap((value) => {
    const one = asRecord(value);
    if (one === null) return [];
    const probe = isNumber(one.probe) ? probes.get(one.probe) : undefined;
    const head = [asString(one.kind) ?? "defect", ...named(one, ["task", "rule", "check", "item"], "=")].join(
      " ",
    );
    return [`  - ${head}: ${clip(one.reason)}${probe === undefined ? "" : ` (${probe})`}`];
  });
  const summary = verdict === "skipped" ? "draft audit skipped" : clip(data.summary);
  const pass = isNumber(data.pass) ? ` pass=${String(data.pass)}` : "";
  const probed = rows.length > 0 ? ` | probes=${String(rows.length)}` : "";
  return {
    source: "draft",
    outcomes: [verdict],
    text: [
      `[draft] ${asString(data.session) ?? "draft"}${pass} | verdict=${verdict}${probed}`,
      ...(summary === "" ? [] : [`  summary: ${summary}`]),
      ...findings,
    ].join("\n"),
  };
}

export function reviewsOf(events: readonly LogEvent[]): Review[] {
  const reported = new Set(lastReports(events, "all").map(({ session }) => session));
  const harnessOf = new Map(ranUnder(events).map(({ id, under }) => [id, under.harness]));
  const comparisonOf = new Map(solvesIn(events).map(({ id, start }) => [id, asString(start.comparison)]));
  const stands = effectiveRulings(events);
  const findings = eventsOf(events, FINDING).flatMap(({ event: { data } }) => {
    const comparison = comparisonOf.get(asString(data.solve) ?? "");
    return comparison === undefined || (comparison !== null && !reported.has(comparison)) ? [] : [data];
  });
  const reuses = Map.groupBy(
    findings.filter((data) => isString(data.reusedFrom)),
    (data) => asString(data.reusedFrom),
  );
  const [primaries, shown] = [new Set<string>(), new Set<JsonObject>()];
  for (const data of findings) {
    const from = asString(data.reusedFrom);
    if (from === null) primaries.add(asString(data.solve) ?? "");
    if (from === null || !primaries.has(from)) shown.add(data);
  }
  return eventsOf(events, [PAIR, FINDING, DRAFT])
    .flatMap(({ event: { kind, data } }): Review[] => {
      if (kind === DRAFT) return [draftReview(data)];
      if (kind === PAIR) {
        return reported.has(asString(data.comparison) ?? "")
          ? [pairReview(data, mirrored(harnessOf, data) ? "mirror" : "cross")]
          : [];
      }
      if (!shown.has(data)) return [];
      const solve = asString(data.solve) ?? "";
      const standing = stands.get(solve) ?? asString(data.ruling) ?? "unruled";
      const comparison = comparisonOf.get(solve) ?? "practice";
      return [findingReview(data, comparison, standing, reuses.get(solve)?.length ?? 0)];
    })
    .toReversed();
}

const INVENTORY = [
  [
    "pair",
    "pair",
    [
      ["disagreed", "swap-disagreed"],
      ["swap-skipped", "swap-skipped"],
      ["holistic-oppose", "holistic-opposed"],
    ],
  ],
  [
    "finding",
    "finding",
    [
      ["check-defect", "check-defect"],
      ["solver-fail", "solver-fail"],
    ],
  ],
  ["draft", "draft audit", []],
] as const;

export function reviewInventoryLine(events: readonly LogEvent[], postDraftOnly = false): string | null {
  const reviews = reviewsOf(events);
  const chunks = INVENTORY.flatMap(([source, noun, flags]) => {
    if (postDraftOnly && source === "draft") return [];
    const mine = reviews.filter((one) => one.source === source);
    const detail = flags.flatMap(([outcome, label]) => {
      const n = mine.filter((one) => one.outcomes.includes(outcome)).length;
      return n === 0 ? [] : [`${String(n)} ${label}`];
    });
    if (mine.length === 0) return [];
    return [`${plural(mine.length, noun)}${detail.length === 0 ? "" : ` (${detail.join(", ")})`}`];
  });
  return chunks.length === 0
    ? null
    : `Reported reviews in reviews.json (newest first): ${chunks.join(", ")}.`;
}
