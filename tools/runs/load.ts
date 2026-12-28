import { capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { availableParallelism, loadavg, systemType } from "#src/meta/os.ts";
import { capturedSpawn, runtimeProcess } from "#src/meta/process.ts";
import { killProcessGroup, runSync } from "#src/meta/subprocess.ts";
import { argsOf, type Host, hostsOf, Misused, ownName, REMOTE_HOSTS, shellOn } from "./host-config.ts";

interface Sample {
  readonly cores: number;
  readonly loads: readonly [number, number, number];
  readonly system: string;
}
interface Battery {
  readonly percent: number;
  readonly powered: boolean;
}
interface Reading extends Sample {
  readonly busy: number;
  readonly battery: Battery | null;
}
interface Memory {
  readonly used: number;
  readonly total: number;
  readonly gpu: number | null;
  readonly average: number;
}
interface Past {
  readonly at: number;
  readonly used: number;
}
type LiveState = Reading | "connecting" | "unreachable";
interface LiveRow {
  readonly label: string;
  state: LiveState;
  memory: Memory | null;
}
type Verdict = "skip" | "more" | "done";

const WINDOWS = { "1m": 0, "5m": 1, "15m": 2 } as const;
const [SILENT_MS, RETRY_MS, TICK_MS, BAR] = [20_000, 3000, 200, 40];
const GIB = 1024 ** 3;
const AVERAGE_MS = 15 * 60_000;
const ESC = "\u001B";
const [RESET, DIM, BOLD, GREEN, YELLOW, RED, MAGENTA] = [0, 2, 1, 32, 33, 31, 35].map(
  (c) => `${ESC}[${String(c)}m`,
);
const LOAD_ROWS = ["cpu now ", "load 1m ", "load 5m ", "load 15m", "memory  "] as const;
const CAMPAIGN = "[h]arness-builder.ts .*--name";
const ONCE = String.raw`
running=$(pgrep -f '${CAMPAIGN}' | wc -l)
if [ -r /proc/loadavg ]; then
  read -r a b c _ < /proc/loadavg
  printf '%s\n%s %s %s\n%s\n%s\n---\n' "$(nproc)" "$a" "$b" "$c" "$running" "$(uname -s)"
else
  sc=$(command -v sysctl || echo /usr/sbin/sysctl)
  printf '%s\n%s\n%s\n%s\n---\n' "$("$sc" -n hw.ncpu 2>/dev/null || true)" "$("$sc" -n vm.loadavg 2>/dev/null | tr -d '{}' || true)" "$running" "$(uname -s)"
fi
`;
const liveScript = (seconds: number): string =>
  String.raw`
if [ -r /proc/stat ]; then
  n=$(nproc); s=$(uname -s)
  snap() { read -r _ u ni s0 id io irq sirq st _ < /proc/stat; T=$((u+ni+s0+id+io+irq+sirq+st)); I=$((id+io)); }
  snap; pT=$T; pI=$I; k=0; sleep 0.3
  while :; do
    ram=$(awk '/^MemTotal/ { t = $2 } /^MemAvailable/ { a = $2 } END { printf "%.0f %.0f", (t - a) * 1024, t * 1024 }' /proc/meminfo)
    gpu=$(grep -hsE '^drm-(client-id|pdev|resident-(system|gtt))' /proc/[0-9]*/fdinfo/* | awk '/client-id/ { c = $2 } /pdev/ { p = $2 } /resident/ { r[p, c, $1] = $2 * ($3 == "KiB" ? 1024 : $3 == "MiB" ? 1048576 : 1) } END { for (i in r) u += r[i]; if (NR) printf "%.0f", u }')
    printf 'mem %s %s\n---\n' "$ram" "$gpu"
    if [ "$((k % @W@))" -eq 0 ]; then
      snap; dt=$((T-pT)); di=$((I-pI)); pT=$T; pI=$I; [ "$dt" -gt 0 ] || dt=1
      read -r a b c _ < /proc/loadavg
      cap=$(cat /sys/class/power_supply/BAT*/capacity 2>/dev/null | head -n 1); from=AC
      if grep -qs Discharging /sys/class/power_supply/BAT*/status; then from=Battery; fi
      printf '%s\n%s %s %s\n%s\n%s\n%s Power %s%%\n---\n' "$n" "$a" "$b" "$c" "$((100*di/dt))" "$s" "$from" "$cap"
    fi
    k=$((k+1)); sleep 1
  done
else
  sc=$(command -v sysctl || echo /usr/sbin/sysctl); io=$(command -v iostat || echo /usr/sbin/iostat)
  n=$("$sc" -n hw.ncpu); s=$(uname -s); mem=$("$sc" -n hw.memsize); k=0; sum=0; due=1
  "$io" -n0 -w 1 | while read -r _ _ id a b c _; do
    case $id in ''|*[!0-9]*) continue ;; esac
    k=$((k+1)); [ "$k" -gt 1 ] || continue
    ram=$(/usr/bin/vm_stat | awk '/page size of/ { z = $8 } /^Anonymous|^Pages wired|^Pages occupied/ { u += $NF } /^Pages purgeable/ { u -= $NF } END { printf "%.0f", u * z }')
    gpu=$(/usr/sbin/ioreg -r -d 1 -w 0 -c IOAccelerator | sed -n 's/.*"In use system memory"=\([0-9]*\).*/\1/p' | head -n 1)
    printf 'mem %s %s %s\n---\n' "$ram" "$mem" "$gpu"
    sum=$((sum+id)); [ "$((k-1))" -ge "$due" ] || continue
    printf '%s\n%s %s %s\n%s\n%s\n%s\n---\n' "$n" "$a" "$b" "$c" "$((sum/(k-1)))" "$s" "$(/usr/bin/pmset -g batt)"
    k=1; sum=0; due=@W@
  done
fi
`.replaceAll("@W@", String(Math.max(1, Math.round(seconds))));

const children = new Set<Bun.Subprocess>();
const isWindow = (window: string): window is keyof typeof WINDOWS => Object.hasOwn(WINDOWS, window);
const queuedOf = (load: number, cores: number): string =>
  load - cores < 0.5 ? "" : ` +${(load - cores).toFixed(0)} waiting`;
const lapse = (ms: number): Promise<null> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(null), ms).unref();
  });

function sampleOf(cores: number, loads: readonly number[], system: string): Sample | null {
  const [a, b, c, ...rest] = loads;
  return a !== undefined &&
    b !== undefined &&
    c !== undefined &&
    rest.length === 0 &&
    cores > 0 &&
    Number.isFinite(cores + a + b + c)
    ? { cores, loads: [a, b, c], system: system.trim() }
    : null;
}

function blockSample([cores, loads = "", , system = ""]: readonly string[]): Sample | null {
  return sampleOf(Number(cores), loads.trim().split(/\s+/u).map(Number), system);
}

const counted = (sample: Sample | null, campaigns: number) => sample && { ...sample, campaigns };

function batteryOf(power: string): Battery | null {
  const percent = /(\d+)%/u.exec(power)?.[1];
  return percent === undefined ? null : { percent: Number(percent), powered: power.includes("AC Power") };
}

export function readingOf(block: string): Reading | null {
  const lines = block.trim().split("\n");
  const sample = blockSample(lines);
  const idleText = lines[2] ?? "";
  const idle = idleText.trim() === "" ? Number.NaN : Number(idleText);
  return sample === null || !Number.isFinite(idle)
    ? null
    : {
        ...sample,
        busy: Math.max(0, Math.min(100, 100 - idle)),
        battery: batteryOf(lines.slice(4).join(" ")),
      };
}

export function memoryOf(block: string): Memory | null {
  const [, used, total, gpu] = /^mem (\d+) (\d+)(?: (\d+))?$/u.exec(block.trim()) ?? [];
  return used === undefined || total === undefined
    ? null
    : {
        used: Number(used),
        total: Number(total),
        gpu: gpu === undefined ? null : Number(gpu),
        average: Number(used),
      };
}

export function averaged(before: readonly Past[], memory: Memory, now: number) {
  const past = [...before.filter(({ at }) => now - at < AVERAGE_MS), { at: now, used: memory.used }];
  const average = past.reduce((sum, { used }) => sum + used, 0) / past.length;
  return { past, memory: { ...memory, average } };
}

async function follow(argv: readonly string[], waitMs: number, take: (block: string) => Verdict) {
  const child = capturedSpawn([...argv], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    detached: true,
  });
  children.add(child);
  const [reader, decoder] = [child.stdout.getReader(), new TextDecoder()];
  let [buffer, deadline] = ["", Date.now() + waitMs];
  try {
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) return;
      const read = await Promise.race([reader.read(), lapse(left)]);
      if (read === null || read.done) return;
      buffer += decoder.decode(read.value, { stream: true });
      const blocks = buffer.split("---\n");
      buffer = blocks.pop() ?? "";
      for (const block of blocks) {
        const verdict = take(block);
        if (verdict === "done") return;
        if (verdict === "more") deadline = Date.now() + waitMs;
      }
    }
  } finally {
    children.delete(child);
    killProcessGroup(child, "SIGKILL");
  }
}

async function sampleOne(host: Host | undefined, waitMs: number) {
  if (waitMs <= 0) return null;
  if (host === undefined) {
    const { stdout } = runSync(["/usr/bin/pgrep", "-f", CAMPAIGN]);
    return counted(
      sampleOf(availableParallelism(), loadavg(), systemType()),
      stdout.filter((byte) => byte === 10).length,
    );
  }
  let found: ReturnType<typeof counted> = null;
  await follow(shellOn(host, ONCE), waitMs, (block) => {
    const lines = block.trim().split("\n");
    found = counted(blockSample(lines), Number(lines[2]));
    return found === null ? "skip" : "done";
  });
  return found;
}

async function sampleHosts(hosts: readonly (Host | undefined)[], waitMs: number) {
  return await Promise.all(
    hosts.map(async (host) => ({
      label: host?.name ?? ownName(),
      host,
      sample: await sampleOne(host, waitMs),
    })),
  );
}

export async function minuteLoads(hosts: readonly (Host | undefined)[], waitMs: number) {
  const rows = await sampleHosts(hosts, waitMs);
  const order = rows
    .flatMap(({ label, host, sample }) =>
      sample === null
        ? []
        : [
            {
              label,
              host,
              share: sample.loads[0] / sample.cores,
              system: sample.system,
              campaigns: sample.campaigns,
            },
          ],
    )
    .toSorted((a, b) => a.share - b.share);
  return { order, silent: rows.flatMap(({ label, sample }) => (sample === null ? [label] : [])) };
}

function bar(value: number, most: number, inner = 0): string {
  const share = most > 0 ? value / most : 0;
  const [filled, percent] = [Math.min(BAR, Math.floor(share * BAR)), Math.min(100, Math.floor(share * 100))];
  const colour = percent >= 90 ? RED : percent >= 60 ? YELLOW : GREEN;
  const tail = Math.min(filled, Math.round((most > 0 ? inner / most : 0) * BAR));
  return `${colour}${"█".repeat(filled - tail)}${MAGENTA}${"█".repeat(tail)}${RESET}${DIM}${"·".repeat(BAR - filled)}${RESET} ${String(percent).padStart(3)}%`;
}

const absentRow = (row: string): string => `  ${DIM}${row} ${"·".repeat(BAR)}     –${RESET}`;

const gigabytes = (bytes: number, digits: number): string => (bytes / GIB).toFixed(digits);

function memoryLine(memory: Memory | null): string {
  const row = LOAD_ROWS[4];
  if (memory === null) return absentRow(row);
  const { used, total, gpu, average } = memory;
  const held = gigabytes(gpu ?? 0, 1);
  const inner = held === "0.0" ? "" : ` ${MAGENTA}${held}${RESET}`;
  return `  ${DIM}${row}${RESET} ${bar(used, total, gpu ?? 0)}  ${DIM}(${gigabytes(used, 1)}/${gigabytes(total, 0)} GB)${RESET}${inner} ${DIM}ø${gigabytes(average, 1)}${RESET}`;
}

function hostLines({ label, state, memory }: Readonly<LiveRow>): string[] {
  if (state === "connecting" || state === "unreachable") {
    const head = `${BOLD}${label.padEnd(20)}${RESET}`;
    return [
      `${head} ${state === "unreachable" ? `${RED}UNREACHABLE${RESET}` : `${DIM}connecting…${RESET}`}`,
      ...LOAD_ROWS.map(absentRow),
    ];
  }
  const charge = state.battery === null ? "" : ` ${String(state.battery.percent)}%`;
  const named = `${BOLD}${label}${RESET}${state.battery?.powered === true ? GREEN : RED}${charge}${RESET}`;
  return [
    `${named}${" ".repeat(Math.max(0, 20 - label.length - charge.length))} ${DIM}${String(state.cores)} cores${RESET}`,
    `  ${DIM}${LOAD_ROWS[0]}${RESET} ${bar(state.busy, 100)}`,
    ...state.loads.map(
      (load, at) =>
        `  ${DIM}${LOAD_ROWS[at + 1] ?? ""}${RESET} ${bar(load, state.cores)}  ${DIM}(${load.toFixed(2)})${RESET}${RED}${queuedOf(load, state.cores)}${RESET}`,
    ),
    memoryLine(memory),
  ];
}

const SCENE = [
  "     ★     🇬🇧 Merry Christmas      ★          ▄█▄                  ★",
  "    ▲●▲    🇳🇱 Vrolijk kerstfeest  ▲●▲        (•‿•)       ★        ▲●▲",
  "   ●▲▲▲●   🇳🇴 God jul            ●▲▲▲●       ( : )      ▲●▲      ●▲▲▲●",
  "  ▲▲●▲●▲▲  🇮🇸 Gleðileg jól      ▲▲●▲●▲▲     (  :  )    ●▲▲▲●    ▲▲●▲●▲▲",
];
const festive = (now: Date): string[] => {
  const second = Math.floor(now.getTime() / 1000) % 34;
  const paintOf = (part: string, x: number, y: number): string => {
    if (part === " ") return (7 * x + 11 * (y + 34 - second)) % 17 === 0 ? `${RESET}·` : part;
    if (part === "●") return `${(x + second) % 2 === 0 ? RED : YELLOW}${part}`;
    return `${part === "★" ? YELLOW : part === "▲" ? GREEN : /\p{L}/u.test(part) ? RED : RESET}${part}`;
  };
  return now.getMonth() === 11
    ? SCENE.map(
        (row, y) =>
          row.padEnd(72).replaceAll(/\p{RI}{2}|./gu, (part, x: number) => paintOf(part, x, y)) + RESET,
      )
    : [];
};

export const frameOf = (rows: readonly Readonly<LiveRow>[], seconds: number, now = new Date()): string[] => [
  `${BOLD}ana load watch${RESET}  ${DIM}${now.toTimeString().slice(0, 8)}  (refresh ${String(seconds)}s, ctrl-c quits)${RESET}`,
  ...festive(now),
  ...rows.flatMap((row) => ["", ...hostLines(row)]),
  "",
  `${DIM}cpu: % busy now; load: the load average against the cores, capped at 100%; +N waiting: the queue beyond them${RESET}`,
  `${DIM}memory: RAM in use, every second; ${RESET}${MAGENTA}magenta${RESET}${DIM}: vram, the GPU's part of it; ø: average over 15 minutes, or since the start${RESET}`,
  `${DIM}beside the name: battery charge, green on power, red on battery${RESET}`,
];

const ALL = 1_000_000;
const keysFor = (page: number): readonly (readonly [string, number])[] => [
  ...["[A", "OA"].map((key) => [ESC + key, -1] as const),
  ...["[B", "OB"].map((key) => [ESC + key, 1] as const),
  [`${ESC}[5~`, -page],
  [`${ESC}[6~`, page],
  [" ", page],
  ["k", -1],
  ["j", 1],
  ...["[H", "OH"].map((key) => [ESC + key, -ALL] as const),
  ...["[F", "OF"].map((key) => [ESC + key, ALL] as const),
];

export const movedBy = (typed: string, height: number): number | "quit" =>
  typed.includes("q") || typed.includes("\u0003")
    ? "quit"
    : keysFor(Math.max(1, height - 3)).reduce(
        (sum, [key, step]) => sum + (typed.split(key).length - 1) * step,
        0,
      );

export function windowOf(lines: readonly string[], height: number, wanted: number) {
  if (lines.length <= height) return { top: 0, shown: lines };
  const [title = "", ...body] = lines;
  const room = Math.max(1, height - 2);
  const top = Math.max(0, Math.min(wanted, body.length - room));
  const hint = `${DIM}lines ${String(top + 1)}–${String(top + room)} of ${String(body.length)}: arrows, wheel or space scroll, q quits${RESET}`;
  return { top, shown: [title, ...body.slice(top, top + room), hint] };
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

async function runLive(seconds: number): Promise<never> {
  const remote = hostsOf(runtimeProcess.env[REMOTE_HOSTS] ?? "", REMOTE_HOSTS);
  const rows = [undefined, ...hostsOf(), ...remote].map(
    (host): LiveRow & { readonly argv: readonly string[]; past: readonly Past[] } => ({
      label: host?.name ?? ownName(),
      argv: shellOn(host, liveScript(seconds)),
      state: "connecting",
      memory: null,
      past: [],
    }),
  );
  for (const row of rows) {
    (async () => {
      for (;;) {
        await follow(row.argv, seconds * 1000 + SILENT_MS, (block) => {
          if (block.startsWith("mem ")) {
            const memory = memoryOf(block);
            if (memory === null) row.memory = null;
            else Object.assign(row, averaged(row.past, memory, Date.now()));
            return "more";
          }
          const reading = readingOf(block);
          if (reading !== null) row.state = reading;
          return reading === null ? "skip" : "more";
        });
        [row.state, row.memory] = ["unreachable", null];
        await Bun.sleep(RETRY_MS);
      }
    })().catch(() => undefined);
  }
  const { stdin, stdout } = runtimeProcess;
  const quit = (): never => {
    for (const child of children) killProcessGroup(child, "SIGKILL");
    if (stdin.isTTY) stdin.setRawMode(false);
    stdout.write(`${ESC}[?1007l${ESC}[?25h${ESC}[?1049l`);
    return runtimeProcess.exit(0);
  };
  runtimeProcess.on("SIGINT", quit);
  runtimeProcess.on("SIGTERM", quit);
  let [before, top]: [readonly string[], number] = [[], 0];
  const height = () => (stdout.isTTY ? stdout.rows : Infinity);
  const draw = () => {
    const view = windowOf(frameOf(rows, seconds), height(), top);
    paint(view.shown, before);
    [before, top] = [view.shown, view.top];
  };
  runtimeProcess.on("SIGWINCH", () => {
    before = [];
  });
  stdout.write(`${ESC}[?1049h${ESC}[?1007h${ESC}[?25l`);
  if (stdin.isTTY) {
    stdin.setRawMode(true);
    stdin.on("data", (typed) => {
      const moved = movedBy(String(typed), height());
      if (moved === "quit") quit();
      else top += moved;
      draw();
    });
  }
  for (;;) {
    draw();
    await Bun.sleep(TICK_MS);
  }
}

export async function loadwatch(args: readonly string[]): Promise<void> {
  const { values, positionals } = argsOf(args, {
    live: { type: "boolean", default: false },
    once: { type: "boolean", default: false },
    short: { type: "boolean", short: "s", default: false },
    window: { type: "string", short: "w" },
    json: { type: "boolean", default: false },
  });
  if (values.live) {
    if (values.once || values.short || values.json || values.window !== undefined || positionals.length > 1) {
      throw new Misused("--live takes only a refresh interval in seconds");
    }
    const seconds = Number(positionals[0] ?? "5");
    if (!Number.isFinite(seconds) || seconds <= 0) {
      throw new Misused(`\`${positionals[0] ?? ""}\` is not a positive number of seconds`);
    }
    return await runLive(seconds);
  }
  if (positionals.length > 0) {
    throw new Misused(`loadwatch takes no positional arguments, not \`${positionals[0] ?? ""}\``);
  }
  const win = values.window ?? (values.short ? "5m" : "1m");
  if (!isWindow(win)) {
    throw new Misused(`-w takes ${Object.keys(WINDOWS).join(", ")}, not \`${win}\``);
  }
  const rows = await sampleHosts([undefined, ...hostsOf()], SILENT_MS);
  if (values.json) {
    console.log(
      capturedJsonStringify({
        at: Date.now(),
        hosts: rows.map(({ label, host, sample }) => ({
          label,
          local: host === undefined,
          ...(sample === null ? { state: "unreachable" } : { state: "read", ...sample }),
        })),
      }),
    );
    return;
  }
  const at = WINDOWS[win];
  const ranked = rows
    .flatMap(({ label, sample }) =>
      sample === null ? [] : [{ label, load: sample.loads[at], cores: sample.cores }],
    )
    .toSorted((a, b) => a.load / a.cores - b.load / b.cores);
  const lost = rows.flatMap(({ label, sample }) => (sample === null ? [`${label} unreachable`] : []));
  if (values.short) {
    const read = ranked.map(
      ({ label, load, cores }) =>
        `${label} ${String(Math.min(100, Math.round((100 * load) / cores)))}/100${queuedOf(load, cores)}`,
    );
    console.log([`last ${win}:`, ...read, ...lost].join("  "));
    return;
  }
  const summary = ranked.map(({ label, load, cores }) => `${label} ${(load / cores).toFixed(2)}`).join(", ");
  console.log(
    [
      `least loaded first, ${win} load a core: ${summary || "none"}`,
      ...(lost.length === 0 ? [] : [`unreachable: ${lost.join(", ")}`]),
    ].join("\n"),
  );
}
