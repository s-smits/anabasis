import { CODEX_AUTH } from "#src/agent/backends/antigravity-auth.ts";
import { DELIVERABLES } from "#src/kernel/answer-files.ts";
import { LOG_FILE, readFirstOfKind, truncatePartial } from "#src/kernel/log.ts";
import { sha256, sha256OfFile } from "#src/meta/digest.ts";
import {
  cloneFile,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  renameSync,
  replaceFile,
  rmSync,
} from "#src/meta/filesystem.ts";
import { hold, pooled, release, runCaptured, runTextOrThrow } from "#src/meta/subprocess.ts";
import { capturedJsonParse, capturedJsonStringify, parseJsonAs } from "#src/meta/json-runtime.ts";
import {
  asNumber,
  asRecord,
  asString,
  isBoolean,
  isString,
  type JsonValue,
  keyIfDefined,
} from "#src/meta/json-shape.ts";
import { dirname, isAbsolute, isSafePathSegment, join } from "#src/meta/path.ts";
import { capturedSpawn, errorCode, errorMessage, runtimeProcess, warn } from "#src/meta/process.ts";
import { scanText } from "../secrets/scan.ts";
import { SYNCED_PROGRAMS_ONLY_MARKER } from "./bench-contract.ts";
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
  controllerPrep,
  fileStat,
  HERE,
  keepers,
  namedAt,
  namedIn,
  originals,
  processes,
  readable,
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
  readonly record?: string;
}

type Depth = "record" | "whole";

interface Routes {
  readonly here: readonly string[] | null;
  readonly away: readonly (readonly [Host, readonly string[]])[];
}

const PROGRAMS_ONLY = [
  "--include=/trees/",
  "--include=/trees/*.build.json",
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
const PRIVATE_NAMES = [".env", ".env.*", "*.env", CODEX_AUTH];
const EXCLUDED = PRIVATE_NAMES.map((name) => `--exclude=${name}`);
const DERIVED: ReadonlySet<string> = new Set([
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
const PACKAGED = `python3 -I -c ${quoted(PACKAGE_PATHS)} ${DERIVED_LIST.map(quoted).join(" ")}`;
const FIND_FILES = `find . \\( -type d \\( ${DERIVED_LIST.map((name) => `-name ${quoted(name)}`).join(" -o ")} \\) -prune -exec printf '%s/\\0' {} + \\) -o ! -type d -print0`;
const DELIVERED = join("states", DELIVERABLES.folder);
const RECORD = [
  "--prune-empty-dirs",
  "--include=/log.jsonl",
  "--include=/states/",
  `--exclude=/${DELIVERED}/in-*`,
  `--include=/${DELIVERED}/***`,
  "--exclude=/states/*",
  "--include=/launch-*.json",
  `--include=/${SEED_FILE}`,
  "--exclude=/*",
];
const CONTENT_DIGEST_NAME = /^[0-9a-f]{64}$/u;
const isRecordFile = (name: string): boolean =>
  name === SEED_FILE || (name.startsWith("launch-") && name.endsWith(".json"));
const isPrivateName = (name: string): boolean =>
  name === ".env" || name.startsWith(".env.") || name.endsWith(".env") || name === CODEX_AUTH;
const AT_ONCE = 6;
const WAIT_MS = 200;
const HOST_MS = 30_000;
const PREPARED_HOST_MS = 180_000;

const packagedOf = (printed: string): Set<string> =>
  new Set(printed === "" ? [] : parseJsonAs<string[]>(printed));

function deliverableEntryRow(full: string, rel: string, name: string, prefix: string): string[] {
  const stat = lstatSync(full, { throwIfNoEntry: false });
  if (stat === undefined) return [];
  if (stat.isDirectory()) {
    const children = deliverableDigestRows(full, rel);
    return children.length === 0 ? [] : [`d:${rel}`, ...children];
  }
  try {
    if (stat.isSymbolicLink()) return [`l:${rel}:${readlinkSync(full)}`];
    if (!stat.isFile()) return [];
    const tag = prefix === "" && CONTENT_DIGEST_NAME.test(name) ? String(stat.size) : sha256OfFile(full);
    return [`f:${rel}:${tag}`];
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  }
}

function deliverableDigestRows(root: string, prefix = ""): string[] {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true }).toSorted((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  }
  const rows: string[] = [];
  for (const entry of entries) {
    if (isPrivateName(entry.name) || (prefix === "" && entry.name.startsWith("in-"))) continue;
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    rows.push(...deliverableEntryRow(join(root, entry.name), rel, entry.name, prefix));
  }
  return rows;
}

export function recordDigest(dir: string): string {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return "";
    throw error;
  }
  const rows: string[] = [];
  for (const name of names.filter(isRecordFile).toSorted()) {
    const path = join(dir, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat?.isFile() !== true) continue;
    try {
      rows.push(`r:${name}:${sha256OfFile(path)}`);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
  }
  const delivered = join(dir, DELIVERED);
  if (lstatSync(delivered, { throwIfNoEntry: false })?.isDirectory() === true) {
    rows.push(...deliverableDigestRows(delivered));
  }
  return sha256(rows.join("\n"));
}

export async function catalogue(): Promise<void> {
  const running = processes();
  const records = await Promise.all(
    originals().map(async (run) => ({
      name: run.name,
      path: run.path,
      project: asString(readFirstOfKind(run.path, "campaign.opened")?.data.project),
      open: writers(run, running).length > 0,
      kept: keepers(run.name, running).length > 0,
      stderr: await stderrTail(run.path),
      bytes: lstatSync(run.path).size,
      record: recordDigest(dirname(run.path)),
    })),
  );
  console.log(capturedJsonStringify(records));
}

function parseCatalogue(raw: JsonValue): RemoteRun[] | null {
  if (!Array.isArray(raw)) return null;
  const out: RemoteRun[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (
      rec === null ||
      !isString(rec.name) ||
      !isString(rec.path) ||
      !isBoolean(rec.open) ||
      (rec.project != null && !isString(rec.project)) ||
      (rec.stderr !== null && !isString(rec.stderr)) ||
      (rec.record !== undefined && !isString(rec.record))
    )
      return null;
    out.push({
      name: rec.name,
      path: rec.path,
      project: rec.project ?? null,
      open: rec.open,
      kept: rec.kept === true,
      stderr: rec.stderr,
      bytes: asNumber(rec.bytes),
      ...keyIfDefined("record", rec.record),
    });
  }
  return out;
}

function remoteRuns(lines: readonly string[] | null, host: Host): RemoteRun[] {
  if (lines === null) throw new Error(`${host.name}: no campaign catalogue; copies were not refreshed`);
  const said = answerOf(parseCatalogue, lines);
  if (said === null) throw new Error(`${host.name}: invalid campaign catalogue`);
  for (const { name, path } of said) {
    if (
      !isSafePathSegment(name) ||
      !isAbsolute(path) ||
      !path.endsWith(`/${name}/${LOG_FILE}`) ||
      path.includes("\n")
    )
      throw new Error(`${host.name}: campaign path does not name its log`);
  }
  return said;
}

const isArchived = (run: RemoteRun): boolean =>
  run.path.endsWith(`/${join(ARCHIVE, HERE, run.name, LOG_FILE)}`);
const leaving = (path: string): string => `--exclude=/${path.replaceAll(/[*?[]/gu, String.raw`\$&`)}`;

async function filesOf(host: Host, folder: string): Promise<{ taken: string[]; left: string[] }> {
  const listed = (
    await runTextOrThrow(sshScript(host, `cd ${quoted(folder)} && ${FIND_FILES} && ${PACKAGED}`))
  ).split("\0");
  const owned = packagedOf(listed.pop() ?? "");
  const taken: string[] = [];
  const left = new Set<string>();
  for (const raw of listed
    .filter((p) => p.startsWith("./"))
    .map((p) => p.slice(2))
    .toSorted()) {
    const pruned = raw.endsWith("/");
    const parts = (pruned ? raw.slice(0, -1) : raw).split("/");
    let outer: string | undefined;
    let prefix = "";
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i] ?? "";
      prefix = i === 0 ? part : `${prefix}/${part}`;
      if (owned.has(prefix) || ((pruned || i + 1 < parts.length) && DERIVED.has(part))) {
        outer = prefix;
        break;
      }
    }
    if (outer !== undefined) left.add(outer);
    else if (!pruned) taken.push(raw);
  }
  return { taken, left: [...left].toSorted() };
}

const recordObservation = (dir: string, run: RemoteRun, wholeBytes: number | undefined): void =>
  keepObservation(dir, {
    open: run.open,
    kept: run.kept,
    stderr: run.stderr,
    ...keyIfDefined("wholeBytes", wholeBytes),
  });

function copyOrReuse(run: RemoteRun, into: string, depth: Depth) {
  const exists = fileStat(into)?.isDirectory() === true;
  const bytes = exists ? (fileStat(join(into, LOG_FILE))?.size ?? null) : null;
  const wholeBytes = exists ? observationAt(into)?.wholeBytes : undefined;
  const closedWhole = !run.open && !run.kept && isArchived(run) && wholeBytes === run.bytes;
  const recordMatches = run.record === undefined || (exists && recordDigest(into) === run.record);
  if (run.bytes !== null && bytes === run.bytes && recordMatches && (depth === "record" || closedWhole)) {
    recordObservation(into, run, wholeBytes);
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
  if (bytes !== null && run.bytes !== null && bytes < run.bytes) {
    cloneFile(join(into, LOG_FILE), join(folder, LOG_FILE));
  }
  const { taken, left } =
    depth === "whole" ? await filesOf(host, dirname(run.path)) : { taken: [], left: [] };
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

function moveInto(src: string, dst: string): void {
  mkdirSync(dst, { recursive: true });
  const entries = readdirSync(src, { withFileTypes: true });
  const keep = new Set(entries.map((entry) => entry.name));
  for (const name of readdirSync(dst)) {
    if (!keep.has(name)) rmSync(join(dst, name), { recursive: true, force: true });
  }
  for (const entry of entries) {
    const [from, to] = [join(src, entry.name), join(dst, entry.name)];
    const existing = lstatSync(to, { throwIfNoEntry: false });
    if (entry.isDirectory() && existing?.isDirectory() === true) {
      moveInto(from, to);
    } else {
      if (existing?.isDirectory() === true || (entry.isDirectory() && existing !== undefined)) {
        rmSync(to, { recursive: true, force: true });
      }
      renameSync(from, to);
    }
  }
}

function publishSnapshot(folder: string, into: string, depth: Depth): void {
  if (depth === "record" && fileStat(into) !== undefined) {
    const delivered = join(folder, DELIVERED);
    if (fileStat(delivered)?.isDirectory() === true) moveInto(delivered, join(into, DELIVERED));
    else rmSync(join(into, DELIVERED), { recursive: true, force: true });
    const record = readdirSync(folder)
      .filter((name) => name !== "states")
      .toSorted((a, b) => Number(a === LOG_FILE) - Number(b === LOG_FILE));
    const keepRecord = new Set(record.filter(isRecordFile));
    for (const name of readdirSync(into)) {
      if (isRecordFile(name) && !keepRecord.has(name)) rmSync(join(into, name), { force: true });
    }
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
  const [holder, stage] = [join(lock, "holder"), join(lock, "stage")];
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
    recordObservation(folder, run, wholeBytes);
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
    try {
      await rsync(`${sideOf(host, store.replace(/^~\//u, ""))}/`, `${into}/`, ...EXCLUDED, ...PROGRAMS_ONLY);
      const trees = join(into, "trees");
      if (existsSync(trees)) replaceFile(join(trees, SYNCED_PROGRAMS_ONLY_MARKER), "1\n");
      copied.push(into);
    } catch (error) {
      warn(`${name} on ${host.name}: the benchmark score store was not copied: ${errorMessage(error)}`);
    }
  }
  return copied;
}

export async function takeRetired(
  host: Host,
  act: "take" | "describe",
  before?: number,
  depth: Depth = "record",
): Promise<void> {
  const archive = archiveOf(runtimeProcess.cwd());
  const [answer] = await asked(["catalogue"], [host]);
  const failed: string[] = [];
  for (const run of remoteRuns(answer?.lines ?? null, host)) {
    const from = dirname(run.path);
    const [copy, own] = [join(archive, host.name, run.name), join(archive, HERE, run.name)];
    const held = [own, copy].find(
      (folder) => fileStat(folder)?.isDirectory() === true && fileStat(join(folder, LOG_FILE)) !== undefined,
    );
    if (!isArchived(run) || run.open || run.kept || run.bytes === null || held === undefined) continue;
    if (before !== undefined && (fileStat(join(held, LOG_FILE))?.mtimeMs ?? Infinity) > before) continue;
    try {
      const scope = depth === "record" ? RECORD : (await filesOf(host, from)).left.map(leaving);
      const differing = (
        await rsync(
          `${sideOf(host, from)}/`,
          `${held}/`,
          "-n",
          "-c",
          "--itemize-changes",
          ...EXCLUDED,
          ...scope,
        )
      )
        .split("\n")
        .filter((line) => line !== "" && !line.startsWith("."));
      if (differing.length > 0) {
        console.log(
          `${host.name} ${run.name}: stays there, ${String(differing.length)} paths differ from the copy here, the first ${differing[0] ?? ""}`,
        );
        continue;
      }
      if (depth === "record" && run.record !== undefined && recordDigest(held) !== run.record) {
        console.log(`${host.name} ${run.name}: stays there, its record digest differs from the copy here`);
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
  return stat.isDirectory() && fileStat(join(named, LOG_FILE)) !== undefined ? join(named, LOG_FILE) : named;
}

export function carriedTo(host: Host): Readonly<Record<string, string>> {
  const merged = {
    ...Object.fromEntries(CARRIED.map((key) => [key, runtimeProcess.env[key] ?? ""] as const)),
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

function scriptCommand(
  host: Host,
  script: string,
  args: readonly string[],
  mode: "prepared" | "configured" = "prepared",
): string[] {
  if (
    !/^(?:tools|\.claude\/skills)\//u.test(script) ||
    script.split("/").some((p) => p === ".." || p === "")
  ) {
    throw new Error("a host script must be a repository-relative tools or skill path");
  }
  const runtime = host.prepared === true ? host : configuredRuntime(host);
  const env = (runtime.envFiles ?? []).map((file) => ` --env-file=${shellPath(file)}`).join("");
  const carried = Object.entries(carriedTo(host)).map(([key, value]) => `${key}=${quoted(value)} `);
  const enter =
    mode === "prepared" && host.prepared !== true ? controllerPrep(host) : `cd ${shellPath(host.tree)}`;
  return sshScript(
    host,
    `${enter}\n${carried.join("")}ANA_HOP=1 ${treeBun(runtime.bun)}${env} ${quoted(script)} ${args.map(quoted).join(" ")}`,
  );
}

export const verbOn = (host: Host, args: readonly string[]): Promise<number> => scriptOn(host, CLI, args);

export function scriptOn(host: Host, script: string, args: readonly string[]): Promise<number> {
  return capturedSpawn(scriptCommand(host, script, args, "prepared"), {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  }).exited;
}

export async function on(args: readonly string[]): Promise<void> {
  const [name, ...verb] = args;
  runtimeProcess.exitCode = await verbOn(hostNamed(name), verb);
}

export async function hosts(args: readonly string[]): Promise<void> {
  const all = hostsOf();
  if (all.length === 0) console.log("no host: ANA_HOSTS names none in this environment");
  const started = performance.now();
  await Promise.all(
    all.map(async (host) => {
      const timeout = host.prepared === true ? HOST_MS : PREPARED_HOST_MS;
      const said = await runCaptured(scriptCommand(host, CLI, ["status", ...args], "prepared"), { timeout });
      const late =
        said.signal === null
          ? `answered with exit ${String(said.exitCode)}`
          : `no answer in ${String(timeout / 1000)} s`;
      console.log(
        `── ${host.name} (${((performance.now() - started) / 1000).toFixed(1)} s)\n${said.stdout}${said.stderr}${said.exitCode === 0 ? "" : `  ${host.name} ${late}`}`.trimEnd(),
      );
    }),
  );
}

export function holds(names: readonly string[]): void {
  const here = new Set(runs().map(({ name }) => name));
  for (const name of names.filter((one) => here.has(one))) console.log(name);
}

export function answerOf<T>(
  parse: (value: JsonValue) => T | null,
  lines: readonly string[] | null,
): T | null {
  if (lines === null) return null;
  try {
    return parse(capturedJsonParse(lines.join("\n")));
  } catch {
    return null;
  }
}

export async function asked(
  args: readonly string[],
  all = hostsOf(),
  mode: "prepared" | "configured" = "prepared",
): Promise<{ host: Host; lines: string[] | null; elapsedMs: number }[]> {
  const started = performance.now();
  return await Promise.all(
    all.map(async (host) => {
      const { stdout, exitCode, signal } = await runCaptured(scriptCommand(host, CLI, args, mode), {
        timeout: mode === "prepared" && host.prepared !== true ? PREPARED_HOST_MS : HOST_MS,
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
  const names = args.includes("--here") ? [] : namedIn(verb, args);
  if (names.length === 0) return { here: args, away: [] };
  const here = new Set(runs().map(({ name }) => name));
  const held = await holders(names, here);
  const duplicate = names.find((name) => here.has(name) && held.has(name));
  if (duplicate !== undefined) throw new Error(`${duplicate}: more than one original campaign`);
  const at = namedAt(verb, args);
  const rest = args.filter((_, index) => !at.includes(index));
  const away = [...new Set(names.flatMap((name) => held.get(name) ?? []))].map(
    (host) => [host, [verb, ...names.filter((name) => held.get(name) === host), ...rest]] as const,
  );
  const local = names.filter((name) => !held.has(name));
  return { here: local.length > 0 ? [...local, ...rest] : null, away };
}
