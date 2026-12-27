import { DAY_MS } from "#src/meta/text.ts";
import { existsSync, readdirSync, readFileSync } from "#src/meta/filesystem.ts";
import { join, resolve } from "#src/meta/path.ts";
import { domainOf, packOf } from "../runs/registry.ts";

export interface Lane {
  readonly number: number;
  readonly title: string;
  readonly standing: boolean;
  readonly isolated: boolean;
  readonly blind: boolean;
  readonly sideBySide: boolean;
  readonly label: string;
  readonly importance: number;
  readonly body: string;
}

const SKILL = resolve(import.meta.dir, "..", "..", ".claude", "skills", "whole-run-investigation");
export const REFERENCES = join(SKILL, "references");
export const LANES_FILE = "lanes.md";
export const RECORD = "record.md";
export const WRI = "tools/wri/wri.ts";
export const RECORD_VERB = `${WRI} record`;
export const OUTSIDE = "outside-reads.md";
export const VERDICTS = ["confirmed", "plausible", "refuted"] as const;

const TUNER = ".claude/skills/promotion-tuner/scripts";
const READING = ".claude/skills/comparison-reading/scripts";
const HEADING = /^\*\*(\d+)\. (.+)\.\*\*$/u;
const OWNER_ROW = /^\| (`[^|]+) \|/u;
const LABEL = /^Label: `([a-z]+)`\.$/u;
const IMPORTANCE_LINE = /^Importance: (0(?:\.\d+)?|1)\.$/u;
const MARKS = /^Marks: (none|`[a-z-]+`(?:, `[a-z-]+`)*)\.$/u;
const MARK_NAMES = new Set(["standing", "alone", "blind", "side-by-side"]);
const FATES = ["repair", "carry", "operator", "none"] as const;
const COLUMNS = ["id", "finding", "lanes", "standing", "owner", "importance", "verdict", "fate"] as const;
const IMPORTANCE = /^I[0-3]$/u;
const NEW = "new";
const PRIMARY = "primary";
const VETTING = "vetting.md";
const REGISTER = join(REFERENCES, "standing-findings.md");
const DATED = /^(\d{4}-\d{2}-\d{2})-/u;
const FINDING = /lane\d+-[a-z]+\d+|\d+(?:\.\d+)?|primary/gu;
const OUTCOME_SYNONYMS = new Map<string, string>([
  ["held", "confirmed"],
  ["holds", "confirmed"],
  ["falsified", "refuted"],
  ["unreached", "not-observed"],
  ["not observed", "not-observed"],
]);
const COUNTED = /^Log events at resolution: (\d+)\.?$/mu;

const stripNonProse = (t: string) =>
  t.replaceAll(/<!--[\s\S]*?-->/gu, "").replaceAll(/^```[\s\S]*?^```/gmu, "");
const stripTicks = (cell: string) => cell.replaceAll("`", "");
const laneOf = (ref: string) => /^lane(\d+)-/u.exec(ref)?.[1] ?? ref.split(".")[0] ?? ref;
export const plain = (cell = "") => cell.replaceAll(/[*`]/gu, "").trim();
export const firstWord = (cell: string): string => /^[a-z]+/u.exec(cell.toLowerCase())?.[0] ?? "";
export const catalogueText = (): string => readFileSync(join(REFERENCES, LANES_FILE), "utf8");

export function section(markdown: string, heading: string): string {
  const lines = markdown.split("\n");
  const from = lines.indexOf(`## ${heading}`);
  if (from === -1) return "";
  const rest = lines.slice(from + 1);
  const end = rest.findIndex((l) => l.startsWith("## "));
  return (end === -1 ? rest : rest.slice(0, end)).join("\n").trim();
}

export function lanesOf(markdown: string): Lane[] {
  const blocks: string[][] = [];
  for (const line of markdown.split("\n")) {
    if (HEADING.test(line)) blocks.push([line]);
    else if (line.startsWith("#")) blocks.push([]);
    else blocks.at(-1)?.push(line);
  }
  return blocks.flatMap(([heading = "", ...rest]) => {
    const [, number = "", title = ""] = HEADING.exec(heading) ?? [];
    if (number === "") return [];
    const label = rest.map((l) => LABEL.exec(l)?.[1]).find(Boolean);
    const weight = rest.map((l) => IMPORTANCE_LINE.exec(l)?.[1]).find(Boolean);
    const marked = rest.map((l) => MARKS.exec(l)?.[1]).find(Boolean);
    if (label === undefined || weight === undefined)
      throw new Error(`lane ${number} has no label or no importance line`);
    if (marked === undefined) throw new Error(`lane ${number} has no marks line`);
    const marks = new Set([...marked.matchAll(/`([a-z-]+)`/gu)].map(([, m = ""]) => m));
    const unknown = [...marks].filter((m) => !MARK_NAMES.has(m));
    if (unknown.length > 0) throw new Error(`lane ${number} carries unknown marks: ${unknown.join(", ")}`);
    const body = rest
      .filter((l) => !IMPORTANCE_LINE.test(l) && !LABEL.test(l) && !MARKS.test(l))
      .join("\n")
      .trim();
    if (body === "") throw new Error(`lane ${number} has no instructions`);
    return [
      {
        number: Number(number),
        title,
        standing: marks.has("standing"),
        isolated: marks.has("alone"),
        blind: marks.has("blind"),
        sideBySide: marks.has("side-by-side"),
        label,
        importance: Number(weight),
        body,
      },
    ];
  });
}

export const ownersOf = (markdown: string): string[] =>
  markdown.split("\n").flatMap((l) => {
    const cell = OWNER_ROW.exec(l)?.[1];
    return cell === undefined ? [] : [...cell.matchAll(/`([^`]+)`/gu)].flatMap(([, o]) => o ?? []);
  });

function checkedStepsOf(campaigns: readonly string[]): string[][] {
  return [
    ...[...new Set(campaigns.map(domainOf))].map((d) => [WRI, "backtrack", "--domain", d]),
    ...[...new Set(campaigns.map(packOf))].flatMap((p) => [
      [`${TUNER}/trend.ts`, "--pack", p],
      [`${TUNER}/table.ts`, "--name", p, "--rows", "promotions"],
      [`${READING}/starter-reads.ts`, "--all", "--name", p],
    ]),
    ...campaigns.map((n) => [`${TUNER}/replay.ts`, "--name", n, "--totals"]),
    [WRI, "findings"],
  ];
}

function missingRecordSections(record: string, campaigns: readonly string[]): string[][] {
  const sections = record.split(/^## /mu).slice(1);
  return checkedStepsOf(campaigns).filter(
    (words) =>
      !sections.some(
        (s) => (s.split("\n")[0] ?? "").includes(words.join(" ")) && /^read at .*, exit 0$/mu.test(s),
      ),
  );
}

export function recordWith(
  record: string,
  campaigns: readonly string[],
  stand: () => string,
  run: (words: readonly string[]) => { readonly exitCode: number | null; readonly text: string },
): { text: string; failed: string[] } {
  const sections = missingRecordSections(record, campaigns).map((words) => {
    const { exitCode, text } = run(words);
    return {
      words,
      failed: exitCode !== 0,
      text: `## \`bun ${words.join(" ")}\`\n\nread at ${stand()}, exit ${exitCode === null ? "none" : String(exitCode)}\n\n\`\`\`text\n${text.trimEnd()}\n\`\`\``,
    };
  });
  const start = record.trim() === "" ? "# The record across runs" : record.trimEnd();
  return {
    text: `${[start, ...sections.map(({ text }) => text)].join("\n\n")}\n`,
    failed: sections.filter(({ failed }) => failed).map(({ words }) => words.join(" ")),
  };
}

type Finding = ReturnType<typeof findingsIn>[number];

export function findingsIn(vetting: string) {
  return tablesOf(vetting).flatMap(({ header, rows }) => {
    const cols = header.map(plain);
    const at = (n: string) => cols.indexOf(n);
    if (at("verdict") === -1) return [];
    const cell = (row: readonly string[], n: string) => (at(n) === -1 ? "" : plain(row[at(n)]));
    return rows.flatMap((row) => {
      const verdict = VERDICTS.find((w) => firstWord(cell(row, "verdict")) === w);
      const id = plain(row[Math.max(at("id"), 0)]).replace(/^vet-/iu, "");
      return verdict === undefined || id === ""
        ? []
        : [
            {
              id: `vet-${id}`,
              finding: cell(row, "finding"),
              verdict,
              lanes: cell(row, "lanes").toLowerCase().match(FINDING) ?? [],
              standing: cell(row, "standing"),
              owner: cell(row, "owner"),
              importance: cell(row, "importance"),
              fate: firstWord(cell(row, "fate")),
            },
          ];
    });
  });
}

export const standingLines = (register = readFileSync(REGISTER, "utf8")): string =>
  rowsOf(register, "key")
    .map(([key = "", finding = ""]) => `- \`${key}\`: ${finding}`)
    .join("\n");

const LANE_LINE = /^- lane (\d+): ([a-z]+)(.*)$/gmu;
const OK_COUNT = /^, [a-z ]+, (\d+) findings?,/u;

export function reportCoverageFaults(reports: string): string[] {
  const lanes = [...reports.matchAll(LANE_LINE)].map(([, lane = "", state = "", rest = ""]) => ({
    lane,
    state,
    count: state === "ok" ? (OK_COUNT.exec(rest)?.[1] ?? null) : null,
  }));
  if (lanes.length === 0)
    return ["reports.md has no recognisable lane summary rows (lane coverage unverified)"];
  const incomplete = lanes.filter(({ state }) => state !== "ok");
  const badCounts = lanes.filter(({ state, count }) => state === "ok" && count === null);
  return [
    ...(incomplete.length === 0
      ? []
      : [
          `reports.md has incomplete lanes: ${incomplete.map(({ lane, state }) => `lane ${lane} (${state})`).join(", ")}`,
        ]),
    ...(badCounts.length === 0
      ? []
      : [
          `reports.md has malformed finding count on lane(s) ${badCounts.map(({ lane }) => lane).join(", ")}`,
        ]),
  ];
}

export function vettingFaults(
  vetting: string,
  reports: string,
  keys = rowsOf(readFileSync(REGISTER, "utf8"), "key").map(([k = ""]) => k),
): string[] {
  const tables = tablesOf(vetting)
    .map(({ header, rows }) => ({ cols: header.map(plain), rows }))
    .filter(({ cols }) => cols.includes("verdict"));
  const missing = COLUMNS.filter((n) => !tables.some(({ cols }) => cols.includes(n)));
  if (tables.length === 0 || missing.length > 0)
    return [`no findings table with the columns ${COLUMNS.join(", ")} (missing: ${missing.join(", ")})`];
  const found = findingsIn(vetting);
  const rows = tables.reduce((s, t) => s + t.rows.length, 0);
  const named = new Set(found.flatMap(({ lanes }) => lanes));
  const counts = new Map(
    [...reports.matchAll(LANE_LINE)].flatMap(([, l = "", state = "", rest = ""]) => {
      const c = state === "ok" ? OK_COUNT.exec(rest)?.[1] : undefined;
      return c === undefined ? [] : [[l, Number(c)] as const];
    }),
  );
  const hasTable = tablesOf(reports).some(({ header }) => plain(header[0] ?? "") === "id");
  const allListed = [
    ...idsOf(reports),
    ...[...reports.matchAll(/^ {2}- (\d+\.\d+), observation/gmu)].map(([, id = ""]) => id),
  ];
  const dupListed = [...new Set(allListed.filter((id, i) => allListed.indexOf(id) !== i))];
  const orphaned = [...new Set(allListed.filter((id) => !counts.has(laneOf(id))))];
  const listed = allListed.filter((id) => counts.has(laneOf(id)));
  const mismatched = [...counts].flatMap(([lane, n]) => {
    const shown = listed.filter((id) => laneOf(id) === lane).length;
    return (hasTable ? shown !== n : shown > 0 && shown !== n)
      ? [`lane ${lane} declares ${String(n)} findings but reports.md lists ${String(shown)}`]
      : [];
  });
  const counted = [...counts].flatMap(([lane, n]) =>
    listed.some((id) => laneOf(id) === lane)
      ? []
      : Array.from({ length: n }, (_, i) => `${lane}.${String(i + 1)}`),
  );
  const unnamed = [...listed, ...counted].filter((id) => !named.has(id) && !named.has(laneOf(id)));
  const ids = found.map(({ id }) => id);
  return [
    ...(rows === found.length
      ? []
      : [`${String(rows - found.length)} row(s) with no id or no verdict of ${VERDICTS.join(", ")}`]),
    ...ids.filter((id, i) => ids.indexOf(id) !== i).map((id) => `${id} is written twice`),
    ...found.flatMap((f) =>
      [
        ...(f.standing === NEW || keys.includes(f.standing)
          ? []
          : [`standing "${f.standing}" is neither a key of the register nor "${NEW}"`]),
        ...(f.lanes.length === 0 ? [`no lane, nor "${PRIMARY}"`] : []),
        ...(f.verdict !== "confirmed" || IMPORTANCE.test(f.importance) ? [] : ["no importance (I0 to I3)"]),
        ...(f.verdict !== "confirmed" || FATES.some((x) => x === f.fate)
          ? []
          : [`no fate (${FATES.join(", ")})`]),
      ].map((fault) => `${f.id}: ${fault}`),
    ),
    ...(dupListed.length === 0 ? [] : [`reports.md lists duplicate finding ids: ${dupListed.join(", ")}`]),
    ...(orphaned.length === 0
      ? []
      : [`reports.md lists findings without an ok lane summary: ${orphaned.join(", ")}`]),
    ...mismatched,
    ...(unnamed.length === 0 ? [] : [`no row names the lane findings ${unnamed.join(", ")}`]),
  ];
}

export function findingsLedger(root: string, until: number, days: number): string[] {
  const all = readdirSync(root).flatMap((folder) => {
    const [day, path] = [DATED.exec(folder)?.[1], join(root, folder, VETTING)];
    if (day === undefined || !existsSync(path)) return [];
    const t = readFileSync(path, "utf8");
    return [
      {
        folder,
        day: Date.parse(`${day}T00:00:00Z`),
        keyed: tablesOf(t).some(({ header }) => header.map(plain).includes("standing")),
        findings: findingsIn(t),
      },
    ];
  });
  const windows = [0, 1].map((b) =>
    all.filter(({ day }) => day <= until - b * days * DAY_MS && day > until - (b + 1) * days * DAY_MS),
  );
  const keyed = windows.map((w) => w.filter((e) => e.keyed));
  const rowsIn = (w: typeof all) => w.flatMap(({ findings }) => findings);
  const beside = (pairs: readonly (readonly [number, number])[]) =>
    pairs.map(([a, b]) => `${String(a)} of ${String(b)}`).join(" | ");
  const share = (
    test: (f: Finding) => boolean,
    among: readonly (typeof all)[],
    base = (_: Finding) => true,
  ) =>
    beside(
      among.map((w) => [rowsIn(w).filter((e) => base(e) && test(e)).length, rowsIn(w).filter(base).length]),
    );
  const span = (b: number) =>
    [b + 1, b]
      .map((e, i) => new Date(until - e * days * DAY_MS + (1 - i) * DAY_MS).toISOString().slice(0, 10))
      .join(" to ");
  const confirmed = (f: Finding) => f.verdict === "confirmed";
  const values = (pick: (f: Finding) => readonly string[]) =>
    [...new Set(keyed.flatMap((w) => rowsIn(w).flatMap(pick)))].filter(Boolean).toSorted();
  const keys = values(({ standing }) => [standing]).filter((k) => k !== NEW);
  const unrepaired = keys.filter((k) => {
    const held = (keyed[0] ?? []).filter(({ findings }) => findings.some(({ standing }) => standing === k));
    return held.length > 1 && !rowsIn(held).some(({ standing, fate }) => standing === k && fate === "repair");
  });
  return [
    `# Vetted findings: ${span(0)} | ${span(1)}`,
    "",
    `investigations with a vetting: ${windows.map((w) => String(w.length)).join(" | ")}, of which with the fixed columns ${keyed.map((w) => String(w.length)).join(" | ")}`,
    ...VERDICTS.map((v) => `${v}: ${share((f) => f.verdict === v, windows)}`),
    "",
    "## Standing findings, by the investigations with the fixed columns that hold each",
    "",
    ...keys.map(
      (k) =>
        `- ${k}: ${beside(keyed.map((w) => [w.filter(({ findings }) => findings.some(({ standing }) => standing === k)).length, w.length]))}`,
    ),
    `- ${NEW}: ${share(({ standing }) => standing === NEW, keyed)} rows`,
    ...(unrepaired.length === 0
      ? []
      : [
          "",
          `held more than once in the newest window with no row that repairs it: ${unrepaired.join(", ")}`,
        ]),
    "",
    "## Confirmed rows, by importance and by fate",
    "",
    ...["I0", "I1", "I2", "I3"].map(
      (l) => `- ${l}: ${share(({ importance }) => importance === l, keyed, confirmed)}`,
    ),
    ...FATES.map((ft) => `- ${ft}: ${share((f) => f.fate === ft, keyed, confirmed)}`),
    "",
    "Confirmed I0 and I1 rows waiting on the operator, newest window:",
    "",
    ...(keyed[0] ?? []).flatMap(({ folder, findings }) =>
      findings
        .filter((f) => confirmed(f) && f.fate === "operator" && ["I0", "I1"].includes(f.importance))
        .map(({ id, importance }) => `- ${importance}: ${folder} ${id}`),
    ),
    "",
    "## Lanes, by the rows each fed: all | refuted | shared with another lane, newest window",
    "",
    ...values((f) => f.lanes.map(laneOf)).map((lane) => {
      const fed = rowsIn(keyed[0] ?? []).filter((f) => f.lanes.map(laneOf).includes(lane));
      return `- ${lane}: ${String(fed.length)} | ${String(fed.filter(({ verdict }) => verdict === "refuted").length)} | ${String(fed.filter((f) => new Set(f.lanes.map(laneOf)).size > 1).length)}`;
    }),
  ];
}

const isSep = (cells: readonly string[] | null | undefined) =>
  cells?.every((c) => /^(?=..):?-+:?$/u.test(c)) === true;

function normalizeOutcome(raw: string): string {
  const token =
    /^(?:not[- ]observed|[a-z]+(?:-[a-z]+)*)/u.exec(
      raw.replaceAll(/[*_`]/gu, "").trim().toLowerCase(),
    )?.[0] ?? "";
  return OUTCOME_SYNONYMS.get(token) ?? token;
}

export function tablesOf(text: string): { header: string[]; rows: string[][] }[] {
  const lines = stripNonProse(text)
    .split("\n")
    .map((line) => {
      const t = line.trim();
      return t.startsWith("|")
        ? t
            .replace(/^\|/u, "")
            .replace(/\|$/u, "")
            .split(/(?<!\\)\|/u)
            .map((c) => c.trim())
        : null;
    });
  const tables: { header: string[]; rows: string[][] }[] = [];
  let open: string[][] | null = null;
  for (const [at, cells] of lines.entries()) {
    if (cells === null) {
      open = null;
    } else if (open === null || isSep(lines[at + 1])) {
      open = [];
      if (!isSep(cells)) {
        tables.push({ header: cells.map((c) => stripTicks(c).toLowerCase()), rows: open });
      }
    } else if (!isSep(cells)) {
      open.push(cells);
    }
  }
  return tables;
}

export function rowsOf(text: string, head: string): string[][] {
  return tablesOf(text)
    .filter(({ header }) => header[0] === head)
    .flatMap(({ rows }) => rows.map((r) => r.map(stripTicks)))
    .filter(([f]) => f !== "");
}

const WRITTEN = /^(?:#{1,6} |[-*] |\d+\. )?\*\*([A-Za-z]{1,3}\d+)(?:[.:]?|[.:] [^*]+)\*\*/u;
const WRITTEN_OUTCOME = /^\s*Outcome(?: \((outside)\))?: *(.*)$/u;

function writtenForecasts(text: string): string[][] {
  const rows: string[][] = [];
  let id: string | null = null;
  for (const line of stripNonProse(text).split("\n")) {
    id = WRITTEN.exec(line)?.[1] ?? (line.startsWith("#") ? null : id);
    const [found, group = "", outcome = ""] = WRITTEN_OUTCOME.exec(line) ?? [];
    if (id === null || found === undefined) continue;
    rows.push([id, outcome, group]);
    id = null;
  }
  return rows;
}

const forecastTables = (text: string): ReturnType<typeof tablesOf> =>
  [...tablesOf(text), { header: ["id", "outcome", "group"], rows: writtenForecasts(text) }].filter(
    ({ header, rows }) => header[0] === "id" && rows.length > 0,
  );

export function idsOf(text: string): string[] {
  return forecastTables(text)
    .flatMap(({ rows }) => rows.map(([id = ""]) => stripTicks(id)))
    .filter(Boolean);
}

export function outcomesOf(text: string): Map<string, string> {
  return new Map(
    forecastTables(text).flatMap(({ header, rows }) => {
      const col = header.indexOf("outcome");
      const at = col === -1 ? 1 : col;
      return rows
        .map((r) => r.map(stripTicks))
        .filter(([f]) => f !== "")
        .map(([id = "", ...rest]) => [id, normalizeOutcome(rest[at - 1] ?? "")] as const);
    }),
  );
}

const outsideIds = (predictions: string) =>
  forecastTables(predictions).flatMap(({ header, rows }) =>
    rows
      .filter((r) => r[header.indexOf("group")]?.toLowerCase() === "outside")
      .map(([id = ""]) => stripTicks(id)),
  );
const SETTLED = new Set(["confirmed", "refuted", "inconclusive", "not-observed"]);

export function openForecasts(text: string, events: number): string[] {
  const outside = outsideIds(text);
  const counted = Number(COUNTED.exec(stripNonProse(text))?.[1] ?? 0);
  return [...outcomesOf(text)]
    .filter(([id]) => !outside.includes(id))
    .filter(([, o]) => !SETTLED.has(o) || (o === "not-observed" && events > counted))
    .map(([id]) => id);
}

const ledgerFolders = (root: string, dir: string) => [
  ...new Set([
    dir,
    ...(existsSync(root)
      ? readdirSync(root)
          .filter((e) => /-cycle-/u.test(e))
          .map((e) => join(root, e))
      : []),
  ]),
];
export const ledgerFiles = (root: string, dir: string, file: string): string[] =>
  ledgerFolders(root, dir)
    .map((f) => join(f, file))
    .filter(existsSync);

export const outsideOf = (root: string, dir = root): Map<string, string> =>
  new Map(
    ledgerFiles(root, dir, OUTSIDE).flatMap((p) =>
      rowsOf(readFileSync(p, "utf8"), "run").map(
        (c) => [c[0] ?? "", /[a-z]+/u.exec((c.at(-1) ?? "").toLowerCase())?.[0] ?? ""] as const,
      ),
    ),
  );

export const pendingOutsideReads = (
  outside: ReadonlyMap<string, string>,
  runs?: readonly string[],
): string[] =>
  [...outside]
    .filter(([run, kind]) => kind === "owed" && runs?.includes(run) !== false)
    .map(
      ([run]) =>
        `outside · ${run} · external benchmark pending in ${OUTSIDE}: run it when login capacity opens, then mark the row scored or skipped`,
    );
