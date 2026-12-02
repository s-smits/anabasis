/**
 * WRI lane catalogue parser (`lanesOf`, `ownersOf`), cross-run record runner (`recordWith`,
 * `missingRecordSections`), and vetted findings ledger (`vettingFaults`, `findingsLedger`).
 */
import { DAY_MS } from "#src/meta/clock.ts";
import { existsSync, readdirSync, readFileSync } from "#src/meta/filesystem.ts";
import { join, resolve } from "#src/meta/path.ts";
import { domainOf, packOf } from "../runs/registry.ts";
import { idsOf, rowsOf, tablesOf } from "./ledger.ts";

export interface Lane {
  readonly number: number;
  readonly title: string;
  readonly startsFrom: string;
  readonly triggers: readonly string[];
  readonly standing: boolean;
  readonly isolated: boolean;
  readonly blind: boolean;
  readonly sideBySide: boolean;
  readonly label: string;
  readonly importance: number;
  readonly body: string;
}

interface Ran {
  readonly exitCode: number | null;
  readonly text: string;
}

const SKILL = resolve(import.meta.dir, "..", "..", ".claude", "skills", "whole-run-investigation");
export const REFERENCES = join(SKILL, "references");
export const LANES_FILE = "lanes.md";
export const RECORD = "record.md";
export const WRI = "tools/wri/wri.ts";
export const RECORD_VERB = `${WRI} record`;

const TUNER = ".claude/skills/promotion-tuner/scripts";
const READING = ".claude/skills/comparison-reading/scripts";
const HEADING = /^\*\*(\d+)\. (.+)\.\*\*$/;
const TRIGGER = /`([A-Z][A-Z0-9 ,'-]+) \(lane (\d+)\)`/g;
const OWNER_ROW = /^\| (`[^|]+) \|/;
const LABEL = /^Label: `([a-z]+)`\.$/;
const IMPORTANCE_LINE = /^Importance: (0(?:\.\d+)?|1)\.$/;
const MARKS = /^Marks: (none|`[a-z-]+`(?:, `[a-z-]+`)*)\.$/;
const MARK_NAMES = new Set(["standing", "alone", "blind", "side-by-side"]);

function marksOf(number: string, line: string): Set<string> {
  const marks = new Set([...line.matchAll(/`([a-z-]+)`/g)].map(([, mark = ""]) => mark));
  const unknown = [...marks].filter((mark) => !MARK_NAMES.has(mark));
  if (unknown.length > 0) throw new Error(`lane ${number} carries unknown marks: ${unknown.join(", ")}`);
  return marks;
}

export const catalogueText = (): string => readFileSync(join(REFERENCES, LANES_FILE), "utf8");

export function section(markdown: string, heading: string): string {
  const lines = markdown.split("\n");
  const from = lines.indexOf(`## ${heading}`);
  if (from === -1) return "";
  const rest = lines.slice(from + 1);
  const end = rest.findIndex((line) => line.startsWith("## "));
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
    if (!HEADING.test(heading)) return [];
    const [, number = "", title = ""] = HEADING.exec(heading) ?? [];
    const [, label] = rest.map((line) => LABEL.exec(line)).find((match) => match !== null) ?? [];
    const [, weight] = rest.map((line) => IMPORTANCE_LINE.exec(line)).find((match) => match !== null) ?? [];
    if (label === undefined || weight === undefined) {
      throw new Error(`lane ${number} has no label or no importance line`);
    }
    const [, marked] = rest.map((line) => MARKS.exec(line)).find((match) => match !== null) ?? [];
    if (marked === undefined) throw new Error(`lane ${number} has no marks line`);
    const marks = marksOf(number, marked);
    const body = rest
      .filter((line) => !IMPORTANCE_LINE.test(line) && !LABEL.test(line) && !MARKS.test(line))
      .join("\n")
      .trim();
    const paragraph = body.split("\n\n").find((each) => each.startsWith("Starts from"));
    if (paragraph === undefined) throw new Error(`lane ${number} has no paragraph beginning "Starts from"`);
    const startsFrom = paragraph.replaceAll("\n", " ");
    const named = [...startsFrom.matchAll(TRIGGER)];
    return {
      number: Number(number),
      title,
      startsFrom,
      triggers: named.flatMap(([, name = "", lane]) => (lane === number ? [name] : [])),
      standing: marks.has("standing"),
      isolated: marks.has("alone"),
      blind: marks.has("blind"),
      sideBySide: marks.has("side-by-side"),
      label,
      importance: Number(weight),
      body,
    };
  });
}

export function ownersOf(markdown: string): string[] {
  return markdown.split("\n").flatMap((line) => {
    const [, cell] = OWNER_ROW.exec(line) ?? [];
    return cell === undefined ? [] : [...cell.matchAll(/`([^`]+)`/g)].flatMap(([, owner]) => owner ?? []);
  });
}

export function checkedStepsOf(names: readonly string[]): string[][] {
  const packs = [...new Set(names.map((name) => packOf(name)))];
  const domains = [...new Set(names.map((name) => domainOf(name)))];
  return [
    ...domains.map((domain) => [WRI, "backtrack", "--domain", domain]),
    ...packs.flatMap((pack) => [
      [`${TUNER}/trend.ts`, "--pack", pack],
      [`${TUNER}/table.ts`, "--name", pack, "--rows", "promotions"],
      [`${READING}/starter-reads.ts`, "--all", "--name", pack],
    ]),
    ...names.map((name) => [`${TUNER}/replay.ts`, "--name", name, "--totals"]),
    [WRI, "findings"],
  ];
}

export function missingRecordSections(record: string, names: readonly string[]): string[][] {
  const sections = record.split(/^## /mu).slice(1);
  return checkedStepsOf(names).filter((words) => {
    const made = sections.filter((each) => (each.split("\n")[0] ?? "").includes(words.join(" ")));
    return !made.some((each) => /^read at .*, exit 0$/mu.test(each));
  });
}

export const recordStep = (owed: number, dir: string): string[] =>
  owed === 0
    ? []
    : [
        `${String(owed)} read(s) of the record across runs are owed, which the primary makes while the lane sessions work: bun ${RECORD_VERB} --out ${dir}`,
      ];

export function recordWith(
  record: string,
  names: readonly string[],
  stand: () => string,
  run: (words: readonly string[]) => Ran,
): { text: string; failed: string[] } {
  const sections = missingRecordSections(record, names).map((words) => {
    const { exitCode, text } = run(words);
    const head = `read at ${stand()}, exit ${exitCode === null ? "none" : String(exitCode)}`;
    const body = ["```text", text.trimEnd(), "```"].join("\n");
    return { words, failed: exitCode !== 0, text: `## \`bun ${words.join(" ")}\`\n\n${head}\n\n${body}` };
  });
  const start = record.trim() === "" ? "# The record across runs" : record.trimEnd();
  return {
    text: `${[start, ...sections.map(({ text }) => text)].join("\n\n")}\n`,
    failed: sections.filter(({ failed }) => failed).map(({ words }) => words.join(" ")),
  };
}

export const VERDICTS = ["confirmed", "plausible", "refuted"] as const;
type Verdict = (typeof VERDICTS)[number];
const FATES = ["repair", "carry", "operator", "none"] as const;
const COLUMNS = ["id", "finding", "lanes", "standing", "owner", "importance", "verdict", "fate"] as const;
const IMPORTANCE = /^I[0-3]$/u;
const NEW = "new";
const PRIMARY = "primary";
const VETTING = "vetting.md";
const REGISTER = join(REFERENCES, "standing-findings.md");
const DATED = /^(\d{4}-\d{2}-\d{2})-/u;

interface Finding {
  readonly id: string;
  readonly verdict: Verdict;
  readonly lanes: readonly string[];
  readonly standing: string;
  readonly owner: string;
  readonly importance: string;
  readonly fate: string;
}

interface Vetted {
  readonly folder: string;
  readonly day: number;
  readonly keyed: boolean;
  readonly findings: readonly Finding[];
}

const FINDING = /lane\d+-[a-z]+\d+|\d+(?:\.\d+)?|primary/gu;
const laneOf = (reference: string) =>
  /^lane(\d+)-/u.exec(reference)?.[1] ?? reference.split(".")[0] ?? reference;
export const plain = (cell = "") => cell.replaceAll(/[*`]/gu, "").trim();
export const firstWord = (cell: string) => /^[a-z]+/u.exec(cell.toLowerCase())?.[0] ?? "";

export const confirmedIn = (vetting: string): string[] =>
  findingsIn(vetting)
    .filter(({ verdict }) => verdict === "confirmed")
    .map(({ id }) => id);

function findingsIn(vetting: string): Finding[] {
  return tablesOf(vetting).flatMap(({ header, rows }) => {
    const columns = header.map((cell) => plain(cell));
    const at = (name: string) => columns.indexOf(name);
    if (at("verdict") === -1) return [];
    const cell = (row: readonly string[], name: string) => (at(name) === -1 ? "" : plain(row[at(name)]));
    return rows.flatMap((row) => {
      const verdict = VERDICTS.find((word) => firstWord(cell(row, "verdict")) === word);
      const id = plain(row[Math.max(at("id"), 0)]).replace(/^vet-/iu, "");
      if (verdict === undefined || id === "") return [];
      return [
        {
          id: `vet-${id}`,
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

export function vettingFaults(
  vetting: string,
  reports: string,
  keys = rowsOf(readFileSync(REGISTER, "utf8"), "key").map(([key = ""]) => key),
): string[] {
  const tables = tablesOf(vetting)
    .map(({ header, rows }) => ({ columns: header.map((cell) => plain(cell)), rows }))
    .filter(({ columns }) => columns.includes("verdict"));
  const missing = COLUMNS.filter((name) => !tables.some(({ columns }) => columns.includes(name)));
  if (tables.length === 0 || missing.length > 0) {
    return [`no findings table with the columns ${COLUMNS.join(", ")} (missing: ${missing.join(", ")})`];
  }
  const found = findingsIn(vetting);
  const rows = tables.reduce((sum, table) => sum + table.rows.length, 0);
  const named = new Set(found.flatMap(({ lanes }) => lanes));
  const counts = new Map(
    [...reports.matchAll(/^- lane (\d+): ok, [a-z ]+, (\d+) findings?,/gmu)].map(([, lane = "", count]) => [
      lane,
      Number(count),
    ]),
  );
  const listed = [
    ...idsOf(reports),
    ...[...reports.matchAll(/^ {2}- (\d+\.\d+), observation/gmu)].map(([, id = ""]) => id),
  ].filter((id) => counts.has(laneOf(id)));
  const counted = [...counts].flatMap(([lane, count]) =>
    listed.some((id) => laneOf(id) === lane)
      ? []
      : Array.from({ length: count }, (_, index) => `${lane}.${String(index + 1)}`),
  );
  const unnamed = [...listed, ...counted].filter((id) => !named.has(id) && !named.has(laneOf(id)));
  const ids = found.map(({ id }) => id);
  const owes = (finding: Finding) => [
    ...(finding.standing === NEW || keys.includes(finding.standing)
      ? []
      : [`standing "${finding.standing}" is neither a key of the register nor "${NEW}"`]),
    ...(finding.lanes.length === 0 ? [`no lane, nor "${PRIMARY}"`] : []),
    ...(finding.verdict !== "confirmed" || IMPORTANCE.test(finding.importance)
      ? []
      : ["no importance (I0 to I3)"]),
    ...(finding.verdict !== "confirmed" || FATES.some((fate) => fate === finding.fate)
      ? []
      : [`no fate (${FATES.join(", ")})`]),
  ];
  return [
    ...(rows === found.length
      ? []
      : [`${String(rows - found.length)} row(s) with no id or no verdict of ${VERDICTS.join(", ")}`]),
    ...ids.filter((id, index) => ids.indexOf(id) !== index).map((id) => `${id} is written twice`),
    ...found.flatMap((finding) => owes(finding).map((fault) => `${finding.id}: ${fault}`)),
    ...(unnamed.length === 0 ? [] : [`no row names the lane findings ${unnamed.join(", ")}`]),
  ];
}

const beside = (counts: readonly (readonly [number, number])[]) =>
  counts.map(([count, of]) => `${String(count)} of ${String(of)}`).join(" | ");

function vettedUnder(root: string): Vetted[] {
  return readdirSync(root).flatMap((folder) => {
    const day = DATED.exec(folder)?.[1];
    const path = join(root, folder, VETTING);
    if (day === undefined || !existsSync(path)) return [];
    const text = readFileSync(path, "utf8");
    const keyed = tablesOf(text).some(({ header }) => header.map((cell) => plain(cell)).includes("standing"));
    return [{ folder, day: Date.parse(`${day}T00:00:00Z`), keyed, findings: findingsIn(text) }];
  });
}

export function findingsLedger(root: string, until: number, days: number): string[] {
  const all = vettedUnder(root);
  const windows = [0, 1].map((back) =>
    all.filter(({ day }) => day <= until - back * days * DAY_MS && day > until - (back + 1) * days * DAY_MS),
  );
  const span = (back: number) =>
    [back + 1, back].map((edge, at) =>
      new Date(until - edge * days * DAY_MS + (1 - at) * DAY_MS).toISOString().slice(0, 10),
    );
  const keyed = windows.map((window) => window.filter((each) => each.keyed));
  const rowsIn = (window: readonly Vetted[]) => window.flatMap(({ findings }) => findings);
  const share = (
    test: (finding: Finding) => boolean,
    among: readonly (readonly Vetted[])[],
    base = (_: Finding) => true,
  ) =>
    beside(
      among.map((window) => [
        rowsIn(window).filter((each) => base(each) && test(each)).length,
        rowsIn(window).filter(base).length,
      ]),
    );
  const holding = (test: (finding: Finding) => boolean) =>
    beside(
      keyed.map((window) => [window.filter(({ findings }) => findings.some(test)).length, window.length]),
    );
  const confirmed = (finding: Finding) => finding.verdict === "confirmed";
  const values = (pick: (finding: Finding) => readonly string[]) =>
    [...new Set(keyed.flatMap((window) => rowsIn(window).flatMap(pick)))]
      .filter((value) => value !== "")
      .toSorted();
  const keys = values(({ standing }) => [standing]).filter((key) => key !== NEW);
  const lanes = values((finding) => finding.lanes.map(laneOf));
  const unrepaired = keys.filter((key) => {
    const [newest = []] = keyed;
    const held = newest.filter(({ findings }) => findings.some(({ standing }) => standing === key));
    return (
      held.length > 1 && !rowsIn(held).some(({ standing, fate }) => standing === key && fate === "repair")
    );
  });
  return [
    `# Vetted findings: ${span(0).join(" to ")} | ${span(1).join(" to ")}`,
    "",
    `investigations with a vetting: ${windows.map((window) => String(window.length)).join(" | ")}, of which with the fixed columns ${keyed.map((window) => String(window.length)).join(" | ")}`,
    ...VERDICTS.map((verdict) => `${verdict}: ${share((finding) => finding.verdict === verdict, windows)}`),
    "",
    "## Standing findings, by the investigations with the fixed columns that hold each",
    "",
    ...keys.map((key) => `- ${key}: ${holding(({ standing }) => standing === key)}`),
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
      (level) => `- ${level}: ${share(({ importance }) => importance === level, keyed, confirmed)}`,
    ),
    ...FATES.map((fate) => `- ${fate}: ${share((finding) => finding.fate === fate, keyed, confirmed)}`),
    "",
    "Confirmed I0 and I1 rows waiting on the operator, newest window:",
    "",
    ...(keyed[0] ?? []).flatMap(({ folder, findings }) =>
      findings
        .filter(
          (finding) =>
            confirmed(finding) && finding.fate === "operator" && ["I0", "I1"].includes(finding.importance),
        )
        .map(({ id, importance }) => `- ${importance}: ${folder} ${id}`),
    ),
    "",
    "## Lanes, by the rows each fed: all | refuted | shared with another lane, newest window",
    "",
    ...lanes.map((lane) => {
      const fed = rowsIn(keyed[0] ?? []).filter((finding) => finding.lanes.map(laneOf).includes(lane));
      const refuted = fed.filter(({ verdict }) => verdict === "refuted").length;
      const shared = fed.filter((finding) => new Set(finding.lanes.map(laneOf)).size > 1).length;
      return `- ${lane}: ${String(fed.length)} | ${String(refuted)} | ${String(shared)}`;
    }),
  ];
}
