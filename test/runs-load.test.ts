import { afterAll, expect, test } from "bun:test";
import { rmSync } from "#src/meta/filesystem.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { asRecord, isNumber } from "#src/meta/json-shape.ts";
import { availableParallelism, systemType } from "#src/meta/os.ts";
import { join } from "#src/meta/path.ts";
import { capturedExecPath } from "#src/meta/process.ts";
import { ownName } from "../tools/runs/host-config.ts";
import {
  averaged,
  frameOf,
  loadwatch,
  memoryOf,
  minuteLoads,
  movedBy,
  readingOf,
  windowOf,
} from "../tools/runs/load.ts";
import { fakeHosts } from "./helpers/fake-hosts.ts";

const fixtures: string[] = [];
afterAll(() => {
  for (const root of fixtures) rmSync(root, { recursive: true, force: true });
});

async function captureLogs(fn: () => Promise<void>): Promise<string> {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...parts: unknown[]) => {
    lines.push(parts.map(String).join(" "));
  };
  try {
    await fn();
  } finally {
    console.log = orig;
  }
  return lines.join("\n");
}

test("minuteLoads reads local load and classifies unreachable hosts as silent within deadline", async () => {
  const local = await minuteLoads([undefined], 1);
  expect(local.silent).toEqual([]);
  expect(local.order).toHaveLength(1);
  expect(local.order[0]?.label).toBe(ownName());
  expect(local.order[0]?.host).toBeUndefined();
  expect(local.order[0]?.share).toBeGreaterThanOrEqual(0);
  expect(local.order[0]?.system.length).toBeGreaterThan(0);

  const timedOut = await minuteLoads([undefined], 0);
  expect(timedOut).toEqual({ order: [], silent: [ownName()] });

  const dead = { name: "dead-host", ssh: "invalid.invalid", tree: "~/x", bun: "bun" };
  const mixed = await minuteLoads([undefined, dead], 300);
  expect(mixed.order.map((entry) => entry.label)).toEqual([ownName()]);
  expect(mixed.silent).toEqual(["dead-host"]);
});

test("readingOf parses the live block and frameOf draws every host state", () => {
  expect(readingOf("8\n2.00 1.00 0.50\n25\nDarwin\n")).toEqual({
    cores: 8,
    loads: [2, 1, 0.5],
    system: "Darwin",
    busy: 75,
    battery: null,
  });
  const lineOf = (powered: boolean) =>
    frameOf(
      [
        {
          label: "x",
          state: { cores: 8, loads: [1, 1, 1], system: "Linux", busy: 5, battery: { percent: 80, powered } },
          memory: null,
        },
      ],
      5,
    ).find((line) => line.includes("cores"));
  expect(lineOf(true)).toContain("\u001B[32m 80%");
  expect(lineOf(false)).toContain("\u001B[31m 80%");
  const batteryIn = (power: string) => readingOf(`8\n2 1 0.5\n25\nDarwin\n${power}\n`)?.battery;
  expect(
    batteryIn("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t35%; charging; 1:37 remaining"),
  ).toEqual({ percent: 35, powered: true });
  expect(
    batteryIn("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t80%; discharging;"),
  ).toEqual({ percent: 80, powered: false });
  expect(batteryIn("AC Power 92%")).toEqual({ percent: 92, powered: true });
  expect(batteryIn("AC Power %")).toBeNull();
  expect(readingOf("8\n2.00 1.00 0.50\n-5\nDarwin")?.busy).toBe(100);
  for (const bad of [
    "8\n2 1 0.5\n\nDarwin",
    "8\n2 1 0.5\nx\nLinux",
    "0\n2 1 0.5\n10\nLinux",
    "8\n2 1\n10\nLinux",
  ]) {
    expect(readingOf(bad)).toBeNull();
  }
  const plain = (lines: readonly string[]) => Bun.stripANSI(lines.join("\n"));
  const frame = plain(
    frameOf(
      [
        {
          label: "busy",
          state: { cores: 4, loads: [6, 2, 1], system: "Linux", busy: 95, battery: null },
          memory: null,
        },
        {
          label: "charged",
          state: {
            cores: 8,
            loads: [1, 1, 1],
            system: "Darwin",
            busy: 5,
            battery: { percent: 35, powered: true },
          },
          memory: memoryOf("mem 6442450944 8589934592 2147483648\n"),
        },
        { label: "waiting", state: "connecting", memory: null },
        { label: "gone", state: "unreachable", memory: null },
      ],
      5,
      new Date(2026, 0, 1, 12, 34, 56),
    ),
  );
  expect(frame).toContain("12:34:56  (refresh 5s, ctrl-c quits)");
  expect(frame).toContain("busy                 4 cores");
  expect(frame).toContain("charged 35%          8 cores");
  expect(frame).toMatch(/cpu now {2}█{38}·{2} {2}95%/u);
  expect(frame).toContain("100%  (6.00) +2 waiting");
  expect(frame).toContain(" 50%  (2.00)");
  expect(frame).toMatch(/memory {3}█{30}·{10} {2}75% {2}\(6\.0\/8 GB\) 2\.0 ø6\.0$/mu);
  expect(frame.match(/memory {3}·{40} {5}–/gu)).toHaveLength(3);
  const gib = 1024 ** 3;
  const memoryRow = (gpu: number | null) =>
    frameOf(
      [
        {
          label: "x",
          state: { cores: 8, loads: [1, 1, 1], system: "Darwin", busy: 5, battery: null },
          memory: {
            used: 20 * gib,
            total: 40 * gib,
            gpu: gpu === null ? null : gpu * gib,
            average: 20 * gib,
          },
        },
      ],
      5,
    ).find((line) => line.includes("memory  "));
  for (const [gpu, tail] of [
    [null, 0],
    [0, 0],
    [8, 8],
    [30, 20],
  ] as const) {
    expect(memoryRow(gpu)).toContain(
      `\u001B[32m${"█".repeat(20 - tail)}\u001B[35m${"█".repeat(tail)}\u001B[0m`,
    );
    expect(Bun.stripANSI(memoryRow(gpu) ?? "")).toEndWith(
      `(20.0/40 GB)${tail === 0 ? "" : ` ${String(gpu)}.0`} ø20.0`,
    );
  }
  expect(["mem  8589934592", "mem 1", "mem x 8"].map(memoryOf)).toEqual([null, null, null]);
  expect(memoryOf("mem 1 8 \n")).toEqual({ used: 1, total: 8, gpu: null, average: 1 });
  const minute = 60_000;
  let past: Parameters<typeof averaged>[0] = [];
  const averages = [
    [0, 10],
    [5, 20],
    [14, 30],
    [15, 40],
    [40, 7],
  ].map(([at = 0, used = 0]) => {
    const next = averaged(past, { used, total: 40, gpu: null, average: used }, at * minute);
    past = next.past;
    return next.memory.average;
  });
  expect(averages).toEqual([10, 15, 20, 30, 7]);
  expect(frame).toContain("waiting              connecting…");
  expect(frame).toContain("gone                 UNREACHABLE");
  expect(frame).not.toContain("★");
  const scene = (second: number) =>
    plain(frameOf([], 5, new Date(2026, 11, 24, 12, 0, second)))
      .split("\n")
      .slice(1, 5);
  const still = scene(0).join("\n").replaceAll("·", " ");
  expect(still).toMatch(/Merry Christmas.*\n.*🇳🇱 Vrolijk kerstfeest.*\n.*God jul.*\n.*Gleðileg jól/u);
  const flakes = Array.from({ length: 61 }, (_, second) => {
    const next = scene(second + 1);
    return scene(second)
      .slice(0, 3)
      .flatMap((row, y) => [...row.matchAll(/·/gu)].map(({ index }) => next[y + 1]?.[index]));
  }).flat();
  expect(flakes.length).toBeGreaterThan(300);
  expect(flakes).not.toContain(" ");
});

test("loadwatch prints one-shot placement, short window, JSON output, and rejects invalid arguments", async () => {
  const made = fakeHosts();
  fixtures.push(made.root);
  const env = { ANA_HOSTS: "[]" };

  const once = await made.runScriptAsync("tools/runs/cli.ts", ["loadwatch", "--once"], env);
  expect(once.code).toBe(0);
  expect(once.out).toContain("least loaded first, 1m load a core:");
  expect(once.out).toContain(ownName());

  const short = await made.runScriptAsync("tools/runs/cli.ts", ["loadwatch", "-s", "-w", "15m"], env);
  expect(short.code).toBe(0);
  expect(short.out).toMatch(/^last 15m: .+\d+\/100/u);

  const jsonRun = await made.runScriptAsync("tools/runs/cli.ts", ["loadwatch", "--json"], env);
  expect(jsonRun.code).toBe(0);
  const parsed = asRecord(capturedJsonParse(jsonRun.out.trim()));
  expect(isNumber(parsed?.at)).toBe(true);
  const hosts = Array.isArray(parsed?.hosts) ? parsed.hosts : [];
  expect(hosts).toHaveLength(1);
  const first = asRecord(hosts[0]);
  expect(first?.label).toBe(ownName());
  expect(first?.local).toBe(true);
  expect(first?.state).toBe("read");
  expect(first?.cores).toBe(availableParallelism());
  expect(Array.isArray(first?.loads) && first.loads.length === 3).toBe(true);
  expect(first?.system).toBe(systemType());

  const misuses = [["5"], ["--history"]].map(async (args) =>
    made.runScriptAsync("tools/runs/cli.ts", ["loadwatch", ...args], env),
  );
  for (const misuse of await Promise.all(misuses)) {
    expect(misuse.code).toBe(1);
    expect(misuse.err).toContain("usage: ");
    expect(misuse.err, "a refusal prints no stack").not.toContain("    at ");
  }
  await expect(loadwatch(["-w", "2h"])).rejects.toThrow("-w takes");
  await expect(loadwatch(["5"])).rejects.toThrow("no positional arguments");
  await expect(loadwatch(["--history"])).rejects.toThrow();
  await expect(loadwatch(["--live", "0"])).rejects.toThrow("positive number of seconds");
  await expect(loadwatch(["--live", "x"])).rejects.toThrow("positive number of seconds");
  await expect(loadwatch(["--live", "2", "3"])).rejects.toThrow("only a refresh interval");
  for (const extra of ["--json", "-s", "--once"]) {
    await expect(loadwatch(["--live", extra])).rejects.toThrow("only a refresh interval");
  }

  const orig = Bun.env.ANA_HOSTS;
  Bun.env.ANA_HOSTS = "[]";
  try {
    const inProc = await captureLogs(() => loadwatch(["-s"]));
    expect(inProc).toContain("last 5m:");
  } finally {
    if (orig === undefined) delete Bun.env.ANA_HOSTS;
    else Bun.env.ANA_HOSTS = orig;
  }
});

test("the live view scrolls only when it is taller than the terminal", () => {
  const lines = ["title", ...Array.from({ length: 20 }, (_, at) => `row ${String(at + 1)}`)];
  expect(windowOf(lines, 21, 5)).toEqual({ top: 0, shown: lines });
  for (let height = 1; height < 21; height += 1) {
    for (const wanted of [-5, 0, 3, 99]) {
      const { top, shown } = windowOf(lines, height, wanted);
      const room = Math.max(1, height - 2);
      expect(shown.length).toBe(room + 2);
      expect(shown.slice(0, -1)).toEqual(["title", ...lines.slice(1 + top, 1 + top + room)]);
      expect(top).toBe(Math.max(0, Math.min(wanted, 20 - room)));
    }
  }
  const keys = ["\u001B[A", "\u001BOB\u001BOB\u001BOB", " ", "\u001B[5~", "jjk", "x", "\u001B[C"];
  expect(keys.map((typed) => movedBy(typed, 13))).toEqual([-1, 3, 10, -10, 1, 0, 0]);
  expect(windowOf(lines, 12, Number(movedBy("\u001B[F", 12))).top).toBe(10);
  expect([movedBy("q", 13), movedBy("\u0003", 13)]).toEqual(["quit", "quit"]);
});

test("the live view shows a server outside, and the placement view does not", async () => {
  const entry = { name: "web", ssh: "web.invalid", tree: "~/x", bun: "bun" };
  const env = { ...Bun.env, ANA_HOSTS: "[]", ANA_REMOTE_HOSTS: JSON.stringify([entry]) };
  const script = (...args: readonly string[]) =>
    `import { loadwatch } from ${JSON.stringify(join(import.meta.dir, "../tools/runs/load.ts"))}; await loadwatch(${JSON.stringify(args)});`;
  const placing = Bun.spawnSync([capturedExecPath, "-e", script("--json")], { env, stderr: "pipe" });
  expect(placing.stdout.toString()).toContain(ownName());
  expect(placing.stdout.toString()).not.toContain("web");
  const live = Bun.spawn([capturedExecPath, "-e", script("--live", "1")], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  let shown = "";
  for await (const chunk of live.stdout) {
    shown += new TextDecoder().decode(chunk);
    if (shown.includes("ctrl-c quits") && shown.includes("load: the load average")) live.kill("SIGTERM");
  }
  expect(shown).toContain("web ");
  expect(await live.exited).toBe(0);
});
