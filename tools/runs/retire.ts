import { DAY_MS } from "#src/meta/clock.ts";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "#src/meta/filesystem.ts";
import { gitMaybe, gitText, mainTree, type Worktree as Tree, worktreeList } from "#src/meta/git.ts";
import { hold, held as lockHeld, recordIn, release as unlock } from "#src/meta/holder.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { asRecord, isRecord } from "#src/meta/json-shape.ts";
import { homedir } from "#src/meta/os.ts";
import { basename, dirname, join } from "#src/meta/path.ts";
import { parseArgs, runtimeProcess, warn } from "#src/meta/process.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { decodeOutput, runSync, runTextSyncOrThrow } from "#src/meta/subprocess.ts";
import { SCRATCH_ROOTS, SUITE_SCRATCH_ROOT } from "#src/sandbox/policy.ts";
import { claimed, releaseLeft } from "#src/sandbox/sandbox-root.ts";
import { benchesOf, hostsOf, MUTATION_RUNS, RUNNER_SLOTS } from "./host-config.ts";
import { release, unreleasedSandboxes } from "./manage.ts";
import { stillRunning, unlaunchedSeed } from "./receipt.ts";
import { archived, archiveOf, controllersOf, HERE, Misused, processes, runs } from "./registry.ts";
import { syncRuns, takeRetired } from "./snapshots.ts";

export interface Sweep {
  readonly main: string;
  readonly days: number;
  readonly now: number;
  readonly yes: boolean;
}

type Open = Map<string, ReturnType<typeof unreleasedSandboxes>>;

const TREE_DAYS = 7;
const DIRTY_DAYS = 14;
const say = (sweep: Sweep, line: string) => console.log(`${sweep.yes ? "" : "would: "}${line}`);
const daysSince = (sweep: Sweep, ms: number) => (sweep.now - ms) / DAY_MS;

export async function archiveIdle(sweep: Sweep, open: Open): Promise<Set<string>> {
  const [moved, taken, own] = [new Set<string>(), new Set<string>(), archiveOf(sweep.main, HERE)];
  for (const run of [...runs(sweep.main), ...archived(sweep.main).filter(unlaunchedSeed)]) {
    if (daysSince(sweep, lstatSync(run.path).mtimeMs) < sweep.days || stillRunning(run, processes())) {
      continue;
    }
    const left = (open.get(run.path) ?? []).filter(({ root }) => !claimed(root));
    await release(run, processes(), sweep.yes ? "release" : "describe", left);
    const from = run.end === "solve.finished" ? run.path : dirname(run.path);
    if (unlaunchedSeed(run)) {
      say(sweep, `${from}: a seed, deleted`);
      moved.add(run.path);
      if (sweep.yes) rmSync(from, { recursive: true, force: true });
      continue;
    }
    const name = run.end === "solve.finished" ? join(".live", basename(run.path)) : run.name;
    const to = [name, `${name}.${basename(run.tree)}`]
      .map((each) => join(own, each))
      .find((path) => !existsSync(path) && !taken.has(path));
    if (to === undefined) {
      warn(`${from}: the archive holds ${run.name} under both its names, so it stays`);
      continue;
    }
    say(sweep, `${from} -> ${to}`);
    moved.add(run.path);
    taken.add(to);
    if (!sweep.yes) continue;
    mkdirSync(dirname(to), { recursive: true });
    runTextSyncOrThrow(["mv", from, to]);
  }
  return moved;
}

function users(): string[] {
  const cmd = ["lsof", "-a", "-d", "cwd", "-Fn"];
  const cwd =
    runtimeProcess.platform === "linux" ? runTextSyncOrThrow(cmd) : decodeOutput(runSync(cmd).stdout);
  return [
    ...runTextSyncOrThrow(["ps", "-axo", "args="]).split("\n"),
    ...cwd.split("\n").flatMap((line) => (line.startsWith("n") ? [`${line.slice(1)}/`] : [])),
  ];
}

export async function releaseScratch(sweep: Sweep, parents: readonly string[]): Promise<Open> {
  const open: Open = new Map();
  for (const run of runs(sweep.main)) {
    try {
      open.set(run.path, unreleasedSandboxes(run));
    } catch (error) {
      warn(`${run.name}: ${errorMessage(error)}, so no root is released by its claim in this sweep`);
      return open;
    }
  }
  const spared = new Set([...open.values()].flatMap((roots) => roots.map(({ root }) => root)));
  const before = sweep.now - TREE_DAYS * DAY_MS;
  const safe = parents.filter(
    (parent) => lstatSync(parent, { throwIfNoEntry: false })?.isDirectory() === true,
  );
  if (runtimeProcess.platform === "linux") {
    const seen = users();
    for (const parent of safe) {
      for (const entry of readdirSync(parent, { withFileTypes: true })) {
        const path = join(parent, entry.name);
        if (entry.isSymbolicLink() || seen.some((line) => line.includes(path))) spared.add(path);
      }
    }
  }
  const left = await releaseLeft(safe, before, "describe", spared);
  say(sweep, `${String(left.length)} seat root(s) and host folder(s) nobody holds, released`);
  if (sweep.yes) await releaseLeft(safe, before, "release", spared);
  return open;
}

function keepCommits(
  sweep: Sweep,
  tips: readonly string[],
  leaving: readonly string[],
  staying: readonly string[],
) {
  if (tips.length === 0) return;
  const unheld = new Set(
    gitText(
      sweep.main,
      "rev-list",
      ...tips,
      "--not",
      "--single-worktree",
      ...leaving.map((name) => `--exclude=refs/heads/${name}`),
      "--all",
      ...staying,
    ).split("\n"),
  );
  for (const tip of new Set(tips.filter((each) => unheld.has(each)))) {
    say(sweep, `tag retired/${tip.slice(0, 9)} keeps ${tip.slice(0, 9)}, which nothing else holds`);
    if (sweep.yes) gitText(sweep.main, "update-ref", `refs/tags/retired/${tip.slice(0, 9)}`, tip);
  }
}

function idleTrees(sweep: Sweep, trees: readonly Tree[], archiving: ReadonlySet<string>): Tree[] {
  const logs = new Set(runs(sweep.main).flatMap((run) => (archiving.has(run.path) ? [] : [run.tree])));
  const controllers = controllersOf(sweep.main);
  const heads = trees.flatMap((tree) => tree.head ?? []);
  const committed = new Map(
    (heads.length === 0 ? "" : gitText(sweep.main, "log", "--no-walk=unsorted", "--format=%H %ct", ...heads))
      .split("\n")
      .map((line) => [line.slice(0, line.indexOf(" ")), Number(line.slice(line.indexOf(" ") + 1)) * 1000]),
  );
  const seen = users();
  return trees
    .filter((tree) => existsSync(tree.path) && dirname(tree.path) !== controllers && !logs.has(tree.path))
    .filter((tree) => {
      const touched = readdirSync(tree.path).map((entry) => lstatSync(join(tree.path, entry)).mtimeMs);
      const idle = daysSince(sweep, Math.max(committed.get(tree.head ?? "") ?? 0, ...touched));
      if (idle < TREE_DAYS || seen.some((line) => line.includes(tree.path))) return false;
      const dirty = (gitMaybe(tree.path, "status", "--porcelain") ?? "changed") !== "";
      if (dirty && idle < DIRTY_DAYS) {
        console.log(`${tree.path}: idle ${idle.toFixed(1)} days with a change no commit names, kept`);
        return false;
      }
      say(
        sweep,
        `${tree.path}: idle ${idle.toFixed(1)} days${dirty ? ", its uncommitted change with it" : ""}, deleted`,
      );
      return true;
    })
    .toSorted((a, b) => b.path.length - a.path.length);
}

function idleBranches(sweep: Sweep, trees: readonly Tree[]): { name: string; tip: string }[] {
  const held = new Set(trees.map((tree) => tree.branch));
  const logs = join(gitText(sweep.main, "rev-parse", "--path-format=absolute", "--git-common-dir"), "logs");
  return gitText(
    sweep.main,
    "for-each-ref",
    "--format=%(refname:lstrip=2) %(objectname) %(committerdate:unix)",
    "refs/heads",
  )
    .split("\n")
    .flatMap((row) => {
      const [name = "", tip = "", at = "0"] = row.split(" ");
      const reflog = join(logs, "refs", "heads", name);
      const used = Math.max(Number(at) * 1000, existsSync(reflog) ? lstatSync(reflog).mtimeMs : 0);
      if (name === "" || held.has(name) || daysSince(sweep, used) < TREE_DAYS) return [];
      say(
        sweep,
        `branch ${name}: idle ${daysSince(sweep, used).toFixed(1)} days, no worktree holds it, deleted`,
      );
      return [{ name, tip }];
    });
}

export function retireUnused(sweep: Sweep, archiving: ReadonlySet<string>): void {
  const [first, ...others] = worktreeList(sweep.main);
  const doomed = idleTrees(sweep, others, archiving);
  const staying = [first, ...others.filter((tree) => !doomed.includes(tree))].flatMap((tree) => tree ?? []);
  keepCommits(
    sweep,
    doomed.flatMap((tree) => tree.head ?? []),
    [],
    staying.flatMap((tree) => tree.head ?? []),
  );
  for (const tree of sweep.yes ? doomed : []) {
    if (users().some((line) => line.includes(tree.path))) continue;
    runSync(["chmod", "-R", "u+w", tree.path]);
    rmSync(tree.path, { recursive: true, force: true });
  }
  if (sweep.yes) gitText(sweep.main, "worktree", "prune");
  const left = sweep.yes ? worktreeList(sweep.main) : staying;
  const branches = idleBranches(sweep, left);
  const names = branches.map((each) => each.name);
  keepCommits(
    sweep,
    branches.map((each) => each.tip),
    names,
    left.flatMap((tree) => tree.head ?? []),
  );
  if (sweep.yes && names.length > 0) gitText(sweep.main, "branch", "-D", ...names);
}

export function trashIdleSlots(sweep: Sweep, home = homedir()): string[] {
  const folder = join(home, RUNNER_SLOTS);
  if (!existsSync(folder) || realpathSync(folder) !== join(realpathSync(home), RUNNER_SLOTS)) return [];
  const entries = readdirSync(folder);
  const seen = users();
  const doomed = entries
    .filter((entry) => /-slot-\d+$/u.test(entry))
    .map((slot) => [slot, ...entries.filter((e) => e.startsWith(`${slot}.`))].map((e) => join(folder, e)))
    .filter(([slot = "", ...beside]) => {
      const idle = daysSince(sweep, Math.max(...[slot, ...beside].map((p) => lstatSync(p).mtimeMs)));
      if (idle < TREE_DAYS || seen.some((line) => line.includes(slot))) return false;
      say(sweep, `${slot}: no check for ${idle.toFixed(1)} days, to the Trash`);
      return true;
    })
    .flat();
  return trash(sweep, doomed);
}

function trash(sweep: Sweep, doomed: string[]): string[] {
  if (!sweep.yes || doomed.length === 0) return doomed;
  const command = runtimeProcess.platform === "darwin" ? ["/usr/bin/trash"] : ["gio", "trash"];
  try {
    const moved = runSync([...command, ...doomed]);
    if (moved.exitCode !== 0) {
      throw new Error(decodeOutput(moved.stderr).trim() || `exit ${String(moved.exitCode)}`);
    }
  } catch (error) {
    console.error(`${command.join(" ")} could not move all idle workers: ${errorMessage(error)}`);
    runtimeProcess.exitCode = 1;
    return [];
  }
  return doomed;
}

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });

function cleanCopy(path: string, clone: boolean): boolean {
  if (stat(path)?.isDirectory() !== true || stat(join(path, ".git"))?.isDirectory() !== true) return false;
  const ignored = clone ? [":!.ana-mutate-clone", ":!.ana/d2/test-*", ":!.ana/logins-closed.json"] : [];
  const files = [".", ":!node_modules", ":!packages/ui/node_modules", ...ignored];
  const refs = ["--all", "--reflog", "HEAD", ...(clone ? [] : ["--not", "HEAD"])];
  const status = ["--no-optional-locks", "status", "--porcelain", "--ignored", "--untracked-files=all"];
  return (
    gitMaybe(path, ...status, "--", ...files) === "" &&
    gitMaybe(path, "rev-list", "--count", ...refs) === (clone ? "1" : "0")
  );
}

function mutationGroup(root: string, paths: readonly string[]): boolean {
  if (!cleanCopy(root, false)) return false;
  const base = gitMaybe(root, "rev-parse", "--verify", "refs/mutate/base");
  if (base === null || base !== gitMaybe(root, "rev-parse", "HEAD")) return false;
  const tree = gitMaybe(root, "rev-parse", "HEAD^{tree}");
  return (
    tree !== null &&
    paths.every((path) => {
      if (path === root) return true;
      if (path === `${root}-baselines.json` && stat(path)?.isFile() === true) {
        const cache = asRecord(capturedJsonParse(readFileSync(path, "utf8")));
        return cache?.commit === base && isRecord(cache.suites);
      }
      const marker = join(path, ".ana-mutate-clone");
      return (
        /^-clones\.clone-\d+$/u.test(path.slice(root.length)) &&
        cleanCopy(path, true) &&
        gitMaybe(path, "rev-parse", "HEAD^{tree}") === tree &&
        stat(marker)?.isFile() === true &&
        readFileSync(marker, "utf8").trim() === `ana-mutate-clone:${base}`
      );
    })
  );
}

export function trashIdleMutations(sweep: Sweep, home = homedir()): string[] {
  const folder = join(realpathSync(home), MUTATION_RUNS);
  if (!existsSync(folder) || realpathSync(folder) !== folder) return [];
  return readdirSync(folder)
    .filter((entry) => /^[\w.-]+-\d+-[a-f0-9]{8}$/u.test(entry))
    .flatMap((entry) => retireMutation(sweep, folder, entry));
}

function retireMutation(sweep: Sweep, folder: string, entry: string): string[] {
  const root = join(folder, entry);
  const lock = `${root}-clones.ana-mutate.lock`;
  if (stat(lock) && !/ (?:mutate|retire)$/u.test(recordIn(lock))) return [];
  if (stat(`${lock}.next`) || (sweep.yes ? !hold(lock, "retire") : lockHeld(lock))) return [];
  try {
    const paths = readdirSync(folder)
      .filter((name) => name.startsWith(entry))
      .map((name) => join(folder, name))
      .filter((path) => path !== lock);
    if (!paths.includes(root) || paths.some((path) => daysSince(sweep, lstatSync(path).mtimeMs) < TREE_DAYS))
      return [];
    if (!mutationGroup(root, paths) || users().some((line) => line.includes(root))) return [];
    say(sweep, `${root}: idle mutation worker and its scratch files, to the Trash`);
    const siblings = paths.filter((path) => path !== root);
    const moved = trash(sweep, siblings);
    return moved.length === siblings.length ? [...trash(sweep, [root]), ...moved] : moved;
  } catch (error) {
    warn(`${root}: ${errorMessage(error)}, kept`);
    return [];
  } finally {
    if (sweep.yes) unlock(lock);
  }
}

export async function retire(args: readonly string[]): Promise<void> {
  const { values } = parseArgs({
    args: [...args],
    options: { days: { type: "string", default: "1" }, yes: { type: "boolean", default: false } },
  });
  const days = Number(values.days);
  if (!Number.isFinite(days) || days < 0) throw new Misused();
  const sweep: Sweep = { main: mainTree(runtimeProcess.cwd()), days, now: Date.now(), yes: values.yes };
  const cleared = new Set(benchesOf().flatMap(({ host }) => (host === undefined ? [] : [host.name])));
  console.log(
    `retire at ${new Date(sweep.now).toISOString()}${sweep.yes ? "" : ": nothing is done without --yes"}`,
  );
  const open = await releaseScratch(sweep, [...SCRATCH_ROOTS, SUITE_SCRATCH_ROOT]);
  const archivedRuns = await archiveIdle(sweep, open);
  if (runtimeProcess.platform === "linux") trashIdleMutations(sweep);
  else retireUnused(sweep, archivedRuns);
  trashIdleSlots(sweep);
  for (const host of hostsOf()) {
    try {
      say(
        sweep,
        `${host.name}: its campaigns' records, and those no process writes whole, into ${archiveOf(sweep.main, host.name)}`,
      );
      if (sweep.yes) {
        await syncRuns([], { from: host.name, depth: "record" });
        await syncRuns([], { from: host.name, depth: "whole", closed: true });
      }
      const before = cleared.has(host.name) ? undefined : sweep.now - TREE_DAYS * DAY_MS;
      say(
        sweep,
        `${host.name}: takes what its copy here holds whole${before === undefined ? "" : ` after ${String(TREE_DAYS)} days`}; --yes copies first and can take more`,
      );
      await takeRetired(host, sweep.yes ? "take" : "describe", before);
    } catch (error) {
      console.error(`${host.name}: ${errorMessage(error)}`);
      runtimeProcess.exitCode = 1;
    }
  }
}
