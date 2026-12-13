import { LOG_FILE, type LogEvent } from "#src/kernel/log.ts";
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readHeadSync,
  readSync,
  realpathSync,
  statSync,
} from "#src/meta/filesystem.ts";
import { parseJsonAs } from "#src/meta/json-runtime.ts";
import { asRecord, asString, isString } from "#src/meta/json-shape.ts";
import { basename, dirname, join, resolve } from "#src/meta/path.ts";
import { containsPath } from "#src/meta/path-containment.ts";
import { compareCodeUnits } from "#src/meta/stable-json.ts";
import {
  campaignOriginKey,
  CAMPAIGNS,
  everyRun,
  isCampaign,
  type Run,
  SEED_FILE,
} from "#tools/runs/registry.ts";
import { logAcross, readableAcross } from "#tools/runs/snapshots.ts";

export type Found = Pick<Run, "name" | "path" | "archived">;

export function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export const campaignName = (logPath: string): string => basename(dirname(logPath));

export function campaignLabel(log: string, logs: readonly string[]): string {
  const name = campaignName(log);
  const shared = logs.filter((each) => campaignName(each) === name).length > 1;
  return shared ? `${name}@${basename(dirname(dirname(log)))}` : name;
}

export async function namedLogs(names: readonly string[]): Promise<Found[]> {
  return Promise.all(
    names.map(async (named) => {
      const path = await logAcross(named);
      return { name: campaignName(path), path };
    }),
  );
}

const [TAIL, NEWLINE] = [65_536, 0x0a];
const LEFT_OUT = ["sim-", "rh-", "test-"] as const;

export function lastAt(path: string): string {
  const fd = openSync(path, "r");
  try {
    const { size } = fstatSync(fd);
    if (size === 0) return "";
    for (let window = TAIL; ; window *= 2) {
      const len = Math.min(size, window);
      const start = size - len;
      const buf = Buffer.allocUnsafe(len);
      const got = readSync(fd, buf, 0, len, start);
      const end = buf.lastIndexOf(NEWLINE, got - 1);
      if (end <= 0) {
        if (start === 0) return "";
        continue;
      }
      const prev = buf.lastIndexOf(NEWLINE, end - 1);
      if (prev === -1 && start > 0) continue;
      const line = buf.toString("utf8", prev + 1, end);
      return line === "" ? "" : parseJsonAs<LogEvent>(line).at;
    }
  } finally {
    closeSync(fd);
  }
}

export function isInsideRoot(path: string, root: string): boolean {
  return containsPath(canonicalPath(path), canonicalPath(root));
}

function subdirsOf(home: string, canonHome: string): string[] {
  return [
    home,
    ...readdirSync(home, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .toSorted(compareCodeUnits)
      .map((name) => join(home, name))
      .filter((dir) => isInsideRoot(dir, canonHome)),
  ];
}

function containedCampaignsIn(dir: string, canonHome: string): (Found & { readonly seed?: boolean })[] {
  if (!existsSync(dir) || !isInsideRoot(dir, canonHome)) return [];
  const entries = readdirSync(dir, { withFileTypes: true }).toSorted((a, b) =>
    compareCodeUnits(a.name, b.name),
  );
  const out: (Found & { readonly seed?: boolean })[] = [];
  for (const entry of entries) {
    const candDir = join(dir, entry.name);
    if (!isInsideRoot(candDir, canonHome)) continue;
    const log = join(candDir, LOG_FILE);
    if (!existsSync(log) || !isInsideRoot(log, candDir)) continue;
    const seedPath = join(candDir, SEED_FILE);
    out.push({
      name: entry.name,
      path: canonicalPath(log),
      seed: existsSync(seedPath) && isInsideRoot(seedPath, candDir),
    });
  }
  return out;
}

export function rawLocalLogs(home: string | null, repo?: string): (Found & { readonly seed?: boolean })[] {
  const canonHome = home === null ? null : canonicalPath(home);
  const found: (Found & { readonly seed?: boolean })[] =
    home === null || canonHome === null
      ? everyRun(repo).filter(isCampaign)
      : subdirsOf(home, canonHome).flatMap((dir) => [
          ...containedCampaignsIn(dir, canonHome),
          ...containedCampaignsIn(join(dir, CAMPAIGNS), canonHome),
        ]);
  const deduped = new Map<string, Found & { readonly seed?: boolean }>();
  for (const entry of found) {
    const canon = canonicalPath(entry.path);
    if (canonHome !== null && !isInsideRoot(canon, canonHome)) continue;
    if (!deduped.has(canon)) deduped.set(canon, { ...entry, path: canon });
  }
  return [...deduped.values()];
}

function headOriginKey(path: string): string | null {
  try {
    const raw = readHeadSync(path, 65_536).toString("utf8");
    const nl = raw.indexOf("\n");
    const line = nl === -1 ? raw.trim() : raw.slice(0, nl);
    if (line === "") return null;
    const first = parseJsonAs<{ at?: unknown; kind?: unknown; data?: { project?: unknown } }>(line);
    if (first.kind !== "campaign.opened" || !isString(first.at)) return null;
    return campaignOriginKey(first.at, asString(first.data?.project));
  } catch {
    return null;
  }
}

function everyLog(
  home: string | null,
  names: readonly string[],
  match: ((name: string) => boolean) | null,
  repo?: string,
): Found[] {
  const largest = new Map<string, Found & { readonly size: number }>();
  for (const { name, path, seed, archived } of rawLocalLogs(home, repo)) {
    if ((seed === true && !names.includes(name)) || LEFT_OUT.some((prefix) => name.startsWith(prefix))) {
      continue;
    }
    if (match !== null && !match(name)) continue;
    const { size } = statSync(path);
    const origin = headOriginKey(path);
    const key = `${name}\0${origin ?? path}`;
    const prev = largest.get(key);
    if (prev === undefined || size > prev.size) {
      largest.set(key, archived === undefined ? { name, path, size } : { name, path, archived, size });
    }
  }
  return [...largest.values()]
    .map(({ name, path, archived }) => (archived === undefined ? { name, path } : { name, path, archived }))
    .toSorted((a, b) => (a.name === b.name ? (a.path < b.path ? -1 : 1) : a.name < b.name ? -1 : 1));
}

export async function campaignLogs(
  home: string | null,
  names: readonly string[],
  since: string,
  match: ((name: string) => boolean) | null = null,
  opts: { readonly localOnly?: boolean; readonly repo?: string } = {},
): Promise<Found[]> {
  const all =
    home !== null || opts.localOnly === true
      ? everyLog(home, names, match, opts.repo)
      : (await readableAcross(names)).filter(
          (run) =>
            (run.seed !== true || names.includes(run.name)) &&
            !LEFT_OUT.some((prefix) => run.name.startsWith(prefix)) &&
            (match === null || match(run.name)),
        );
  return all.filter(({ name, path }) => {
    if (names.includes(name)) return true;
    if (match === null && names.length > 0) return false;
    try {
      return lastAt(path) >= since;
    } catch {
      return true;
    }
  });
}

export function rehearsed(events: readonly LogEvent[]): boolean {
  const models = events.flatMap(({ kind, data }) => {
    if (kind === "campaign.setting") return [asRecord(data.solver)?.model];
    if (kind !== "campaign.opened") return [];
    return Object.values(asRecord(data.seats) ?? {}).map((seat) => asRecord(seat)?.model);
  });
  return models.some((model) => isString(model) && model.startsWith("faux/"));
}
