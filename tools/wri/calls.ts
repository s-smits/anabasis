/**
 * Which programs each solve's calls ran, per harness and program, apart by what the solve measured:
 *
 *   bun tools/wri/calls.ts --log <log> [--harness <prefix>] [--program <name>] [--command <re>] [--output <re>]
 *   bun tools/wri/calls.ts --log <log> --list (--command <re> | --output <re>) [--harness <prefix>]
 *
 * A built harness's programs are reached through `bash`, so tool names say little. The table counts,
 * per harness, side and program, the calling solves, the calls, host-marked errors, non-zero exits
 * and how the solves ended; a wrapped program counts once under its own name (`callPrograms`), and
 * imports are not traced. `--list` prints one row a matching call, never its text.
 */
import { type CommandArgs, runCommand } from "#skills/main/cli.ts";
import { type CallPrograms, callPrograms } from "#src/kernel/call-programs.ts";
import { eventsOf, type LogEvent, read } from "#src/kernel/log.ts";
import type { Call } from "#src/kernel/trace.ts";
import { capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { asRecord, isString } from "#src/meta/json-shape.ts";
import { logAcross } from "#tools/runs/snapshots.ts";
import { type Index, indexOf, type Solve, TEST } from "./folds.ts";

const USAGE = `usage:
  bun tools/wri/calls.ts --log <log> [--harness <prefix>] [--program <name>] [--command <re>] [--output <re>]
  bun tools/wri/calls.ts --log <log> --list (--command <re> | --output <re>) [--harness <prefix>]`;

const OPTIONS = {
  log: "text",
  harness: "text",
  program: "text",
  command: "text",
  output: "text",
  list: "flag",
} as const;

/** The result text the shell tool ends a failed command's output with. */
const NONZERO = /Command exited with code [1-9]\d*\s*$/;
const SIDE_ORDER = ["practice", "candidate", "reference", "control", "examiner", "other"] as const;
type Side = (typeof SIDE_ORDER)[number];
const SIDE_RANK: ReadonlyMap<string, number> = new Map(SIDE_ORDER.map((side, rank) => [side, rank]));

interface Filters {
  readonly harness: string | null;
  readonly program: string | null;
  readonly command: RegExp | null;
  readonly output: RegExp | null;
}

interface Row {
  readonly solves: Set<string>;
  calls: number;
  erred: number;
  nonzero: number;
}

/** Where a solve stood: practice, the candidate or the reference of its comparison (the reference's
 *  solves hold its A/A control's too, since a solve's start does not tell them apart), both sides
 *  of a one-harness comparison, an Examiner session's reference solve, or none. */
function sidesOf(events: readonly LogEvent[]): (solve: Solve) => Side {
  const sides = new Map(
    eventsOf(events, "comparison.started").flatMap(({ event: { data } }) =>
      isString(data.session) ? [[data.session, data] as const] : [],
    ),
  );
  const exams = new Set(
    eventsOf(events, "exam.started").flatMap(({ event: { data } }) =>
      isString(data.session) ? [data.session] : [],
    ),
  );
  return (solve) => {
    if (solve.side !== TEST) return "other";
    if (solve.comparison === null) return "practice";
    const terms = sides.get(solve.comparison);
    if (terms === undefined) return exams.has(solve.comparison) ? "examiner" : "other";
    if (terms.old === terms.fresh) return "control";
    return solve.harness === terms.fresh ? "candidate" : solve.harness === terms.old ? "reference" : "other";
  };
}

/** How a solve ended, as the comparison counts it: a pass, its side's fail, or a non-result. */
const endOf = (solve: Solve) =>
  solve.outcome === "pass"
    ? "pass"
    : ["fail", "flagged"].includes(solve.outcome ?? "")
      ? "fail"
      : "non-result";

function callsBySolve(index: Index, filters: Filters) {
  const solves = new Map(index.solves.map((solve) => [solve.id, solve]));
  const kept = new Map<string, { readonly call: Call; readonly ran: CallPrograms }[]>();
  for (const each of index.traces) {
    if (each.seat !== "solve" || each.part !== "call") continue;
    const solve = solves.get(each.id);
    if (solve === undefined || (filters.harness !== null && !solve.harness.startsWith(filters.harness))) {
      continue;
    }
    if (filters.command !== null) {
      const command = asRecord(each.args)?.command;
      if (!filters.command.test(isString(command) ? command : capturedJsonStringify(each.args))) continue;
    }
    if (filters.output !== null && !filters.output.test(each.text)) continue;
    const ran = callPrograms(each);
    if (filters.program !== null && !ran.programs.includes(filters.program)) continue;
    let list = kept.get(each.id);
    if (list === undefined) {
      list = [];
      kept.set(each.id, list);
    }
    list.push({ call: each, ran });
  }
  return { solves, kept };
}

export function callRows(events: readonly LogEvent[], filters: Filters): string[] {
  const index = indexOf(events);
  const sideOf = sidesOf(events);
  const { solves, kept } = callsBySolve(index, filters);
  const rows = new Map<string, Row>();
  let unattributed = 0;
  let bash = 0;
  for (const [id, calls] of kept) {
    const solve = solves.get(id);
    if (solve === undefined) continue;
    for (const { call, ran } of calls) {
      unattributed += ran.unattributed;
      bash += call.tool === "bash" ? 1 : 0;
      const counted = new Set(
        ran.programs.filter((one) => filters.program === null || one === filters.program),
      );
      for (const program of counted) {
        const key = `${solve.harness}\u0000${sideOf(solve)}\u0000${program}`;
        const row = rows.get(key) ?? { solves: new Set(), calls: 0, erred: 0, nonzero: 0 };
        row.solves.add(id);
        row.calls += 1;
        row.erred += call.isError ? 1 : 0;
        row.nonzero += NONZERO.test(call.text) ? 1 : 0;
        rows.set(key, row);
      }
    }
  }
  const under = Map.groupBy(index.solves, (solve) => `${solve.harness}\u0000${sideOf(solve)}`);
  const harnesses = [...new Set(index.solves.map(({ harness }) => harness))];
  const ordered = [...rows].toSorted(([one, a], [other, b]) => {
    const [h1 = "", s1 = "", p1 = ""] = one.split("\u0000");
    const [h2 = "", s2 = "", p2 = ""] = other.split("\u0000");
    return (
      harnesses.indexOf(h1) - harnesses.indexOf(h2) ||
      (SIDE_RANK.get(s1) ?? 0) - (SIDE_RANK.get(s2) ?? 0) ||
      b.calls - a.calls ||
      p1.localeCompare(p2)
    );
  });
  const lines = ordered.map(([key, row]) => {
    const [harness = "", side = "", program = ""] = key.split("\u0000");
    const ends = Map.groupBy(
      [...row.solves].flatMap((id) => solves.get(id) ?? []),
      endOf,
    );
    const count = (end: ReturnType<typeof endOf>) => String(ends.get(end)?.length ?? 0);
    return [
      harness.slice(0, 8),
      side,
      String(under.get(`${harness}\u0000${side}`)?.length ?? 0),
      program,
      String(row.solves.size),
      String(row.calls),
      String(row.erred),
      String(row.nonzero),
      `${count("pass")}/${count("fail")}/${count("non-result")}`,
    ].join("\t");
  });
  return [
    "calls: per harness, side and program, the solves under that harness and side, those calling it, its calls, calls the host marked as errors, calls whose result says the command exited non-zero, and how the calling solves ended (pass/fail/non-result, as the comparison counts them); imports are not traced, so a library a script imports counts under the script",
    "harness\tside\tsolves\tprogram\tcalling\tcalls\terred\tnonzero\tpass/fail/non-result",
    ...(lines.length === 0 ? ["no solve call on record passes the filters"] : lines),
    `${String(unattributed)} shell segments in ${String(bash)} bash calls named no program the text shows (a variable or a quoted word), counted under none`,
  ];
}

/** One row a call that passes the filters: never its text. */
function listRows(events: readonly LogEvent[], filters: Filters): string[] {
  const index = indexOf(events);
  const sideOf = sidesOf(events);
  const { solves, kept } = callsBySolve(index, filters);
  const rows = [...kept].flatMap(([id, calls]) => {
    const solve = solves.get(id);
    return calls.map(({ call, ran }) =>
      [
        id,
        solve === undefined ? "?" : sideOf(solve),
        solve?.harness.slice(0, 8) ?? "?",
        call.tool,
        call.isError ? "erred" : "ok",
        ran.programs.join(",") || "-",
      ].join("\t"),
    );
  });
  return [
    `calls: ${String(rows.length)} calls that pass the filters, one a row, without their text`,
    "solve\tside\tharness\ttool\terror\tprograms",
    ...rows,
  ];
}

const regex = (value: string | null) => (value === null ? null : new RegExp(value, "u"));

async function main(args: CommandArgs): Promise<number> {
  const named = args.value("log") ?? args.positionals[0] ?? args.die(USAGE);
  const events = read(await logAcross(named, "record"));
  const filters = {
    harness: args.value("harness"),
    program: args.value("program"),
    command: regex(args.value("command")),
    output: regex(args.value("output")),
  };
  if (args.flag("list") && filters.command === null && filters.output === null) {
    args.die("--list prints a row a call; name --command or --output to choose which");
  }
  const rows = args.flag("list") ? listRows(events, filters) : callRows(events, filters);
  console.log(rows.join("\n"));
  return 0;
}

if (import.meta.main) {
  await runCommand({ name: "calls", usage: USAGE, options: OPTIONS, positionals: [0, 1] }, main);
}
