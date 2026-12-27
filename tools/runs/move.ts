import { isAblationPaused } from "#src/campaign/opening.ts";
import { foreignTreeFiles, placeOf, UNAME_PLACES } from "#src/harness/setup.ts";
import { CALL_KINDS, LOG_FILE, readCompact } from "#src/kernel/log.ts";
import { TOOL_TREE_DIR } from "#src/meta/bundle-layout.ts";
import {
  copyTree,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "#src/meta/filesystem.ts";
import { mainTree, worktrees } from "#src/meta/git.ts";
import { keyIfDefined } from "#src/meta/json-shape.ts";
import { tmpdir } from "#src/meta/os.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import { dirname, isSafePathSegment, join, resolve } from "#src/meta/path.ts";
import { runTextSyncOrThrow } from "#src/meta/subprocess.ts";
import { recordDegradations } from "./alerts.ts";
import {
  argsOf,
  type Host,
  hostNamed,
  hostsOf,
  Misused,
  ownName,
  quoted,
  rsync,
  shellOn,
  shellPath,
  sideOf,
} from "./host-config.ts";
import { loginPresent, roomToStart } from "./logins.ts";
import { continueRun, pause, said } from "./manage.ts";
import { lastLaunch, payerOf, stillRunning } from "./receipt.ts";
import {
  archiveOf,
  CAMPAIGNS,
  HERE,
  preparedHost,
  processes,
  publishedAt,
  readNamed,
  writers,
} from "./registry.ts";
import { fetchBenches, syncRuns, verbOn } from "./snapshots.ts";
import { outOfStep } from "./sync.ts";

interface End {
  readonly name: string;
  readonly host: Host | undefined;
  readonly repo: string;
}

function rehomed(flags: readonly string[], from: string, to: string): string[] {
  const under = `${from}/`;
  return flags.map((flag) => {
    if (flag.startsWith(under)) return `${to}/${flag.slice(under.length)}`;
    const eq = flag.indexOf(`=${under}`);
    return eq === -1 ? flag : `${flag.slice(0, eq + 1)}${to}/${flag.slice(eq + 1 + under.length)}`;
  });
}

const at = (end: End, script: string): string => runTextSyncOrThrow(shellOn(end.host, script)).trim();

function endOf(name: string): End {
  const host = name === HERE ? undefined : hostNamed(name);
  const end = { name, host, repo: "" };
  return {
    ...end,
    repo: at(end, `cd ${host === undefined ? "." : shellPath(host.tree)} && git rev-parse --show-toplevel`),
  };
}

function treeOf(end: End, name: string): string | undefined {
  const found = at(
    end,
    `git -C ${quoted(end.repo)} worktree list --porcelain | sed -n 's/^worktree //p' | while IFS= read -r w; do test -f "$w/${CAMPAIGNS}/${name}/${LOG_FILE}" && echo "$w"; done; true`,
  )
    .split("\n")
    .filter((line) => line !== "");
  const [only, other] = found;
  if (other !== undefined) throw new Error(`${name} names a campaign in ${found.join(" and in ")}`);
  return only;
}

async function readAt<T>(
  end: End,
  dir: string,
  filters: readonly string[],
  read: (here: string) => T | Promise<T>,
) {
  if (end.host === undefined) return await read(dir);
  const stage = mkdtempSync(join(tmpdir(), "ana-move-read-"));
  try {
    await rsync(`${sideOf(end.host, dir)}/`, `${stage}/`, ...filters);
    return await read(stage);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

async function inStepAt(to: End, mode: "read" | "apply"): Promise<void> {
  const behind = await outOfStep(to.name, to.host, mode);
  if (behind.length === 0) return;
  const why = `${to.name} is out of step where a seat would find it: ${behind.join("; ")}`;
  if (mode === "apply") throw new Error(`${why}; nothing was stopped or moved`);
  console.log(`${why}; --yes brings it in step first`);
}

async function runnableAt(from: End, to: End, dir: string): Promise<void> {
  const [source, destination] = [from, to].map((end) => UNAME_PLACES.get(at(end, "uname -sm")));
  if (source === destination) return;
  if (destination === undefined) throw new Error(`${to.name} is no machine a harness is read for`);
  const trees = [
    "--include=/states/",
    "--include=/states/*/",
    `--include=/states/*/${TOOL_TREE_DIR}/***`,
    "--include=/exams/",
    "--include=/exams/*/",
    "--include=/exams/*/bundle/",
    `--include=/exams/*/bundle/${TOOL_TREE_DIR}/***`,
    "--exclude=*",
  ];
  const found = await readAt(from, dir, trees, async (here) => {
    const entries = (root: string, tail: readonly string[], label: (name: string) => string) =>
      (existsSync(root) ? readdirSync(root) : []).map((entry) => ({
        tag: label(entry),
        tree: join(root, entry, ...tail, TOOL_TREE_DIR),
      }));
    const dirs = [
      ...entries(join(here, "states"), [], (state) => state.slice(0, 12)),
      ...entries(join(here, "exams"), ["bundle"], (exam) => `exam/${exam}`),
    ];
    return dirs.flatMap(({ tag, tree }) =>
      foreignTreeFiles(tree, placeOf(destination))
        .slice(0, 3)
        .map(({ path, why }) => `${tag} ${path} (${why})`),
    );
  });
  if (found.length > 0) {
    throw new Error(
      `kept harnesses or exam toolchains hold programs ${to.name} cannot run, and neither is rebuilt: ${found.slice(0, 6).join(", ")}; move it to a machine of its own system and processor: nothing was stopped or moved`,
    );
  }
}

async function relayCopy(from: End, to: End, src: string, dst: string): Promise<void> {
  const stage = from.host && to.host ? mkdtempSync(join(tmpdir(), "ana-move-")) : undefined;
  try {
    if (stage !== undefined) await rsync(`${sideOf(from.host, src)}/`, `${stage}/`);
    await rsync(`${stage ?? sideOf(from.host, src)}/`, `${sideOf(to.host, dst)}/`);
  } finally {
    if (stage !== undefined) rmSync(stage, { recursive: true, force: true });
  }
}

async function movedAblationPaused(from: End, to: End, sourceDir: string, treeDir: string): Promise<boolean> {
  if (from.host === undefined) return isAblationPaused(readCompact(join(sourceDir, LOG_FILE), CALL_KINDS));
  if (to.host === undefined) return isAblationPaused(readCompact(join(treeDir, LOG_FILE), CALL_KINDS));
  return await readAt(from, sourceDir, ["--include=/log.jsonl", "--exclude=/*"], (here) =>
    isAblationPaused(readCompact(join(here, LOG_FILE), CALL_KINDS)),
  );
}

export async function move(args: readonly string[]): Promise<void> {
  const { values, positionals } = argsOf(args, {
    to: { type: "string" },
    from: { type: "string", default: HERE },
    login: { type: "string" },
    after: { type: "string", default: "finished" },
    hold: { type: "boolean", default: false },
    yes: { type: "boolean", default: false },
  });
  const [name, ...given] = positionals;
  const own = ownName();
  const [fromName = HERE, toName] = [values.from, values.to].map((end) => (end === own ? HERE : end));
  if (name === undefined || !isSafePathSegment(name) || toName === undefined || toName === fromName) {
    throw new Misused();
  }
  const [from, to] = [endOf(fromName), endOf(toName)];
  const source = treeOf(from, name);
  const tree = join(dirname(to.repo), `anabasis-${name}`);
  const folder = (root: string) => join(root, CAMPAIGNS, name);
  const size = (end: End, root: string) =>
    Number(at(end, `{ wc -c < ${quoted(join(folder(root), LOG_FILE))}; } 2>/dev/null || echo 0`));
  const taken = at(
    to,
    `test -e ${quoted(tree)} && { git -C ${quoted(tree)} rev-parse HEAD 2>/dev/null || echo taken; }; true`,
  );
  if (source === undefined) {
    throw new Error(
      taken === ""
        ? `no worktree ${from.name} holds a campaign ${name}`
        : `${tree} is there already on ${to.name}: no worktree on ${from.name} holds ${name}; inspect ${folder(tree)} on ${to.name}, then use runs continue ${name} there (with explicit flags after -- if no launch receipt exists); if incomplete, recover the source folder from .ana/moved/; nothing was stopped or moved`,
    );
  }
  const commit = at(from, `git -C ${quoted(source)} rev-parse HEAD`);
  const resumed =
    taken === commit &&
    at(to, `git -C ${quoted(tree)} status --porcelain`) === "" &&
    size(to, tree) <= size(from, source);
  if (taken !== "" && !resumed) {
    throw new Error(
      `${tree} is there already on ${to.name}: the source remains at ${folder(source)} on ${from.name}; preserve ${folder(tree)} outside ${tree}, remove the destination with git -C ${quoted(to.repo)} worktree remove ${quoted(tree)} on ${to.name}, then retry; nothing was stopped or moved`,
    );
  }
  const launch = await readAt(from, folder(source), ["--include=/launch-*.json", "--exclude=/*"], (here) =>
    lastLaunch(join(here, LOG_FILE)),
  );
  await runnableAt(from, to, folder(source));
  const kept = given.length > 0 ? given : (launch?.flags ?? null);
  if (kept === null && !values.hold) {
    throw new Error(
      `${name} has no launch receipt at ${folder(source)}: supply campaign flags after -- or use --hold; nothing was stopped or moved`,
    );
  }
  const flags = given.length > 0 ? given : rehomed(kept ?? [], dirname(from.repo), dirname(to.repo));
  console.log(
    `${name}: from ${source} (${from.name}) at ${commit.slice(0, 9)} to ${tree} (${to.name})${resumed ? ", going on with the copy an earlier move left" : ""}, after its next ${values.after}`,
  );
  await inStepAt(to, values.yes ? "apply" : "read");
  if (!values.yes) return console.log("nothing is done without --yes");
  const numbered = values.login ?? launch?.login;
  await roomToStart(payerOf(numbered, flags), to.host?.name ?? "here", name);
  if (
    to.host !== undefined &&
    numbered !== undefined &&
    !values.hold &&
    !(await loginPresent(to.host, numbered))
  ) {
    throw new Error(`login ${numbered} must be carried to ${to.name} first: nothing was stopped or moved`);
  }
  const controller = to.host === undefined ? undefined : await preparedHost(to.host, commit);
  if (to.host === undefined) publishedAt(to.repo, commit);
  const paused = ["pause", name, "--after", values.after, "--yes"];
  if (from.host === undefined) {
    await pause(paused.slice(1));
    if (writers({ name, tree: source, path: join(folder(source), LOG_FILE) }, processes()).length > 0)
      throw new Error(`${name} still has a live writer at ${from.name}: nothing was moved`);
  } else if ((await verbOn(from.host, paused)) !== 0)
    throw new Error(`${name} did not pause at ${from.name}`);
  const worktree = `git -C ${quoted(to.repo)} worktree add -q --detach ${quoted(tree)} ${quoted(commit)} && `;
  at(to, `${resumed ? "" : worktree}mkdir -p ${quoted(folder(tree))}`);
  await relayCopy(from, to, folder(source), folder(tree));
  if (size(from, source) !== size(to, tree)) {
    throw new Error(`the log did not arrive whole in ${folder(tree)}: ${folder(source)} is left as it was`);
  }
  const ablationPaused = values.hold
    ? false
    : await movedAblationPaused(from, to, folder(source), folder(tree));
  const aside = backupPathFor(source, name);
  if (from.host === undefined) setAside(folder(source), aside);
  else at(from, `mkdir -p ${quoted(dirname(aside))} && mv ${quoted(folder(source))} ${quoted(aside)}`);
  const archived = archiveOf(runtimeProcess.cwd(), from.name, name);
  if (existsSync(archived)) setAside(archived, backupPathFor(mainTree(runtimeProcess.cwd()), name));
  console.log(
    `${name} is in ${tree} on ${to.name}, and its folder at ${from.name} was set aside as ${aside}`,
  );
  const going = [
    "continue",
    name,
    ...(values.login === undefined ? [] : ["--login", values.login]),
    "--yes",
    "--",
    ...flags,
  ];
  if (values.hold || ablationPaused) {
    const why = ablationPaused ? "held (reached --ablation pause)" : "held";
    console.log(
      `${why}: go on with bun run runs ${to.host === undefined ? "" : `on ${to.name} `}${going.join(" ")}`,
    );
    if (kept === null) console.log("no launch receipt: supply campaign flags after -- to continue");
    return;
  }
  if (to.host === undefined) await continueRun(going.slice(1));
  else if (controller !== undefined && (await verbOn(controller, going)) !== 0) {
    throw new Error(`${name} did not go on at ${to.name}`);
  }
}

export async function fetch(args: readonly string[]): Promise<void> {
  const { values, positionals } = argsOf(args, {
    from: { type: "string" },
    whole: { type: "boolean", default: false },
  });
  const [name, ...rest] = positionals;
  if (rest.length > 0) throw new Misused();
  if (name !== undefined && hostsOf().length === 0) {
    throw new Error(`ANA_HOSTS lists no host, so there is nowhere to fetch ${name} from`);
  }
  const copies = await syncRuns(name === undefined ? [] : [name], {
    ...keyIfDefined("from", values.from),
    ...(name === undefined ? { depth: values.whole ? "whole" : "record" } : { match: "exact" }),
  });
  if (copies.length === 0 && name !== undefined) {
    throw new Error(`no host ANA_HOSTS lists holds a campaign ${name}`);
  }
  for (const log of copies) console.log(log);
  if (name !== undefined) return;
  for (const line of recordDegradations(copies, runtimeProcess.cwd())) console.log(line);
  for (const folder of await fetchBenches()) console.log(folder);
}

export function copy(args: readonly string[]): void {
  const { values, positionals } = argsOf(args, {
    to: { type: "string" },
    yes: { type: "boolean", default: false },
  });
  const [name] = positionals;
  const trees = worktrees(runtimeProcess.cwd());
  const to = trees.find((tree) => values.to !== undefined && tree === resolve(values.to));
  if (name === undefined || to === undefined) {
    throw new Misused(`--to names a worktree of this repository: ${trees.join(", ")}`);
  }
  const run = readNamed(name);
  if (run.archived !== undefined && run.archived !== HERE) {
    throw new Error(
      `${name} is a copy of a campaign ${run.archived} holds: runs move takes one to another machine`,
    );
  }
  if (stillRunning(run, processes())) {
    throw new Error(`${name} is being written or kept in ${run.tree}: pause it first`);
  }
  const from = dirname(run.path);
  const into = join(to, CAMPAIGNS, name);
  if (existsSync(into)) throw new Error(`${into} is there already`);
  if (!values.yes) return said(run, `would be copied whole to ${into}, and its folder here set aside`);
  copyTree(from, into);
  if (statSync(join(into, LOG_FILE)).size !== statSync(run.path).size) {
    throw new Error(`the copy of ${run.path} is not whole: ${from} is left as it was`);
  }
  const aside = backupPathFor(run.tree, name);
  setAside(from, aside);
  console.log(`${name} is in ${to} now, and its folder was set aside as ${aside}; go on with runs continue`);
}

function backupPathFor(tree: string, name: string): string {
  return join(tree, ".ana", "moved", `${name}-${new Date().toISOString().replaceAll(/[:.]/gu, "")}`);
}

function setAside(folder: string, aside: string): void {
  mkdirSync(dirname(aside), { recursive: true });
  renameSync(folder, aside);
}
