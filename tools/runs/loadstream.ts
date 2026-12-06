/**
 * `bun run runs loadwatch --json [<seconds>] [--once]`: each machine's CPU and GPU in detail as one
 * JSON line every `<seconds>` (1 by default), for a program that keeps its own history: the busy
 * share split into user, system and idle, the busy share of every core, the load averages, the cores
 * and their kind, the busiest processes, and the GPU's utilisation. `--once` prints one line once
 * every machine has answered. Its reader lives outside this repository: a menu-bar monitor (a fork
 * of Stats) runs it for its per-machine CPU and GPU pages, so no caller here shows it is used.
 *
 * Each machine runs one Python loop (`DETAIL`) over its kernel's counters: `/proc` and `/sys/class/drm`
 * on Linux; the Mach per-processor ticks, `ps` and the IORegistry on macOS. The placement path keeps
 * `load.ts`'s shell loop, which needs no Python. Each block reads `cores`, `model`, `clusters <efficiency>
 * <performance>` (macOS with both kinds), `load`, `cpu <user> <system> <idle>` and `core <busy>…` in
 * percent, `gpu <device> <renderer> <tiler> <memory bytes> <cores> <model>` (`-` where unknown) where
 * a GPU reports, and on every fifth second or so `proc <pid> <cpu> <name>` lines, ended by `---`.
 */
import { parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { killProcessGroup } from "#src/meta/subprocess.ts";
import { hostsOf } from "./host-config.ts";
import { firstReadings, keepFollowing, type State, type Watched, watchersOf } from "./load.ts";
import { secondsOf } from "./watch.ts";

export interface Detail {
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

const DETAIL = String.raw`
p=$(command -v python3 || echo /usr/bin/python3)
exec "$p" - @I@ <<'PY'
import os, sys, time, subprocess, glob
interval = float(sys.argv[1])
every = max(1, round(5 / interval))
linux = os.path.exists("/proc/stat")

def emit(lines):
    sys.stdout.write("\n".join(lines) + "\n---\n")
    sys.stdout.flush()

if linux:
    hz = os.sysconf("SC_CLK_TCK")
    with open("/proc/cpuinfo") as f:
        model = next((l.split(":", 1)[1].strip() for l in f if l.startswith("model name")), "")
    clusters = None

    def ticks():
        cores = []
        with open("/proc/stat") as f:
            for line in f:
                if line.startswith("cpu") and line[3].isdigit():
                    v = [int(x) for x in line.split()[1:9]] + [0] * 8
                    cores.append((v[0] + v[1], v[2] + v[5] + v[6] + v[7], v[3] + v[4]))
        return cores

    def diff(a, b):
        return [max(0, y - x) for x, y in zip(a, b)]

    seen, seen_at = {}, 0.0
    def busiest():
        global seen, seen_at
        now, at = {}, time.monotonic()
        for pid in os.listdir("/proc"):
            if not pid.isdigit():
                continue
            try:
                with open("/proc/" + pid + "/stat") as f:
                    s = f.read()
            except OSError:
                continue
            fields = s[s.rindex(")") + 2:].split()
            name = s[s.index("(") + 1:s.rindex(")")].replace("\n", " ").replace("\r", " ")
            now[pid] = (int(fields[11]) + int(fields[12]), name)
        span = (at - seen_at) * hz
        rows = (
            [
                (100 * (t - seen[pid][0]) / span, int(pid), name)
                for pid, (t, name) in now.items()
                if pid in seen and t >= seen[pid][0]
            ]
            if span > 0
            else []
        )
        seen, seen_at = now, at
        return sorted(rows, reverse=True)[:8]

    # The first card's busy share: AMD reports it; Intel's i915 reports the time spent idle (rc6).
    gpu_card, gpu_kind, gpu_name = None, None, ""
    for card in sorted(glob.glob("/sys/class/drm/card[0-9]*")):
        if "-" in os.path.basename(card):
            continue
        found = [(kind, path) for kind, path in (("busy", card + "/device/gpu_busy_percent"), ("rc6", card + "/gt/gt0/rc6_residency_ms"), ("rc6", card + "/power/rc6_residency_ms")) if os.path.exists(path)]
        if found:
            gpu_kind, gpu_card = found[0]
            event = dict(l.strip().split("=", 1) for l in open(card + "/device/uevent") if "=" in l)
            try:
                gpu_name = subprocess.run(["lspci", "-s", event.get("PCI_SLOT_NAME", "")], capture_output=True, text=True).stdout.split(": ", 1)[1].split(" (rev")[0].strip()
            except (OSError, IndexError):
                gpu_name = event.get("DRIVER", "GPU")
            break

    idle_seen = None
    def gpu():
        global idle_seen
        if gpu_card is None:
            return None
        try:
            with open(gpu_card) as f:
                v = int(f.read())
        except (OSError, ValueError):
            return None
        if gpu_kind == "busy":
            return [v, None, None, None, None, gpu_name]
        at = time.monotonic()
        before_idle, idle_seen = idle_seen, (v, at)
        if before_idle is None or at <= before_idle[1]:
            return None
        idle = 100 * (v - before_idle[0]) / ((at - before_idle[1]) * 1000)
        return [round(max(0.0, min(100.0, 100 - idle))), None, None, None, None, gpu_name]
else:
    import ctypes
    lib = ctypes.CDLL("/usr/lib/libSystem.dylib")
    lib.mach_host_self.restype = ctypes.c_uint
    lib.host_processor_info.argtypes = [
        ctypes.c_uint,
        ctypes.c_int,
        ctypes.POINTER(ctypes.c_uint),
        ctypes.POINTER(ctypes.POINTER(ctypes.c_int)),
        ctypes.POINTER(ctypes.c_uint),
    ]
    lib.host_processor_info.restype = ctypes.c_int
    lib.vm_deallocate.argtypes = [ctypes.c_uint, ctypes.c_void_p, ctypes.c_size_t]
    lib.vm_deallocate.restype = ctypes.c_int
    task = ctypes.c_uint.in_dll(lib, "mach_task_self_").value
    sysctl = lambda name: subprocess.run(["sysctl", "-n", name], capture_output=True, text=True).stdout.strip()
    model = sysctl("machdep.cpu.brand_string")
    p, e = sysctl("hw.perflevel0.logicalcpu"), sysctl("hw.perflevel1.logicalcpu")
    clusters = (int(e), int(p)) if p.isdigit() and e.isdigit() else None

    def ticks():
        n, info, size = ctypes.c_uint(), ctypes.POINTER(ctypes.c_int)(), ctypes.c_uint()
        if lib.host_processor_info(lib.mach_host_self(), 2, ctypes.byref(n), ctypes.byref(info), ctypes.byref(size)) != 0:
            return []
        u = [info[i] & 0xFFFFFFFF for i in range(n.value * 4)]
        lib.vm_deallocate(task, ctypes.cast(info, ctypes.c_void_p), size.value * 4)
        return [(u[4 * c] + u[4 * c + 3], u[4 * c + 1], u[4 * c + 2]) for c in range(n.value)]

    def diff(a, b):
        return [(y - x) % 2**32 for x, y in zip(a, b)]

    def busiest():
        out = subprocess.run(["ps", "-Ac", "-o", "pid=,pcpu=,comm=", "-r"], capture_output=True, text=True, env=dict(os.environ, LC_ALL="C")).stdout
        rows = []
        for line in out.splitlines()[:8]:
            pid, cpu, name = (line.split(None, 2) + ["", "", ""])[:3]
            if not pid.isdigit():
                continue
            try:
                pct_cpu = float(cpu.replace(",", "."))
            except ValueError:
                continue
            rows.append((pct_cpu, int(pid), name.replace("\n", " ").replace("\r", " ")))
        return rows

    # Each accelerator's PerformanceStatistics, as ioreg shows them, read in place: ioreg itself
    # costs some 25 ms of CPU a call.
    io = ctypes.CDLL("/System/Library/Frameworks/IOKit.framework/IOKit")
    cf = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
    V, U = ctypes.c_void_p, ctypes.c_uint
    io.IOServiceMatching.restype, io.IOServiceMatching.argtypes = V, [ctypes.c_char_p]
    io.IOServiceGetMatchingServices.argtypes = [U, V, ctypes.POINTER(U)]
    io.IOIteratorNext.restype, io.IOIteratorNext.argtypes = U, [U]
    io.IORegistryEntryCreateCFProperty.restype, io.IORegistryEntryCreateCFProperty.argtypes = V, [U, V, V, U]
    cf.CFStringCreateWithCString.restype, cf.CFStringCreateWithCString.argtypes = V, [V, ctypes.c_char_p, U]
    cf.CFDictionaryGetValue.restype, cf.CFDictionaryGetValue.argtypes = V, [V, V]
    cf.CFNumberGetValue.argtypes = [V, ctypes.c_int, V]
    cf.CFGetTypeID.restype, cf.CFGetTypeID.argtypes = ctypes.c_ulong, [V]
    cf.CFNumberGetTypeID.restype = cf.CFStringGetTypeID.restype = ctypes.c_ulong
    cf.CFStringGetCString.argtypes = [V, ctypes.c_char_p, ctypes.c_long, U]
    cf.CFRelease.argtypes = [V]
    UTF8 = 0x08000100
    STATS, DEVICE, RENDERER, TILER, MEMORY, MODEL, CORES = [cf.CFStringCreateWithCString(None, k.encode(), UTF8) for k in ("PerformanceStatistics", "Device Utilization %", "Renderer Utilization %", "Tiler Utilization %", "In use system memory", "model", "gpu-core-count")]

    def number(ref):
        out = ctypes.c_int64()
        ok = ref and cf.CFGetTypeID(ref) == cf.CFNumberGetTypeID() and cf.CFNumberGetValue(ref, 4, ctypes.byref(out))
        return out.value if ok else None

    def text(ref):
        out = ctypes.create_string_buffer(256)
        ok = ref and cf.CFGetTypeID(ref) == cf.CFStringGetTypeID() and cf.CFStringGetCString(ref, out, 256, UTF8)
        return out.value.decode() if ok else None

    def held(service, key, read):
        ref = io.IORegistryEntryCreateCFProperty(service, key, None, 0)
        try:
            return read(ref)
        finally:
            if ref:
                cf.CFRelease(ref)

    accelerators, found = [], U()
    if io.IOServiceGetMatchingServices(0, io.IOServiceMatching(b"IOAccelerator"), ctypes.byref(found)) == 0:
        while True:
            service = io.IOIteratorNext(found)
            if not service:
                break
            accelerators.append(service)

    def gpu():
        for service in accelerators:
            shares = held(service, STATS, lambda d: [number(cf.CFDictionaryGetValue(d, k)) for k in (DEVICE, RENDERER, TILER, MEMORY)] if d else None)
            if shares and shares[0] is not None:
                return shares + [held(service, CORES, number), held(service, MODEL, text) or "GPU"]
        return None

def pct(d):
    total = sum(d) or 1
    return [100 * v / total for v in d]

before = ticks()
gpu()
if linux:
    busiest()
time.sleep(min(interval, 0.5))
k = 0
while True:
    now = ticks()
    if len(now) == len(before) and now:
        deltas = [diff(a, b) for a, b in zip(before, now)]
        per = [pct(d) for d in deltas]
        whole = pct([sum(d[i] for d in deltas) for i in range(3)])
        lines = ["cores %d" % len(now), "model " + model]
        if clusters:
            lines.append("clusters %d %d" % clusters)
        lines.append("load %.2f %.2f %.2f" % os.getloadavg())
        lines.append("cpu %.1f %.1f %.1f" % tuple(whole))
        lines.append("core " + " ".join("%.1f" % (c[0] + c[1]) for c in per))
        g = gpu()
        if g:
            lines.append("gpu " + " ".join("-" if v is None else str(v) for v in g))
        if k % every == 0:
            lines += ["proc %d %.1f %s" % (pid, cpu, name) for cpu, pid, name in busiest()]
        emit(lines)
        k += 1
    before = now
    time.sleep(interval)
PY
`;

const isReading = (state: State<Detail>): state is Detail =>
  state !== "connecting" && state !== "unreachable";

function threeOf(text = ""): [number, number, number] | null {
  const [a, b, c, ...rest] = text.trim().split(/\s+/u).map(Number);
  if (a === undefined || b === undefined || c === undefined || rest.length > 0) return null;
  return Number.isFinite(a + b + c) ? [a, b, c] : null;
}

const knownOf = (text: string): number | null => (/^\d+(?:\.\d+)?$/u.test(text) ? Number(text) : null);

function gpuOf(text = ""): Detail["gpu"] {
  const [, device = "", renderer = "", tiler = "", memory = "", cores = "", model = ""] =
    /^(\S+) (\S+) (\S+) (\S+) (\S+) (.+)$/u.exec(text) ?? [];
  const busy = knownOf(device);
  if (busy === null) return null;
  return {
    model,
    cores: knownOf(cores),
    device: busy,
    renderer: knownOf(renderer),
    tiler: knownOf(tiler),
    memory: knownOf(memory),
  };
}

export function detailOf(block: string, before: State<Detail>, at = Date.now()): Detail | null {
  const fields = new Map<string, string>();
  const top: Detail["top"][number][] = [];
  for (const line of block.trim().split("\n")) {
    const proc = /^proc (\d+) (\S+) (.*)$/u.exec(line);
    if (proc === null) {
      const space = line.indexOf(" ");
      fields.set(space === -1 ? line : line.slice(0, space), space === -1 ? "" : line.slice(space + 1));
      continue;
    }
    const [, pid = "", cpu = "", name = ""] = proc;
    if (Number.isFinite(Number(cpu))) top.push({ pid: Number(pid), cpu: Number(cpu), name });
  }
  const cores = Number(fields.get("cores"));
  const loads = threeOf(fields.get("load"));
  const cpu = threeOf(fields.get("cpu"));
  if (!(cores > 0) || loads === null || cpu === null) return null;
  const [, efficiency, performance] = /^(\d+) (\d+)$/u.exec(fields.get("clusters") ?? "") ?? [];
  const coreText = (fields.get("core") ?? "").trim();
  return {
    cores,
    model: fields.get("model") ?? "",
    clusters:
      efficiency === undefined || performance === undefined
        ? null
        : { efficiency: Number(efficiency), performance: Number(performance) },
    loads,
    cpu: { user: cpu[0], system: cpu[1], idle: cpu[2] },
    perCore: coreText === "" ? [] : coreText.split(/\s+/u).map(Number).filter(Number.isFinite),
    top: top.length > 0 || !isReading(before) ? top : before.top,
    gpu: gpuOf(fields.get("gpu")),
    at,
  };
}

export function lineOf(watched: readonly Watched<Detail>[], at = Date.now()): string {
  return JSON.stringify({
    at,
    hosts: watched.map(({ label, host, state }) => ({
      label,
      local: host === undefined,
      ...(isReading(state) ? { state: "read", ...state } : { state }),
    })),
  });
}

export async function stream(args: readonly string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: { json: { type: "boolean", default: false }, once: { type: "boolean", default: false } },
  });
  const seconds = secondsOf(positionals, "1", "load");
  const watched = watchersOf(
    [undefined, ...hostsOf()],
    DETAIL.replaceAll("@I@", String(Math.max(seconds, 0.5))),
    detailOf,
  );
  const quit = (): never => {
    for (const { child } of watched) if (child !== null) killProcessGroup(child, "SIGKILL");
    return runtimeProcess.exit(0);
  };
  runtimeProcess.on("SIGINT", quit);
  runtimeProcess.on("SIGTERM", quit);
  if (values.once) {
    await firstReadings(watched, seconds * 1000, () => true);
    console.log(lineOf(watched));
    return;
  }
  runtimeProcess.stdout.on("error", quit);
  keepFollowing(watched, seconds * 1000);
  for (;;) {
    await Bun.sleep(seconds * 1000);
    runtimeProcess.stdout.write(`${lineOf(watched)}\n`);
  }
}
