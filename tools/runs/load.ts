import { DAY_MS, HOUR_MS, MINUTE_MS } from "#src/meta/clock.ts";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "#src/meta/filesystem.ts";
import { mainTree } from "#src/meta/git.ts";
import { capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { dirname, join } from "#src/meta/path.ts";
import { capturedSpawn, parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { killProcessGroup } from "#src/meta/subprocess.ts";
import { hasText } from "#src/meta/text.ts";
import { type Host, hostsOf, ownName, shellOn } from "./host-config.ts";
import { Misused } from "./registry.ts";

interface Sample {
  readonly cores: number;
  readonly loads: readonly [number, number, number];
  readonly busy: number;
  readonly system: string;
}
export interface LoadRow {
  readonly at: number;
  readonly host: string;
  readonly cores: number;
  readonly load15: number;
  readonly busy: number | null;
}
export interface WindowAvg {
  readonly cores: number;
  readonly cpu: number | null;
  readonly inferred: boolean;
  readonly loadPerCore: number | null;
  readonly observed: number;
  readonly total: number;
}
export type State<S = Sample> = S | "connecting" | "unreachable";
export interface Watched<S = Sample> {
  readonly label: string;
  readonly host: Host | undefined;
  readonly argv: readonly string[];
  readonly parse: (block: string, before: State<S>) => S | null;
  state: State<S>;
  child: Bun.Subprocess | null;
}

const LIVE_WINDOWS = { "1m": 0, "5m": 1, "15m": 2 } as const;
const PAST_WINDOWS = { "1h": "h1", "24h": "h24", "7d": "d7" } as const;
const [SILENT_MS, RETRY_MS, TICK_MS, BAR] = [20_000, 3000, 200, 40];
const [SLOT_MS, RECORD_MS, FIRST_FLUSH_MS, REFRESH_MS] = [15 * MINUTE_MS, 5 * MINUTE_MS, 15_000, MINUTE_MS];
const ESC = "\u001B";
const [RESET, DIM, BOLD, GREEN, YELLOW, RED] = [0, 2, 1, 32, 33, 31].map((c) => `${ESC}[${String(c)}m`);
const LOAD_ROWS = ["cpu now ", "load 1m ", "load 5m ", "load 15m"] as const;

const LOOP = String.raw`
if [ -r /proc/stat ]; then
  n=$(nproc)
  snap() { read -r _ u ni s id io irq sirq st _ < /proc/stat; T=$((u+ni+s+id+io+irq+sirq+st)); I=$((id+io)); }
  snap; pT=$T; pI=$I; sleep 0.3
  while :; do
    snap; dt=$((T-pT)); di=$((I-pI)); pT=$T; pI=$I; [ "$dt" -gt 0 ] || dt=1
    read -r a b c _ < /proc/loadavg
    printf '%s\n%s %s %s\n%s\n---\n' "$n" "$a" "$b" "$c" "$((100*di/dt))"
    sleep @I@
  done
else
  n=$(sysctl -n hw.ncpu)
  emit='$1 ~ /^[0-9]+$/ && ++k > 1 { print n; print $4 " " $5 " " $6; print $3; print "---"; fflush() }'
  iostat -n0 -w 1 -c 2 | awk -v n="$n" "$emit"
  iostat -n0 -w @W@ | awk -v n="$n" "$emit"
fi
`;
const ONCE = String.raw`
if [ -r /proc/loadavg ]; then
  read -r a b c _ < /proc/loadavg
  printf '%s\n%s %s %s\n0\n%s\n---\n' "$(nproc)" "$a" "$b" "$c" "$(uname -s)"
else
  n=$(sysctl -n hw.ncpu 2>/dev/null || true)
  l=$(sysctl -n vm.loadavg 2>/dev/null | tr -d '{}' || true)
  printf '%s\n%s\n0\n%s\n---\n' "$n" "$l" "$(uname -s)"
fi
`;

const round = (n: number, places: number): number => Math.round(n * 10 ** places) / 10 ** places;
const mean = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;
const pad2 = (n: number): string => String(n).padStart(2, "0");
const isLive = (w: string): w is keyof typeof LIVE_WINDOWS => Object.hasOwn(LIVE_WINDOWS, w);
const isPast = (w: string): w is keyof typeof PAST_WINDOWS => Object.hasOwn(PAST_WINDOWS, w);
const lapse = (ms: number): Promise<null> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(null), ms).unref();
  });

function sampleOf(block: string): Sample | null {
  const [cores, loads, idle, system = ""] = block.trim().split("\n");
  const [one, five, fifteen] = (loads ?? "").trim().split(/\s+/u).map(Number);
  const [c, id] = [Number(cores), Number(idle)];
  if (one === undefined || five === undefined || fifteen === undefined) return null;
  if (!(c > 0) || ![c, one, five, fifteen, id].every(Number.isFinite)) return null;
  return { cores: c, loads: [one, five, fifteen], busy: Math.max(0, 100 - id), system: system.trim() };
}

export function secondsOf(positionals: readonly string[], fallback: string, name: string): number {
  const [given = fallback, extra] = positionals;
  const seconds = Number(given);
  if (extra !== undefined) throw new Misused(`${name}watch takes one number of seconds, not \`${extra}\``);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Misused(`\`${given}\` is not a positive number of seconds`);
  }
  return seconds;
}

export function watchersOf<S>(
  hosts: readonly (Host | undefined)[],
  script: string,
  parse: (block: string, before: State<S>) => S | null,
): Watched<S>[] {
  return hosts.map((host) => ({
    label: host?.name ?? ownName(),
    host,
    argv: shellOn(host, script),
    parse,
    state: "connecting",
    child: null,
  }));
}

export function onQuit<S>(watched: readonly Watched<S>[], beforeExit?: () => void): () => never {
  const quit = (): never => {
    for (const { child } of watched) if (child !== null) killProcessGroup(child, "SIGKILL");
    beforeExit?.();
    return runtimeProcess.exit(0);
  };
  runtimeProcess.on("SIGINT", quit);
  runtimeProcess.on("SIGTERM", quit);
  return quit;
}

export function keepFollowing<S>(watched: readonly Watched<S>[], intervalMs: number): void {
  for (const each of watched) {
    (async () => {
      for (;;) {
        await follow(each, intervalMs, null);
        await Bun.sleep(RETRY_MS);
      }
    })().catch(() => undefined);
  }
}

async function follow<S>(
  watched: Watched<S>,
  intervalMs: number,
  ready: ((reading: S) => boolean) | null,
): Promise<void> {
  const child = capturedSpawn([...watched.argv], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    detached: true,
  });
  watched.child = child;
  const [reader, decoder] = [child.stdout.getReader(), new TextDecoder()];
  let [buffer, silentMs] = ["", SILENT_MS];
  try {
    for (;;) {
      const read = await Promise.race([reader.read(), lapse(silentMs)]);
      if (read === null || read.done) break;
      buffer += decoder.decode(read.value, { stream: true });
      const blocks = buffer.split("---\n");
      buffer = blocks.pop() ?? "";
      for (const block of blocks) {
        const reading = watched.parse(block, watched.state);
        if (reading === null) continue;
        watched.state = reading;
        silentMs = intervalMs + SILENT_MS;
        if (ready?.(reading) === true) return;
      }
    }
    watched.state = "unreachable";
  } finally {
    killProcessGroup(child, "SIGKILL");
    watched.child = null;
  }
}

export async function firstReadings<S>(
  watched: readonly Watched<S>[],
  intervalMs: number,
  ready: (reading: S) => boolean,
  deadlineMs?: number,
): Promise<void> {
  const all = Promise.all(watched.map((each) => follow(each, intervalMs, ready)));
  if (deadlineMs === undefined) {
    await all;
    return;
  }
  await Promise.race([all, lapse(deadlineMs)]);
  for (const { child } of watched) if (child !== null) killProcessGroup(child, "SIGKILL");
}

const byLoad = (watched: readonly Watched[], at: 0 | 1 | 2) =>
  watched
    .flatMap(({ label, host, state }) =>
      state === "connecting" || state === "unreachable"
        ? []
        : [{ label, host, load: state.loads[at], cores: state.cores, system: state.system }],
    )
    .toSorted((a, b) => a.load / a.cores - b.load / b.cores);

export async function minuteLoads(hosts: readonly (Host | undefined)[], waitMs: number) {
  const watched = watchersOf(hosts, ONCE, sampleOf);
  await firstReadings(watched, 1000, () => true, waitMs);
  const order = byLoad(watched, LIVE_WINDOWS["1m"]).map(({ label, host, load, cores, system }) => ({
    label,
    host,
    share: load / cores,
    system,
  }));
  const seen = new Set(order.map(({ label }) => label));
  return { order, silent: watched.flatMap(({ label }) => (seen.has(label) ? [] : [label])) };
}

function historyPath(file?: string): string | null {
  if (file !== undefined) return file;
  try {
    return join(mainTree(runtimeProcess.cwd()), ".ana", "load.tsv");
  } catch {
    return null;
  }
}

export function appendLoad(rows: readonly LoadRow[], file?: string): void {
  const target = historyPath(file);
  if (target === null || rows.length === 0) return;
  mkdirSync(dirname(target), { recursive: true });
  const text = rows
    .map(
      ({ at, host, cores, load15, busy }) =>
        `${String(Math.round(at))}\t${host}\t${String(cores)}\t${load15.toFixed(2)}\t${busy === null ? "" : busy.toFixed(1)}\n`,
    )
    .join("");
  appendFileSync(target, text);
}

export function createLoadSampler(file?: string, intervalMs = RECORD_MS, initialDelayMs = FIRST_FLUSH_MS) {
  const acc = new Map<string, { cores: number; load15: number; busySum: number; n: number }>();
  let lastFlush: number | null = null;
  return (
    readings: readonly {
      readonly label: string;
      readonly cores: number;
      readonly load15: number;
      readonly busy: number;
    }[],
    now = Date.now(),
  ): LoadRow[] | null => {
    for (const { label, cores, load15, busy } of readings) {
      const prior = acc.get(label);
      acc.set(label, {
        cores,
        load15,
        busySum: (prior?.busySum ?? 0) + Math.max(0, Math.min(100, busy)),
        n: (prior?.n ?? 0) + 1,
      });
    }
    if (acc.size === 0) return null;
    const target = historyPath(file);
    if (lastFlush === null) {
      const mtime = target === null ? undefined : statSync(target, { throwIfNoEntry: false })?.mtimeMs;
      lastFlush =
        mtime !== undefined && mtime <= now && now - mtime < intervalMs
          ? mtime
          : now - intervalMs + initialDelayMs;
    }
    if (now - lastFlush < intervalMs) return null;
    const rows: LoadRow[] = [...acc].map(([host, { cores, load15, busySum, n }]) => ({
      at: now,
      host,
      cores,
      load15: round(load15, 2),
      busy: round(busySum / n, 1),
    }));
    acc.clear();
    lastFlush = now;
    try {
      appendLoad(rows, target ?? undefined);
    } catch {
      return null;
    }
    return rows;
  };
}

export function readLoad(file?: string, sinceMs?: number): LoadRow[] {
  const target = historyPath(file);
  if (target === null || !existsSync(target)) return [];
  return readFileSync(target, "utf8")
    .split("\n")
    .flatMap((line): LoadRow[] => {
      const [at, host, cores, load15, busy = ""] = line.split("\t");
      const [t, c, l] = [Number(at), Number(cores), Number(load15)];
      if (!hasText(host) || !(t > 0) || !(c > 0) || !Number.isFinite(l) || l < 0) return [];
      if (sinceMs !== undefined && t < sinceMs) return [];
      const b = busy === "" ? null : Number(busy);
      return [
        {
          at: t,
          host,
          cores: c,
          load15: l,
          busy: b !== null && Number.isFinite(b) && b >= 0 && b <= 100 ? b : null,
        },
      ];
    })
    .toSorted((a, b) => a.at - b.at);
}

function foldSlots(
  rows: readonly LoadRow[],
  slotOf: (at: number) => number,
  total: number,
  cores: number,
): WindowAvg {
  const slots = Map.groupBy(
    rows.flatMap((row) => {
      const slot = slotOf(row.at);
      return slot >= 0 && slot < total ? [{ slot, row }] : [];
    }),
    ({ slot }) => slot,
  );
  if (slots.size === 0) return { cores, cpu: null, inferred: false, loadPerCore: null, observed: 0, total };
  const perSlot = [...slots.values()].map((list) => {
    const busy = list.flatMap(({ row }) => (row.busy === null ? [] : [row.busy]));
    return {
      loadPerCore: mean(list.map(({ row }) => row.load15 / row.cores)),
      inferredCpu: mean(list.map(({ row }) => Math.min(100, (100 * row.load15) / row.cores))),
      busy: busy.length > 0 ? mean(busy) : null,
    };
  });
  const measured = perSlot.flatMap((s) => (s.busy === null ? [] : [s.busy]));
  const inferred = measured.length === 0;
  return {
    cores,
    cpu: round(inferred ? mean(perSlot.map((s) => s.inferredCpu)) : mean(measured), 1),
    inferred,
    loadPerCore: round(mean(perSlot.map((s) => s.loadPerCore)), 2),
    observed: slots.size,
    total,
  };
}

export function loadHistory(rows: readonly LoadRow[], now = Date.now(), preferred: readonly string[] = []) {
  const byHost = Map.groupBy(
    rows.toSorted((a, b) => a.at - b.at),
    (r) => r.host,
  );
  const first = preferred.filter((name) => byHost.has(name));
  const head = new Set(first);
  const order = [...first, ...[...byHost.keys()].filter((name) => !head.has(name)).toSorted()];
  const roll = (list: readonly LoadRow[], ms: number, cores: number) =>
    foldSlots(
      list,
      (at) => (at > now ? -1 : Math.floor((now - at) / SLOT_MS)),
      Math.round(ms / SLOT_MS),
      cores,
    );
  const hosts = order.flatMap((host) => {
    const list = byHost.get(host) ?? [];
    const cores = list.at(-1)?.cores;
    return cores === undefined
      ? []
      : [
          {
            host,
            cores,
            h1: roll(list, HOUR_MS, cores),
            h24: roll(list, DAY_MS, cores),
            d7: roll(list, 7 * DAY_MS, cores),
          },
        ];
  });
  const d = new Date(now);
  const [y, m, da, h] = [d.getFullYear(), d.getMonth(), d.getDate(), d.getHours()];
  const buckets = (kind: "hour" | "day", count: number) =>
    Array.from({ length: count }, (_, idx) => count - 1 - idx).flatMap((i) => {
      const start = kind === "hour" ? new Date(y, m, da, h - i).getTime() : new Date(y, m, da - i).getTime();
      const end =
        kind === "hour" ? new Date(y, m, da, h - i + 1).getTime() : new Date(y, m, da - i + 1).getTime();
      const total = Math.max(1, Math.round((end - start) / SLOT_MS));
      const slotOf = (at: number) => (at >= start && at < end ? Math.floor((at - start) / SLOT_MS) : -1);
      const rowHosts = Object.fromEntries(
        hosts.map(({ host, cores }) => [host, foldSlots(byHost.get(host) ?? [], slotOf, total, cores)]),
      );
      return Object.values(rowHosts).some((avg) => avg.observed > 0)
        ? [{ label: stampOf(start, kind), total, hosts: rowHosts }]
        : [];
    });
  return { hosts, hourly: buckets("hour", 24), daily: buckets("day", 14) };
}

function stampOf(ms: number, kind: "day" | "hour" | "minute"): string {
  const d = new Date(ms);
  const day = `${String(d.getFullYear())}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  return kind === "day"
    ? day
    : `${day} ${pad2(d.getHours())}:${kind === "hour" ? "00" : pad2(d.getMinutes())}`;
}

function bar(value: number, most: number): string {
  const share = most > 0 ? value / most : 0;
  const [filled, percent] = [Math.min(BAR, Math.floor(share * BAR)), Math.min(100, Math.floor(share * 100))];
  const colour = percent >= 90 ? RED : percent >= 60 ? YELLOW : GREEN;
  return `${colour}${"█".repeat(filled)}${DIM}${"·".repeat(BAR - filled)}${RESET} ${String(percent).padStart(3)}%`;
}

const queuedOf = (load: number, cores: number): string =>
  load - cores < 0.5 ? "" : ` +${(load - cores).toFixed(0)} waiting`;

function loadLinesOf(
  { label, state }: Watched,
  history?: ReturnType<typeof loadHistory>["hosts"][number],
): string[] {
  const head = `${BOLD}${label.padEnd(20)}${RESET}`;
  const past =
    history === undefined
      ? []
      : (
          [
            ["avg 1h  ", history.h1],
            ["avg 24h ", history.h24],
          ] as const
        ).flatMap(([name, avg]) =>
          avg.cpu === null || avg.loadPerCore === null
            ? []
            : [
                `  ${DIM}${name}${RESET} ${bar(Math.round(avg.cpu), 100)}  ${DIM}(${avg.inferred ? "~load15 · " : ""}${avg.loadPerCore.toFixed(2)}/c · ${String(avg.observed)}/${String(avg.total)})${RESET}`,
              ],
        );
  if (state === "connecting" || state === "unreachable") {
    return [
      `${head} ${state === "unreachable" ? `${RED}UNREACHABLE${RESET}` : `${DIM}connecting…${RESET}`}`,
      ...LOAD_ROWS.map((row) => `  ${DIM}${row} ${"·".repeat(BAR)}     –${RESET}`),
      ...past,
    ];
  }
  return [
    `${head} ${DIM}${String(state.cores)} cores${RESET}`,
    `  ${DIM}${LOAD_ROWS[0]}${RESET} ${bar(state.busy, 100)}`,
    ...state.loads.map(
      (load, at) =>
        `  ${DIM}${LOAD_ROWS[at + 1] ?? ""}${RESET} ${bar(load, state.cores)}  ${DIM}(${load.toFixed(2)})${RESET}${RED}${queuedOf(load, state.cores)}${RESET}`,
    ),
    ...past,
  ];
}

function paint(lines: readonly string[], before: readonly string[]): void {
  const changed = lines.flatMap((line, row) =>
    before[row] === line ? [] : [`${ESC}[${String(row + 1)};1H${line}${ESC}[K`],
  );
  const out = [
    ...(before.length === 0 ? [`${ESC}[H${ESC}[2J`] : []),
    ...changed,
    ...(before.length > lines.length ? [`${ESC}[${String(lines.length + 1)};1H${ESC}[J`] : []),
  ];
  if (out.length > 0) runtimeProcess.stdout.write(`${ESC}[?2026h${out.join("")}${ESC}[?2026l`);
}

function tableOf(headers: readonly string[], rows: readonly (readonly string[])[]): string[] {
  const widths = headers.map((head, col) =>
    Math.max(head.length, ...rows.map((row) => (row[col] ?? "").length)),
  );
  return [headers, ...rows].map((cells) =>
    cells.map((cell, col) => (col === cells.length - 1 ? cell : cell.padEnd(widths[col] ?? 0))).join("  "),
  );
}

function cellOf(avg: WindowAvg | undefined): string {
  if (avg === undefined) return "–";
  if (avg.cpu === null || avg.loadPerCore === null) return "–";
  return `${avg.inferred ? "~" : ""}${String(Math.round(avg.cpu))}% (${avg.loadPerCore.toFixed(2)}/c ${String(avg.observed)}/${String(avg.total)})`;
}

function printHistory(rows: readonly LoadRow[], preferred: readonly string[], json: boolean): void {
  const { hosts, hourly, daily } = loadHistory(rows, Date.now(), preferred);
  if (json) {
    console.log(capturedJsonStringify({ samples: rows.length, hosts, hourly, daily }));
    return;
  }
  if (rows.length === 0) {
    console.log("no load history yet; run `bun run runs loadwatch --once` or `--json` to save samples");
    return;
  }
  const [first, last] = [rows[0]?.at, rows.at(-1)?.at];
  const span =
    first === undefined || last === undefined
      ? ""
      : `, ${stampOf(first, "minute")} .. ${stampOf(last, "minute")}`;
  const cols = hosts.map((s) => `${s.host} (${String(s.cores)}c)`);
  console.log(
    [
      `load history (${String(rows.length)} readings${span})`,
      "",
      ...tableOf(
        ["host", "cores", "last 1h", "last 24h", "last 7d"],
        hosts.map((s) => [s.host, String(s.cores), cellOf(s.h1), cellOf(s.h24), cellOf(s.d7)]),
      ),
      ...(
        [
          ["hourly (last 24h):", "hour", hourly],
          ["daily (last 14d):", "day", daily],
        ] as const
      ).flatMap(([title, col, buckets]) =>
        buckets.length === 0
          ? []
          : [
              "",
              title,
              ...tableOf(
                [col, ...cols],
                buckets.map((r) => [r.label, ...hosts.map((s) => cellOf(r.hosts[s.host]))]),
              ),
            ],
      ),
      "",
      "cpu % (~ = inferred from 15m load/cores), 15m load/core, 15m slots seen",
    ].join("\n"),
  );
}

const watchedReadings = (watched: readonly Watched[]) =>
  watched.flatMap(({ label, state }) =>
    state === "connecting" || state === "unreachable"
      ? []
      : [{ label, cores: state.cores, load15: state.loads[2], busy: state.busy }],
  );

export async function loadwatch(args: readonly string[], file?: string): Promise<void> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      once: { type: "boolean", default: false },
      short: { type: "boolean", short: "s", default: false },
      window: { type: "string", short: "w" },
      history: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
  });
  const preferred = [ownName(), ...hostsOf().map((h) => h.name)];
  if (values.history) {
    printHistory(readLoad(file), preferred, values.json);
    return;
  }
  const seconds = secondsOf(positionals, "5", "load");
  const allWindows = [...Object.keys(LIVE_WINDOWS), ...Object.keys(PAST_WINDOWS)];
  if (values.window !== undefined && !allWindows.includes(values.window)) {
    throw new Misused(`-w takes ${allWindows.join(", ")}, not \`${values.window}\``);
  }
  if (values.window !== undefined && isPast(values.window)) {
    const key = PAST_WINDOWS[values.window];
    const withData = loadHistory(readLoad(file), Date.now(), preferred)
      .hosts.flatMap((s) => (s[key].cpu === null ? [] : [{ host: s.host, avg: s[key] }]))
      .toSorted((a, b) => (a.avg.cpu ?? 0) - (b.avg.cpu ?? 0));
    const seen = new Set(withData.map(({ host }) => host));
    console.log(
      [
        `last ${values.window}:`,
        ...withData.map(({ host, avg }) => `${host} ${cellOf(avg)}`),
        ...preferred.filter((name) => !seen.has(name)).map((name) => `${name} no-data`),
      ].join("  "),
    );
    return;
  }
  const script = LOOP.replaceAll("@I@", String(Math.max(seconds, 0.5))).replaceAll(
    "@W@",
    String(Math.max(1, Math.round(seconds))),
  );
  const watched = watchersOf([undefined, ...hostsOf()], script, sampleOf);
  let [historyMap, historyAt] = [new Map<string, ReturnType<typeof loadHistory>["hosts"][number]>(), 0];
  const frame = () => {
    const now = Date.now();
    if (now - historyAt >= REFRESH_MS) {
      historyAt = now;
      historyMap = new Map(
        loadHistory(readLoad(file, now - DAY_MS), now, preferred).hosts.map((s) => [s.host, s]),
      );
    }
    return [
      `${BOLD}ana load watch${RESET}  ${DIM}${new Date().toTimeString().slice(0, 8)}  (refresh ${String(seconds)}s, ctrl-c quits)${RESET}`,
      ...watched.flatMap((each) => ["", ...loadLinesOf(each, historyMap.get(each.label))]),
      "",
      `${DIM}cpu: % busy now; load: the load average against the cores, capped at 100%; +N waiting: the queue beyond them${RESET}`,
    ];
  };
  if (values.once || values.short) {
    await firstReadings(watched, seconds * 1000, () => true);
    createLoadSampler(file, RECORD_MS, 0)(watchedReadings(watched));
    if (values.short) {
      const win = values.window !== undefined && isLive(values.window) ? values.window : "5m";
      const read = byLoad(watched, LIVE_WINDOWS[win]).map(
        ({ label, load, cores }) =>
          `${label} ${String(Math.min(100, Math.round((100 * load) / cores)))}/100${queuedOf(load, cores)}`,
      );
      const lost = watched.flatMap(({ label, state }) =>
        state === "unreachable" ? [`${label} unreachable`] : [],
      );
      console.log([`last ${win}:`, ...read, ...lost].join("  "));
      return;
    }
    const once = `least loaded first, 1m load a core: ${byLoad(watched, LIVE_WINDOWS["1m"])
      .map(({ label, load, cores }) => `${label} ${(load / cores).toFixed(2)}`)
      .join(", ")}`;
    console.log([...frame(), once].join("\n"));
    return;
  }
  const sample = createLoadSampler(file);
  keepFollowing(watched, seconds * 1000);
  let before: string[] = [];
  onQuit(watched, () => {
    runtimeProcess.stdout.write(`${ESC}[?25h${ESC}[?1049l`);
  });
  runtimeProcess.on("SIGWINCH", () => {
    before = [];
  });
  runtimeProcess.stdout.write(`${ESC}[?1049h${ESC}[?25l`);
  for (;;) {
    sample(watchedReadings(watched));
    const lines = frame();
    paint(lines, before);
    before = lines;
    await Bun.sleep(TICK_MS);
  }
}
