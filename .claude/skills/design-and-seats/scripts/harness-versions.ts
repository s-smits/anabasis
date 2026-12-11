#!/usr/bin/env bun
import { runCommand } from "#skills/main/cli.ts";
import type { CommandArgs } from "#skills/main/cli.ts";
import { short } from "#src/campaign/move.ts";
import { DIGEST, namesOf } from "#src/campaign/names.ts";
import { campaignOf } from "#src/campaign/summary.ts";
import type { CampaignStep } from "#src/campaign/summary.ts";
import { nonblankLines } from "#src/harness/files.ts";
import { openHarness, pathsUnder, treeContent } from "#src/harness/open.ts";
import { formatHarnessInventory, harnessInventory } from "#src/harness/programs.ts";
import type { HarnessInventory } from "#src/harness/programs.ts";
import { writeStarter } from "#src/harness/starter.ts";
import { read } from "#src/kernel/log.ts";
import type { LogEvent } from "#src/kernel/log.ts";
import {
  AGENT_DIR,
  BYTECODE,
  GENERATED_TOOLS_FILE,
  GUIDE_FILE,
  TOOLS_SPEC_FILE,
} from "#src/meta/bundle-layout.ts";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "#src/meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { asRecord, isNumber, isString } from "#src/meta/json-shape.ts";
import { tmpdir } from "#src/meta/os.ts";
import { dirname, join } from "#src/meta/path.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { resolveCheckpoint } from "#tools/campaign/campaign.ts";
import { logAcross } from "#tools/runs/snapshots.ts";
import { diffOf as lineDiff, madeOf, writtenIn } from "#tools/wri/trajectory.ts";

const USAGE = `usage:
  bun .claude/skills/design-and-seats/scripts/harness-versions.ts <log | campaign folder | name> [--blind] [--json]
  bun .claude/skills/design-and-seats/scripts/harness-versions.ts <log | campaign folder | name> --diff <harness> [--against <harness>] [--files | --lines]
  bun .claude/skills/design-and-seats/scripts/harness-versions.ts <log | campaign folder | name> --chain [--lines]

<harness> is starter, promoted, latest, a whole digest, a prefix of 8 or more of its characters, or its
unambiguous letter. --against defaults to the parent the log records. --files adds a line a written file
that moved; --lines prints the moved lines themselves. --chain reads every kept version against its kept
parent, file by file, and prints no comparison, reading or promotion.`;

const OPTIONS = {
  json: "flag",
  blind: "flag",
  diff: "text",
  against: "text",
  files: "flag",
  lines: "flag",
  chain: "flag",
} as const;
const PREFIX = /^[0-9a-f]{8,63}$/u;
const TOOL_TREE = ".toolchain";
const GUIDE = `${AGENT_DIR}${GUIDE_FILE}`;
const PARTS: ReadonlySet<string> = new Set([GUIDE, TOOLS_SPEC_FILE, GENERATED_TOOLS_FILE]);
type Depth = "counts" | "files" | "lines";

interface Parts {
  readonly guide: number | null;
  readonly presets: readonly string[];
  readonly tools: readonly string[];
  readonly module: number;
  readonly toolTree: { readonly files: number; readonly bytes: number; readonly linked: boolean } | null;
  readonly inventory: HarnessInventory | null;
  readonly other: readonly string[];
}
export interface Version {
  readonly digest: string;
  readonly kept: boolean;
  readonly opens: string | null;
  readonly made: string;
  readonly parent: string | null;
  readonly turns: string | null;
  readonly roles: readonly string[];
  readonly promoted: readonly string[];
  readonly sessions: readonly string[];
  readonly compared: readonly string[];
  readonly parts: Parts | null;
}
interface Keeping {
  readonly log: string;
  readonly states: string;
}

const lines = (text: string | null): string[] =>
  text === null ? [] : text.split("\n").filter((l) => l.trim() !== "");
const own = async (dir: string, part: string): Promise<string | null> => {
  const file = join(dir, part);
  return existsSync(file) && lstatSync(file).isFile() ? await Bun.file(file).text() : null;
};
const opensAs = async (dir: string, digest: string): Promise<string> =>
  await openHarness(dir).then(
    (h) => (h.digest === digest ? "as kept" : `as ${short(h.digest)}, not as kept`),
    (error: unknown) => `refused: ${errorMessage(error)}`,
  );

async function starterDigest(): Promise<string> {
  const scratch = mkdtempSync(join(tmpdir(), "ana-harness-audit-"));
  try {
    writeStarter(scratch);
    return (await openHarness(scratch)).digest;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function partsOf(dir: string): Promise<Parts> {
  const spec = asRecord(capturedJsonParse((await own(dir, TOOLS_SPEC_FILE)) ?? "null"));
  const inv = harnessInventory(dir);
  const rows = Array.isArray(spec?.tools) ? spec.tools : [];
  return {
    guide: inv?.guideLines ?? null,
    presets: Array.isArray(spec?.presets) ? spec.presets.filter(isString) : [],
    tools: rows.flatMap((row) => {
      const name = asRecord(row)?.name;
      return isString(name) ? [name] : [];
    }),
    module: nonblankLines((await own(dir, GENERATED_TOOLS_FILE)) ?? ""),
    toolTree:
      inv === null || (inv.treeFiles === 0 && !inv.linked && !existsSync(join(dir, TOOL_TREE)))
        ? null
        : { files: inv.treeFiles, bytes: inv.treeBytes, linked: inv.linked },
    inventory: inv,
    other: pathsUnder(dir).filter(
      (p) =>
        !PARTS.has(p) &&
        p !== TOOL_TREE &&
        !p.startsWith(`${TOOL_TREE}/`) &&
        !lstatSync(join(dir, p)).isDirectory(),
    ),
  };
}

function measured(steps: readonly CampaignStep[], digest: string) {
  return {
    sessions: steps.flatMap((s) => {
      if (s.step !== "builder" || s.parent !== digest) return [];
      const left =
        s.changed && s.harness !== null
          ? `left ${short(s.harness)}${s.ended === null ? " so far" : ""}`
          : "left it as it was";
      const end = s.ended === null && s.cut ? ", cut" : s.ended === null ? ", open" : "";
      return [`${s.id}: ${s.practiceSolves} practice solves, ${s.fails} counted fails, ${left}${end}`];
    }),
    compared: steps.flatMap((s) => {
      if (s.step !== "comparison" || (s.old !== digest && s.fresh !== digest)) return [];
      const fresh = s.fresh === digest;
      const tally =
        s.tally === null ? "" : ` (${s.tally.wins} won, ${s.tally.losses} lost, ${s.tally.ties} tied)`;
      return [
        `${s.id} as the ${fresh ? "new harness" : "reference"} against ${short(fresh ? s.old : s.fresh)}: ${s.reading ?? (s.cut ? "cut before its report" : "no report yet")}${tally}`,
      ];
    }),
  };
}

function turnsOf(events: readonly LogEvent[], digest: string): string | null {
  const at = events.findIndex(
    ({ kind, data }) =>
      (kind === "build.checkpoint" && data.harness === digest) ||
      (kind === "harness.version" && data.version === digest),
  );
  const session = events[at]?.data.session;
  if (!isString(session)) return null;
  const from = events
    .slice(0, at)
    .findLastIndex(
      ({ kind, data }) =>
        data.session === session && (kind === "build.checkpoint" || kind === "build.started"),
    );
  const turns = events
    .slice(from + 1, at)
    .flatMap(({ kind, data }) =>
      kind === "build.turn" && data.session === session && isNumber(data.turn) ? [data.turn] : [],
    );
  return turns.length === 0
    ? null
    : `${session}{${String(Math.min(...turns))}-${String(Math.max(...turns))}}`;
}

export async function versionsOf(
  keeping: Keeping,
  detail: "opened" | "named" = "opened",
): Promise<Version[]> {
  const whole = detail === "opened";
  const events = read(keeping.log);
  const [{ steps, reference, latest }, starter] = [campaignOf(events), await starterDigest()];
  const states = existsSync(keeping.states)
    ? readdirSync(keeping.states)
        .filter((e) => DIGEST.test(e))
        .toSorted()
    : [];
  const digests = [
    ...new Set([...(states.includes(starter) ? [starter] : []), ...namesOf(events).keys(), ...states]),
  ];
  return await Promise.all(
    digests.map(async (digest): Promise<Version> => {
      const [dir, kept] = [join(keeping.states, digest), states.includes(digest)];
      return {
        digest,
        kept,
        opens: kept && whole ? await opensAs(dir, digest) : null,
        ...madeOf(events, digest, starter),
        turns: turnsOf(events, digest),
        roles: [
          ...(digest === starter ? ["starter"] : []),
          ...(digest === (reference ?? starter) ? ["reference"] : []),
          ...(digest === (latest ?? starter) ? ["latest"] : []),
        ],
        promoted: events.flatMap(({ at, kind, data }) =>
          kind === "harness.promoted" && data.harness === digest ? [at] : [],
        ),
        ...measured(steps, digest),
        parts: kept && whole ? await partsOf(dir) : null,
      };
    }),
  );
}

function lineMoves(before: string | null, after: string | null) {
  const counts = new Map<string, number>();
  for (const l of lines(before)) counts.set(l, (counts.get(l) ?? 0) + 1);
  let added = 0;
  for (const l of lines(after)) {
    const left = counts.get(l) ?? 0;
    if (left > 0) counts.set(l, left - 1);
    else added += 1;
  }
  return { added, removed: [...counts.values()].reduce((s, left) => s + left, 0) };
}

const churn = (before: string | null, after: string | null) => {
  const { added, removed } = lineMoves(before, after);
  return `${lines(before).length} to ${lines(after).length} nonblank lines, +${added} -${removed}`;
};

const entries = (dir: string, only: (p: string) => boolean): Map<string, string> =>
  existsSync(dir)
    ? new Map(
        treeContent(realpathSync(dir)).flatMap(({ path, mode, content }) =>
          content === null || BYTECODE.test(path) || !only(path)
            ? []
            : [[path, `${mode}:${content}`] as const],
        ),
      )
    : new Map<string, string>();

const moved = (before: Map<string, string>, after: Map<string, string>) => ({
  added: [...after.keys()].filter((p) => !before.has(p)),
  removed: [...before.keys()].filter((p) => !after.has(p)),
  changed: [...after].flatMap(([p, c]) => (before.has(p) && before.get(p) !== c ? [p] : [])),
});

function authored(state: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const [path, file] of writtenIn(state)) {
    if (path === "guide") found.set(GUIDE, file);
    else if (!BYTECODE.test(path)) found.set(`${TOOL_TREE}/${path}`, file);
  }
  for (const part of [TOOLS_SPEC_FILE, GENERATED_TOOLS_FILE]) {
    const file = join(state, part);
    if (existsSync(file) && lstatSync(file).isFile()) found.set(part, file);
  }
  return new Map([...found].toSorted(([a], [b]) => a.localeCompare(b)));
}

async function movesAt(parent: string, child: string, depth: Depth): Promise<string[]> {
  if (depth === "lines") return lineDiff(parent, child, authored);
  const [old, fresh] = await Promise.all([partsOf(parent), partsOf(child)]);
  const tree = moved(
    entries(join(parent, TOOL_TREE), () => true),
    entries(join(child, TOOL_TREE), () => true),
  );
  const roots = [...new Set([...tree.added, ...tree.removed, ...tree.changed].map((p) => p.split("/")[0]))];
  const outside = (p: string) => !PARTS.has(p) && p !== TOOL_TREE && !p.startsWith(`${TOOL_TREE}/`);
  const other = moved(entries(parent, outside), entries(child, outside));
  const named = (list: readonly string[]) => (list.length === 0 ? "none" : list.join(", "));
  const gone = (list: readonly string[], from: readonly string[]) => list.filter((e) => !from.includes(e));
  const counts = [
    `guide: ${churn(await own(parent, GUIDE), await own(child, GUIDE))}`,
    `spec: presets ${named(old.presets)} to ${named(fresh.presets)}; tools added ${named(gone(fresh.tools, old.tools))}, removed ${named(gone(old.tools, fresh.tools))}`,
    `tools.ts: ${churn(await own(parent, GENERATED_TOOLS_FILE), await own(child, GENERATED_TOOLS_FILE))}`,
    `${TOOL_TREE}: ${old.toolTree?.files ?? 0} to ${fresh.toolTree?.files ?? 0} files, +${tree.added.length} -${tree.removed.length} changed ${tree.changed.length}${roots.length === 0 ? "" : `, under ${roots.join(", ")}`}`,
    `other files: added ${named(other.added)}; removed ${named(other.removed)}; changed ${named(other.changed)}`,
  ];
  if (depth !== "files") return counts;
  const [oldA, freshA] = [authored(parent), authored(child)];
  const rows = (
    await Promise.all(
      [...new Set([...oldA.keys(), ...freshA.keys()])].toSorted().map(async (path) => {
        const [b, a] = await Promise.all(
          [oldA.get(path), freshA.get(path)].map(async (f) =>
            f === undefined ? null : await Bun.file(f).text(),
          ),
        );
        if (b === a) return [];
        const { added, removed } = lineMoves(b ?? null, a ?? null);
        return [
          `${path}  ${b === null ? "added" : a === null ? "removed" : "changed"}  +${added} -${removed}`,
        ];
      }),
    )
  ).flat();
  return [...counts, "written files that moved:", ...(rows.length === 0 ? ["no written file moved"] : rows)];
}

const printed = (v: Version): string[] => {
  const { parts } = v;
  const tree = parts?.toolTree;
  return [
    `${v.digest}  ${v.kept ? `kept, opens ${String(v.opens)}` : "not kept under states/"}${v.roles.map((r) => `  [${r}]`).join("")}`,
    `  made: ${v.made}`,
    ...(v.turns === null ? [] : [`  made in Builder turns ${v.turns} (grab-traces.ts Builder:${v.turns})`]),
    ...(parts === null
      ? []
      : [
          `  parts: ${parts.inventory === null ? `guide ${parts.guide === null ? "none" : `${parts.guide} lines`}` : formatHarnessInventory(parts.inventory)}; presets ${parts.presets.join(", ") || "none"}${parts.tools.length === 0 ? "" : `; ${parts.tools.length} tools of its own`}${parts.module === 0 ? "" : `; tools.ts ${parts.module} lines`}; ${TOOL_TREE} ${tree ? `${tree.files} files, ${Math.round(tree.bytes / 1024)} KiB${tree.linked ? ", a link" : ""}` : "none"}${parts.other.length === 0 ? "" : `; other ${parts.other.join(", ")}`}`,
        ]),
    ...v.sessions.map((l) => `  session ${l}`),
    ...v.compared.map((l) => `  comparison ${l}`),
    ...v.promoted.map((at) => `  promoted at ${at}`),
  ];
};

async function againstParent(
  { digest, kept, parent }: Version,
  states: string,
  depth: Depth,
): Promise<string[]> {
  if (!kept || parent === null || !existsSync(join(states, parent))) return [];
  return [
    `  against ${short(parent)}:`,
    ...(await movesAt(join(states, parent), join(states, digest), depth)).map((l) => `    ${l}`),
  ];
}

async function main(args: CommandArgs): Promise<number> {
  const log = await logAcross(args.positionals[0] ?? args.die(USAGE));
  if (!existsSync(log)) args.die(`${log} does not exist`);
  const keeping = { log, states: join(dirname(log), "states") };
  const versions = await versionsOf(
    keeping,
    !args.flag("chain") && args.value("diff") === null ? "opened" : "named",
  );
  if (args.flag("files") && args.flag("lines")) args.die("--files and --lines are two depths; name one");
  const depth: Depth = args.flag("lines") ? "lines" : args.flag("files") ? "files" : "counts";
  if (args.flag("chain")) {
    if (args.value("diff") !== null || args.flag("json")) {
      args.die("--chain reads every version; it takes no --diff or --json");
    }
    const shown = (
      await Promise.all(
        versions.map(async (v) => {
          const moves = await againstParent(v, keeping.states, depth === "lines" ? "lines" : "files");
          return moves.length === 0
            ? []
            : [
                `${short(v.digest)}  made: ${v.made}${v.turns === null ? "" : `, Builder turns ${v.turns}`}`,
                ...moves,
              ];
        }),
      )
    ).flat();
    console.log((shown.length === 0 ? ["no kept version has a kept parent on record"] : shown).join("\n"));
    return 0;
  }
  const asked = args.value("diff");
  if (asked === null) {
    if (args.value("against") !== null) args.die("--against is read with --diff");
    const blind = args.flag("blind");
    const shown = blind
      ? versions.map((v) => ({
          ...v,
          roles: v.roles.filter((r) => r === "starter"),
          sessions: [],
          compared: [],
          promoted: [],
        }))
      : versions;
    if (args.flag("json")) {
      console.log(capturedJsonStringify({ ...keeping, versions: shown }, null, 2));
      return 0;
    }
    console.log(
      (
        await Promise.all(
          shown.map(async (v) => [
            ...printed(v),
            ...(blind ? await againstParent(v, keeping.states, depth) : []),
          ]),
        )
      )
        .flat()
        .join("\n"),
    );
    return 0;
  }
  if (args.flag("json")) args.die("--json is for the list; --diff prints its lines");
  const named = async (flag: string, harness: string) => {
    if (harness.startsWith("programs-of:")) {
      args.die(
        `${flag} takes no control: the command that compares one makes it (tools/campaign/checkpoint.ts)`,
      );
    }
    const role = harness === "promoted" ? "reference" : harness;
    const digest = versions.find((v) => v.roles.includes(role))?.digest;
    if (digest === undefined && ["starter", "reference", "latest"].includes(role)) {
      args.die(`${flag} ${harness} names the starter, which this campaign keeps no state of`);
    }
    const whole =
      digest ??
      (() => {
        if (!PREFIX.test(harness)) return harness;
        const begun = versions.filter(({ digest: d }) => d.startsWith(harness)).map(({ digest: d }) => d);
        if (begun.length > 1) {
          args.die(`${flag} ${harness} begins ${String(begun.length)} digests: ${begun.join(", ")}`);
        }
        return begun[0] ?? harness;
      })();
    if (!versions.some((v) => v.kept && v.digest === whole)) {
      return { ...(await resolveCheckpoint(keeping, flag, whole)), notes: [] };
    }
    const dir = join(keeping.states, whole);
    const opens = await opensAs(dir, whole);
    const note = `${short(whole)} opens ${opens}; read as its files stand here (a copy of a campaign leaves out what its harness installed)`;
    return { dir, digest: whole, notes: opens === "as kept" ? [] : [note] };
  };
  const child = await named("--diff", asked);
  const parent = args.value("against") ?? versions.find((v) => v.digest === child.digest)?.parent;
  if (parent === null || parent === undefined) {
    return args.die(
      `${short(child.digest)} has no parent on record; name the harness to read it against with --against`,
    );
  }
  const against = await named("--against", parent);
  const shown = [...child.notes, ...against.notes, ...(await movesAt(against.dir, child.dir, depth))];
  console.log([`${child.digest} against ${against.digest}`, ...shown.map((l) => `  ${l}`)].join("\n"));
  return 0;
}

if (import.meta.main) {
  await runCommand({ name: "harness-versions", usage: USAGE, options: OPTIONS, positionals: 1 }, main);
}
