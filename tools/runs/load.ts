import { MINUTE_MS } from "#src/meta/clock.ts";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "#src/meta/filesystem.ts";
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
interface Detail {
  readonly cores: number;
  readonly model: string;
  readonly clusters: { readonly efficiency: number; readonly performance: number } | null;
  readonly loads: readonly [number, number, number];
  readonly cpu: { readonly user: number; readonly system: number; readonly idle: number };
  readonly perCore: readonly number[];
  readonly top: readonly { readonly pid: number; readonly cpu: number; readonly name: string }[];
  readonly gpu: {
    readonly model: string;
    readonly cores: number | null;
    readonly device: number;
    readonly renderer: number | null;
    readonly tiler: number | null;
    readonly memory: number | null;
  } | null;
  readonly at: number;
}
export interface LoadRow {
  readonly slot: number;
  readonly host: string;
  readonly cores: number;
  readonly load15: number;
  readonly busy: number;
}
interface WindowAvg {
  readonly cpu: number | null;
  readonly loadPerCore: number | null;
  readonly observed: number;
  readonly total: number;
}
type State<S = Sample> = S | "connecting" | "unreachable";
interface Watched<S = Sample> {
  readonly label: string;
  readonly host: Host | undefined;
  readonly argv: readonly string[];
  readonly parse: (block: string, before: State<S>) => S | null;
  state: State<S>;
  child: Bun.Subprocess | null;
}

const LIVE_WINDOWS = { "1m": 0, "5m": 1, "15m": 2 } as const;
const PAST_WINDOWS = { "1h": "h1", "24h": "h24", "7d": "d7" } as const;
const [SILENT_MS, RETRY_MS, TICK_MS, BAR, SLOT_MS] = [20_000, 3000, 200, 40, 15 * MINUTE_MS];
const ESC = "\u001B";
const [RESET, DIM, BOLD, GREEN, YELLOW, RED] = [0, 2, 1, 32, 33, 31].map((c) => `${ESC}[${String(c)}m`);
const LOAD_ROWS = ["cpu now ", "load 1m ", "load 5m ", "load 15m"] as const;

const ONCE = String.raw`
if [ -r /proc/loadavg ]; then
  read -r a b c _ < /proc/loadavg
  printf '%s\n%s %s %s\n0\n%s\n---\n' "$(nproc)" "$a" "$b" "$c" "$(uname -s)"
else
  printf '%s\n%s\n0\n%s\n---\n' "$(sysctl -n hw.ncpu 2>/dev/null || true)" "$(sysctl -n vm.loadavg 2>/dev/null | tr -d '{}' || true)" "$(uname -s)"
fi
`;
const loopScript = (seconds: number) =>
  String.raw`
if [ -r /proc/stat ]; then
  n=$(nproc); s=$(uname -s)
  snap() { read -r _ u ni s0 id io irq sirq st _ < /proc/stat; T=$((u+ni+s0+id+io+irq+sirq+st)); I=$((id+io)); }
  snap; pT=$T; pI=$I; sleep 0.3
  while :; do
    snap; dt=$((T-pT)); di=$((I-pI)); pT=$T; pI=$I; [ "$dt" -gt 0 ] || dt=1
    read -r a b c _ < /proc/loadavg
    printf '%s\n%s %s %s\n%s\n%s\n---\n' "$n" "$a" "$b" "$c" "$((100*di/dt))" "$s"
    sleep @I@
  done
else
  n=$(sysctl -n hw.ncpu); s=$(uname -s)
  emit='$1 ~ /^[0-9]+$/ && ++k > 1 { print n; print $4 " " $5 " " $6; print $3; print s; print "---"; fflush() }'
  iostat -n0 -w 1 -c 2 | awk -v n="$n" -v s="$s" "$emit"
  iostat -n0 -w @W@ | awk -v n="$n" -v s="$s" "$emit"
fi
`
    .replaceAll("@I@", String(Math.max(seconds, 0.5)))
    .replaceAll("@W@", String(Math.max(1, Math.round(seconds))));

const detailScript = (seconds: number) =>
  String.raw`
p=$(command -v python3 || echo /usr/bin/python3)
exec "$p" - @I@ <<'PY'
import os, sys, time, subprocess, glob
interval = float(sys.argv[1])
every = max(1, round(5 / interval))
linux = os.path.exists("/proc/stat")
emit = lambda lines: (sys.stdout.write("\n".join(lines) + "\n---\n"), sys.stdout.flush())
if linux:
    hz = os.sysconf("SC_CLK_TCK")
    model = next((l.split(":", 1)[1].strip() for l in open("/proc/cpuinfo") if l.startswith("model name")), "")
    clusters = None
    def ticks():
        return [(v[0]+v[1], v[2]+v[5]+v[6]+v[7], v[3]+v[4]) for l in open("/proc/stat") if l.startswith("cpu") and l[3].isdigit() for v in ([int(x) for x in l.split()[1:9]]+[0]*8,)]
    diff = lambda a, b: [max(0, y - x) for x, y in zip(a, b)]
    seen, seen_at = {}, 0.0
    def busiest():
        global seen, seen_at
        now, at = {}, time.monotonic()
        for pid in os.listdir("/proc"):
            if not pid.isdigit(): continue
            try: s = open("/proc/" + pid + "/stat").read()
            except OSError: continue
            f = s[s.rindex(")") + 2:].split()
            now[pid] = (int(f[11]) + int(f[12]), s[s.index("(") + 1:s.rindex(")")].replace("\n", " ").replace("\r", " "))
        span = (at - seen_at) * hz
        rows = [(100 * (t - seen[p][0]) / span, int(p), n) for p, (t, n) in now.items() if p in seen and t >= seen[p][0]] if span > 0 else []
        seen, seen_at = now, at
        return sorted(rows, reverse=True)[:8]
    gpu_card, gpu_kind, gpu_name, idle_seen = None, None, "", None
    for card in sorted(glob.glob("/sys/class/drm/card[0-9]*")):
        if "-" in os.path.basename(card): continue
        found = [(k, p) for k, p in (("busy", card+"/device/gpu_busy_percent"), ("rc6", card+"/gt/gt0/rc6_residency_ms"), ("rc6", card+"/power/rc6_residency_ms")) if os.path.exists(p)]
        if found:
            gpu_kind, gpu_card = found[0]
            ev = dict(l.strip().split("=", 1) for l in open(card + "/device/uevent") if "=" in l)
            try: gpu_name = subprocess.run(["lspci", "-s", ev.get("PCI_SLOT_NAME", "")], capture_output=True, text=True).stdout.split(": ", 1)[1].split(" (rev")[0].strip()
            except (OSError, IndexError): gpu_name = ev.get("DRIVER", "GPU")
            break
    def gpu():
        global idle_seen
        if gpu_card is None: return None
        try: v = int(open(gpu_card).read())
        except (OSError, ValueError): return None
        if gpu_kind == "busy": return [v, None, None, None, None, gpu_name]
        at = time.monotonic()
        prev, idle_seen = idle_seen, (v, at)
        if prev is None or at <= prev[1]: return None
        return [round(max(0.0, min(100.0, 100 - 100 * (v - prev[0]) / ((at - prev[1]) * 1000)))), None, None, None, None, gpu_name]
else:
    import ctypes
    lib = ctypes.CDLL("/usr/lib/libSystem.dylib")
    V, U = ctypes.c_void_p, ctypes.c_uint
    lib.mach_host_self.restype = U
    lib.host_processor_info.argtypes, lib.host_processor_info.restype = [U, ctypes.c_int, ctypes.POINTER(U), ctypes.POINTER(ctypes.POINTER(ctypes.c_int)), ctypes.POINTER(U)], ctypes.c_int
    lib.vm_deallocate.argtypes, lib.vm_deallocate.restype = [U, V, ctypes.c_size_t], ctypes.c_int
    task = U.in_dll(lib, "mach_task_self_").value
    sysctl = lambda name: subprocess.run(["sysctl", "-n", name], capture_output=True, text=True).stdout.strip()
    model = sysctl("machdep.cpu.brand_string")
    p, e = sysctl("hw.perflevel0.logicalcpu"), sysctl("hw.perflevel1.logicalcpu")
    clusters = (int(e), int(p)) if p.isdigit() and e.isdigit() else None
    def ticks():
        n, info, size = U(), ctypes.POINTER(ctypes.c_int)(), U()
        if lib.host_processor_info(lib.mach_host_self(), 2, ctypes.byref(n), ctypes.byref(info), ctypes.byref(size)) != 0: return []
        u = [info[i] & 0xFFFFFFFF for i in range(n.value * 4)]
        lib.vm_deallocate(task, ctypes.cast(info, V), size.value * 4)
        return [(u[4*c] + u[4*c+3], u[4*c+1], u[4*c+2]) for c in range(n.value)]
    diff = lambda a, b: [(y - x) % 2**32 for x, y in zip(a, b)]
    def busiest():
        out = subprocess.run(["ps", "-Ac", "-o", "pid=,pcpu=,comm=", "-r"], capture_output=True, text=True, env=dict(os.environ, LC_ALL="C")).stdout
        rows = []
        for line in out.splitlines()[:8]:
            pid, cpu, name = (line.split(None, 2) + ["", "", ""])[:3]
            if not pid.isdigit(): continue
            try: rows.append((float(cpu.replace(",", ".")), int(pid), name.replace("\n", " ").replace("\r", " ")))
            except ValueError: pass
        return rows
    io, cf = ctypes.CDLL("/System/Library/Frameworks/IOKit.framework/IOKit"), ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
    io.IOServiceMatching.restype, io.IOServiceMatching.argtypes = V, [ctypes.c_char_p]
    io.IOServiceGetMatchingServices.argtypes = [U, V, ctypes.POINTER(U)]
    io.IOIteratorNext.restype, io.IOIteratorNext.argtypes = U, [U]
    io.IORegistryEntryCreateCFProperty.restype, io.IORegistryEntryCreateCFProperty.argtypes = V, [U, V, V, U]
    cf.CFStringCreateWithCString.restype, cf.CFStringCreateWithCString.argtypes = V, [V, ctypes.c_char_p, U]
    cf.CFDictionaryGetValue.restype, cf.CFDictionaryGetValue.argtypes = V, [V, V]
    cf.CFNumberGetValue.argtypes = [V, ctypes.c_int, V]
    cf.CFGetTypeID.restype, cf.CFGetTypeID.argtypes = ctypes.c_ulong, [V]
    cf.CFNumberGetTypeID.restype = cf.CFStringGetTypeID.restype = ctypes.c_ulong
    cf.CFStringGetCString.argtypes, cf.CFRelease.argtypes = [V, ctypes.c_char_p, ctypes.c_long, U], [V]
    UTF8 = 0x08000100
    STATS, DEVICE, RENDERER, TILER, MEMORY, MODEL, CORES = [cf.CFStringCreateWithCString(None, k.encode(), UTF8) for k in ("PerformanceStatistics", "Device Utilization %", "Renderer Utilization %", "Tiler Utilization %", "In use system memory", "model", "gpu-core-count")]
    def number(ref):
        out = ctypes.c_int64()
        return out.value if ref and cf.CFGetTypeID(ref) == cf.CFNumberGetTypeID() and cf.CFNumberGetValue(ref, 4, ctypes.byref(out)) else None
    def text(ref):
        out = ctypes.create_string_buffer(256)
        return out.value.decode() if ref and cf.CFGetTypeID(ref) == cf.CFStringGetTypeID() and cf.CFStringGetCString(ref, out, 256, UTF8) else None
    def held(service, key, read):
        ref = io.IORegistryEntryCreateCFProperty(service, key, None, 0)
        try: return read(ref)
        finally:
            if ref: cf.CFRelease(ref)
    accelerators, found = [], U()
    if io.IOServiceGetMatchingServices(0, io.IOServiceMatching(b"IOAccelerator"), ctypes.byref(found)) == 0:
        while (service := io.IOIteratorNext(found)): accelerators.append(service)
    def gpu():
        for service in accelerators:
            shares = held(service, STATS, lambda d: [number(cf.CFDictionaryGetValue(d, k)) for k in (DEVICE, RENDERER, TILER, MEMORY)] if d else None)
            if shares and shares[0] is not None: return shares + [held(service, CORES, number), held(service, MODEL, text) or "GPU"]
        return None
pct = lambda d: [100 * v / (sum(d) or 1) for v in d]
before = ticks()
gpu()
if linux: busiest()
time.sleep(min(interval, 0.5))
k = 0
while True:
    now = ticks()
    if len(now) == len(before) and now:
        deltas = [diff(a, b) for a, b in zip(before, now)]
        lines = ["cores %d" % len(now), "model " + model] + (["clusters %d %d" % clusters] if clusters else []) + [
            "load %.2f %.2f %.2f" % os.getloadavg(),
            "cpu %.1f %.1f %.1f" % tuple(pct([sum(d[i] for d in deltas) for i in range(3)])),
            "core " + " ".join("%.1f" % (c[0] + c[1]) for c in (pct(d) for d in deltas)),
        ]
        if (g := gpu()): lines.append("gpu " + " ".join("-" if v is None else str(v) for v in g))
        if k % every == 0: lines += ["proc %d %.1f %s" % (pid, cpu, name) for cpu, pid, name in busiest()]
        emit(lines)
        k += 1
    before = now
    time.sleep(interval)
PY
`.replaceAll("@I@", String(Math.max(seconds, 0.5)));

const round = (n: number, places: number): number => Math.round(n * 10 ** places) / 10 ** places;
const slotOf = (ms: number): number => Math.floor(ms / SLOT_MS);
const slotStamp = (slot: number): string => `${new Date(slot * SLOT_MS).toISOString().slice(0, 16)}Z`;
const isReading = <S>(state: State<S>): state is S => state !== "connecting" && state !== "unreachable";
const isLive = (w: string): w is keyof typeof LIVE_WINDOWS => Object.hasOwn(LIVE_WINDOWS, w);
const isPast = (w: string): w is keyof typeof PAST_WINDOWS => Object.hasOwn(PAST_WINDOWS, w);
const knownOf = (text: string): number | null => (/^\d+(?:\.\d+)?$/u.test(text) ? Number(text) : null);
const lapse = (ms: number): Promise<null> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(null), ms).unref();
  });

function localStamp(ms: number, slice: 10 | 13 | 16): string {
  const iso = new Date(ms - new Date(ms).getTimezoneOffset() * MINUTE_MS).toISOString();
  return slice === 10
    ? iso.slice(0, 10)
    : `${iso.slice(0, slice).replace("T", " ")}${slice === 13 ? ":00" : ""}`;
}

function threeOf(text = ""): [number, number, number] | null {
  const [a, b, c, ...rest] = text.trim().split(/\s+/u).map(Number);
  return a !== undefined &&
    b !== undefined &&
    c !== undefined &&
    rest.length === 0 &&
    Number.isFinite(a + b + c)
    ? [a, b, c]
    : null;
}

function sampleOf(block: string): Sample | null {
  const [cores, loads, idle, system = ""] = block.trim().split("\n");
  const triple = threeOf(loads);
  const [c, id] = [Number(cores), Number(idle)];
  return triple !== null && c > 0 && Number.isFinite(c + id)
    ? { cores: c, loads: triple, busy: Math.max(0, 100 - id), system: system.trim() }
    : null;
}

export function detailOf(block: string, before: State<Detail>, at = Date.now()): Detail | null {
  const fields = new Map<string, string>();
  const top: Detail["top"][number][] = [];
  for (const line of block.trim().split("\n")) {
    const proc = /^proc (\d+) (\S+) (.*)$/u.exec(line);
    if (proc === null) {
      const space = line.indexOf(" ");
      fields.set(space === -1 ? line : line.slice(0, space), space === -1 ? "" : line.slice(space + 1));
    } else if (Number.isFinite(Number(proc[2]))) {
      top.push({ pid: Number(proc[1]), cpu: Number(proc[2]), name: proc[3] ?? "" });
    }
  }
  const [cores, loads, cpu] = [
    Number(fields.get("cores")),
    threeOf(fields.get("load")),
    threeOf(fields.get("cpu")),
  ];
  if (!(cores > 0) || loads === null || cpu === null) return null;
  const [, eff, perf] = /^(\d+) (\d+)$/u.exec(fields.get("clusters") ?? "") ?? [];
  const [, dev = "", ren = "", til = "", mem = "", gCores = "", gModel = ""] =
    /^(\S+) (\S+) (\S+) (\S+) (\S+) (.+)$/u.exec(fields.get("gpu") ?? "") ?? [];
  const device = knownOf(dev);
  const coreText = (fields.get("core") ?? "").trim();
  return {
    cores,
    model: fields.get("model") ?? "",
    clusters:
      eff === undefined || perf === undefined ? null : { efficiency: Number(eff), performance: Number(perf) },
    loads,
    cpu: { user: cpu[0], system: cpu[1], idle: cpu[2] },
    perCore: coreText === "" ? [] : coreText.split(/\s+/u).map(Number).filter(Number.isFinite),
    top: top.length > 0 || !isReading(before) ? top : before.top,
    gpu:
      device === null
        ? null
        : {
            model: gModel,
            cores: knownOf(gCores),
            device,
            renderer: knownOf(ren),
            tiler: knownOf(til),
            memory: knownOf(mem),
          },
    at,
  };
}

export const lineOf = (
  watched: readonly {
    readonly label: string;
    readonly host: Host | undefined;
    readonly state: State<Detail>;
  }[],
  at = Date.now(),
): string =>
  capturedJsonStringify({
    at,
    hosts: watched.map(({ label, host, state }) => ({
      label,
      local: host === undefined,
      ...(isReading(state) ? { state: "read", ...state } : { state }),
    })),
  });

function secondsOf(positionals: readonly string[], fallback: string): number {
  const [given = fallback, extra] = positionals;
  const seconds = Number(given);
  if (extra !== undefined) throw new Misused(`loadwatch takes one number of seconds, not \`${extra}\``);
  if (!Number.isFinite(seconds) || seconds <= 0)
    throw new Misused(`\`${given}\` is not a positive number of seconds`);
  return seconds;
}

const watchersOf = <S>(
  hosts: readonly (Host | undefined)[],
  script: string,
  parse: (block: string, before: State<S>) => S | null,
): Watched<S>[] =>
  hosts.map((host) => ({
    label: host?.name ?? ownName(),
    host,
    argv: shellOn(host, script),
    parse,
    state: "connecting",
    child: null,
  }));

function onQuit<S>(watched: readonly Watched<S>[], beforeExit?: () => void): () => never {
  const quit = (): never => {
    for (const { child } of watched) if (child !== null) killProcessGroup(child, "SIGKILL");
    beforeExit?.();
    return runtimeProcess.exit(0);
  };
  runtimeProcess.on("SIGINT", quit);
  runtimeProcess.on("SIGTERM", quit);
  return quit;
}

function keepFollowing<S>(watched: readonly Watched<S>[], intervalMs: number): void {
  for (const each of watched) {
    (async () => {
      for (;;) {
        await follow(each, intervalMs, false);
        await Bun.sleep(RETRY_MS);
      }
    })().catch(() => undefined);
  }
}

async function follow<S>(watched: Watched<S>, intervalMs: number, once: boolean): Promise<void> {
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
        if (once) return;
      }
    }
    watched.state = "unreachable";
  } finally {
    killProcessGroup(child, "SIGKILL");
    watched.child = null;
  }
}

async function firstReadings<S>(
  watched: readonly Watched<S>[],
  intervalMs: number,
  deadlineMs?: number,
): Promise<void> {
  const all = Promise.all(watched.map((each) => follow(each, intervalMs, true)));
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
      isReading(state)
        ? [{ label, host, load: state.loads[at], cores: state.cores, system: state.system }]
        : [],
    )
    .toSorted((a, b) => a.load / a.cores - b.load / b.cores);

export async function minuteLoads(hosts: readonly (Host | undefined)[], waitMs: number) {
  const watched = watchersOf(hosts, ONCE, sampleOf);
  await firstReadings(watched, 1000, waitMs);
  const order = byLoad(watched, LIVE_WINDOWS["1m"]).map(({ label, host, load, cores, system }) => ({
    label,
    host,
    share: load / cores,
    system,
  }));
  const seen = new Set(order.map(({ label }) => label));
  return { order, silent: watched.flatMap(({ label }) => (seen.has(label) ? [] : [label])) };
}

export async function liveLoads(hosts: readonly (Host | undefined)[], waitMs: number) {
  const watched = watchersOf(hosts, loopScript(5), sampleOf);
  await firstReadings(watched, 2000, waitMs);
  const order = watched
    .flatMap(({ label, host, state }) =>
      isReading(state)
        ? [{ label, host, busy: state.busy / 100, share: state.loads[0] / state.cores, system: state.system }]
        : [],
    )
    .toSorted((a, b) => a.busy - b.busy || a.share - b.share);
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

export function appendLoad(rows: readonly LoadRow[], file?: string, skipIfPresent = false): boolean {
  const [target, first] = [historyPath(file), rows[0]];
  if (target === null || first === undefined) return false;
  try {
    if (skipIfPresent && existsSync(target)) {
      const tail = readFileSync(target, "utf8").trimEnd().split("\n").at(-1) ?? "";
      if (tail.startsWith(`${slotStamp(first.slot)}\t`)) return false;
    }
    mkdirSync(dirname(target), { recursive: true });
    appendFileSync(
      target,
      rows
        .map(
          ({ slot, host, cores, load15, busy }) =>
            `${slotStamp(slot)}\t${host}\t${String(cores)}\t${load15.toFixed(2)}\t${busy.toFixed(1)}\n`,
        )
        .join(""),
    );
    return true;
  } catch {
    return false;
  }
}

export function readLoad(file?: string): LoadRow[] {
  const target = historyPath(file);
  if (target === null || !existsSync(target)) return [];
  const latest = new Map<string, LoadRow>();
  for (const line of readFileSync(target, "utf8").split("\n")) {
    const [stamp = "", host, cores, load15, busy] = line.split("\t");
    const [ms, c, l, b] = [Date.parse(stamp), Number(cores), Number(load15), Number(busy)];
    if (!hasText(host) || !(ms > 0) || !(c > 0) || !Number.isFinite(l + b) || l < 0 || b < 0 || b > 100)
      continue;
    const slot = slotOf(ms);
    latest.set(`${String(slot)}\0${host}`, { slot, host, cores: c, load15: l, busy: b });
  }
  return [...latest.values()].toSorted((a, b) => a.slot - b.slot);
}

export function createSlotRecorder(file?: string) {
  const acc = new Map<string, { cores: number; load15: number; sum: number; n: number }>();
  let [slot, until] = [-1, 0];
  const flush = (at: number, skip: boolean) => {
    const rows: LoadRow[] = [...acc].map(([host, { cores, load15, sum, n }]) => ({
      slot: at,
      host,
      cores,
      load15: round(load15, 2),
      busy: round(sum / n, 1),
    }));
    return appendLoad(rows, file, skip) ? rows : null;
  };
  return (readings: readonly Omit<LoadRow, "slot">[], now = Date.now()): LoadRow[] | null => {
    const cur = slotOf(now);
    let out: LoadRow[] | null = null;
    if (slot !== -1 && cur !== slot && acc.size > 0) {
      out = flush(slot, false);
      acc.clear();
      [slot, until] = [cur, Infinity];
    }
    for (const { host, cores, load15, busy } of readings) {
      const prior = acc.get(host);
      acc.set(host, {
        cores,
        load15,
        sum: (prior?.sum ?? 0) + Math.max(0, Math.min(100, busy)),
        n: (prior?.n ?? 0) + 1,
      });
    }
    if (acc.size === 0) return out;
    if (slot === -1) [slot, until] = [cur, now + 15_000];
    if (now >= until) {
      until = Infinity;
      out = flush(slot, true) ?? out;
    }
    return out;
  };
}

export function loadHistory(rows: readonly LoadRow[], now = Date.now(), preferred: readonly string[] = []) {
  const unique = [
    ...new Map(rows.map((r) => [`${String(r.slot)}\0${r.host}`, r] as const)).values(),
  ].toSorted((a, b) => a.slot - b.slot);
  const byHost = Map.groupBy(unique, (r) => r.host);
  const order = [...new Set([...preferred.filter((n) => byHost.has(n)), ...[...byHost.keys()].toSorted()])];
  const avgIn = (list: readonly LoadRow[], from: number, to: number): WindowAvg => {
    const hit = list.filter((r) => r.slot >= from && r.slot < to);
    const total = Math.max(1, to - from);
    return hit.length === 0
      ? { cpu: null, loadPerCore: null, observed: 0, total }
      : {
          cpu: round(hit.reduce((s, r) => s + r.busy, 0) / hit.length, 1),
          loadPerCore: round(hit.reduce((s, r) => s + r.load15 / r.cores, 0) / hit.length, 2),
          observed: hit.length,
          total,
        };
  };
  const nowSlot = slotOf(now);
  const upto = unique.some((r) => r.slot === nowSlot) ? nowSlot + 1 : nowSlot;
  const last = (list: readonly LoadRow[], slots: number) => avgIn(list, upto - slots, upto);
  const hosts = order.map((host) => {
    const list = byHost.get(host) ?? [];
    return {
      host,
      cores: list.at(-1)?.cores ?? 0,
      h1: last(list, 4),
      h24: last(list, 96),
      d7: last(list, 672),
    };
  });
  const d = new Date(now);
  const [y, m, da, h] = [d.getFullYear(), d.getMonth(), d.getDate(), d.getHours()];
  const buckets = (kind: "hour" | "day", count: number) =>
    Array.from({ length: count }, (_, idx) => count - 1 - idx).flatMap((i) => {
      const start = new Date(y, m, kind === "day" ? da - i : da, kind === "hour" ? h - i : 0).getTime();
      const end = new Date(y, m, kind === "day" ? da - i + 1 : da, kind === "hour" ? h - i + 1 : 0).getTime();
      const [from, to] = [slotOf(start), slotOf(end)];
      const rowHosts = Object.fromEntries(
        hosts.map(({ host }) => [host, avgIn(byHost.get(host) ?? [], from, to)]),
      );
      return Object.values(rowHosts).some((avg) => avg.observed > 0)
        ? [{ label: localStamp(start, kind === "hour" ? 13 : 10), hosts: rowHosts }]
        : [];
    });
  return { hosts, hourly: buckets("hour", 24), daily: buckets("day", 14) };
}

function bar(value: number, most: number): string {
  const share = most > 0 ? value / most : 0;
  const [filled, percent] = [Math.min(BAR, Math.floor(share * BAR)), Math.min(100, Math.floor(share * 100))];
  const colour = percent >= 90 ? RED : percent >= 60 ? YELLOW : GREEN;
  return `${colour}${"█".repeat(filled)}${DIM}${"·".repeat(BAR - filled)}${RESET} ${String(percent).padStart(3)}%`;
}

const queuedOf = (load: number, cores: number): string =>
  load - cores < 0.5 ? "" : ` +${(load - cores).toFixed(0)} waiting`;

function loadLinesOf({ label, state }: Watched): string[] {
  const head = `${BOLD}${label.padEnd(20)}${RESET}`;
  if (!isReading(state)) {
    return [
      `${head} ${state === "unreachable" ? `${RED}UNREACHABLE${RESET}` : `${DIM}connecting…${RESET}`}`,
      ...LOAD_ROWS.map((row) => `  ${DIM}${row} ${"·".repeat(BAR)}     –${RESET}`),
    ];
  }
  return [
    `${head} ${DIM}${String(state.cores)} cores${RESET}`,
    `  ${DIM}${LOAD_ROWS[0]}${RESET} ${bar(state.busy, 100)}`,
    ...state.loads.map(
      (load, at) =>
        `  ${DIM}${LOAD_ROWS[at + 1] ?? ""}${RESET} ${bar(load, state.cores)}  ${DIM}(${load.toFixed(2)})${RESET}${RED}${queuedOf(load, state.cores)}${RESET}`,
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

function tableOf(headers: readonly string[], rows: readonly (readonly string[])[]): string[] {
  const widths = headers.map((head, col) =>
    Math.max(head.length, ...rows.map((row) => (row[col] ?? "").length)),
  );
  return [headers, ...rows].map((cells) =>
    cells.map((cell, col) => (col === cells.length - 1 ? cell : cell.padEnd(widths[col] ?? 0))).join("  "),
  );
}

function cellOf(avg: WindowAvg | undefined): string {
  const { cpu = null, loadPerCore = null, observed = 0, total = 0 } = avg ?? {};
  return cpu === null || loadPerCore === null
    ? "–"
    : `${String(Math.round(cpu))}% (${loadPerCore.toFixed(2)}/c ${String(observed)}/${String(total)})`;
}

function printHistory(rows: readonly LoadRow[], preferred: readonly string[], json: boolean): void {
  const { hosts, hourly, daily } = loadHistory(rows, Date.now(), preferred);
  if (json) return console.log(capturedJsonStringify({ samples: rows.length, hosts, hourly, daily }));
  if (rows.length === 0) {
    return console.log(
      "no load history yet; run `bun run runs loadwatch --once` or `--json` to save samples",
    );
  }
  const slots = new Set(rows.map((r) => r.slot)).size;
  const [first, last] = [rows[0]?.slot, rows.at(-1)?.slot];
  const span =
    first === undefined || last === undefined
      ? ""
      : `, ${localStamp(first * SLOT_MS, 16)} .. ${localStamp(last * SLOT_MS, 16)}`;
  const cols = hosts.map((s) => `${s.host} (${String(s.cores)}c)`);
  const groups = [
    ["hourly (last 24h):", "hour", hourly],
    ["daily (last 14d):", "day", daily],
  ] as const;
  console.log(
    [
      `load history (${String(slots)} ${slots === 1 ? "slot" : "slots"}${span})`,
      "",
      ...tableOf(
        ["host", "cores", "last 1h", "last 24h", "last 7d"],
        hosts.map((s) => [s.host, String(s.cores), cellOf(s.h1), cellOf(s.h24), cellOf(s.d7)]),
      ),
      ...groups.flatMap(([title, col, buckets]) =>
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
      "cpu % (15m load/core, 15m slots seen)",
    ].join("\n"),
  );
}

const readingsOf = <S extends { readonly cores: number; readonly loads: readonly [number, number, number] }>(
  watched: readonly Watched<S>[],
  busyOf: (state: S) => number,
): Omit<LoadRow, "slot">[] =>
  watched.flatMap(({ label: host, state }) =>
    isReading(state) ? [{ host, cores: state.cores, load15: state.loads[2], busy: busyOf(state) }] : [],
  );

async function runStream(seconds: number, once: boolean, file?: string): Promise<void> {
  const watched = watchersOf([undefined, ...hostsOf()], detailScript(seconds), detailOf);
  const quit = onQuit(watched);
  if (once) {
    await firstReadings(watched, seconds * 1000);
    return console.log(lineOf(watched));
  }
  const record = createSlotRecorder(file);
  runtimeProcess.stdout.on("error", quit);
  keepFollowing(watched, seconds * 1000);
  for (;;) {
    await Bun.sleep(seconds * 1000);
    const now = Date.now();
    runtimeProcess.stdout.write(`${lineOf(watched, now)}\n`);
    record(
      readingsOf(watched, (s) => 100 - s.cpu.idle),
      now,
    );
  }
}

async function runLive(
  seconds: number,
  once: boolean,
  short: boolean,
  winArg: string | undefined,
  file?: string,
): Promise<void> {
  const watched = watchersOf([undefined, ...hostsOf()], loopScript(seconds), sampleOf);
  const frame = () => [
    `${BOLD}ana load watch${RESET}  ${DIM}${new Date().toTimeString().slice(0, 8)}  (refresh ${String(seconds)}s, ctrl-c quits)${RESET}`,
    ...watched.flatMap((each) => ["", ...loadLinesOf(each)]),
    "",
    `${DIM}cpu: % busy now; load: the load average against the cores, capped at 100%; +N waiting: the queue beyond them${RESET}`,
  ];
  if (once || short) {
    await firstReadings(watched, seconds * 1000);
    const slot = slotOf(Date.now());
    appendLoad(
      readingsOf(watched, (s) => s.busy).map((r) => ({ slot, ...r })),
      file,
      true,
    );
    if (short) {
      const win = winArg !== undefined && isLive(winArg) ? winArg : "5m";
      const read = byLoad(watched, LIVE_WINDOWS[win]).map(
        ({ label, load, cores }) =>
          `${label} ${String(Math.min(100, Math.round((100 * load) / cores)))}/100${queuedOf(load, cores)}`,
      );
      const lost = watched.flatMap(({ label, state }) =>
        state === "unreachable" ? [`${label} unreachable`] : [],
      );
      return console.log([`last ${win}:`, ...read, ...lost].join("  "));
    }
    const line = `least loaded first, 1m load a core: ${byLoad(watched, LIVE_WINDOWS["1m"])
      .map(({ label, load, cores }) => `${label} ${(load / cores).toFixed(2)}`)
      .join(", ")}`;
    return console.log([...frame(), line].join("\n"));
  }
  const record = createSlotRecorder(file);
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
    record(readingsOf(watched, (s) => s.busy));
    const lines = frame();
    paint(lines, before);
    before = lines;
    await Bun.sleep(TICK_MS);
  }
}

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
  if (values.history) return printHistory(readLoad(file), preferred, values.json);
  if (values.json) return await runStream(secondsOf(positionals, "1"), values.once, file);
  const seconds = secondsOf(positionals, "5");
  if (values.window !== undefined && !isLive(values.window) && !isPast(values.window)) {
    const names = [...Object.keys(LIVE_WINDOWS), ...Object.keys(PAST_WINDOWS)].join(", ");
    throw new Misused(`-w takes ${names}, not \`${values.window}\``);
  }
  if (values.window !== undefined && isPast(values.window)) {
    const key = PAST_WINDOWS[values.window];
    const { hosts } = loadHistory(readLoad(file), Date.now(), preferred);
    const by = new Map(hosts.map((s) => [s.host, s[key]]));
    const ordered = [...new Set([...hosts.map((s) => s.host), ...preferred])].toSorted(
      (a, b) => (by.get(a)?.cpu ?? Infinity) - (by.get(b)?.cpu ?? Infinity),
    );
    return console.log(
      `last ${values.window}: ${ordered.map((h) => `${h} ${cellOf(by.get(h))}`).join("  ")}`,
    );
  }
  await runLive(seconds, values.once, values.short, values.window, file);
}
