import { asRecord, textOf } from "#src/meta/json-shape.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import { loadSecretStdin } from "#src/meta/subprocess.ts";
import { hasText } from "#src/meta/text.ts";
import { type Host, Misused, rawLocalForRoot } from "./host-config.ts";
import { HERE, KEEPING, NAMING, ownArgs } from "./registry.ts";

interface Verb {
  readonly run: (args: readonly string[]) => Promise<void> | void;
  readonly says: string;
  readonly usage: readonly string[];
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

const v = (run: Verb["run"], says: string, ...usage: readonly string[]): Verb => ({ run, says, usage });
const manage = () => import("./manage.ts");
const moveMod = () => import("./move.ts");
const pulseMod = () => import("./pulse.ts");
const loginsMod = () => import("./logins.ts");
const viewMod = () => import("./view.ts");
const snapshotsMod = () => import("./snapshots.ts");

const GROUPS: Record<string, Record<string, Verb>> = {
  "a run's life": {
    fresh: v(
      (a) => import("./fresh.ts").then((m) => m.fresh(a)),
      "start a blank project with the domain brief at HEAD or the commit selected by --at",
      "bun run runs fresh <domain> [<domain> ...] [--logins <allowed-list>] [--model opus|sonnet|gpt|astra|<provider>/<id>[,<b>,<c>,<d>]] [--effort hhmm] [--login N] [--budget 800] [--at <commit>] [--as <suffix>] [--host <host> | --placed] [--no-ablation] [--external-web-search] [--yes] [-- <flags>]",
    ),
    launch: v(
      (a) => manage().then((m) => m.launch(a)),
      "start the campaign command under a new name, in this worktree",
      "bun --env-file=<file> [--env-file=.env.runs] tools/runs/cli.ts launch <name> [--login N] [--yes] -- <flags>",
    ),
    continue: v(
      (a) => manage().then((m) => m.continueRun(a)),
      "run a stopped campaign again from its log, on its kept flags",
      "bun --env-file=<file> [--env-file=.env.runs] tools/runs/cli.ts continue <name> [--at <commit>] [--login N] [--budget N] [--after <word>[|<word>...]] [--yes] [-- <flags>]",
    ),
    keep: v(
      (a) => import("./keep.ts").then((m) => m.keep(a)),
      "rotate logins before the Builder starts and resume an interrupted durable Builder",
      "bun --env-file=<file> [--env-file=.env.runs] tools/runs/cli.ts keep <name> [--logins 2,3,4] [--wait-hours 0.25] [--yes | --here]",
    ),
    pause: v(
      (a) => manage().then((m) => m.pause(a)),
      "stop a campaign at the next clean point after an event",
      "bun run runs pause <name> [--after <word>[|<word>...] | --pre-solves] [--eval] [--yes]",
    ),
    move: v(
      (a) => moveMod().then((m) => m.move(a)),
      "pause a campaign, take it to another machine and go on there",
      "bun --env-file=<credentials> --env-file=.env.runs tools/runs/cli.ts move <name> --to <host> [--from <host>] [--login N] [--after <word>[|<word>...]] [--hold] [--yes] [-- <flags>]",
    ),
    copy: v(
      (a) => moveMod().then((m) => m.copy(a)),
      "copy a stopped campaign whole to another worktree",
      "bun run runs copy <name> --to <worktree> [--yes]",
    ),
    stop: v(
      (a) => manage().then((m) => m.stop(a, { record: true })),
      "end the process writing each log, and its keeper",
      "bun run runs stop <name> ... [--yes]",
    ),
    retire: v(
      (a) => import("./retire.ts").then((m) => m.retire(a)),
      "archive idle campaigns and clean worker scratch, pruning unused worktrees and branches outside Linux",
      "bun --env-file=.env.runs tools/runs/cli.ts retire [--days 1] [--whole] [--yes]",
    ),
  },
  reading: {
    status: v(
      (a) => pulseMod().then((m) => m.runsStatus(a)),
      "one row a run on every host: tree, commit, login, comparisons, ending",
      "bun run runs status [--all]",
    ),
    pulse: v(
      (a) => pulseMod().then((m) => m.watch(a)),
      "what each run gained since the last look",
      "bun run runs pulse [<part of a name> ...] [--every 290] [--state .ana/runs-pulse.json] [--here] [--ack <token>]",
    ),
    alerts: v(
      (a) => import("./alerts.ts").then((m) => m.alerts(a)),
      "for cron: one line for each promotion, starter read, ending and stall new since the last look",
      "bun run runs alerts [--state .ana/runs-alerts.json]",
      "bun run runs alerts --rows",
    ),
    view: v(
      (a) => viewMod().then((m) => m.view(a)),
      "one campaign as its log reads, and the move the table names next",
      "bun run runs view <name> [--level N] [--target N] [--practice N]",
    ),
    source: v(
      (a) => viewMod().then((m) => m.source(a)),
      "the commit each run ran, where it is published, whether it holds a fix",
      "bun run runs source <name> [--holds <commit>]... [--has <text>]...",
      "bun run runs source (--holds <commit> | --has <text>)...",
    ),
    replay: v(
      (a) => viewMod().then((m) => m.replay(a)),
      "put every campaign log through this tree's readers",
      "bun run runs replay [<name> ...] [--holds <commit>]... [--has <text>]...",
    ),
  },
  "logins and hosts": {
    usage: v(
      (a) => loginsMod().then((m) => m.logins(a)),
      "each login's five-hour and weekly use, and its live runs",
      "bun --env-file=<file> [--env-file=.env.runs] tools/runs/cli.ts usage [N ...] [--all] [--json] [--open] [--closed]",
    ),
    active: v(
      (a) => loginsMod().then((m) => m.active(a)),
      "the runs and seats live on each login, by name, the campaigns closed in the last day and each benchmark sitting",
      "bun run runs active [--here [--login N]]",
    ),
    hosts: v(
      (a) => snapshotsMod().then((m) => m.hosts(a)),
      "each other host's runs",
      "bun run runs hosts [--all] [--health [--here]]",
    ),
    on: v(
      (a) => snapshotsMod().then((m) => m.on(a)),
      "run any verb on another host",
      "bun run runs on <host> <verb> [args ...]",
    ),
    sync: v(
      (a) => import("./sync.ts").then((m) => m.sync(a)),
      "bring every host to this machine's Python and table of tools, or say what differs",
      "bun run runs sync [--yes | --check] [--force]",
    ),
    holds: v(
      (a) => snapshotsMod().then((m) => m.holds(a)),
      "the names among these a worktree here holds",
      "bun run runs holds <name ...>",
    ),
    catalogue: v(
      () => snapshotsMod().then((m) => m.catalogue()),
      "this machine's original campaigns, for the other hosts",
      "bun run runs catalogue",
    ),
    fetch: v(
      (a) => moveMod().then((m) => m.fetch(a)),
      "copy a campaign another machine holds into the archive, or the record of every one (--whole: the folders too)",
      "bun --env-file=.env.runs tools/runs/cli.ts fetch [<name>] [--from <host>] [--whole]",
    ),
    loadwatch: v(
      (a) => import("./load.ts").then((m) => m.loadwatch(a)),
      "fleet load for host placement (1m/5m/15m, --json, or --live bars)",
      "bun run runs loadwatch [--once | -s|--short [-w 1m|5m|15m] | --json | --live [<seconds>]]",
    ),
  },
  "handover and simulation": {
    seed: v(
      (a) => manage().then((m) => m.seed(a)),
      "copy a campaign under another name, cut where a question starts",
      "bun run runs seed --from <campaign folder> (--points | --name <name> [--before <session> | --events <n>] [--as-ran])",
    ),
    rehearse: v(
      (a) => import("./rehearse.ts").then((m) => m.rehearse(a)),
      "run a round over a seed with a script in each model seat",
      "bun run runs rehearse --name <seed> <flags> [--supply N] [--held none:pass] [--starter none]",
    ),
    bench: v(
      (a) => import("./bench.ts").then((m) => m.bench(a)),
      "roll a run's reference beside a bare solver on its outside benchmark, or score each finished read",
      "bun run runs bench <run> [--bench <name>] [--as <label>] [--harness <kept>] [--baseline base|starter] [--judge-model <provider/model>] [--judge-effort <level>] [--login N] [--max-usd <usd>] [--wait] [--yes]",
      "bun run runs bench [--bench <name>] [--store <dir>] [--host <name>]",
    ),
  },
};

const LOCAL_VERB = v(
  (a) => import("./local.ts").then((m) => m.local(a)),
  "manage, query, configure and benchmark the local inference cluster (ANA_LOCAL)",
  "bun run runs local [status|health] [--url <url>] [--ctl <path>] [--timeout <sec>] [--json]",
  "bun run runs local start|restart [--max-concurrency <n>] [--max-batch-size <n>] [--max-ring-inflight <n>] [--default-min-cum-prob <f>] [--http-port <n>] [--no-mtp] [--wait] [--wait-seconds <n>] [--ctl <path>] [--url <url>] [--yes]",
  "bun run runs local stop [--ctl <path>] [--yes]",
  "bun run runs local config [--max-concurrency <n>] [--max-batch-size <n>] [--max-ring-inflight <n>] [--min-cum-prob <f>] [--lookup|--no-lookup] [--url <url>] [--timeout <sec>] [--json]",
  "bun run runs local chat|prompt [<prompt>...] [--system <text>] [--model <id>] [--max-tokens <n>] [--temperature <f>] [--draft-k <n>] [--min-cum-prob <f>] [--lookup|--no-lookup] [--no-int8] [--no-int8-h] [--no-stream] [--no-metrics] [--json] [--url <url>] [--timeout <sec>]",
  "bun run runs local bench|conc [<prompt>...] [-n|--concurrency <n>] [--max-tokens <n>] [--temperature <f>] [--draft-k <n>] [--min-cum-prob <f>] [--lookup|--no-lookup] [--no-int8] [--no-int8-h] [--no-chat-template] [--json] [--url <url>] [--timeout <sec>]",
  "bun run runs local parity|sweep [--prompt <text>] [--max-tokens <n>] [--draft-k <n>] [--json] [--url <url>] [--timeout <sec>]",
);

const BASE_VERBS: Record<string, Verb> = Object.fromEntries(Object.values(GROUPS).flatMap(Object.entries));
let localChecked: boolean | undefined;
const includeLocal = (): boolean => (localChecked ??= rawLocalForRoot(runtimeProcess.cwd()) !== undefined);
const groupsOf = () =>
  includeLocal()
    ? { ...GROUPS, "logins and hosts": { ...GROUPS["logins and hosts"], local: LOCAL_VERB } }
    : GROUPS;
const verbsOf = () => (includeLocal() ? { ...BASE_VERBS, local: LOCAL_VERB } : BASE_VERBS);
const WIDTH = Math.max(
  ...[...Object.keys(BASE_VERBS), "local", ...EVERY.map(([n]) => n)].map((n) => n.length),
);

const verbNamed = (word: string | undefined): Verb | undefined =>
  word === undefined
    ? undefined
    : Object.hasOwn(BASE_VERBS, word)
      ? BASE_VERBS[word]
      : word === "local" && includeLocal()
        ? LOCAL_VERB
        : undefined;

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
  console.log(`${host.name}: prepare a detached controller at ${commit.slice(0, 9)} before continuing`);
  return await verbOn(own.includes("--yes") ? await preparedHost(host, commit) : host, [
    ...forwarded,
    "--at",
    commit,
    ...args.slice(own.length),
  ]);
}

const list = (): string =>
  `usage: bun run runs <verb> [<args>]\n\n${Object.entries(groupsOf())
    .map(
      ([g, verbs]) => `${g}:\n${columns(Object.entries(verbs).map(([n, { says }]) => [n, says] as const))}`,
    )
    .join("\n\n")}\n\nevery verb:\n${columns(EVERY)}`;

function unknown(word: string): string {
  const verbs = Object.entries(verbsOf()).map(([n, { says }]) => [n, says] as const);
  const near = word === "" ? [] : verbs.filter(([n]) => n.startsWith(word));
  return near.length === 0
    ? `no verb \`${word}\`\n\n${list()}`
    : `no verb \`${word}\`; the nearest:\n${columns(near)}\n\`bun run runs\` lists every verb`;
}

const helpOf = (verb: string, { says, usage }: Verb): string =>
  [`${verb}: ${says}`, ...usage.map((l) => `  ${l}`)].join("\n");

const misuse = (error: Error): boolean =>
  error instanceof Misused || textOf(asRecord(error)?.code).startsWith("ERR_PARSE_ARGS");
const refusal = (error: unknown): error is Error =>
  error instanceof Error && (error.constructor === Error || misuse(error));

loadSecretStdin();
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
    const usage = misuse(error) ? chosen.usage.map((l) => `usage: ${l}`) : [];
    console.error([error.message, ...usage].filter((l) => l !== "").join("\n"));
    runtimeProcess.exitCode = 1;
  }
}
runtimeProcess.exit();
