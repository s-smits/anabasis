import { type EventKind, eventsOf, LOG_FILE, type LogEvent } from "#src/kernel/log.ts";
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
import { asRecord, asString, isString, textOf } from "#src/meta/json-shape.ts";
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

const [TAIL, NEWLINE, AT_OPEN, QUOTE] = [4096, 0x0a, Buffer.from(`{"at":"`, "utf8"), 0x22];
const LEFT_OUT = ["sim-", "rh-", "test-"] as const;
const TAIL_BUF = Buffer.allocUnsafe(TAIL);

export function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export const campaignName = (logPath: string): string => basename(dirname(logPath));
export const campaignLabel = (log: string, logs: readonly string[]): string => {
  const name = campaignName(log);
  return logs.filter((each) => campaignName(each) === name).length > 1
    ? `${name}@${basename(dirname(dirname(log)))}`
    : name;
};
export const namedLogs = (names: readonly string[]): Promise<Found[]> =>
  Promise.all(
    names.map(async (named) => {
      const path = await logAcross(named);
      return { name: campaignName(path), path };
    }),
  );

export function lastAt(path: string): string {
  const fd = openSync(path, "r");
  try {
    const { size } = fstatSync(fd);
    if (size === 0) return "";
    for (let window = TAIL; ; window *= 2) {
      const len = Math.min(size, window);
      const start = size - len;
      const buf = len <= TAIL ? TAIL_BUF : Buffer.allocUnsafe(len);
      const got = readSync(fd, buf, 0, len, start);
      const end = buf.lastIndexOf(NEWLINE, got - 1);
      if (end <= 0) {
        if (start === 0) return "";
        continue;
      }
      const prev = buf.lastIndexOf(NEWLINE, end - 1);
      if (prev === -1 && start > 0) continue;
      const lineStart = prev + 1;
      if (lineStart === end) return "";
      const atStart = lineStart + AT_OPEN.length;
      if (end > atStart && buf.compare(AT_OPEN, 0, AT_OPEN.length, lineStart, atStart) === 0) {
        const close = buf.indexOf(QUOTE, atStart);
        if (close > atStart && close < end) return buf.toString("utf8", atStart, close);
      }
      return parseJsonAs<LogEvent>(buf.toString("utf8", lineStart, end)).at;
    }
  } finally {
    closeSync(fd);
  }
}

export const isInsideRoot = (path: string, root: string): boolean =>
  containsPath(canonicalPath(path), canonicalPath(root));

function containedCampaignsIn(dir: string, canonHome: string): (Found & { readonly seed?: boolean })[] {
  if (!existsSync(dir) || !containsPath(canonicalPath(dir), canonHome)) return [];
  const out: (Found & { readonly seed?: boolean })[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).toSorted((a, b) =>
    compareCodeUnits(a.name, b.name),
  )) {
    const candDir = join(dir, entry.name);
    const canonDir = canonicalPath(candDir);
    if (!containsPath(canonDir, canonHome)) continue;
    const log = join(candDir, LOG_FILE);
    if (!existsSync(log)) continue;
    const canonLog = canonicalPath(log);
    if (!containsPath(canonLog, canonDir)) continue;
    const seedPath = join(candDir, SEED_FILE);
    out.push({
      name: entry.name,
      path: canonLog,
      seed: existsSync(seedPath) && containsPath(canonicalPath(seedPath), canonDir),
    });
  }
  return out;
}

export function rawLocalLogs(home: string | null, repo?: string): (Found & { readonly seed?: boolean })[] {
  const canonHome = home === null ? null : canonicalPath(home);
  const dirs =
    home === null || canonHome === null
      ? null
      : [
          home,
          ...readdirSync(home, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name)
            .toSorted(compareCodeUnits)
            .map((name) => join(home, name))
            .filter((dir) => containsPath(canonicalPath(dir), canonHome)),
        ];
  const found: (Found & { readonly seed?: boolean })[] =
    dirs === null || canonHome === null
      ? everyRun(repo).filter(isCampaign)
      : dirs.flatMap((dir) => [
          ...containedCampaignsIn(dir, canonHome),
          ...containedCampaignsIn(join(dir, CAMPAIGNS), canonHome),
        ]);
  const deduped = new Map<string, Found & { readonly seed?: boolean }>();
  for (const entry of found) {
    const canon = dirs === null ? canonicalPath(entry.path) : entry.path;
    if (canonHome !== null && !containsPath(canon, canonHome)) continue;
    if (!deduped.has(canon)) deduped.set(canon, { ...entry, path: canon });
  }
  return [...deduped.values()];
}

function headOriginKey(path: string): string | null {
  try {
    let raw = readHeadSync(path, TAIL).toString("utf8");
    let nl = raw.indexOf("\n");
    if (nl === -1 && raw.length === TAIL) {
      raw = readHeadSync(path, 65_536).toString("utf8");
      nl = raw.indexOf("\n");
    }
    const line = nl === -1 ? raw.trim() : raw.slice(0, nl);
    if (line === "") return null;
    const first = parseJsonAs<{ at?: unknown; kind?: unknown; data?: { project?: unknown } }>(line);
    return first.kind === "campaign.opened" && isString(first.at)
      ? campaignOriginKey(first.at, asString(first.data?.project))
      : null;
  } catch {
    return null;
  }
}

export async function campaignLogs(
  home: string | null,
  names: readonly string[],
  since: string,
  match: ((name: string) => boolean) | null = null,
  opts: { readonly localOnly?: boolean; readonly repo?: string } = {},
): Promise<Found[]> {
  let all: Found[];
  if (home !== null || opts.localOnly === true) {
    const largest = new Map<string, Found & { readonly size: number }>();
    for (const { name, path, seed, archived } of rawLocalLogs(home, opts.repo)) {
      if ((seed === true && !names.includes(name)) || LEFT_OUT.some((p) => name.startsWith(p))) continue;
      if (match !== null && !match(name)) continue;
      const { size } = statSync(path);
      const key = `${name}\0${headOriginKey(path) ?? path}`;
      const prev = largest.get(key);
      if (prev === undefined || size > prev.size) {
        largest.set(key, archived === undefined ? { name, path, size } : { name, path, archived, size });
      }
    }
    all = [...largest.values()]
      .map(({ name, path, archived }) => (archived === undefined ? { name, path } : { name, path, archived }))
      .toSorted((a, b) => (a.name === b.name ? (a.path < b.path ? -1 : 1) : a.name < b.name ? -1 : 1));
  } else {
    all = (await readableAcross(names)).filter(
      (run) =>
        (run.seed !== true || names.includes(run.name)) &&
        !LEFT_OUT.some((p) => run.name.startsWith(p)) &&
        (match === null || match(run.name)),
    );
  }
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

const REHEARSED_KINDS: readonly EventKind[] = ["campaign.setting", "campaign.opened"];

export function rehearsed(events: readonly LogEvent[]): boolean {
  for (const {
    event: { kind, data },
  } of eventsOf(events, REHEARSED_KINDS)) {
    if (kind === "campaign.setting") {
      if (textOf(asRecord(data.solver)?.model).startsWith("faux/")) return true;
    } else {
      for (const seat of Object.values(asRecord(data.seats) ?? {})) {
        if (textOf(asRecord(seat)?.model).startsWith("faux/")) return true;
      }
    }
  }
  return false;
}
