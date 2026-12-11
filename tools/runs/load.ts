import { capturedSpawn, parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { killProcessGroup } from "#src/meta/subprocess.ts";
import { hostsOf, ownName, shellOn } from "./host-config.ts";
import type { Host } from "./host-config.ts";
import { Misused } from "./registry.ts";

interface Sample {
  readonly cores: number;
  readonly loads: readonly [number, number, number];
  readonly busy: number;
  readonly system: string;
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

const WINDOWS = { "1m": 0, "5m": 1, "15m": 2 } as const;
type Window = (typeof WINDOWS)[keyof typeof WINDOWS];

const [SILENT_MS, RETRY_MS, TICK_MS, BAR] = [20_000, 3000, 200, 40];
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

const lapse = (ms: number): Promise<null> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(null), ms).unref();
  });

function sampleOf(block: string): Sample | null {
  const [cores, loads, idle, system = ""] = block.trim().split("\n");
  const [one, five, fifteen] = (loads ?? "").trim().split(/\s+/u).map(Number);
  const [c, id] = [Number(cores), Number(idle)];
  if (
    one === undefined ||
    five === undefined ||
    fifteen === undefined ||
    !(c > 0) ||
    ![c, one, five, fifteen, id].every(Number.isFinite)
  ) {
    return null;
  }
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
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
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

const byLoad = (watched: readonly Watched[], at: Window) =>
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
  const order = byLoad(watched, WINDOWS["1m"]).map(({ label, host, load, cores, system }) => ({
    label,
    host,
    share: load / cores,
    system,
  }));
  const seen = new Set(order.map(({ label }) => label));
  return { order, silent: watched.flatMap(({ label }) => (seen.has(label) ? [] : [label])) };
}

function bar(value: number, most: number): string {
  const share = most > 0 ? value / most : 0;
  const filled = Math.min(BAR, Math.floor(share * BAR));
  const percent = Math.min(100, Math.floor(share * 100));
  const colour = percent >= 90 ? RED : percent >= 60 ? YELLOW : GREEN;
  return `${colour}${"█".repeat(filled)}${DIM}${"·".repeat(BAR - filled)}${RESET} ${String(percent).padStart(3)}%`;
}

const queuedOf = (load: number, cores: number): string =>
  load - cores < 0.5 ? "" : ` +${(load - cores).toFixed(0)} waiting`;

function loadLinesOf({ label, state }: Watched): string[] {
  const head = `${BOLD}${label.padEnd(20)}${RESET}`;
  if (state === "connecting" || state === "unreachable") {
    return [
      `${head} ${state === "unreachable" ? `${RED}UNREACHABLE${RESET}` : `${DIM}connecting…${RESET}`}`,
      ...LOAD_ROWS.map((row) => `  ${DIM}${row} ${"·".repeat(BAR)}     –${RESET}`),
    ];
  }
  const { cores, loads, busy } = state;
  return [
    `${head} ${DIM}${String(cores)} cores${RESET}`,
    `  ${DIM}${LOAD_ROWS[0]}${RESET} ${bar(busy, 100)}`,
    ...loads.map(
      (load, at) =>
        `  ${DIM}${LOAD_ROWS[at + 1] ?? ""}${RESET} ${bar(load, cores)}  ${DIM}(${load.toFixed(2)})${RESET}${RED}${queuedOf(load, cores)}${RESET}`,
    ),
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

export async function loadwatch(args: readonly string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      once: { type: "boolean", default: false },
      short: { type: "boolean", short: "s", default: false },
      window: { type: "string", short: "w" },
    },
  });
  const seconds = secondsOf(positionals, "5", "load");
  const winNames = Object.keys(WINDOWS);
  if (values.window !== undefined && !winNames.includes(values.window)) {
    throw new Misused(`-w takes ${winNames.join(", ")}, not \`${values.window}\``);
  }
  const script = LOOP.replaceAll("@I@", String(Math.max(seconds, 0.5))).replaceAll(
    "@W@",
    String(Math.max(1, Math.round(seconds))),
  );
  const watched = watchersOf([undefined, ...hostsOf()], script, sampleOf);
  const frame = () => [
    `${BOLD}ana load watch${RESET}  ${DIM}${new Date().toTimeString().slice(0, 8)}  (refresh ${String(seconds)}s, ctrl-c quits)${RESET}`,
    ...watched.flatMap((each) => ["", ...loadLinesOf(each)]),
    "",
    `${DIM}cpu: % busy now; load: the load average against the cores, capped at 100%; +N waiting: the queue beyond them${RESET}`,
  ];
  if (values.once || values.short) {
    await firstReadings(watched, seconds * 1000, () => true);
    if (values.short) {
      const win = values.window ?? "5m";
      const idx = Object.entries(WINDOWS).find(([name]) => name === win)?.[1] ?? WINDOWS["5m"];
      const read = byLoad(watched, idx).map(
        ({ label, load, cores }) =>
          `${label} ${String(Math.min(100, Math.round((100 * load) / cores)))}/100${queuedOf(load, cores)}`,
      );
      const lost = watched.flatMap(({ label, state }) =>
        state === "unreachable" ? [`${label} unreachable`] : [],
      );
      console.log([`last ${win}:`, ...read, ...lost].join("  "));
      return;
    }
    const once = `least loaded first, 1m load a core: ${byLoad(watched, WINDOWS["1m"])
      .map(({ label, load, cores }) => `${label} ${(load / cores).toFixed(2)}`)
      .join(", ")}`;
    console.log([...frame(), once].join("\n"));
    return;
  }
  keepFollowing(watched, seconds * 1000);
  let before: string[] = [];
  const quit = (): never => {
    for (const { child } of watched) if (child !== null) killProcessGroup(child, "SIGKILL");
    runtimeProcess.stdout.write(`${ESC}[?25h${ESC}[?1049l`);
    return runtimeProcess.exit(0);
  };
  runtimeProcess.on("SIGINT", quit);
  runtimeProcess.on("SIGTERM", quit);
  runtimeProcess.on("SIGWINCH", () => {
    before = [];
  });
  runtimeProcess.stdout.write(`${ESC}[?1049h${ESC}[?25l`);
  for (;;) {
    const lines = frame();
    paint(lines, before);
    before = lines;
    await Bun.sleep(TICK_MS);
  }
}
