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

const READS_HERE: ReadonlySet<string | undefined> = new Set(["active", "hosts", "keep", "pulse"]);
const HELP: ReadonlySet<string> = new Set(["", "help", "--help", "-h"]);
const EVERY = [
  ["<verb> --help", "its usage; `help <verb> ...` prints several, and `help all` every verb's"],
  [
    KEEPING,
    `this machine alone, asking no other host, as \`on ${HERE} <verb>\`; ${[...READS_HERE].join(", ")} read it for themselves`,
  ],
  ["--yes", "a verb that takes it says what it would do, and does it only with this"],
  ["<name>", `${[...NAMING].join(", ")} act on the host that holds the run they name`],
] as const;

const LOCAL_USAGE = [
  "bun run runs local [status|health] [--url <url>] [--ctl <path>] [--timeout <sec>] [--json]",
  "bun run runs local start|restart [--max-concurrency <n>] [--max-batch-size <n>] [--max-ring-inflight <n>] [--default-min-cum-prob <f>] [--http-port <n>] [--no-mtp] [--wait] [--wait-seconds <n>] [--ctl <path>] [--url <url>] [--yes]",
  "bun run runs local stop [--ctl <path>] [--yes]",
  "bun run runs local config [--max-concurrency <n>] [--max-batch-size <n>] [--max-ring-inflight <n>] [--min-cum-prob <f>] [--lookup|--no-lookup] [--url <url>] [--timeout <sec>] [--json]",
  "bun run runs local chat|prompt [<prompt>...] [--system <text>] [--model <id>] [--max-tokens <n>] [--temperature <f>] [--draft-k <n>] [--min-cum-prob <f>] [--lookup|--no-lookup] [--no-int8] [--no-int8-h] [--no-stream] [--no-metrics] [--json] [--url <url>] [--timeout <sec>]",
  "bun run runs local bench|conc [<prompt>...] [-n|--concurrency <n>] [--max-tokens <n>] [--temperature <f>] [--draft-k <n>] [--min-cum-prob <f>] [--lookup|--no-lookup] [--no-int8] [--no-int8-h] [--no-chat-template] [--json] [--url <url>] [--timeout <sec>]",
  "bun run runs local parity|sweep [--prompt <text>] [--max-tokens <n>] [--draft-k <n>] [--json] [--url <url>] [--timeout <sec>]",
] as const;

const v = (run: Verb["run"], file: string, says: string, usage?: readonly string[]): Verb =>
  usage === undefined ? { run, file, says } : { run, file, says, usage };
const manage = () => import("./manage.ts");
const moveMod = () => import("./move.ts");
const pulseMod = () => import("./pulse.ts");
const loginsMod = () => import("./logins.ts");
const viewMod = () => import("./view.ts");
const watchMod = () => import("./watch.ts");
const snapshotsMod = () => import("./snapshots.ts");

const GROUPS: Record<string, Record<string, Verb>> = {
  "a run's life": {
    fresh: v(
      (a) => import("./fresh.ts").then((m) => m.fresh(a)),
      "fresh.ts",
      "start a measured campaign from a blank project, in a worktree of its own",
    ),
    launch: v(
      (a) => manage().then((m) => m.launch(a)),
      "manage.ts",
      "start the campaign command under a new name, in this worktree",
    ),
    continue: v(
      (a) => manage().then((m) => m.continueRun(a)),
      "manage.ts",
      "run a stopped campaign again from its log, on its kept flags",
    ),
    keep: v(
      (a) => import("./keep.ts").then((m) => m.keep(a)),
      "keep.ts",
      "attach a keeper, which a run on a numbered login gets by itself, to go on across logins",
    ),
    pause: v(
      (a) => manage().then((m) => m.pause(a)),
      "manage.ts",
      "stop a campaign at the next clean point after an event",
    ),
    move: v(
      (a) => moveMod().then((m) => m.move(a)),
      "move.ts",
      "pause a campaign, take it to another machine and go on there",
    ),
    copy: v(
      (a) => moveMod().then((m) => m.copy(a)),
      "move.ts",
      "copy a stopped campaign whole to another worktree",
    ),
    stop: v(
      (a) => manage().then((m) => m.stop(a, { record: true })),
      "manage.ts",
      "end the process writing each log, and its keeper",
    ),
    retire: v(
      (a) => import("./retire.ts").then((m) => m.retire(a)),
      "retire.ts",
      "archive idle campaigns and delete unused worktrees, here and on every host",
    ),
  },
  reading: {
    status: v(
      (a) => pulseMod().then((m) => m.runsStatus(a)),
      "pulse.ts",
      "one row a run on every host: tree, commit, login, comparisons, ending",
    ),
    pulse: v(
      (a) => pulseMod().then((m) => m.watch(a)),
      "pulse.ts",
      "what each run gained since the last look",
    ),
    alerts: v(
      (a) => import("./alerts.ts").then((m) => m.alerts(a)),
      "alerts.ts",
      "for cron: one line for each promotion, starter read, ending and stall new since the last look",
    ),
    view: v(
      (a) => viewMod().then((m) => m.view(a)),
      "view.ts",
      "one campaign as its log reads, and the move the table names next",
    ),
    source: v(
      (a) => viewMod().then((m) => m.source(a)),
      "receipt.ts",
      "the commit each run ran, where it is published, whether it holds a fix",
    ),
    replay: v(
      (a) => viewMod().then((m) => m.replay(a)),
      "view.ts",
      "put every campaign log through this tree's readers",
    ),
  },
  "logins and hosts": {
    usage: v(
      (a) => loginsMod().then((m) => m.logins(a)),
      "logins.ts",
      "each login's five-hour and weekly use, and its live runs",
    ),
    active: v(
      (a) => loginsMod().then((m) => m.active(a)),
      "logins.ts",
      "the runs and seats live on each login, by name, the campaigns closed in the last day and each benchmark sitting",
    ),
    hosts: v((a) => snapshotsMod().then((m) => m.hosts(a)), "snapshots.ts", "each other host's runs"),
    on: v((a) => snapshotsMod().then((m) => m.on(a)), "snapshots.ts", "run any verb on another host"),
    sync: v(
      (a) => import("./sync.ts").then((m) => m.sync(a)),
      "sync.ts",
      "bring every host to this machine's Python, table of tools and check runner, or say what differs",
    ),
    holds: v(
      (a) => snapshotsMod().then((m) => m.holds(a)),
      "snapshots.ts",
      "the names among these a worktree here holds",
    ),
    catalogue: v(
      () => snapshotsMod().then((m) => m.catalogue()),
      "snapshots.ts",
      "this machine's original campaigns, for the other hosts",
    ),
    fetch: v(
      (a) => moveMod().then((m) => m.fetch(a)),
      "move.ts",
      "copy a campaign another machine holds into the archive, or the record of every one (--whole: the folders too)",
    ),
    loadwatch: v(
      (a) =>
        a.includes("--json")
          ? import("./loadstream.ts").then((m) => m.stream(a))
          : watchMod().then((m) => m.loadwatch(a)),
      "watch.ts",
      "each machine's CPU and load, live (--json: CPU and GPU in detail as JSON lines, loadstream.ts)",
    ),
    netwatch: v(
      (a) => watchMod().then((m) => m.netwatch(a)),
      "watch.ts",
      "the traffic between the machines over Tailscale and its total, live",
    ),
  },
  "handover and simulation": {
    seed: v(
      (a) => manage().then((m) => m.seed(a)),
      "manage.ts",
      "copy a campaign under another name, cut where a question starts",
    ),
    rehearse: v(
      (a) => import("./rehearse.ts").then((m) => m.rehearse(a)),
      "rehearse.ts",
      "run a round over a seed with a script in each model seat",
    ),
    bench: v(
      (a) => import("./bench.ts").then((m) => m.bench(a)),
      "bench.ts",
      "roll a run's reference beside a bare solver on its outside benchmark, or score each finished read",
    ),
  },
};
const LOCAL_VERB = v(
  (a) => import("./local.ts").then((m) => m.local(a)),
  "local.ts",
  "manage, query, configure and benchmark the local inference cluster (ANA_LOCAL)",
  LOCAL_USAGE,
);
const BASE_VERBS: Record<string, Verb> = Object.fromEntries(
  Object.values(GROUPS).flatMap((g) => Object.entries(g)),
);
let localChecked: boolean | undefined;
const includeLocal = (): boolean => (localChecked ??= hasLocalCluster(runtimeProcess.cwd()));
const groupsOf = () =>
  includeLocal()
    ? { ...GROUPS, "logins and hosts": { ...GROUPS["logins and hosts"], local: LOCAL_VERB } }
    : GROUPS;
const verbsOf = () => (includeLocal() ? { ...BASE_VERBS, local: LOCAL_VERB } : BASE_VERBS);
const WIDTH = Math.max(
  ...[...Object.keys(BASE_VERBS), "local", ...EVERY.map(([n]) => n)].map((n) => n.length),
);

const verbNamed = (word: string | undefined): Verb | undefined => {
  if (word === undefined) return undefined;
  return Object.hasOwn(BASE_VERBS, word)
    ? BASE_VERBS[word]
    : word === "local" && includeLocal()
      ? LOCAL_VERB
      : undefined;
};

const columns = (lines: readonly (readonly [string, string])[]): string =>
  lines.map(([name, says]) => `  ${name.padEnd(WIDTH)}  ${says}`).join("\n");

async function continueOn(host: Host, args: readonly string[]): Promise<number> {
  const { verbOn } = await snapshotsMod();
  const own = ownArgs(args);
  const at = own.flatMap((arg, i) => (arg === "--at" || arg.startsWith("--at=") ? [i] : []));
  const [index] = at;
  if (index === undefined) return await verbOn(host, args);
  if (at.length !== 1) throw new Error("name --at once");
  const joined = own[index]?.startsWith("--at=") === true;
  const revision = joined ? own[index]?.slice(5) : own[index + 1];
  if (!hasText(revision) || revision.startsWith("--")) throw new Error("name --at <commit>");
  const { preparedHost, publishedAt } = await import("./registry.ts");
  const commit = publishedAt(runtimeProcess.cwd(), revision);
  const forwarded = own.filter((_, n) => n !== index && (joined || n !== index + 1));
  const command = [...forwarded, "--at", commit, ...args.slice(own.length)];
  console.log(`${host.name}: prepare a detached controller at ${commit.slice(0, 9)} before continuing`);
  return await verbOn(own.includes("--yes") ? await preparedHost(host, commit) : host, command);
}

const list = (): string =>
  `usage: bun run runs <verb> [<args>]\n\n${Object.entries(groupsOf())
    .map(
      ([g, verbs]) => `${g}:\n${columns(Object.entries(verbs).map(([n, { says }]) => [n, says] as const))}`,
    )
    .join("\n\n")}\n\nevery verb:\n${columns(EVERY)}`;

function edits(from: string, to: string): number {
  let row = Array.from({ length: to.length + 1 }, (_, i) => i);
  for (const [i, ch] of from.split("").entries()) {
    let [diag, prev] = [i, i + 1];
    row = [
      prev,
      ...row.slice(1).map((up, j) => {
        prev = Math.min(diag + Number(ch !== to[j]), up + 1, prev + 1);
        diag = up;
        return prev;
      }),
    ];
  }
  return row.at(-1) ?? 0;
}

function unknown(word: string): string {
  const verbs = Object.entries(verbsOf()).map(([n, { says }]) => [n, says] as const);
  const begun = verbs.filter(([n]) => word !== "" && n.startsWith(word));
  const near = begun.length > 0 ? begun : verbs.filter(([n]) => edits(word, n) <= (word.length > 4 ? 2 : 1));
  return near.length === 0
    ? `no verb \`${word}\`\n\n${list()}`
    : `no verb \`${word}\`; the nearest:\n${columns(near)}\n\`bun run runs\` lists every verb`;
}

function usageOf(verb: string, file: string): string[] {
  const text = readFileSync(join(import.meta.dir, file), "utf8");
  const head = text.slice(0, text.indexOf("*/")).replaceAll(/^\s*(\/\*\*|\*)/gmu, "");
  const indented = new RegExp(String.raw`^ {3}(\S.*\bruns ${verb}\b.*(?:\n {5,}\S.*)*)`, "gmu");
  const quoted = new RegExp(
    String.raw`\x60(bun run runs ${verb}(?: [^\x60]*)?|runs ${verb} [^\x60]+)\x60`,
    "gu",
  );
  const lines = [...head.matchAll(indented), ...head.matchAll(quoted)].map((m) =>
    (m[1] ?? "").replaceAll(/\s+/gu, " "),
  );
  return [...new Set(lines)].filter(
    (line) => !lines.some((other) => other !== line && other.startsWith(line)),
  );
}

const usageLines = (verb: string, { file, usage }: Verb): readonly string[] => usage ?? usageOf(verb, file);
const helpOf = (verb: string, chosen: Verb): string =>
  [
    `${verb}: ${chosen.says}`,
    ...usageLines(verb, chosen).map((l) => `  ${l}`),
    ...(chosen.usage === undefined
      ? [`  why, and what each option does: the head of tools/runs/${chosen.file}`]
      : []),
  ].join("\n");

const misuse = (error: Error): boolean => {
  const code = asRecord(error)?.code;
  return error instanceof Misused || (isString(code) && code.startsWith("ERR_PARSE_ARGS"));
};
const refusal = (error: unknown): error is Error =>
  error instanceof Error && (error.constructor === Error || misuse(error));

const argv = Bun.argv.slice(2);
const onHere = argv[0] === "on" && argv[1] === HERE;
if (onHere) runtimeProcess.env.ANA_HOP = "1";
const [verb = "", ...given] = onHere ? argv.slice(2) : argv;
const chosen = verbNamed(verb);
const own = ownArgs(given);
const stripped = !READS_HERE.has(verb) && own.includes(KEEPING);
if (stripped) runtimeProcess.env.ANA_HOP = "1";
const args = stripped ? [...own.filter((w) => w !== KEEPING), ...given.slice(own.length)] : given;

if (HELP.has(verb)) {
  const asked = (given[0] === "all" ? Object.keys(verbsOf()) : given).map((n) => [n, verbNamed(n)] as const);
  const stray = asked.find(([, k]) => k === undefined)?.[0];
  if (stray === undefined) {
    const helps = asked.flatMap(([n, k]) => (k === undefined ? [] : [helpOf(n, k)]));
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
    const { passed, reads } =
      verb === "pause" ? (await import("./bench.ts")).evalOf(args) : { passed: args, reads: [] };
    const { routed, verbOn } = await snapshotsMod();
    const { here, away } = await routed(verb, passed);
    for (const [host, words] of away) {
      const code = await (verb === "continue" ? continueOn(host, words) : verbOn(host, words));
      if (code !== 0) runtimeProcess.exitCode = code;
    }
    if (here !== null) await chosen.run(here);
    if ((runtimeProcess.exitCode ?? 0) === 0 && reads.length > 0) {
      await (await import("./bench.ts")).readEach(reads);
    }
  } catch (error) {
    if (!refusal(error)) throw error;
    const usage = misuse(error) ? usageLines(verb, chosen).map((l) => `usage: ${l}`) : [];
    console.error([error.message, ...usage].filter((l) => l !== "").join("\n"));
    runtimeProcess.exitCode = 1;
  }
}
runtimeProcess.exit();
