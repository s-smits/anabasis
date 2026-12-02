/**
 * Live multi-host terminal monitors over `ANA_HOSTS` and this machine (`loadwatch`, `netwatch`).
 *
 *   bun run runs loadwatch [<seconds>] [--once | -s|--short [-w|--window 1m|5m|15m]]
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

function secondsOf(positionals: readonly string[], fallback: string, name: string): number {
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

interface Peer {
  readonly name: string;
  readonly rx: number;
  readonly tx: number;
  readonly path: string;
}
interface Report {
  readonly at: number;
  readonly peers: readonly Peer[];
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
for c in tailscale /opt/homebrew/bin/tailscale /usr/bin/tailscale /Applications/Tailscale.app/Contents/MacOS/Tailscale; do
  command -v "$c" >/dev/null 2>&1 || continue
  if [ -n "$sock" ] && "$c" --socket="$sock" status --json >/dev/null 2>&1; then cli=$c; break; fi
  if "$c" status --json >/dev/null 2>&1; then cli=$c; sock=""; break; fi
done
[ -n "$cli" ] || exit 1
while :; do
  if [ -n "$sock" ]; then "$cli" --socket="$sock" status --json; else "$cli" status --json; fi | tr -d '\n'
  printf '\n---\n'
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

export function reportOf(block: string): Report | null {
  let status: unknown;
  try {
    status = capturedJsonParse(block.trim());
  } catch {
    return null;
  }
  if (!Value.Check(STATUS, status)) return null;
  const peers = Object.values(status.Peer ?? {}).flatMap((peer) =>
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
  return { at: Date.now(), peers };
}

export function linksBetween(before: Report, now: Report, first: Report | undefined): Link[] {
  const seconds = Math.max(0.001, (now.at - before.at) / 1000);
  const gain = (a: number, b: number | undefined) => Math.max(0, a - (b ?? a));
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
    const busiest = Math.max(1e6, ...read.flatMap(([, links]) => links.map((link) => link.down + link.up)));
    const mostOf = (a: string, b: string) => Math.min(MOST.get(a) ?? busiest, MOST.get(b) ?? busiest);
    const blocks = watched.flatMap(({ label, state }) => {
      if (state === "connecting" || state === "unreachable" || state.links === null) {
        return ["", waitingOf(label, state === "unreachable" ? state : "connecting")];
      }
      const { links } = state;
      const down = links.reduce((total, link) => total + link.down, 0);
      const up = links.reduce((total, link) => total + link.up, 0);
      return [
        "",
        `${headOf(label)} ↓ ${rate(down).padStart(9)}  ↑ ${rate(up).padStart(9)}`,
        ...links.map(
          (link) =>
            `  ${link.name.padEnd(14)} ${bar(link.down + link.up, mostOf(label, link.name))}  ↓ ${rate(link.down).padStart(9)}  ↑ ${rate(link.up).padStart(9)}  ${DIM}${size(link.moved).padStart(7)} moved; ${link.path}${RESET}`,
        ),
        ...(links.length === 0 ? [`  ${DIM}no traffic with any peer${RESET}`] : []),
      ];
    });
    const pairs = pairsOf(read);
    const now = sumPairs(pairs, "now");
    peak = Math.max(peak, now);
    const most = Math.max(0, ...MOST.values());
    return [
      ...blocks,
      "",
      `${headOf("intranet")} ${bar(now, most || Math.max(peak, 1e6))}  ${rate(now)} now, peak ${rate(peak)}${most > 0 ? ` of ${rate(most)}` : ""}; ${size(sumPairs(pairs, "moved"))} moved since ${since}`,
      "",
      `${DIM}↓ received, ↑ sent by the machine named above, over Tailscale; bars against each link's most in ANA_NET_MAX, else the busiest link now (at least 1 MB/s) and the intranet's peak; the intranet counts each link once, at the larger of its two ends${RESET}`,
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
        ? { report, first: report, links: null }
        : { report, first: before.first, links: linksBetween(before.report, report, before.first) };
    },
    ready: (reading) => reading.links !== null,
    frame: netFramer(),
    once: () => [],
    short: (watched) => {
      const pairs = pairsOf(linksOf(watched));
      const lost = watched.flatMap(({ label, state }) =>
        state === "unreachable" ? [`${label} unreachable`] : [],
      );
      return [
        `intranet ${rate(sumPairs(pairs, "now"))}:`,
        ...pairs.map((pair) => `${pair.ends} ${rate(pair.now)}`),
        ...lost,
      ].join("  ");
    },
    windows: [],
  });
