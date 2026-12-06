/**
 * Live multi-host terminal monitors over `ANA_HOSTS` and this machine (`loadwatch`, `netwatch`).
 *
 *   bun run runs loadwatch [<seconds>] [--once | -s|--short [-w|--window 1m|5m|15m] | --json]
 *     (`--json` streams JSON lines from `loadstream.ts`)
 *   bun run runs netwatch [<seconds>] [--once | -s|--short]
 */
import { Type } from "typebox";
import { Value } from "typebox/value";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { killProcessGroup } from "#src/meta/subprocess.ts";
import { hostsOf } from "./host-config.ts";
import {
  byLoad,
  firstReadings,
  keepFollowing,
  sampleOf,
  type State,
  type Watched,
  watchedScript,
  watchersOf,
  WINDOWS,
} from "./load.ts";
import { Misused } from "./registry.ts";

interface Watch<S> {
  readonly name: string;
  readonly seconds: string;
  readonly script: (seconds: number) => string;
  readonly parse: (block: string, before: State<S>) => S | null;
  readonly ready: (reading: S) => boolean;
  readonly frame: (watched: readonly Watched<S>[]) => string[];
  readonly once: (watched: readonly Watched<S>[]) => string[];
  readonly short: (watched: readonly Watched<S>[], window: string | undefined) => string;
  readonly windows: readonly string[];
}

const TICK_MS = 200;
const BAR = 40;
const ESC = "\u001B";
const [RESET, DIM, BOLD] = [`${ESC}[0m`, `${ESC}[2m`, `${ESC}[1m`];
const [GREEN, YELLOW, RED] = [`${ESC}[32m`, `${ESC}[33m`, `${ESC}[31m`];

function bar(value: number, most: number): string {
  const share = most > 0 ? value / most : 0;
  const filled = Math.min(BAR, Math.floor(share * BAR));
  const percent = Math.min(100, Math.floor(share * 100));
  const colour = percent >= 90 ? RED : percent >= 60 ? YELLOW : GREEN;
  return `${colour}${"█".repeat(filled)}${DIM}${"·".repeat(BAR - filled)}${RESET} ${String(percent).padStart(3)}%`;
}

const headOf = (label: string): string => `${BOLD}${label.padEnd(20)}${RESET}`;
const waitingOf = (label: string, state: "connecting" | "unreachable"): string =>
  `${headOf(label)} ${state === "unreachable" ? `${RED}UNREACHABLE${RESET}` : `${DIM}connecting…${RESET}`}`;

function paint(lines: readonly string[], before: readonly string[]): void {
  const changed = lines.flatMap((line, row) =>
    before[row] === line ? [] : [`${ESC}[${String(row + 1)};1H${line}${ESC}[K`],
  );
  const cleared = before.length > lines.length ? [`${ESC}[${String(lines.length + 1)};1H${ESC}[J`] : [];
  const reset = before.length === 0 ? [`${ESC}[H${ESC}[2J`] : [];
  const out = [...reset, ...changed, ...cleared];
  if (out.length > 0) runtimeProcess.stdout.write(`${ESC}[?2026h${out.join("")}${ESC}[?2026l`);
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

async function liveScreen(
  watched: readonly { child: Bun.Subprocess | null }[],
  draw: () => string[],
): Promise<never> {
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
    const lines = draw();
    paint(lines, before);
    before = lines;
    await Bun.sleep(TICK_MS);
  }
}

async function watch<S>(args: readonly string[], spec: Watch<S>): Promise<void> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      once: { type: "boolean", default: false },
      short: { type: "boolean", short: "s", default: false },
      window: { type: "string", short: "w" },
    },
  });
  const seconds = secondsOf(positionals, spec.seconds, spec.name);
  const { window } = values;
  if (window !== undefined && !spec.windows.includes(window)) {
    throw new Misused(
      spec.windows.length === 0
        ? `${spec.name}watch takes no -w`
        : `-w takes ${spec.windows.join(", ")}, not \`${window}\``,
    );
  }
  const watched = watchersOf([undefined, ...hostsOf()], spec.script(seconds), spec.parse);
  const title = () =>
    `${BOLD}ana ${spec.name} watch${RESET}  ${DIM}${new Date().toTimeString().slice(0, 8)}  (refresh ${String(seconds)}s, ctrl-c quits)${RESET}`;
  if (values.once || values.short) {
    await firstReadings(watched, seconds * 1000, spec.ready);
    console.log(
      values.short
        ? spec.short(watched, window)
        : [title(), ...spec.frame(watched), ...spec.once(watched)].join("\n"),
    );
    return;
  }
  keepFollowing(watched, seconds * 1000);
  await liveScreen(watched, () => [title(), ...spec.frame(watched)]);
}

const LOAD_ROWS = ["cpu now ", "load 1m ", "load 5m ", "load 15m"] as const;
const queuedOf = (load: number, cores: number): string =>
  load - cores < 0.5 ? "" : ` +${(load - cores).toFixed(0)} waiting`;

function loadLinesOf({ label, state }: Watched): string[] {
  if (state === "connecting" || state === "unreachable") {
    return [
      waitingOf(label, state),
      ...LOAD_ROWS.map((row) => `  ${DIM}${row} ${"·".repeat(BAR)}     –${RESET}`),
    ];
  }
  const { cores, loads, busy } = state;
  return [
    `${headOf(label)} ${DIM}${String(cores)} cores${RESET}`,
    `  ${DIM}${LOAD_ROWS[0]}${RESET} ${bar(busy, 100)}`,
    ...loads.map(
      (load, at) =>
        `  ${DIM}${LOAD_ROWS[at + 1] ?? ""}${RESET} ${bar(load, cores)}  ${DIM}(${load.toFixed(2)})${RESET}${RED}${queuedOf(load, cores)}${RESET}`,
    ),
  ];
}

export const loadwatch = (args: readonly string[]): Promise<void> =>
  watch(args, {
    name: "load",
    seconds: "5",
    script: watchedScript,
    parse: sampleOf,
    ready: () => true,
    frame: (watched) => [
      ...watched.flatMap((each) => ["", ...loadLinesOf(each)]),
      "",
      `${DIM}cpu: % busy now; load: the load average against the cores, capped at 100%; +N waiting: the queue beyond them${RESET}`,
    ],
    once: (watched) => [
      `least loaded first, 1m load a core: ${byLoad(watched, WINDOWS["1m"])
        .map(({ label, load, cores }) => `${label} ${(load / cores).toFixed(2)}`)
        .join(", ")}`,
    ],
    short: (watched, window = "5m") => {
      const read = byLoad(
        watched,
        Object.entries(WINDOWS).find(([name]) => name === window)?.[1] ?? WINDOWS["5m"],
      ).map(
        ({ label, load, cores }) =>
          `${label} ${String(Math.min(100, Math.round((100 * load) / cores)))}/100${queuedOf(load, cores)}`,
      );
      const lost = watched.flatMap(({ label, state }) =>
        state === "unreachable" ? [`${label} unreachable`] : [],
      );
      return [`last ${window}:`, ...read, ...lost].join("  ");
    },
    windows: Object.keys(WINDOWS),
  });

interface Nic {
  readonly name: string;
  readonly rx: number;
  readonly tx: number;
}
interface Peer {
  readonly name: string;
  readonly rx: number;
  readonly tx: number;
  readonly path: string;
}
interface Report {
  readonly at: number;
  readonly nics: readonly Nic[];
  readonly peers: readonly Peer[];
}
interface NicRate {
  readonly name: string;
  readonly down: number;
  readonly up: number;
  readonly movedDown: number;
  readonly movedUp: number;
}
interface Link {
  readonly name: string;
  readonly path: string;
  readonly down: number;
  readonly up: number;
  readonly moved: number;
}
interface Reading {
  readonly report: Report;
  readonly first: Report;
  readonly nics: readonly NicRate[] | null;
  readonly links: readonly Link[] | null;
}
interface Pair {
  readonly ends: string;
  readonly now: number;
  readonly moved: number;
}

const NET_LOOP = String.raw`
sock=$(ps axww -o args= | awk '$1 ~ /tailscaled$/' | sed -n 's/.*--socket=\(.*\.sock\).*/\1/p' | head -n 1)
cli=""
for c in tailscale /opt/zerobrew/bin/tailscale /opt/homebrew/bin/tailscale /usr/bin/tailscale /Applications/Tailscale.app/Contents/MacOS/Tailscale; do
  command -v "$c" >/dev/null 2>&1 || continue
  if [ -n "$sock" ] && "$c" --socket="$sock" status --json >/dev/null 2>&1; then cli=$c; break; fi
  if "$c" status --json >/dev/null 2>&1; then cli=$c; sock=""; break; fi
done
while :; do
  if [ -r /proc/net/dev ]; then
    awk 'NR>2 {sub(/:/, " "); if ($2+0+$10+0>0) print "nic", $1, $2, $10}' /proc/net/dev
  elif command -v netstat >/dev/null 2>&1; then
    netstat -ibn | awk '$3 ~ /^<Link#/ && ($(NF-4)+0+$(NF-1)+0)>0 {sub(/\*$/,"",$1); print "nic", $1, $(NF-4), $(NF-1)}'
  fi
  if [ -n "$cli" ]; then
    printf 'ts '
    if [ -n "$sock" ]; then "$cli" --socket="$sock" status --json; else "$cli" status --json; fi | tr -d '\n'
    printf '\n'
  fi
  printf -- '---\n'
  sleep @I@
done
`;

const PEER = Type.Object({
  HostName: Type.String(),
  RxBytes: Type.Number(),
  TxBytes: Type.Number(),
  CurAddr: Type.Optional(Type.String()),
  Relay: Type.Optional(Type.String()),
});
const STATUS = Type.Object({ Peer: Type.Optional(Type.Record(Type.String(), Type.Unknown())) });
const UNITS = ["B/s", "kB/s", "MB/s", "GB/s"] as const;
const PHYSICAL_NIC = /^(en|eth|wl|ww|bond|usb|ib)/;

function parsePeers(raw: string): Peer[] | null {
  let status: unknown;
  try {
    status = capturedJsonParse(raw);
  } catch {
    return null;
  }
  if (!Value.Check(STATUS, status)) return null;
  return Object.values(status.Peer ?? {}).flatMap((peer) =>
    Value.Check(PEER, peer)
      ? [
          {
            name: peer.HostName,
            rx: peer.RxBytes,
            tx: peer.TxBytes,
            path: (peer.CurAddr ?? "") === "" ? `relay ${peer.Relay ?? "?"}` : `direct ${peer.CurAddr ?? ""}`,
          },
        ]
      : [],
  );
}

export function reportOf(block: string): Report | null {
  const trimmed = block.trim();
  if (trimmed === "") return null;
  if (trimmed.startsWith("{")) {
    const peers = parsePeers(trimmed);
    return peers === null ? null : { at: Date.now(), nics: [], peers };
  }
  const nics: Nic[] = [];
  let peers: Peer[] = [];
  let sawValid = false;
  for (const line of trimmed.split("\n")) {
    if (line.startsWith("nic ")) {
      const [, name = "", rxRaw = "", txRaw = ""] = line.split(" ");
      const rx = Number(rxRaw);
      const tx = Number(txRaw);
      if (PHYSICAL_NIC.test(name) && Number.isFinite(rx) && Number.isFinite(tx)) {
        nics.push({ name, rx, tx });
      }
      sawValid = true;
    } else if (line.startsWith("ts ")) {
      const parsed = parsePeers(line.slice(3).trim());
      if (parsed !== null) {
        peers = parsed;
        sawValid = true;
      }
    }
  }
  return sawValid ? { at: Date.now(), nics, peers } : null;
}

const gain = (a: number, b: number | undefined): number => Math.max(0, a - (b ?? a));

export function nicsBetween(before: Report, now: Report, first: Report | undefined): NicRate[] {
  const seconds = Math.max(0.001, (now.at - before.at) / 1000);
  return now.nics
    .flatMap((nic) => {
      const prior = before.nics.find((each) => each.name === nic.name);
      const start = first?.nics.find((each) => each.name === nic.name);
      if (nic.rx + nic.tx === 0) return [];
      return [
        {
          name: nic.name,
          down: gain(nic.rx, prior?.rx) / seconds,
          up: gain(nic.tx, prior?.tx) / seconds,
          movedDown: gain(nic.rx, start?.rx),
          movedUp: gain(nic.tx, start?.tx),
        },
      ];
    })
    .toSorted((a, b) => b.down + b.up - (a.down + a.up));
}

export function linksBetween(before: Report, now: Report, first: Report | undefined): Link[] {
  const seconds = Math.max(0.001, (now.at - before.at) / 1000);
  return now.peers.flatMap((peer) => {
    const prior = before.peers.find((each) => each.name === peer.name);
    const start = first?.peers.find((each) => each.name === peer.name);
    if (peer.rx + peer.tx === 0) return [];
    return [
      {
        name: peer.name,
        path: peer.path,
        down: gain(peer.rx, prior?.rx) / seconds,
        up: gain(peer.tx, prior?.tx) / seconds,
        moved: gain(peer.rx, start?.rx) + gain(peer.tx, start?.tx),
      },
    ];
  });
}

function rate(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < UNITS.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${value.toFixed(value < 10 && unit > 0 ? 1 : 0)} ${UNITS[unit] ?? ""}`;
}
const size = (bytes: number): string => rate(bytes).replace("/s", "");

const linksOf = (watched: readonly Watched<Reading>[]): (readonly [string, readonly Link[]])[] =>
  watched.flatMap(({ label, state }) =>
    state === "connecting" || state === "unreachable" || state.links === null
      ? []
      : [[label, state.links] as const],
  );

const nicsOf = (watched: readonly Watched<Reading>[]): (readonly [string, readonly NicRate[]])[] =>
  watched.flatMap(({ label, state }) =>
    state === "connecting" || state === "unreachable" || state.nics === null
      ? []
      : [[label, state.nics] as const],
  );

export function pairsOf(read: readonly (readonly [string, readonly Link[]])[]): Pair[] {
  const pairs = new Map<string, Pair>();
  for (const [self, own] of read) {
    for (const link of own) {
      const ends = [self, link.name].toSorted().join("↔");
      const seen = pairs.get(ends);
      pairs.set(ends, {
        ends,
        now: Math.max(seen?.now ?? 0, link.down + link.up),
        moved: Math.max(seen?.moved ?? 0, link.moved),
      });
    }
  }
  return [...pairs.values()].toSorted((a, b) => b.now - a.now);
}

const sumPairs = (pairs: readonly Pair[], key: "now" | "moved"): number =>
  pairs.reduce((total, pair) => total + pair[key], 0);

const MOST = new Map(
  (runtimeProcess.env.ANA_NET_MAX ?? "").split(",").flatMap((entry) => {
    const [name = "", most = ""] = entry.trim().split(":");
    return Number(most) > 0 ? [[name, Number(most) * 1e6] as const] : [];
  }),
);

function netFramer(): (watched: readonly Watched<Reading>[]) => string[] {
  let peak = 0;
  const since = new Date().toTimeString().slice(0, 8);
  return (watched) => {
    const read = linksOf(watched);
    const readNics = nicsOf(watched);
    const busiest = Math.max(
      1e6,
      ...readNics.flatMap(([, nics]) => nics.map((nic) => nic.down + nic.up)),
      ...read.flatMap(([, links]) => links.map((link) => link.down + link.up)),
    );
    const mostOf = (a: string, b?: string) =>
      b === undefined ? (MOST.get(a) ?? busiest) : Math.min(MOST.get(a) ?? busiest, MOST.get(b) ?? busiest);
    const blocks = watched.flatMap(({ label, state }) => {
      if (state === "connecting" || state === "unreachable" || state.links === null || state.nics === null) {
        return ["", waitingOf(label, state === "unreachable" ? state : "connecting")];
      }
      const { nics, links } = state;
      const source = nics.length > 0 ? nics : links;
      const down = source.reduce((total, item) => total + item.down, 0);
      const up = source.reduce((total, item) => total + item.up, 0);
      return [
        "",
        `${headOf(label)} ↓ ${rate(down).padStart(9)}  ↑ ${rate(up).padStart(9)}`,
        ...nics.map(
          (nic) =>
            `  ${nic.name.padEnd(14)} ${bar(nic.down + nic.up, mostOf(label))}  ↓ ${rate(nic.down).padStart(9)}  ↑ ${rate(nic.up).padStart(9)}  ${DIM}${size(nic.movedDown + nic.movedUp).padStart(7)} moved; interface${RESET}`,
        ),
        ...links.map(
          (link) =>
            `  ${link.name.padEnd(14)} ${bar(link.down + link.up, mostOf(label, link.name))}  ↓ ${rate(link.down).padStart(9)}  ↑ ${rate(link.up).padStart(9)}  ${DIM}${size(link.moved).padStart(7)} moved; ${link.path}${RESET}`,
        ),
        ...(nics.length === 0 && links.length === 0 ? [`  ${DIM}no traffic${RESET}`] : []),
      ];
    });
    const allNics = readNics.flatMap(([, nics]) => nics);
    const hasNics = allNics.length > 0;
    const pairs = pairsOf(read);
    const nicDown = allNics.reduce((total, nic) => total + nic.down, 0);
    const nicUp = allNics.reduce((total, nic) => total + nic.up, 0);
    const nicMoved = Math.max(
      allNics.reduce((total, nic) => total + nic.movedDown, 0),
      allNics.reduce((total, nic) => total + nic.movedUp, 0),
    );
    const now = hasNics ? Math.max(nicDown, nicUp) : sumPairs(pairs, "now");
    const moved = hasNics ? nicMoved : sumPairs(pairs, "moved");
    peak = Math.max(peak, now);
    const most = Math.max(0, ...MOST.values());
    const detail = hasNics
      ? `${rate(now)} now (↓ ${rate(nicDown)} ↑ ${rate(nicUp)}), peak ${rate(peak)}${most > 0 ? ` of ${rate(most)}` : ""}; ${size(moved)} moved since ${since}`
      : `${rate(now)} now, peak ${rate(peak)}${most > 0 ? ` of ${rate(most)}` : ""}; ${size(moved)} moved since ${since}`;
    return [
      ...blocks,
      "",
      `${headOf(hasNics ? "fleet" : "intranet")} ${bar(now, most || Math.max(peak, 1e6))}  ${detail}`,
      "",
      `${DIM}↓ received, ↑ sent by each machine (physical interfaces + Tailscale peers); bars against ANA_NET_MAX, else the busiest link now (at least 1 MB/s) and fleet peak; fleet total takes max(Σ↓, Σ↑) so intra-LAN traffic is not double-counted${RESET}`,
    ];
  };
}

export const netwatch = (args: readonly string[]): Promise<void> =>
  watch(args, {
    name: "net",
    seconds: "2",
    script: (seconds) => NET_LOOP.replaceAll("@I@", String(Math.max(seconds, 0.5))),
    parse: (block, before) => {
      const report = reportOf(block);
      if (report === null) return null;
      return before === "connecting" || before === "unreachable"
        ? { report, first: report, nics: null, links: null }
        : {
            report,
            first: before.first,
            nics: nicsBetween(before.report, report, before.first),
            links: linksBetween(before.report, report, before.first),
          };
    },
    ready: (reading) => reading.nics !== null && reading.links !== null,
    frame: netFramer(),
    once: () => [],
    short: (watched) => {
      const readNics = nicsOf(watched);
      const lost = watched.flatMap(({ label, state }) =>
        state === "unreachable" ? [`${label} unreachable`] : [],
      );
      if (readNics.some(([, nics]) => nics.length > 0)) {
        const rows = readNics
          .map(([label, nics]) => ({
            label,
            down: nics.reduce((t, n) => t + n.down, 0),
            up: nics.reduce((t, n) => t + n.up, 0),
          }))
          .toSorted((a, b) => b.down + b.up - (a.down + a.up));
        const totalDown = rows.reduce((t, r) => t + r.down, 0);
        const totalUp = rows.reduce((t, r) => t + r.up, 0);
        return [
          `fleet ${rate(Math.max(totalDown, totalUp))} (↓ ${rate(totalDown)} ↑ ${rate(totalUp)}):`,
          ...rows.map((r) => `${r.label} ↓${rate(r.down)} ↑${rate(r.up)}`),
          ...lost,
        ].join("  ");
      }
      const pairs = pairsOf(linksOf(watched));
      return [
        `intranet ${rate(sumPairs(pairs, "now"))}:`,
        ...pairs.map((pair) => `${pair.ends} ${rate(pair.now)}`),
        ...lost,
      ].join("  ");
    },
    windows: [],
  });
