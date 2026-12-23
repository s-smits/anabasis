import { campaignName } from "#skills/main/logs.ts";
import { printed } from "#skills/main/cli.ts";
import { epochsOf } from "#src/campaign/climb.ts";
import { readCompact } from "#src/kernel/log.ts";
import { endingOf } from "#src/kernel/reports.ts";
import { countBy, DAY_MS, plural, pushTo, textOr } from "#src/meta/text.ts";
import { existsSync, readdirSync, readFileSync, statSync } from "#src/meta/filesystem.ts";
import { capturedJsonParse, parseJsonAs } from "#src/meta/json-runtime.ts";
import { asArray, asRecord, isString } from "#src/meta/json-shape.ts";
import { basename, join, normalize } from "#src/meta/path.ts";
import { compareCodeUnits } from "#src/meta/digest.ts";
import { isCampaign, packOf, type Run } from "../runs/registry.ts";
import { tablesOf, VERDICTS, WRI } from "./findings.ts";

export { WRI };

export interface SynthesisRef {
  readonly folder: string;
  readonly date: string | null;
  readonly summary: string;
  readonly constraint: string | null;
}

export const SYNTHESIS = "synthesis.md";
export const VETTING = "vetting.md";
export const REPORTS = "reports.md";
export const LAUNCH = "launch.json";
export const INVESTIGATION = "investigation.json";
export const SHARED = "shared-instructions.md";
export const OVERVIEW = "overview.md";
export const DEBRIEFS = join("debriefs", "INDEX.md");

const INDEX = "INDEX.md";
const QUOTE = 300;
const NAMES_SHOWN = 3;
const RECENT_DAYS = 14;
const DATE = /(\d{4})-?(\d{2})-?(\d{2})/u;
const STAND_INS = [/^synthesis\.md$/u, /^ab-synthesis\.md$/u, /^review.*\.md$/u];
const WORDS = new RegExp(`\\b(${VERDICTS.join("|")})\\b`, "u");

const textAt = (path: string): string | null => (existsSync(path) ? readFileSync(path, "utf8") : null);

export const manifests = (dir: string) =>
  readdirSync(dir).filter((file) => /^launch(?:-\d+)*\.json$/u.test(file));

export const sessionsOwed = (dir: string) =>
  manifests(dir)
    .flatMap(
      (file) =>
        parseJsonAs<{ sessions: { name: string; task: string; ownedPaths?: string[] }[] }>(
          readFileSync(join(dir, file), "utf8"),
        ).sessions,
    )
    .filter(({ ownedPaths = [] }) => ownedPaths.length === 0 || ownedPaths.some((path) => !existsSync(path)));

export const debriefed = (dir: string): boolean =>
  textAt(join(dir, DEBRIEFS))?.includes(" | completed | ") === true;

export const debriefStep = (dir: string): string[] | null =>
  debriefed(dir) || existsSync(join(dir, SYNTHESIS))
    ? null
    : [
        "paid, for the primary: ask each agent of the run what held it back, on the backend the operator approves; --dry-run is free",
        `  bun ${WRI} debrief --out ${dir}`,
      ];

const isDir = (path: string): boolean => statSync(path).isDirectory();
const dateOf = (name: string): string | null => {
  const [, y, m, d] = DATE.exec(name) ?? [];
  return y === undefined ? null : `${y}-${m ?? ""}-${d ?? ""}`;
};

function sectionMatch(markdown: string, test: (heading: string) => boolean): string | null {
  const lines = markdown.replaceAll(/<!--[\s\S]*?-->/gu, "").split("\n");
  const from = lines.findIndex((l) => l.startsWith("## ") && test(l.slice(3)));
  if (from === -1) {
    return null;
  }
  const rest = lines.slice(from + 1);
  const end = rest.findIndex((l) => l.startsWith("## "));
  return (end === -1 ? rest : rest.slice(0, end)).join("\n");
}

function firstSentence(section: string): string | null {
  const para = section
    .split(/\n\s*\n/u)
    .map((s) => s.trim())
    .find((s) => s !== "" && !/^(?:#|\||```|>)/u.test(s));
  if (para === undefined) {
    return null;
  }
  const line = para.replaceAll(/\s+/gu, " ");
  const sentence = /^.*?[.!?][*`"')\]]*(?=\s+[A-Z(`*"[]|$)/u.exec(line)?.[0] ?? line;
  return (sentence.length > QUOTE ? `${sentence.slice(0, QUOTE).trimEnd()}…` : sentence).replaceAll(
    "|",
    String.raw`\|`,
  );
}

function campaignLogsOf(dir: string): string[] {
  const json = textAt(join(dir, INVESTIGATION));
  const read = asRecord(json === null ? null : capturedJsonParse(json));
  const listed = [read?.logs, read?.peers].flatMap((e) => asArray(e));
  return [...new Set([read?.log, ...listed].filter(isString).map(normalize))];
}

function counted(counts: Readonly<Record<string, number>> | null): string {
  const rows = Object.entries(counts ?? {});
  return rows.length === 0
    ? "none"
    : rows
        .toSorted(([a, x], [b, y]) => y - x || compareCodeUnits(a, b))
        .map(([k, v]) => `${k} ${String(v)}`)
        .join(", ");
}

function entryOf(root: string, folder: string) {
  const dir = join(root, folder);
  const names = readdirSync(dir).toSorted((a, b) => compareCodeUnits(basename(b, ".md"), basename(a, ".md")));
  const summary = STAND_INS.flatMap((re) => names.find((n) => re.test(n)) ?? [])[0] ?? null;
  const [synthesis, vetting, reports] = [
    summary === null ? null : textAt(join(dir, summary)),
    textAt(join(dir, VETTING)),
    textAt(join(dir, REPORTS)),
  ];
  const binding = synthesis === null ? null : sectionMatch(synthesis, (h) => /binding constraint/iu.test(h));
  const title = summary === SYNTHESIS ? undefined : /^# (.+)$/mu.exec(synthesis ?? "")?.[1];
  const constraint =
    binding === null
      ? title === undefined
        ? null
        : `title: ${firstSentence(title) ?? ""}`
      : firstSentence(binding);
  const table3 =
    synthesis === null
      ? undefined
      : tablesOf(sectionMatch(synthesis, (h) => h.startsWith("3.")) ?? "").find(({ header }) =>
          header.includes("outcome"),
        );
  const findings =
    table3 === undefined
      ? null
      : countBy(
          table3.rows,
          (r) => /[a-z-]+/u.exec((r[table3.header.indexOf("outcome")] ?? "").toLowerCase())?.[0] ?? "blank",
        );
  const vetWords =
    vetting === null
      ? []
      : tablesOf(vetting).flatMap(({ header, rows }) => {
          const col = header.findIndex((c) => /^(?:verdict|resolution)\b/u.test(c));
          return col === -1 ? [] : rows.flatMap((r) => WORDS.exec((r[col] ?? "").toLowerCase())?.[1] ?? []);
        });
  const laneLines = (reports ?? "").split("\n").filter((l) => l.startsWith("- lane "));
  const lanesDir = join(dir, "lanes");
  const laneCount =
    laneLines.length > 0
      ? laneLines.length
      : existsSync(lanesDir)
        ? readdirSync(lanesDir).filter((f) => f.endsWith("-report.md")).length
        : 0;
  const files = [
    ...(summary === null ? [] : [basename(summary, ".md")]),
    ...(vetting === null ? [] : ["vetting"]),
    ...(reports === null ? [] : ["reports"]),
    ...(laneCount === 0 ? [] : [plural(laneCount, "lane")]),
  ];
  const parsed =
    synthesis === null && vetting === null
      ? reports === null
        ? "no synthesis or vetting"
        : "lanes collected, not synthesised"
      : constraint !== null && (vetting === null || vetWords.length > 0)
        ? "read whole"
        : "read in part";
  const logs = campaignLogsOf(dir);
  return {
    folder,
    date: dateOf(folder),
    campaigns: [...new Set(logs.map(campaignName))],
    logs,
    multiCampaign: logs.length > 1,
    summary,
    constraint,
    findings,
    vetting: vetWords.length === 0 ? null : countBy(vetWords, (w) => w),
    files,
    parsed,
  };
}

export function synthesesByCampaign(root: string): Map<string, SynthesisRef> {
  const found = new Map<string, SynthesisRef>();
  if (!existsSync(root)) {
    return found;
  }
  for (const folder of readdirSync(root)
    .filter((n) => !n.startsWith(".") && isDir(join(root, n)))
    .toSorted((a, b) => compareCodeUnits(b, a))) {
    const e = entryOf(root, folder);
    if (e.summary === null) {
      continue;
    }
    const constraint = e.multiCampaign ? null : e.constraint;
    for (const c of e.campaigns) {
      if (!found.has(c)) {
        found.set(c, { folder: e.folder, date: e.date, summary: e.summary, constraint });
      }
    }
  }
  return found;
}

export function investigationEntries(root: string) {
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((n) => !n.startsWith(".") && n !== INDEX && isDir(join(root, n)))
    .map((f) => entryOf(root, f))
    .toSorted((a, b) => compareCodeUnits(b.date ?? "", a.date ?? "") || compareCodeUnits(b.folder, a.folder));
}

export function investigationIndex(
  root: string,
  { runs, now }: { readonly runs: readonly Run[]; readonly now: number },
) {
  const entries = investigationEntries(root);
  const parsed = countBy(entries, ({ parsed: p }) => p);
  const formatCampaigns = (campaigns: readonly string[]) =>
    campaigns.length === 0
      ? "none named"
      : Object.entries(Object.groupBy(campaigns, packOf))
          .map(
            ([g, ns = []]) =>
              `${g}: ${ns
                .slice(0, NAMES_SHOWN)
                .map((n) => `\`${n}\``)
                .join(", ")}${ns.length > NAMES_SHOWN ? ` +${String(ns.length - NAMES_SHOWN)}` : ""}`,
          )
          .join("; ");
  const constraintOf = (e: ReturnType<typeof entryOf>) =>
    e.constraint ?? (e.summary === null ? "no synthesis" : "no binding constraint section");
  const byGroup = new Map<string, ReturnType<typeof entryOf>[]>();
  for (const e of entries.toReversed()) {
    for (const g of new Set(e.campaigns.map(packOf))) {
      pushTo(byGroup, g, e);
    }
  }
  const since = now - RECENT_DAYS * DAY_MS;
  const moved = runs
    .flatMap((run) => {
      if (
        !isCampaign(run) ||
        run.seed === true ||
        (statSync(run.path, { throwIfNoEntry: false })?.mtimeMs ?? 0) < since
      ) {
        return [];
      }
      const where =
        run.archived === undefined ? `worktree \`${basename(run.tree)}\`` : `archive, ${run.archived}`;
      const invs = entries
        .filter(({ campaigns }) => campaigns.includes(run.name))
        .map(({ folder }) => `\`${folder}\``);
      try {
        const events = readCompact(run.path);
        const last = events.at(-1);
        if (last === undefined || Date.parse(last.at) < since) {
          return [];
        }
        const epochs = epochsOf(events, false);
        return [
          [
            last.at.slice(0, 10),
            `\`${run.name}\``,
            where,
            endingOf(events) ?? "no ending",
            `${String(epochs.filter((e) => e.promoted !== null).length)}, ${String(epochs.filter((e) => e.confirmed === true).length)} confirmed`,
            textOr(invs.slice(0, NAMES_SHOWN).join(", "), "none"),
          ],
        ];
      } catch {
        return [
          [
            "unreadable",
            `\`${run.name}\``,
            where,
            "unreadable log",
            "unknown",
            textOr(invs.slice(0, NAMES_SHOWN).join(", "), "none"),
          ],
        ];
      }
    })
    .toSorted(([a = "", x = ""], [b = "", y = ""]) => compareCodeUnits(b, a) || compareCodeUnits(x, y));
  const text = [
    "# Whole-run investigations",
    "",
    `${plural(entries.length, "folder")}: ${counted(parsed)}.`,
    "",
    printed(
      ["date", "folder", "campaigns", "binding constraint", "findings by outcome", "vetting", "files"],
      entries.map((e) => [
        e.date ?? "undated",
        `\`${e.folder}\``,
        formatCampaigns(e.campaigns),
        constraintOf(e),
        counted(e.findings),
        counted(e.vetting),
        `${textOr(e.files.join(", "), "notes only")}; ${e.parsed}`,
      ]),
    ),
    "",
    "## By campaign group",
    "",
    ...[...byGroup.entries()]
      .toSorted(([a], [b]) => compareCodeUnits(a, b))
      .map(
        ([g, list]) =>
          `### ${g} (${plural(list.length, "investigation")})\n\n${list.map((e) => `- ${e.date ?? "undated"} \`${e.folder}\`: ${constraintOf(e)}`).join("\n")}`,
      ),
    "",
    `## Runs of the last ${String(RECENT_DAYS)} days`,
    "",
    printed(["last event", "campaign", "where", "ending", "promotions", "investigations"], moved),
    "",
  ].join("\n");
  return { text, parsed, rows: { investigations: entries.length, runs: moved.length } };
}
