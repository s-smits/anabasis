/**
 * Read remote campaigns through the local readers, execute remote verbs over `ANA_HOSTS`, and
 * refresh copies in the archive. Copies never become runnable campaigns.
 *
 *   bun run runs catalogue
 *   bun run runs on <host> <verb> [args ...]
 *   bun run runs hosts [--all] [--health [--here]]
 *   bun run runs holds <name ...>
 */
import { type Static, type TSchema, Type } from "typebox";
import { Value } from "typebox/value";
import { CODEX_AUTH } from "#src/agent/backends/models.ts";
import { openingOf } from "#src/campaign/opening.ts";
import { DELIVERABLES } from "#src/kernel/answer-files.ts";
import { LOG_FILE, read as readLog, truncatePartial } from "#src/kernel/log.ts";
import { cloneFile, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from "#src/meta/filesystem.ts";
import { hold, release } from "#src/meta/holder.ts";
import { capturedJsonParse, capturedJsonStringify, parseJsonAs } from "#src/meta/json-runtime.ts";
import { isNumber, type JsonValue } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { dirname, isAbsolute, join } from "#src/meta/path.ts";
import { isSafePathSegment } from "#src/meta/path-segment.ts";
import { pooled } from "#src/meta/pool.ts";
import { capturedSpawn, runtimeProcess, warn } from "#src/meta/process.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { runCaptured, runTextOrThrow } from "#src/meta/subprocess.ts";
import { scanText } from "../secrets/rules.ts";
import {
  benchesOf,
  CARRIED,
  configuredRuntime,
  type Host,
  hostNamed,
  hostsOf,
  quoted,
  rsync,
  RUN_CAP,
  shellPath,
  sideOf,
  sshScript,
  treeBun,
} from "./host-config.ts";
import PACKAGE_PATHS from "./package-paths.py" with { type: "text" };
import { keepObservation, observationAt, stderrTail } from "./receipt.ts";
import {
  ARCHIVE,
  archiveOf,
  CLI,
  fileStat,
  HERE,
  keepers,
  namedAt,
  namedIn,
  originals,
  processes,
  readable,
  readControllers,
  readNamed,
  recordsHere,
  type Run,
  runs,
  SEED_FILE,
  writers,
} from "./registry.ts";

interface RemoteRun {
  readonly name: string;
  readonly path: string;
  readonly project: string | null;
  readonly open: boolean;
  readonly kept: boolean;
  readonly stderr: string | null;
  readonly bytes: number | null;
}

type Depth = "record" | "whole";

const PROGRAMS_ONLY = [
  "--include=/trees/",
  "--include=/trees/*/",
  "--include=/trees/*/export.json",
  "--include=/trees/*/scripts/",
  "--include=/trees/*/scripts/toolchain/",
  "--include=/trees/*/scripts/toolchain/bin/***",
  "--include=/trees/*/harness/",
  "--include=/trees/*/harness/.toolchain/",
  "--include=/trees/*/harness/.toolchain/bin/***",
  "--include=/trees/*/harness/.toolchain/*/",
  "--include=/trees/*/harness/.toolchain/*/bin/***",
  "--exclude=/trees/**",
];
export const PRIVATE_NAMES = [".env", ".env.*", "*.env", CODEX_AUTH];
const EXCLUDED = PRIVATE_NAMES.map((name) => `--exclude=${name}`);
export const DERIVED: ReadonlySet<string> = new Set([
  "node_modules",
  ".bundle-snapshots",
  "__pycache__",
  ".git",
  ".cache",
  ".cargo",
  ".local",
  ".matplotlib",
  "Library",
]);
const DERIVED_LIST = [...DERIVED];
export const PACKAGED = `python3 -I -c ${quoted(PACKAGE_PATHS)} ${DERIVED_LIST.map(quoted).join(" ")}`;
const FIND_FILES = `find . \\( -type d \\( ${DERIVED_LIST.map((name) => `-name ${quoted(name)}`).join(" -o ")} \\) -prune -exec printf '%s/\\0' {} + \\) -o ! -type d -print0`;
const DELIVERED = join("states", DELIVERABLES.folder);
// Include `SEED_FILE` so a copied rehearsal seed never reads as a paid campaign in a replay.
const RECORD = [
  "--include=/log.jsonl",
  "--include=/states/",
  `--include=/${DELIVERED}/***`,
  "--exclude=/states/*",
  "--include=/launch-*.json",
  `--include=/${SEED_FILE}`,
  "--exclude=/*",
];
const CATALOGUE = Type.Array(
  Type.Object({
    name: Type.String(),
    path: Type.String(),
    project: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    open: Type.Boolean(),
    kept: Type.Optional(Type.Unknown()),
    stderr: Type.Union([Type.String(), Type.Null()]),
    bytes: Type.Optional(Type.Unknown()),
  }),
);
/** Concurrent rsyncs per sweep, under sshd's default ten-session limit on the shared control socket. */
const AT_ONCE = 6;
const WAIT_MS = 200;

export const packagedOf = (printed: string): Set<string> =>
  new Set(printed === "" ? [] : parseJsonAs<string[]>(printed));

function entryOf({ name, path }: Run): { name: string; path: string; project: string | null } {
  return {
    name,
    path,
    project: openingOf(readLog(path, (kind) => kind !== "campaign.opened"))?.project ?? null,
  };
}

/** Only originals are advertised: a fetched copy cannot claim another machine's campaign. */
export async function catalogue(): Promise<void> {
  const running = processes();
  const records = await Promise.all(
    originals().map(async (run) => ({
      ...entryOf(run),
      open: writers(run, running).length > 0,
      kept: keepers(run.name, running).length > 0,
      stderr: await stderrTail(run.path),
      bytes: lstatSync(run.path).size,
    })),
  );
  console.log(capturedJsonStringify(records));
}

export const localCatalogue = () => originals().map(entryOf);

export function remoteRuns(lines: readonly string[] | null, host: Host): RemoteRun[] {
  if (lines === null) throw new Error(`${host.name}: no campaign catalogue; copies were not refreshed`);
  const said = answerOf(CATALOGUE, lines);
  if (said === null) throw new Error(`${host.name}: invalid campaign catalogue`);
  return said.map(({ name, path, project, open, kept, stderr, bytes }) => {
    if (
      !isSafePathSegment(name) ||
      !isAbsolute(path) ||
      !path.endsWith(`/${name}/${LOG_FILE}`) ||
      path.includes("\n")
    ) {
      throw new Error(`${host.name}: campaign path does not name its log`);
    }
    return {
      name,
      path,
      project: project ?? null,
      open,
      kept: kept === true,
      stderr,
      bytes: isNumber(bytes) ? bytes : null,
    };
  });
}

const isArchived = (run: RemoteRun): boolean =>
  run.path.endsWith(`/${join(ARCHIVE, HERE, run.name, LOG_FILE)}`);

const leaving = (path: string): string => `--exclude=/${path.replaceAll(/[*?[]/gu, String.raw`\$&`)}`;

async function filesOf(host: Host, folder: string): Promise<{ taken: string[]; left: string[] }> {
  const listed = (
    await runTextOrThrow(sshScript(host, `cd ${quoted(folder)} && ${FIND_FILES} && ${PACKAGED}`))
  ).split("\0");
  const owned = packagedOf(listed.pop() ?? "");
  const paths = listed
    .filter((path) => path.startsWith("./"))
    .map((path) => path.slice(2))
    .toSorted();
  const taken: string[] = [];
  const left = new Set<string>();
  for (const raw of paths) {
    const pruned = raw.endsWith("/");
    const parts = (pruned ? raw.slice(0, -1) : raw).split("/");
    let outer: string | undefined;
    let prefix = "";
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index] ?? "";
      prefix = index === 0 ? part : `${prefix}/${part}`;
      if (owned.has(prefix) || ((pruned || index + 1 < parts.length) && DERIVED.has(part))) {
        outer = prefix;
        break;
      }
    }
    if (outer !== undefined) left.add(outer);
    else if (!pruned) taken.push(raw);
  }
  return { taken, left: [...left].toSorted() };
}

function copyOrReuse(run: RemoteRun, into: string, depth: Depth) {
  const exists = fileStat(into)?.isDirectory() === true;
  const bytes = exists ? (fileStat(join(into, LOG_FILE))?.size ?? null) : null;
  const wholeBytes = exists ? observationAt(into)?.wholeBytes : undefined;
  const closedWhole = !run.open && !run.kept && isArchived(run) && wholeBytes === run.bytes;
  if (run.bytes !== null && bytes === run.bytes && (depth === "record" || closedWhole)) {
    keepObservation(into, {
      open: run.open,
      kept: run.kept,
      stderr: run.stderr,
      ...keyIfDefined("wholeBytes", wholeBytes),
    });
    return null;
  }
  return { exists, bytes, wholeBytes };
}

async function stageTransfer(
  run: RemoteRun,
  host: Host,
  spec: {
    readonly into: string;
    readonly folder: string;
    readonly depth: Depth;
    readonly exists: boolean;
    readonly bytes: number | null;
  },
): Promise<number> {
  const { into, folder, depth, exists, bytes } = spec;
  mkdirSync(folder, { recursive: true });
  // A growing log is seeded by a copy-on-write clone so rsync sends only the appended bytes;
  // `--link-dest` alone re-sends a grown log from byte 0.
  if (bytes !== null && run.bytes !== null && bytes < run.bytes) {
    cloneFile(join(into, LOG_FILE), join(folder, LOG_FILE));
  }
  const { taken, left } =
    depth === "whole" ? await filesOf(host, dirname(run.path)) : { taken: [], left: [] };
  // On a case-folding disk only the last byte-order member of each case-colliding group is kept, so
  // upper-case terminfo aliases or Examiner files never abort rsync.
  const foldCase = taken.length > 0 && fileStat(dirname(into).toUpperCase()) !== undefined;
  const last = foldCase ? new Map(taken.map((path) => [path.toLowerCase(), path])) : null;
  const twins = last === null ? [] : taken.filter((path) => last.get(path.toLowerCase()) !== path);
  if (twins.length > 0) {
    console.log(
      `${run.name}: ${String(twins.length)} paths named as another but for case stay on ${host.name} alone`,
    );
  }
  await rsync(
    `${sideOf(host, dirname(run.path))}/`,
    `${folder}/`,
    ...(exists ? [`--link-dest=${into}`] : []),
    ...EXCLUDED,
    ...left.map(leaving),
    ...twins.map(leaving),
    ...(depth === "record" ? RECORD : []),
  );
  const log = join(folder, LOG_FILE);
  if (!lstatSync(log).isFile()) throw new Error(`${run.name}: the copied log is not a regular file`);
  return truncatePartial(log);
}

function publishSnapshot(folder: string, into: string, depth: Depth): void {
  if (depth === "record" && fileStat(into) !== undefined) {
    const delivered =
      fileStat(join(folder, DELIVERED)) === undefined ? [] : readdirSync(join(folder, DELIVERED));
    if (delivered.length > 0) mkdirSync(join(into, DELIVERED), { recursive: true });
    for (const kept of delivered) renameSync(join(folder, DELIVERED, kept), join(into, DELIVERED, kept));
    const record = readdirSync(folder)
      .filter((name) => name !== "states")
      .toSorted((a, b) => Number(a === LOG_FILE) - Number(b === LOG_FILE));
    for (const file of record) renameSync(join(folder, file), join(into, file));
    return;
  }
  const previous = join(dirname(folder), "previous");
  if (fileStat(into) !== undefined) renameSync(into, previous);
  try {
    renameSync(folder, into);
  } catch (error) {
    if (fileStat(previous) !== undefined) renameSync(previous, into);
    throw error;
  }
}

async function refresh(run: RemoteRun, into: string, host: Host, depth: Depth): Promise<string> {
  const held = join(into, LOG_FILE);
  if (copyOrReuse(run, into, depth) === null) return held;
  const lock = join(dirname(into), `.fetch-${run.name}.lock`);
  const holder = join(lock, "holder");
  const stage = join(lock, "stage");
  const previous = join(stage, "previous");
  mkdirSync(lock, { recursive: true });
  while (!hold(holder)) await Bun.sleep(WAIT_MS);
  let published = false;
  try {
    if (fileStat(previous) !== undefined && fileStat(into) === undefined) renameSync(previous, into);
    const copy = copyOrReuse(run, into, depth);
    if (copy === null) {
      published = true;
      return held;
    }
    rmSync(stage, { recursive: true, force: true });
    const folder = join(stage, "campaign");
    const logBytes = await stageTransfer(run, host, {
      into,
      folder,
      depth,
      exists: copy.exists,
      bytes: copy.bytes,
    });
    const wholeBytes =
      depth === "whole" && !run.open && !run.kept && isArchived(run) ? logBytes : copy.wholeBytes;
    keepObservation(folder, {
      open: run.open,
      kept: run.kept,
      stderr: run.stderr,
      ...keyIfDefined("wholeBytes", wholeBytes),
    });
    publishSnapshot(folder, into, depth);
    published = true;
    return held;
  } finally {
    if (published || fileStat(previous) === undefined) rmSync(stage, { recursive: true, force: true });
    else console.error(`${run.name}: the previous copy is kept in ${previous} for the next fetch`);
    release(holder);
  }
}

export async function syncRuns(
  names: readonly string[],
  options: {
    readonly match?: "exact" | "part";
    readonly from?: string;
    readonly depth?: Depth;
    readonly closed?: boolean;
  } = {},
): Promise<string[]> {
  const repo = runtimeProcess.cwd();
  const peers = hostsOf();
  const selected = await asked(["catalogue"], options.from === undefined ? peers : [hostNamed(options.from)]);
  const matches = (name: string) =>
    names.length === 0 ||
    names.some((part) => (options.match === "exact" ? name === part : name.includes(part)));
  const silent = new Set<string>();
  const remote = selected.flatMap(({ host, lines }) => {
    if (lines !== null || options.from !== undefined) {
      return remoteRuns(lines, host)
        .filter((run) => matches(run.name) && (options.closed !== true || !(run.open || run.kept)))
        .map((run) => ({ host, run }));
    }
    warn(`${host.name}: no campaign catalogue; its copies were left as they were`);
    silent.add(host.name);
    return [];
  });
  const owners = new Set(originals(repo).map((run) => run.name));
  const kept: typeof remote = [];
  for (const one of remote) {
    if (owners.has(one.run.name)) {
      const twice = `${one.run.name}: more than one original campaign, including ${one.host.name}`;
      if (options.match === "exact") throw new Error(twice);
      warn(`${twice}; that copy is left out`);
      continue;
    }
    owners.add(one.run.name);
    kept.push(one);
  }
  const known = new Set(peers.map(({ name }) => name));
  const stale = (from = HERE) => silent.has(from) || (from !== HERE && !known.has(from));
  const archive = archiveOf(repo);
  const left = readable(repo).filter((run) => stale(run.archived) && matches(run.name));
  const failed: string[] = [];
  const brought = await pooled(kept, AT_ONCE, ({ host, run }) =>
    refresh(run, join(archive, host.name, run.name), host, options.depth ?? "whole").catch(
      (error: unknown) => {
        failed.push(`${host.name} ${run.name}: ${errorMessage(error)}`);
        return null;
      },
    ),
  );
  if (failed.length > 0) {
    throw new Error(`${String(failed.length)} of ${String(kept.length)} copies failed: ${failed.join("; ")}`);
  }
  return [...brought.filter((log) => log !== null), ...left.map((run) => run.path)];
}

export async function fetchBenches(): Promise<string[]> {
  const copied: string[] = [];
  for (const bench of benchesOf()) {
    const { name, host, store } = bench;
    if (host === undefined) continue;
    const into = recordsHere(bench);
    mkdirSync(into, { recursive: true });
    // rsync reads a relative path from the remote home folder, whereas a quoted `~` is literal.
    const from = `${sideOf(host, store.replace(/^~\//u, ""))}/`;
    try {
      await rsync(from, `${into}/`, ...EXCLUDED, ...PROGRAMS_ONLY);
      copied.push(into);
    } catch (error) {
      warn(`${name} on ${host.name}: the benchmark score store was not copied: ${errorMessage(error)}`);
    }
  }
  return copied;
}

export async function takeRetired(host: Host, act: "take" | "describe", before?: number): Promise<void> {
  const archive = archiveOf(runtimeProcess.cwd());
  const [answer] = await asked(["catalogue"], [host]);
  const failed: string[] = [];
  for (const run of remoteRuns(answer?.lines ?? null, host)) {
    const from = dirname(run.path);
    const copy = join(archive, host.name, run.name);
    const own = join(archive, HERE, run.name);
    const held = [own, copy].find(
      (folder) => fileStat(folder)?.isDirectory() === true && fileStat(join(folder, LOG_FILE)) !== undefined,
    );
    if (!isArchived(run) || run.open || run.kept || run.bytes === null || held === undefined) continue;
    if (before !== undefined && (fileStat(join(held, LOG_FILE))?.mtimeMs ?? Infinity) > before) continue;
    try {
      const differing = (
        await rsync(
          `${sideOf(host, from)}/`,
          `${held}/`,
          "-n",
          "-c",
          "--itemize-changes",
          ...EXCLUDED,
          ...(await filesOf(host, from)).left.map(leaving),
        )
      )
        .split("\n")
        // A line starting with `.` reports contents unchanged whose times or modes alone differ.
        .filter((line) => line !== "" && !line.startsWith("."));
      if (differing.length > 0) {
        console.log(
          `${host.name} ${run.name}: stays there, ${String(differing.length)} paths differ from the copy here, the first ${differing[0] ?? ""}`,
        );
        continue;
      }
      console.log(
        `${act === "take" ? "" : "would: "}${host.name} ${run.name}: held in ${own}, ${from} deleted there`,
      );
      if (act === "describe") continue;
      mkdirSync(dirname(own), { recursive: true });
      if (held === copy) renameSync(copy, own);
      const folder = quoted(from);
      const said = await runTextOrThrow(
        sshScript(
          host,
          `if test "$(wc -c < ${quoted(run.path)} | tr -d ' ')" = ${String(run.bytes)}; then chmod -R u+w ${folder}; rm -rf -- ${folder}; else echo grown; fi`,
        ),
      );
      if (said.includes("grown")) {
        if (held === copy) renameSync(own, copy);
        failed.push(`${run.name}: its log there is no longer the length its catalogue gave, so it stays`);
      }
    } catch (error) {
      failed.push(`${run.name}: ${errorMessage(error)}`);
    }
  }
  if (failed.length > 0) {
    throw new Error(`${String(failed.length)} campaigns were not taken over: ${failed.join("; ")}`);
  }
}

export async function readAcross(name: string, depth: Depth = "record"): Promise<Run> {
  const refreshed = await syncRuns([name], { match: "exact", depth });
  const run = readNamed(name);
  if (run.archived !== undefined && run.archived !== HERE && !refreshed.includes(run.path)) {
    throw new Error(`${name}: its host no longer lists the campaign; the old copy was left intact`);
  }
  return run;
}

export async function readableAcross(names: readonly string[] = [], depth: Depth = "record"): Promise<Run[]> {
  const refreshed = await syncRuns(names, { depth });
  return readable().filter(
    (run) =>
      (names.length === 0 || names.some((name) => run.name.includes(name))) &&
      (run.archived === undefined || run.archived === HERE || refreshed.includes(run.path)),
  );
}

export async function logAcross(named: string, depth: Depth = "whole"): Promise<string> {
  const stat = fileStat(named);
  if (stat === undefined) return (await readAcross(named, depth)).path;
  if (stat.isDirectory() && fileStat(join(named, LOG_FILE)) !== undefined) return join(named, LOG_FILE);
  return named;
}

const HOST_MS = 30_000;

interface Routes {
  readonly here: readonly string[] | null;
  readonly away: readonly (readonly [Host, readonly string[]])[];
}

export function carriedTo(host: Host): Readonly<Record<string, string>> {
  const shared = CARRIED.map((key) => [key, runtimeProcess.env[key] ?? ""] as const);
  const merged = {
    ...Object.fromEntries(shared),
    ...host.settings,
    ANA_RUN_CAP: String(host.capacity ?? RUN_CAP),
  };
  const sent = Object.entries(merged).filter(([, value]) => value !== "");
  for (const [key, value] of sent) {
    if (scanText(key, value).length > 0) {
      throw new Error(`${host.name}: the value of ${key} looks like a credential, and none travels`);
    }
  }
  return Object.fromEntries(sent);
}

function scriptCommand(host: Host, script: string, args: readonly string[]): string[] {
  if (
    !/^(tools|\.claude\/skills)\//.test(script) ||
    script.split("/").some((part) => part === ".." || part === "")
  ) {
    throw new Error("a host script must be a repository-relative tools or skill path");
  }
  const runtime = host.prepared === true ? host : configuredRuntime(host);
  const env = (runtime.envFiles ?? []).map((file) => ` --env-file=${shellPath(file)}`).join("");
  const carried = Object.entries(carriedTo(host)).map(([key, value]) => `${key}=${quoted(value)} `);
  return sshScript(
    host,
    `cd ${shellPath(host.tree)}\n${carried.join("")}ANA_HOP=1 ${treeBun(runtime.bun)}${env} ${quoted(script)} ${args.map(quoted).join(" ")}`,
  );
}

export async function verbOn(host: Host, args: readonly string[]): Promise<number> {
  return await scriptOn(host, CLI, args);
}

export async function scriptOn(host: Host, script: string, args: readonly string[]): Promise<number> {
  const io = { stdin: "inherit", stdout: "inherit", stderr: "inherit" } as const;
  const ready = host.prepared === true ? host : (await readControllers([host]))[0];
  if (ready === null || ready === undefined) return 1;
  return await capturedSpawn(scriptCommand(ready, script, args), io).exited;
}

export async function on(args: readonly string[]): Promise<void> {
  const [name, ...verb] = args;
  runtimeProcess.exitCode = await verbOn(hostNamed(name), verb);
}

export async function hosts(args: readonly string[]): Promise<void> {
  const all = hostsOf();
  if (all.length === 0) console.log("no host: ANA_HOSTS names none in this environment");
  const started = performance.now();
  const ready = await readControllers(all);
  await Promise.all(
    all.map(async (host, index) => {
      const controller = ready[index];
      if (controller === null || controller === undefined) {
        console.log(
          `${host.name}: controller unavailable (${((performance.now() - started) / 1000).toFixed(1)} s)`,
        );
        return;
      }
      const said = await runCaptured(scriptCommand(controller, CLI, ["status", ...args]), {
        timeout: HOST_MS,
      });
      const late =
        said.signal === null
          ? `answered with exit ${String(said.exitCode)}`
          : `no answer in ${String(HOST_MS / 1000)} s`;
      console.log(
        `── ${host.name} (${((performance.now() - started) / 1000).toFixed(1)} s)\n${said.stdout}${said.stderr}${said.exitCode === 0 ? "" : `  ${host.name} ${late}`}`.trimEnd(),
      );
    }),
  );
}

function routesOf(verb: string, args: readonly string[], held: ReadonlyMap<string, Host>): Routes {
  const at = namedAt(verb, args);
  const names = at.map((index) => args[index] ?? "");
  const rest = args.filter((_, index) => !at.includes(index));
  const away = [...new Set(names.flatMap((name) => held.get(name) ?? []))].map(
    (host) => [host, [verb, ...names.filter((name) => held.get(name) === host), ...rest]] as const,
  );
  const here = names.filter((name) => !held.has(name));
  return { here: names.length === 0 || here.length > 0 ? [...here, ...rest] : null, away };
}

export function holds(names: readonly string[]): void {
  const here = new Set(runs().map(({ name }) => name));
  for (const name of names.filter((one) => here.has(one))) console.log(name);
}

export async function asked(
  args: readonly string[],
  targets = hostsOf(),
  mode: "prepared" | "configured" = "prepared",
): Promise<{ host: Host; lines: string[] | null; elapsedMs: number }[]> {
  return await askedScript(CLI, args, targets, mode);
}

export function answerOf<S extends TSchema>(schema: S, lines: readonly string[] | null): Static<S> | null;
export function answerOf(schema: TSchema, lines: readonly string[] | null): JsonValue | null {
  if (lines === null) return null;
  try {
    const value = capturedJsonParse(lines.join("\n"));
    return Value.Check(schema, value) ? value : null;
  } catch {
    return null;
  }
}

export async function askedScript(
  script: string,
  args: readonly string[],
  all = hostsOf(),
  mode: "prepared" | "configured" = "prepared",
): Promise<{ host: Host; lines: string[] | null; elapsedMs: number }[]> {
  const started = performance.now();
  const ready = mode === "configured" ? all : await readControllers(all);
  return await Promise.all(
    all.map(async (host, index) => {
      const controller = ready[index];
      if (controller === null || controller === undefined) {
        return { host, lines: null, elapsedMs: Math.round(performance.now() - started) };
      }
      const { stdout, exitCode, signal } = await runCaptured(scriptCommand(controller, script, args), {
        timeout: HOST_MS,
      });
      const elapsedMs = Math.round(performance.now() - started);
      if (exitCode !== 0) {
        warn(
          `${host.name} did not answer ${args[0] ?? ""} (${signal === null ? `exit ${String(exitCode)}` : "timed out"}, ${(elapsedMs / 1000).toFixed(1)} s)`,
        );
      }
      return {
        host,
        lines: exitCode === 0 ? stdout.split("\n").filter((line) => line !== "") : null,
        elapsedMs,
      };
    }),
  );
}

export async function holders(
  names: readonly string[],
  here: ReadonlySet<string>,
): Promise<Map<string, Host>> {
  const held = new Map<string, Host>();
  if (names.length === 0) return held;
  for (const { host, lines } of await asked(["holds", ...names])) {
    if (lines === null && names.every((name) => here.has(name))) {
      warn(`${host.name}: not checked for another original of ${names.join(", ")}`);
      continue;
    }
    if (lines === null) throw new Error(`${host.name}: cannot locate a campaign without its answer`);
    for (const name of lines.filter((one) => names.includes(one))) {
      const other = held.get(name);
      if (other !== undefined) {
        throw new Error(`${name} names a campaign on ${other.name} and on ${host.name}`);
      }
      held.set(name, host);
    }
  }
  return held;
}

export async function routed(verb: string, args: readonly string[]): Promise<Routes> {
  const here = new Set(runs().map(({ name }) => name));
  const names = args.includes("--here") ? [] : namedIn(verb, args);
  const held = await holders(names, here);
  const duplicate = names.find((name) => here.has(name) && held.has(name));
  if (duplicate !== undefined) throw new Error(`${duplicate}: more than one original campaign`);
  return routesOf(verb, args, held);
}
