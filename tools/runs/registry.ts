import { EXAMINE } from "#src/campaign/admission.ts";
import { LOG_FILE, type LogEvent, readCompact, readFirstOfKind } from "#src/kernel/log.ts";
import { lastReports, startedComparisons } from "#src/kernel/reports.ts";
import { hashJsonValue, sha256, treeContent } from "#src/meta/digest.ts";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readHeadSync,
  readlinkSync,
  renameSync,
  statSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { gitMaybe, gitText, mainTree, worktrees } from "#src/meta/git.ts";
import { parseJsonAs } from "#src/meta/json-runtime.ts";
import { asRecord, asString, isString, type JsonValue } from "#src/meta/json-shape.ts";
import { homedir } from "#src/meta/os.ts";
import { capturedExecPath, errorMessage, runtimeProcess, warn } from "#src/meta/process.ts";
import { basename, dirname, isAbsolute, join, resolve } from "#src/meta/path.ts";
import { decodeOutput, runSync, runTextOrThrow, runTextSyncOrThrow } from "#src/meta/subprocess.ts";
import {
  type Bench,
  configuredRuntime,
  type Host,
  quoted,
  shellPath,
  sshScript,
  treeBun,
} from "./host-config.ts";

export interface Run {
  readonly name: string;
  readonly tree: string;
  readonly path: string;
  readonly end: "comparison.reported" | "solve.finished";
  readonly seed?: boolean;
  readonly archived?: string;
}

export interface Running {
  readonly pid: number;
  readonly cwd: string;
  readonly args: readonly string[];
}

export const BUILDER = "tools/campaign/harness-builder.ts";
export const DRAFT = "tools/eval/draft.ts";
export const SEED_FILE = "seed.json";
export const ROUND = "tools/campaign/round.ts";
export const CLI = "tools/runs/cli.ts";
export const SEAT = "scripts/live-seat.ts";
export const KEEPING = "--here";
export const CAMPAIGNS = join(".ana", "d2");
export const ARCHIVE = join("data", "runs");
export const HERE = "here";
export const FOLLOWED = "ana-followed";
export const REPO = resolve(import.meta.dir, "..", "..");
export const NAMING: ReadonlySet<string> = new Set(["stop", "continue", "pause", "keep", "copy"]);
const SWITCHES = new Set(["--yes", "--all", "--json", "--hold", "--here", "--pre-solves"]);
const BY_HAND = [EXAMINE, "tools/campaign/checkpoint.ts", "tools/campaign/session.ts", DRAFT];
const CAMPAIGN_END = "comparison.reported";
const PACK_REVISION = /(?:-anabasis)?(?:-v\d+[a-z0-9]*)?$/u;
const LEGACY_TOOL_DIR = /(^|\/)tools\/(d2|d1b)\//u;
const PROMPT_HEAD_BYTES = 65_536;

export function namedAt(verb: string, args: readonly string[]): number[] {
  const words: number[] = [];
  for (let at = 0; at < args.length && args[at] !== "--"; at += 1) {
    const arg = args[at] ?? "";
    if (!arg.startsWith("-")) words.push(at);
    else if (!arg.includes("=") && !SWITCHES.has(arg)) at += 1;
  }
  return verb === "stop" ? words : words.slice(0, NAMING.has(verb) ? 1 : 0);
}

export const namedIn = (verb: string, args: readonly string[]): string[] =>
  namedAt(verb, args).map((at) => args[at] ?? "");

export const recordsHere = ({ name, host, store }: Pick<Bench, "name" | "host" | "store">): string =>
  host === undefined
    ? store.replace(/^~\//u, `${homedir()}/`)
    : join(dirname(archiveOf(runtimeProcess.cwd())), "bench", name);

export const harnessesOf = (repo: string, ...parts: readonly string[]): string =>
  join(mainTree(repo), "data", "harnesses", ...parts);
export function archiveOf(repo: string, ...parts: readonly string[]): string {
  return join(mainTree(repo), ARCHIVE, ...parts);
}
export const fileStat = (path: string) => statSync(path, { throwIfNoEntry: false });

export function remember(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const beside = `${file}.${String(runtimeProcess.pid)}.tmp`;
  writeFileSync(beside, text);
  renameSync(beside, file);
}

export async function withinDeadline<T>(ask: Promise<T>, ms: number): Promise<T | null> {
  const late = Promise.withResolvers<null>();
  const timer = setTimeout(() => late.resolve(null), Math.max(0, ms));
  try {
    return await Promise.race([ask, late.promise]);
  } finally {
    clearTimeout(timer);
  }
}

const listed = (dir: string) => (fileStat(dir)?.isDirectory() === true ? readdirSync(dir).toSorted() : []);
const campaignIn = (dir: string, name: string, tree: string): Run => ({
  name,
  tree,
  path: join(dir, name, LOG_FILE),
  end: CAMPAIGN_END,
  seed: existsSync(join(dir, name, SEED_FILE)),
});
export const campaignOf = (tree: string, name: string): Run => campaignIn(join(tree, CAMPAIGNS), name, tree);
export const campaignsIn = (dir: string, tree: string): Run[] =>
  listed(dir)
    .filter((name) => existsSync(join(dir, name, LOG_FILE)))
    .map((name) => campaignIn(dir, name, tree));
export const isCampaign = (run: Run): boolean => run.end === CAMPAIGN_END;

export function packOf(name: string): string {
  const fresh = name.indexOf("-fresh-");
  return fresh > 0 ? name.slice(0, fresh) : (name.split("-")[0] ?? name);
}

export const domainOf = (name: string): string => domainOfPack(packOf(name));

export function domainOfPack(pack: string): string {
  const base = pack.replace(PACK_REVISION, "");
  return base === "" ? pack : base;
}

function scriptOf(args: readonly string[]): string | undefined {
  const [bun, ...rest] = args[0] === "nice" ? args.slice(3) : args;
  if (bun === undefined || basename(bun) !== "bun") return undefined;
  const named = rest.filter((arg) => !arg.startsWith("-"));
  return named[0] === "run" ? named[1] : named[0];
}

export const runsAs = (args: readonly string[], tools: readonly string[]): boolean => {
  const script = scriptOf(args);
  if (script === undefined) return false;
  const normalized = script.replace(
    LEGACY_TOOL_DIR,
    (_m, prefix: string, legacy: string) => `${prefix}tools/${legacy === "d2" ? "campaign" : "eval"}/`,
  );
  return tools.some((tool) => normalized.endsWith(tool));
};

const writesCampaign = (args: readonly string[]): boolean =>
  runsAs(args, [CLI]) ? args.includes("rehearse") : runsAs(args, [BUILDER, ...BY_HAND]);

const runsIn = (trees: readonly string[]): Run[] =>
  trees.flatMap((tree) => [
    ...campaignsIn(join(tree, CAMPAIGNS), tree),
    ...listed(join(tree, ".ana", "live"))
      .filter((file) => file.endsWith(".jsonl"))
      .map((file) => ({
        name: basename(file, ".jsonl"),
        tree,
        path: join(tree, ".ana", "live", file),
        end: "solve.finished" as const,
      })),
  ]);

const archivedIn = (main: string): Run[] => {
  const root = join(main, ARCHIVE);
  return listed(root)
    .filter((from) => !from.startsWith("."))
    .flatMap((from) => campaignsIn(join(root, from), main).map((run) => ({ ...run, archived: from })));
};

const allRuns = (repo: string, trees = worktrees(repo)) => [
  ...runsIn(trees),
  ...archivedIn(trees[0] ?? repo),
];

export const runs = (repo = runtimeProcess.cwd()): Run[] => runsIn(worktrees(repo));
export const archived = (repo = runtimeProcess.cwd()): Run[] => archivedIn(mainTree(repo));
export const everyRun = (repo = runtimeProcess.cwd()): Run[] => allRuns(repo);
export const originals = (repo = runtimeProcess.cwd()): Run[] =>
  allRuns(repo).filter((run) => isCampaign(run) && (run.archived === undefined || run.archived === HERE));

export function readable(repo = runtimeProcess.cwd()): Run[] {
  const trees = worktrees(repo);
  const held = runsIn(trees);
  const names = new Set(held.map(({ name }) => name));
  const kept = new Map<string, Run>();
  for (const run of archivedIn(trees[0] ?? repo)) {
    if (!names.has(run.name) && (!kept.has(run.name) || run.archived === HERE)) kept.set(run.name, run);
  }
  return [...held, ...kept.values()];
}

export function readNamed(name: string, repo = runtimeProcess.cwd()): Run {
  const trees = worktrees(repo);
  const held = runsIn(trees);
  if (held.some((run) => run.name === name && isCampaign(run))) return runNamed(name, held);
  const copies = archivedIn(trees[0] ?? repo).filter((run) => run.name === name);
  const own = copies.find((run) => run.archived === HERE);
  if (own !== undefined) return own;
  const [only, other] = copies;
  if (only === undefined) return runNamed(name, held);
  if (other !== undefined) {
    throw new Error(`${name} names copies from ${copies.map((run) => run.archived).join(" and from ")}`);
  }
  return only;
}

export function runNamed(name: string, among: readonly Run[] = runs()): Run {
  const found = among.filter((run) => run.name === name && isCampaign(run));
  const [only, other] = found;
  if (only === undefined) {
    const back = archived().some((run) => run.name === name && run.archived === HERE)
      ? `: it is archived, and runs copy ${name} --to <worktree> brings it back`
      : "";
    throw new Error(`no campaign log is named ${name} in this repository's worktrees${back}`);
  }
  if (other !== undefined) {
    throw new Error(`${name} names a campaign in ${found.map(({ tree }) => tree).join(" and in ")}`);
  }
  return only;
}

export function wholeLines(path: string): string {
  const text = readFileSync(path, "utf8");
  return text.slice(0, text.lastIndexOf("\n") + 1);
}

export const campaignOriginKey = (openedAt: string, project: string | null): string | null =>
  openedAt === "" ? null : `${openedAt}\0${project ?? ""}`;

function compareScores(a: readonly number[], b: readonly number[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function keepBestOrigin<T extends { readonly name: string; readonly score: readonly number[] }>(
  byOrigin: Map<string, T>,
  key: string,
  item: T,
): T | null {
  const prev = byOrigin.get(key);
  const cmp = prev === undefined ? 1 : compareScores(item.score, prev.score);
  if (cmp > 0 || (cmp === 0 && item.name < (prev?.name ?? ""))) {
    byOrigin.set(key, item);
    return prev ?? null;
  }
  return item;
}

export function promptOpeningOf(
  path: string,
): { readonly opened: number; readonly promptHash: string; readonly project: string | null } | null {
  if (!existsSync(path)) return null;
  const raw = readHeadSync(path, PROMPT_HEAD_BYTES).toString("utf8");
  const nl = raw.indexOf("\n");
  try {
    const first =
      nl !== -1
        ? parseJsonAs<{ at?: string; kind?: string; data?: { prompt?: unknown; project?: unknown } }>(
            raw.slice(0, nl),
          )
        : raw.slice(0, 128).includes('"kind":"campaign.opened"')
          ? readFirstOfKind(path, "campaign.opened")
          : null;
    if (first === null || first.kind !== "campaign.opened" || !isString(first.data?.prompt)) return null;
    const opened = Date.parse(first.at ?? "");
    return {
      opened: Number.isNaN(opened) ? 0 : opened,
      promptHash: sha256(first.data.prompt),
      project: asString(first.data.project),
    };
  } catch {
    return null;
  }
}

export function logEvents(path: string): LogEvent[] {
  if (!existsSync(path)) throw new Error(`no log at ${path}`);
  return readCompact(path, null);
}

export function readLog(path: string): { readonly events: LogEvent[]; readonly size: number } | null {
  if (fileStat(path) === undefined) return null;
  const events = logEvents(path);
  const size = fileStat(path)?.size;
  return size === undefined ? null : { events, size };
}

export const standing = (tree: string): { commit: string; dirty: boolean } => ({
  commit: gitText(tree, "rev-parse", "HEAD"),
  dirty: gitText(tree, "status", "--porcelain") !== "",
});

function cwdOf(pid: string): string {
  try {
    return readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    return "";
  }
}

export function processes(table = runTextSyncOrThrow(["ps", "-axo", "pid=,args="]).split("\n")): Running[] {
  const found = table.flatMap((row) => {
    const [pid = "", ...args] = row.trim().split(/\s+/u);
    return writesCampaign(args) || runsAs(args, [CLI]) || args.some((arg) => arg.endsWith(SEAT))
      ? [{ pid, args }]
      : [];
  });
  if (found.length === 0) return [];
  if (existsSync("/proc/self/cwd")) {
    return found.map(({ pid: id, args }) => ({ pid: Number(id), cwd: cwdOf(id), args }));
  }
  const needCwd = found.filter(({ args }) => writesCampaign(args));
  const cwds = new Map<string, string>();
  if (needCwd.length > 0) {
    let pid = "";
    const listing = runSync(["lsof", "-a", "-d", "cwd", "-Fpn", "-p", needCwd.map((r) => r.pid).join(",")]);
    for (const line of decodeOutput(listing.stdout).split("\n")) {
      if (line.startsWith("p")) pid = line.slice(1);
      if (line.startsWith("n")) cwds.set(pid, line.slice(1));
    }
  }
  return found.map(({ pid: id, args }) => ({ pid: Number(id), cwd: cwds.get(id) ?? "", args }));
}

export function flagOf(args: readonly string[], name: string): string | undefined {
  const joined = args.find((arg) => arg.startsWith(`${name}=`));
  if (joined !== undefined) return joined.slice(name.length + 1);
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
}

export const ownArgs = (args: readonly string[]): string[] =>
  args.slice(0, args.includes("--") ? args.indexOf("--") : args.length);

export function writers(run: Run, running: readonly Running[]): Running[] {
  const treeOf = (cwd: string, args: readonly string[]) =>
    dirname(dirname(dirname(resolve(cwd, scriptOf(args) ?? ""))));
  return running.filter(
    ({ cwd, args }) =>
      treeOf(cwd, args) === run.tree &&
      isCampaign(run) &&
      writesCampaign(args) &&
      flagOf(args, "--name") === run.name,
  );
}

export function openComparisons(events: readonly LogEvent[]): string[] {
  const reported = new Set(lastReports(events).map(({ session }) => session));
  return startedComparisons(events).filter((session) => !reported.has(session));
}

export const keeperLogPath = (run: Run): string => join(dirname(run.path), "keep.out");

const cliMatches = (running: readonly Running[], match: (args: readonly string[]) => boolean) =>
  running.flatMap(({ pid, args }) =>
    pid !== runtimeProcess.pid && runsAs(args, [CLI]) && match(args) ? [pid] : [],
  );

export const waiters = (name: string, running: readonly Running[] = processes()): number[] =>
  cliMatches(running, (args) => {
    const after = args.some((arg) => arg === "--after" || arg.startsWith("--after="));
    const at = args.findIndex((arg) => arg === "pause" || (after && arg === "continue"));
    return at !== -1 && args.slice(at + 1).includes(name);
  });

export const keepers = (name: string, running: readonly Running[] = processes()): number[] =>
  cliMatches(running, (args) => {
    const at = args.indexOf("keep");
    return at !== -1 && args.includes(KEEPING) && args[at + 1] === name;
  });

type ControllerMode = "cached" | "install";

const CONTROLLERS = "ana-code";
const PREPARE_MS = 300_000;
const CONTROLLER_TTL_MS = 60_000;
const warnedReadCommit = new Set<string>();
let cachedReadCommit: string | undefined;
const preparing = new Map<string, { until: number; promise: Promise<Host | null> }>();

const STALE_LOCK = `stale() {
  holder="$(cat "$1/pid" 2>/dev/null || true)"
  case "$holder" in ''|*[!0-9]*) ;; *) ! kill -0 "$holder" 2>/dev/null; return;; esac
  stamp="$(stat -c %Y "$1" 2>/dev/null || stat -f %m "$1")"
  test "$(($(date +%s) - stamp))" -gt ${String(PREPARE_MS / 1000)}
}`;

const PRUNE_CONTROLLERS = `
if running="$(ps -axww -o args=)"; then
  if command -v lsof >/dev/null 2>&1; then
    cwds="$(lsof -a -d cwd -Fn -c bun 2>/dev/null)" || cwds=unknown
  elif test -d /proc/self; then
    cwds="$(for cwd in /proc/[0-9]*/cwd; do readlink "$cwd" 2>/dev/null || true; done)"
  else cwds=unknown; fi
  if test "$cwds" != unknown; then
    count=0
    ls -t "$root"/*.ready | while IFS= read -r marker; do
      count=$((count + 1))
      test "$count" -gt 3 || continue
      candidate="\${marker%.ready}"
      test "$candidate" != "$tree" || continue
      if test -d "$candidate.lock" && ! stale "$candidate.lock"; then continue; fi
      case "$running
$cwds" in *"$candidate"*) continue;; esac
      if git worktree remove "$candidate"; then rm -rf "$marker" "$candidate.lock"; fi
    done
  fi
fi`;

export const controllersOf = (repo: string): string =>
  join(gitText(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"), CONTROLLERS);

function readCommit(): string {
  if (cachedReadCommit !== undefined) return cachedReadCommit;
  const repo = import.meta.dir;
  const head = gitText(repo, "rev-parse", "HEAD");
  const tips = gitText(repo, "for-each-ref", "--format=%(objectname)", "refs/remotes")
    .split("\n")
    .filter((tip) => tip !== "");
  if (tips.length === 0) throw new Error("no remote branch holds a controller revision");
  const commit = gitText(repo, "merge-base", head, ...tips);
  if (commit !== head && !warnedReadCommit.has(head)) {
    warn(`remote reads use published ancestor ${commit.slice(0, 9)} of HEAD ${head.slice(0, 9)}`);
    warnedReadCommit.add(head);
  }
  cachedReadCommit = commit;
  return commit;
}

export const controllerPrep = (host: Host): string => preparation(host, readCommit(), "cached");

export function publishedAt(tree: string, revision: string): string {
  gitText(tree, "fetch", "-q", "origin");
  const commit = gitText(tree, "rev-parse", "--verify", `${revision}^{commit}`);
  const onRef =
    gitText(tree, "branch", "-r", "--contains", commit) !== "" ||
    gitText(tree, "ls-remote", "origin")
      .split("\n")
      .some((ref) => ref.startsWith(`${commit}\t`));
  if (!onRef) throw new Error(`${commit.slice(0, 9)} is on no remote branch or tag`);
  return commit;
}

export function installAt(tree: string, commit: string): void {
  if (gitText(tree, "status", "--porcelain") !== "")
    throw new Error(`${tree} holds a change no commit names`);
  if (gitText(tree, "rev-parse", "HEAD") !== commit) gitText(tree, "checkout", "-q", "--detach", commit);
  runTextSyncOrThrow(["nice", "-n", "10", capturedExecPath, "install", "--frozen-lockfile"], { cwd: tree });
}

export const atCommit = (repo: string, commit: string): string =>
  join(dirname(mainTree(repo)), `anabasis-at-${commit.slice(0, 9)}`);

export function treeAt(repo: string, commit: string): string | null {
  if (gitMaybe(repo, "cat-file", "-e", `${commit}^{commit}`) === null) return null;
  const tree = atCommit(repo, commit);
  if (!existsSync(tree)) gitText(repo, "worktree", "add", "-q", "--detach", tree, commit);
  if (!existsSync(join(tree, "node_modules"))) installAt(tree, commit);
  return tree;
}

function preparation(host: Host, commit: string, mode: ControllerMode): string {
  if (!/^[0-9a-f]{40}$/u.test(commit)) throw new Error("host preparation needs a whole commit id");
  return `set -eu
${STALE_LOCK}
cd ${shellPath(host.tree)}
root="$(git rev-parse --path-format=absolute --git-common-dir)/${CONTROLLERS}"
tree="$root/${commit}"
unready() { ! test -f "$root/${commit}.ready" || ! test -d "$tree/node_modules"; }
if ${mode === "install" ? "true" : "unready"}; then
mkdir -p "$root"
lock="$root/${commit}.lock"
until mkdir "$lock" 2>/dev/null; do
  if stale "$lock"; then mv "$lock" "$lock.stale.$$" && rm -rf "$lock.stale.$$"; else sleep 1; fi
done
echo "$$" > "$lock/pid"
trap 'rm -f "$lock/pid"; rmdir "$lock"' EXIT
git fetch -q origin
git cat-file -e ${quoted(`${commit}^{commit}`)} 2>/dev/null || git fetch -q origin ${quoted(commit)}
test "$(git rev-parse --verify ${quoted(`${commit}^{commit}`)})" = ${quoted(commit)}
test -n "$(git branch -r --contains ${quoted(commit)})" || git ls-remote origin | grep -q ${quoted(`^${commit}\t`)} || { echo 'commit is on no remote branch or tag' >&2; exit 1; }
if unready; then
rm -f "$root/${commit}.ready"
if ! test -e "$tree"; then git worktree add -q --detach "$tree" ${quoted(commit)}; fi
cd "$tree"
test "$(git rev-parse HEAD)" = ${quoted(commit)}
test -z "$(git status --porcelain)" || { echo 'control tree has uncommitted changes' >&2; exit 1; }
${treeBun(configuredRuntime(host).bun)} install --frozen-lockfile >&2
touch "$root/${commit}.ready"
${PRUNE_CONTROLLERS}
fi
rm -f "$lock/pid"
rmdir "$lock"
trap - EXIT
fi
cd "$tree"
test "$(git rev-parse HEAD)" = ${quoted(commit)}
test -z "$(git status --porcelain)" || { echo 'control tree has uncommitted changes' >&2; exit 1; }`;
}

export async function preparedHost(
  host: Host,
  commit: string,
  mode: ControllerMode = "install",
): Promise<Host> {
  const script = `${preparation(host, commit, mode)}\nprintf '%s\\n' "$tree"`;
  const tree = (await runTextOrThrow(sshScript(host, script), { timeout: PREPARE_MS })).trim();
  if (!isAbsolute(tree) || tree.includes("\n")) throw new Error(`${host.name}: no prepared control tree`);
  return { ...host, ...configuredRuntime(host), tree, prepared: true };
}

export async function readControllers(hosts: readonly Host[]): Promise<(Host | null)[]> {
  if (hosts.length === 0) return [];
  const commit = readCommit();
  const now = Date.now();
  return await Promise.all(
    hosts.map((host) => {
      const key = `${host.name} ${commit}`;
      const cached = preparing.get(key);
      if (cached !== undefined && cached.until > now) return cached.promise;
      const started = performance.now();
      const promise = preparedHost(host, commit, "cached")
        .catch((error: unknown) => {
          console.error(
            `${host.name}: ${errorMessage(error)} after ${((performance.now() - started) / 1000).toFixed(1)} s`,
          );
          return null;
        })
        .then((ready) => {
          if (ready === null) preparing.delete(key);
          else preparing.set(key, { until: Date.now() + CONTROLLER_TTL_MS, promise });
          return ready;
        });
      preparing.set(key, { until: now + PREPARE_MS, promise });
      return promise;
    }),
  );
}

const RUNTIME = ["@anthropic-ai/claude-agent-sdk", "@earendil-works/pi-ai", "@earendil-works/pi-durable"];
export const CODE_TREES = ["src", "vendor", "tools/campaign", "tools/eval"] as const;

export function codeOf(tree: string): { runtime: { bun: string }; host: string } {
  const pins = parseJsonAs<{ dependencies: Record<string, string> }>(
    readFileSync(join(tree, "package.json"), "utf8"),
  ).dependencies;
  const lock = join(tree, "bun.lock");
  const resolved = existsSync(lock) ? asRecord(Bun.JSONC.parse(readFileSync(lock, "utf8"))) : null;
  const packages = asRecord(resolved?.packages) ?? {};
  const named = (entry: JsonValue | undefined) =>
    ["dependencies", "optionalDependencies", "peerDependencies"].flatMap((field) =>
      Object.keys(asRecord(asRecord(entry)?.[field]) ?? {}),
    );
  const production = new Map<string, JsonValue | undefined>();
  const visit = (parent: readonly string[], names: readonly string[]): void => {
    for (const name of names) {
      const place = [...parent.map((_, cut) => [...parent.slice(0, parent.length - cut), name]), [name]].find(
        (each) => packages[each.join("/")] !== undefined,
      );
      const key = place?.join("/") ?? "";
      if (place === undefined || production.has(key)) continue;
      const entry = packages[key];
      production.set(key, entry);
      visit(place, named(Array.isArray(entry) ? entry[2] : undefined));
    }
  };
  visit([], named(asRecord(resolved?.workspaces)?.[""]));
  const trees = CODE_TREES.map((part) =>
    existsSync(join(tree, part)) ? treeContent(join(tree, part)) : null,
  );
  return {
    runtime: { ...Object.fromEntries(RUNTIME.map((n) => [n, pins[n] ?? "unpinned"])), bun: Bun.version },
    host: hashJsonValue([...trees, resolved === null ? null : Object.fromEntries(production)]),
  };
}

export const hostOf = (tree: string): string | undefined =>
  ["src", "vendor", "package.json"].every((part) => existsSync(join(tree, part)))
    ? codeOf(tree).host
    : undefined;

export const campaignLog = (name: string): string => join(REPO, CAMPAIGNS, name, LOG_FILE);

export function bunFault(tree: string): string | null {
  const manifest = join(tree, "package.json");
  if (!existsSync(manifest)) return null;
  const record = parseJsonAs<Record<string, JsonValue>>(readFileSync(manifest, "utf8"));
  const pins = [record.packageManager, asRecord(record.engines)?.bun];
  return pins[0] === `bun@${Bun.version}` && pins[1] === Bun.version
    ? null
    : `${manifest}: ${pins.map(String).join(" and ")} must pin the executing Bun ${Bun.version}`;
}

export function treeFault(tree: string): string | null {
  const own = gitMaybe(tree, "rev-parse", "--path-format=absolute", "--git-dir");
  if (own === null) return null;
  const moved =
    own === gitMaybe(tree, "rev-parse", "--path-format=absolute", "--git-common-dir")
      ? "is its repository's main worktree"
      : existsSync(join(own, FOLLOWED))
        ? `is kept at the top of the open stack (${FOLLOWED})`
        : null;
  return moved === null
    ? null
    : `${tree} ${moved}, which is checked out again under a running seat; start a run or a simulation from a worktree of its own (\`git worktree add --detach <path> <commit>\`, as \`runs fresh\` makes one)`;
}
