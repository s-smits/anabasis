/**
 * Dispatcher for `bun run runs <verb>`, across every campaign log in the repository's worktrees
 * (`registry.ts`). A bare `bun run runs` lists `GROUPS` and the universal flags (`EVERY`). Each
 * verb's usage is owned by its module's header comment, which `--help` parses (`usageOf`). Verbs
 * naming a campaign held on another host are forwarded there (`routed`, `holds`).
 */
import { readFileSync } from "#src/meta/filesystem.ts";
import { asRecord, isString } from "#src/meta/json-shape.ts";
import { join } from "#src/meta/path.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import { hasText } from "#src/meta/text.ts";
import { hasLocalCluster, type Host } from "./host-config.ts";
import { HERE, KEEPING, Misused, NAMING, ownArgs } from "./registry.ts";

interface Verb {
  readonly run: (args: readonly string[]) => Promise<void> | void;
  readonly file: string;
  readonly says: string;
  readonly usage?: readonly string[];
}

/** Verbs whose own option parser handles `--here` beyond merely suppressing remote queries. */
const READS_HERE: ReadonlySet<string | undefined> = new Set(["active", "hosts", "keep", "pulse"]);
const HELP: ReadonlySet<string> = new Set(["", "help", "--help", "-h"]);
/** Universal flags and conventions displayed beneath the verb groups. */
const EVERY = [
  ["<verb> --help", "its usage; `help <verb> ...` prints several, and `help all` every verb's"],
  [
    KEEPING,
    `this machine alone, asking no other host, as \`on ${HERE} <verb>\`; ${[...READS_HERE].join(", ")} read it for themselves`,
  ],
  ["--yes", "a verb that takes it says what it would do, and does it only with this"],
  ["<name>", `${[...NAMING].join(", ")} act on the host that holds the run they name`],
] as const;

const verbOf = (run: Verb["run"], file: string, says: string, usage?: readonly string[]): Verb =>
  usage === undefined ? { run, file, says } : { run, file, says, usage };
const LOCAL_USAGE = [
  "bun run runs local [status|health] [--url <url>] [--ctl <path>] [--timeout <sec>] [--json]",
  "bun run runs local start|restart [--max-concurrency <n>] [--max-batch-size <n>] [--max-ring-inflight <n>] [--default-min-cum-prob <f>] [--http-port <n>] [--no-mtp] [--wait] [--wait-seconds <n>] [--ctl <path>] [--url <url>] [--yes]",
  "bun run runs local stop [--ctl <path>] [--yes]",
  "bun run runs local config [--max-concurrency <n>] [--max-batch-size <n>] [--max-ring-inflight <n>] [--min-cum-prob <f>] [--lookup|--no-lookup] [--url <url>] [--timeout <sec>] [--json]",
  "bun run runs local chat|prompt [<prompt>...] [--system <text>] [--model <id>] [--max-tokens <n>] [--temperature <f>] [--draft-k <n>] [--min-cum-prob <f>] [--lookup|--no-lookup] [--no-int8] [--no-int8-h] [--no-stream] [--no-metrics] [--json] [--url <url>] [--timeout <sec>]",
  "bun run runs local bench|conc [<prompt>...] [-n|--concurrency <n>] [--max-tokens <n>] [--temperature <f>] [--draft-k <n>] [--min-cum-prob <f>] [--lookup|--no-lookup] [--no-int8] [--no-int8-h] [--no-chat-template] [--json] [--url <url>] [--timeout <sec>]",
  "bun run runs local parity|sweep [--prompt <text>] [--max-tokens <n>] [--draft-k <n>] [--json] [--url <url>] [--timeout <sec>]",
] as const;
const MANAGE_FILE = "manage.ts";
const SNAPSHOTS_FILE = "snapshots.ts";
const manage = () => import("./manage.ts");
const moveMod = () => import("./move.ts");
const pulseMod = () => import("./pulse.ts");
const loginsMod = () => import("./logins.ts");
const benchMod = () => import("./bench.ts");
const viewMod = () => import("./view.ts");
const watchMod = () => import("./watch.ts");
const snapshotsMod = () => import("./snapshots.ts");

/** Every verb with its handler, usage-owning file and one-line description. Handlers load their
 *  module lazily, so one verb never parses another's. */
const GROUPS = {
  "a run's life": {
    fresh: verbOf(
      (a) => import("./fresh.ts").then((m) => m.fresh(a)),
      "fresh.ts",
      "start a measured campaign from a blank project, in a worktree of its own",
    ),
    launch: verbOf(
      (a) => manage().then((m) => m.launch(a)),
      MANAGE_FILE,
      "start the campaign command under a new name, in this worktree",
    ),
    continue: verbOf(
      (a) => manage().then((m) => m.continueRun(a)),
      MANAGE_FILE,
      "run a stopped campaign again from its log, on its kept flags",
    ),
    keep: verbOf(
      (a) => import("./keep.ts").then((m) => m.keep(a)),
      "keep.ts",
      "attach a keeper, which a run on a numbered login gets by itself, to go on across logins",
    ),
    pause: verbOf(
      (a) => manage().then((m) => m.pause(a)),
      MANAGE_FILE,
      "stop a campaign at the next clean point after an event",
    ),
    move: verbOf(
      (a) => moveMod().then((m) => m.move(a)),
      "move.ts",
      "pause a campaign, take it to another machine and go on there",
    ),
    copy: verbOf(
      (a) => moveMod().then((m) => m.copy(a)),
      "move.ts",
      "copy a stopped campaign whole to another worktree",
    ),
    stop: verbOf(
      (a) => manage().then((m) => m.stop(a, { record: true })),
      MANAGE_FILE,
      "end the process writing each log, and its keeper",
    ),
    retire: verbOf(
      (a) => import("./retire.ts").then((m) => m.retire(a)),
      "retire.ts",
      "archive idle campaigns and delete unused worktrees, here and on every host",
    ),
  },
  reading: {
    status: verbOf(
      (a) => pulseMod().then((m) => m.runsStatus(a)),
      "pulse.ts",
      "one row a run on every host: tree, commit, login, comparisons, ending",
    ),
    pulse: verbOf(
      (a) => pulseMod().then((m) => m.watch(a)),
      "pulse.ts",
      "what each run gained since the last look",
    ),
    alerts: verbOf(
      (a) => import("./alerts.ts").then((m) => m.alerts(a)),
      "alerts.ts",
      "for cron: one line for each promotion, starter read, ending and stall new since the last look",
    ),
    view: verbOf(
      (a) => viewMod().then((m) => m.view(a)),
      "view.ts",
      "one campaign as its log reads, and the move the table names next",
    ),
    source: verbOf(
      (a) => viewMod().then((m) => m.source(a)),
      "receipt.ts",
      "the commit each run ran, where it is published, whether it holds a fix",
    ),
    replay: verbOf(
      (a) => viewMod().then((m) => m.replay(a)),
      "view.ts",
      "put every campaign log through this tree's readers",
    ),
    search: verbOf(
      (a) => import("./summary.ts").then((m) => m.search(a)),
      "summary.ts",
      "find text across campaign records and notes on every host",
    ),
  },
  "logins and hosts": {
    usage: verbOf(
      (a) => loginsMod().then((m) => m.logins(a)),
      "logins.ts",
      "each login's five-hour and weekly use, and its live runs",
    ),
    active: verbOf(
      (a) => loginsMod().then((m) => m.active(a)),
      "logins.ts",
      "the runs and seats live on each login, by name, the campaigns closed in the last day and each benchmark sitting",
    ),
    hosts: verbOf(
      (a) => viewMod().then((m) => m.hostsHealth(a)),
      SNAPSHOTS_FILE,
      "each other host's runs, or with `--health` each machine's load, disk and busiest processes",
    ),
    on: verbOf((a) => snapshotsMod().then((m) => m.on(a)), SNAPSHOTS_FILE, "run any verb on another host"),
    sync: verbOf(
      (a) => import("./sync.ts").then((m) => m.sync(a)),
      "sync.ts",
      "bring every host to this machine's Python, table of tools and check runner, or say what differs",
    ),
    holds: verbOf(
      (a) => snapshotsMod().then((m) => m.holds(a)),
      SNAPSHOTS_FILE,
      "the names among these a worktree here holds",
    ),
    catalogue: verbOf(
      () => snapshotsMod().then((m) => m.catalogue()),
      SNAPSHOTS_FILE,
      "this machine's original campaigns, for the other hosts",
    ),
    fetch: verbOf(
      (a) => moveMod().then((m) => m.fetch(a)),
      "move.ts",
      "copy a campaign another machine holds into the archive, or the record of every one (--whole: the folders too)",
    ),
    loadwatch: verbOf(
      (a) => watchMod().then((m) => m.loadwatch(a)),
      "watch.ts",
      "each machine's CPU and load, live",
    ),
    netwatch: verbOf(
      (a) => watchMod().then((m) => m.netwatch(a)),
      "watch.ts",
      "the traffic between the machines over Tailscale and its total, live",
    ),
  },
  "handover and simulation": {
    zip: verbOf((a) => import("./zip.ts").then((m) => m.zipRuns(a)), "zip.ts", "bundle runs for handover"),
    seed: verbOf(
      (a) => import("./manage.ts").then((m) => m.seed(a)),
      "manage.ts",
      "copy a campaign under another name, cut where a question starts",
    ),
    rehearse: verbOf(
      (a) => import("./rehearse.ts").then((m) => m.rehearse(a)),
      "rehearse.ts",
      "run a round over a seed with a script in each model seat",
    ),
    bench: verbOf(
      (a) => benchMod().then((m) => m.bench(a)),
      "bench.ts",
      "roll a run's reference beside a bare solver on its outside benchmark, or score each finished read",
    ),
  },
} satisfies Record<string, Record<string, Verb>>;
const LOCAL_VERB = verbOf(
  (a) => import("./local.ts").then((m) => m.local(a)),
  "local.ts",
  "manage, query, configure and benchmark the local inference cluster (ANA_LOCAL)",
  LOCAL_USAGE,
);
const BASE_VERBS: Record<string, Verb> = Object.fromEntries(
  Object.values(GROUPS).flatMap((verbs) => Object.entries(verbs)),
);
let localChecked: boolean | undefined;
const includeLocal = (): boolean => (localChecked ??= hasLocalCluster(runtimeProcess.cwd()));
const groupsOf = (): Record<string, Record<string, Verb>> =>
  includeLocal()
    ? { ...GROUPS, "logins and hosts": { ...GROUPS["logins and hosts"], local: LOCAL_VERB } }
    : GROUPS;
const verbsOf = (): Record<string, Verb> =>
  includeLocal() ? { ...BASE_VERBS, local: LOCAL_VERB } : BASE_VERBS;
const WIDTH = Math.max(
  ...[...Object.keys(BASE_VERBS), "local", ...EVERY.map(([name]) => name)].map((name) => name.length),
);

/** Looks up a verb by exact own key, so inherited names such as `toString` never match. */
const verbNamed = (word: string | undefined): Verb | undefined => {
  if (word === undefined) return undefined;
  const known = Object.entries(BASE_VERBS).find(([name]) => name === word)?.[1];
  if (known !== undefined) return known;
  return word === "local" && includeLocal() ? LOCAL_VERB : undefined;
};

const columns = (lines: readonly (readonly [string, string])[]): string =>
  lines.map(([name, says]) => `  ${name.padEnd(WIDTH)}  ${says}`).join("\n");

/** A remote continuation at another revision runs that revision's launcher too. Flags after `--`
 *  belong to the campaign, and cannot request a controller checkout or grant launch authority. */
async function continueOn(host: Host, args: readonly string[]): Promise<number> {
  const { verbOn } = await snapshotsMod();
  const own = ownArgs(args);
  const at = own.flatMap((arg, index) => (arg === "--at" || arg.startsWith("--at=") ? [index] : []));
  const [index] = at;
  if (index === undefined) return await verbOn(host, args);
  if (at.length !== 1) throw new Error("name --at once");
  const joined = own[index]?.startsWith("--at=") === true;
  const revision = joined ? own[index]?.slice(5) : own[index + 1];
  if (!hasText(revision) || revision.startsWith("--")) {
    throw new Error("name --at <commit>");
  }
  const { preparedHost, publishedAt } = await import("./registry.ts");
  const commit = publishedAt(runtimeProcess.cwd(), revision);
  const forwarded = own.filter((_, n) => n !== index && (joined || n !== index + 1));
  const command = [...forwarded, "--at", commit, ...args.slice(own.length)];
  console.log(`${host.name}: prepare a detached controller at ${commit.slice(0, 9)} before continuing`);
  return await verbOn(own.includes("--yes") ? await preparedHost(host, commit) : host, command);
}

function list(): string {
  const groups = Object.entries(groupsOf()).map(
    ([group, verbs]) =>
      `${group}:\n${columns(Object.entries(verbs).map(([name, { says }]) => [name, says] as const))}`,
  );
  return `usage: bun run runs <verb> [<args>]\n\n${groups.join("\n\n")}\n\nevery verb:\n${columns(EVERY)}`;
}

/** Levenshtein edit distance between `from` and `to`, single-row. */
function edits(from: string, to: string): number {
  let row = Array.from({ length: to.length + 1 }, (_, at) => at);
  for (const [i, letter] of from.split("").entries()) {
    let [diagonal, before] = [i, i + 1];
    row = [
      before,
      ...row.slice(1).map((above, j) => {
        before = Math.min(diagonal + Number(letter !== to[j]), above + 1, before + 1);
        diagonal = above;
        return before;
      }),
    ];
  }
  return row.at(-1) ?? 0;
}

/** Suggestions for an unrecognised verb: prefix matches first, else verbs within edit distance 2 (1
 *  for words of four characters or fewer), else the full list. */
function unknown(word: string): string {
  const verbs = Object.entries(verbsOf()).map(([name, { says }]) => [name, says] as const);
  const begun = verbs.filter(([name]) => word !== "" && name.startsWith(word));
  const within = word.length > 4 ? 2 : 1;
  const near = begun.length > 0 ? begun : verbs.filter(([name]) => edits(word, name) <= within);
  if (near.length === 0) return `no verb \`${word}\`\n\n${list()}`;
  return `no verb \`${word}\`; the nearest:\n${columns(near)}\n\`bun run runs\` lists every verb`;
}

/** Usage lines for `verb` from its owning file's leading docblock: indented `runs <verb>` blocks
 *  (with continuations) and backticked `bun run runs <verb> ...` or `runs <verb> <args>` examples.
 *  The header stays the one source for `--help` and misuse. */
function usageOf(verb: string, file: string): string[] {
  const text = readFileSync(join(import.meta.dir, file), "utf8");
  const head = text.slice(0, text.indexOf("*/")).replaceAll(/^\s*(\/\*\*|\*)/gmu, "");
  const indented = new RegExp(String.raw`^ {3}(\S.*\bruns ${verb}\b.*(?:\n {5,}\S.*)*)`, "gmu");
  const quoted = new RegExp(
    String.raw`\x60(bun run runs ${verb}(?: [^\x60]*)?|runs ${verb} [^\x60]+)\x60`,
    "gu",
  );
  const lines = [...head.matchAll(indented), ...head.matchAll(quoted)].map((match) =>
    (match[1] ?? "").replaceAll(/\s+/gu, " "),
  );
  // Drop shorter quoted prefixes that are already subsumed by a fuller usage line.
  return [...new Set(lines)].filter(
    (line) => !lines.some((other) => other !== line && other.startsWith(line)),
  );
}

const usageLines = (verb: string, { file, usage }: Verb): readonly string[] => usage ?? usageOf(verb, file);

const helpOf = (verb: string, chosen: Verb): string =>
  [
    `${verb}: ${chosen.says}`,
    ...usageLines(verb, chosen).map((line) => `  ${line}`),
    ...(chosen.usage === undefined
      ? [`  why, and what each option does: the head of tools/runs/${chosen.file}`]
      : []),
  ].join("\n");

/** Whether `error` is an argument or flag error (`Misused`, or `parseArgs`'s). */
const misuse = (error: Error): boolean => {
  const code = asRecord(error)?.code;
  return error instanceof Misused || (isString(code) && code.startsWith("ERR_PARSE_ARGS"));
};

/** Whether `error` is an expected operator refusal (plain `Error` or `Misused`), not an internal defect. */
const refusal = (error: unknown): error is Error =>
  error instanceof Error && (error.constructor === Error || misuse(error));

// Treat `on here <verb>` as a local-only invocation with `ANA_HOP=1`, matching remote peer calls.
const argv = Bun.argv.slice(2);
const onHere = argv[0] === "on" && argv[1] === HERE;
if (onHere) runtimeProcess.env.ANA_HOP = "1";
const [verb = "", ...given] = onHere ? argv.slice(2) : argv;
const chosen = verbNamed(verb);
const own = ownArgs(given);
const stripped = !READS_HERE.has(verb) && own.includes(KEEPING);
if (stripped) runtimeProcess.env.ANA_HOP = "1";
const args = stripped ? [...own.filter((word) => word !== KEEPING), ...given.slice(own.length)] : given;
if (HELP.has(verb)) {
  // Bare invocation or `help` lists all verbs; named verbs or `all` print detailed usage.
  const asked = (given[0] === "all" ? Object.keys(verbsOf()) : given).map(
    (name) => [name, verbNamed(name)] as const,
  );
  const stray = asked.find(([, known]) => known === undefined)?.[0];
  if (stray === undefined) {
    const helps = asked.flatMap(([name, known]) => (known === undefined ? [] : [helpOf(name, known)]));
    console.log(helps.length === 0 ? list() : helps.join("\n\n"));
  } else {
    console.error(unknown(stray));
    runtimeProcess.exitCode = 1;
  }
} else if (chosen === undefined) {
  console.error(unknown(verb));
  runtimeProcess.exitCode = 1;
} else if (own.includes("--help") || own.includes("-h")) {
  console.log(helpOf(verb, chosen));
} else {
  try {
    // Evaluate `pause --eval` locally where `.env.runs` defines benchmarks; a remote host holding
    // the campaign only executes the pause.
    const { passed, reads } =
      verb === "pause" ? (await benchMod()).evalOf(args) : { passed: args, reads: [] };
    const { routed, verbOn } = await snapshotsMod();
    const { here, away } = await routed(verb, passed);
    for (const [host, words] of away) {
      const code = await (verb === "continue" ? continueOn(host, words) : verbOn(host, words));
      if (code !== 0) runtimeProcess.exitCode = code;
    }
    if (here !== null) await chosen.run(here);
    if ((runtimeProcess.exitCode ?? 0) === 0 && reads.length > 0) {
      await (await benchMod()).readEach(reads);
    }
  } catch (error) {
    if (!refusal(error)) throw error;
    const usage = misuse(error) ? usageLines(verb, chosen).map((line) => `usage: ${line}`) : [];
    console.error([error.message, ...usage].filter((line) => line !== "").join("\n"));
    runtimeProcess.exitCode = 1;
  }
}
// Exits with whatever `exitCode` was set, so a refused verb never returns 0.
runtimeProcess.exit();
