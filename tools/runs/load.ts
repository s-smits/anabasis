import { capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { availableParallelism, loadavg, systemType } from "#src/meta/os.ts";
import { capturedSpawn, parseArgs } from "#src/meta/process.ts";
import { killProcessGroup } from "#src/meta/subprocess.ts";
import { type Host, hostsOf, ownName, shellOn } from "./host-config.ts";
import { Misused } from "./registry.ts";

interface Sample {
  readonly cores: number;
  readonly loads: readonly [number, number, number];
  readonly system: string;
}

const WINDOWS = { "1m": 0, "5m": 1, "15m": 2 } as const;
const SILENT_MS = 20_000;
const ONCE = String.raw`
if [ -r /proc/loadavg ]; then
  read -r a b c _ < /proc/loadavg
  printf '%s\n%s %s %s\n0\n%s\n---\n' "$(nproc)" "$a" "$b" "$c" "$(uname -s)"
else
  sc=$(command -v sysctl || echo /usr/sbin/sysctl)
  printf '%s\n%s\n0\n%s\n---\n' "$("$sc" -n hw.ncpu 2>/dev/null || true)" "$("$sc" -n vm.loadavg 2>/dev/null | tr -d '{}' || true)" "$(uname -s)"
fi
`;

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

async function sampleOne(host: Host | undefined, waitMs: number): Promise<Sample | null> {
  if (waitMs <= 0) return null;
  if (host === undefined) return sampleOf(availableParallelism(), loadavg(), systemType());
  const child = capturedSpawn(shellOn(host, ONCE), {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    detached: true,
  });
  const [reader, decoder] = [child.stdout.getReader(), new TextDecoder()];
  const deadline = Date.now() + waitMs;
  let buffer = "";
  try {
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) return null;
      const read = await Promise.race([reader.read(), lapse(left)]);
      if (read === null || read.done) return null;
      buffer += decoder.decode(read.value, { stream: true });
      const blocks = buffer.split("---\n");
      buffer = blocks.pop() ?? "";
      for (const block of blocks) {
        const [cores, loads = "", , system = ""] = block.trim().split("\n");
        const reading = sampleOf(Number(cores), loads.trim().split(/\s+/u).map(Number), system);
        if (reading !== null) return reading;
      }
    }
  } finally {
    killProcessGroup(child, "SIGKILL");
  }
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
      sample === null ? [] : [{ label, host, share: sample.loads[0] / sample.cores, system: sample.system }],
    )
    .toSorted((a, b) => a.share - b.share);
  return {
    order,
    silent: rows.flatMap(({ label, sample }) => (sample === null ? [label] : [])),
  };
}

export async function loadwatch(args: readonly string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      once: { type: "boolean", default: false },
      short: { type: "boolean", short: "s", default: false },
      window: { type: "string", short: "w" },
      json: { type: "boolean", default: false },
    },
  });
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
