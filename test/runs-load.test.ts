import { afterAll, expect, test } from "bun:test";
import { DAY_MS, HOUR_MS, MINUTE_MS } from "#src/meta/clock.ts";
import { mkdtempSync, rmSync, writeFileSync } from "#src/meta/filesystem.ts";
import { tmpdir } from "#src/meta/os.ts";
import { join } from "#src/meta/path.ts";
import type { Host } from "../tools/runs/host-config.ts";
import {
  appendLoad,
  createSlotRecorder,
  detailOf,
  lineOf,
  liveLoads,
  loadHistory,
  type LoadRow,
  loadwatch,
  readLoad,
} from "../tools/runs/load.ts";

const SLOT_MS = 15 * MINUTE_MS;
const slotOf = (ms: number) => Math.floor(ms / SLOT_MS);
const dir = mkdtempSync(join(tmpdir(), "ana-load-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const lcg = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
};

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

const block = [
  "cores 4",
  "model Apple M1",
  "clusters 2 2",
  "load 1.50 2.25 3.00",
  "cpu 30.0 10.0 60.0",
  "core 80.0 40.0 0.0 40.0",
  "gpu 85 12 11 4852662272 7 Apple M1",
  "proc 42 99.5 Brave Browser Helper",
  "proc 7 3.0 bun",
].join("\n");

test("detailOf parses cores, load, split, GPU, and processes while preserving prior top processes", () => {
  const first = detailOf(block, "connecting", 1000);
  expect(first).toEqual({
    cores: 4,
    model: "Apple M1",
    clusters: { efficiency: 2, performance: 2 },
    loads: [1.5, 2.25, 3],
    cpu: { user: 30, system: 10, idle: 60 },
    perCore: [80, 40, 0, 40],
    top: [
      { pid: 42, cpu: 99.5, name: "Brave Browser Helper" },
      { pid: 7, cpu: 3, name: "bun" },
    ],
    gpu: { model: "Apple M1", cores: 7, device: 85, renderer: 12, tiler: 11, memory: 4_852_662_272 },
    at: 1000,
  });
  if (first === null) throw new Error("no reading");
  expect(
    detailOf(
      block.replace("gpu 85 12 11 4852662272 7 Apple M1", "gpu 3 - - - - Intel Corporation HD Graphics 630"),
      "connecting",
    )?.gpu,
  ).toEqual({
    model: "Intel Corporation HD Graphics 630",
    cores: null,
    device: 3,
    renderer: null,
    tiler: null,
    memory: null,
  });
  expect(
    detailOf(block.replace("gpu 85 12 11 4852662272 7 Apple M1", "gpu - - - - - GPU"), "connecting")?.gpu,
  ).toBeNull();
  const plain = block.split("\n").filter((line) => !line.startsWith("proc") && !line.startsWith("clusters"));
  expect(detailOf(plain.join("\n"), first, 2000)?.top).toEqual(first.top);
  expect(detailOf(plain.join("\n"), first, 2000)?.clusters).toBeNull();
  expect(detailOf(plain.join("\n"), "unreachable", 2000)?.top).toEqual([]);
  expect(detailOf(plain.filter((line) => !line.startsWith("cpu")).join("\n"), first)).toBeNull();
  expect(detailOf("cores 0\nload 1 1 1\ncpu 0 0 100", first)).toBeNull();

  const far: Host = { name: "far", ssh: "far", tree: "~/anabasis", bun: "bun" };
  const parsedLine: unknown = JSON.parse(
    lineOf(
      [
        { label: "here", host: undefined, state: first },
        { label: "far", host: far, state: "unreachable" },
      ],
      5000,
    ),
  );
  expect(parsedLine).toEqual({
    at: 5000,
    hosts: [
      { label: "here", local: true, state: "read", ...first },
      { label: "far", local: false, state: "unreachable" },
    ],
  });
});

test("appendLoad and readLoad deduplicate by 15m slot and host, ignore corrupt rows, and skip duplicate slots when requested", () => {
  const file = join(dir, "slots.tsv");
  const s0 = slotOf(new Date(2026, 11, 11, 10, 0).getTime());
  expect(
    appendLoad(
      [
        { slot: s0 + 1, host: "beta", cores: 8, load15: 2.4, busy: 20 },
        { slot: s0, host: "alpha", cores: 12, load15: 6, busy: 33.4 },
        { slot: s0, host: "alpha", cores: 12, load15: 6.5, busy: 40 },
      ],
      file,
    ),
  ).toBe(true);
  expect(appendLoad([{ slot: s0, host: "alpha", cores: 12, load15: 9, busy: 99 }], file, true)).toBe(false);
  expect(appendLoad([{ slot: s0 + 2, host: "beta", cores: 8, load15: 3, busy: 30 }], file, true)).toBe(true);
  writeFileSync(file, "\nnot-a-row\nbad\talpha\t8\t1\t50\n2026-12-11T10:00Z\tzero\t0\t1\t50\n", {
    flag: "a",
  });
  expect(readLoad(file)).toEqual([
    { slot: s0, host: "alpha", cores: 12, load15: 6.5, busy: 40 },
    { slot: s0 + 1, host: "beta", cores: 8, load15: 2.4, busy: 20 },
    { slot: s0 + 2, host: "beta", cores: 8, load15: 3, busy: 30 },
  ]);
});

test("createSlotRecorder writes cold-start provisional row, flushes exact slot means on slot turn, and does not skip next slot", () => {
  const file = join(dir, "recorder.tsv");
  const base = Math.floor(Date.now() / SLOT_MS) * SLOT_MS;
  const s0 = slotOf(base);
  const record = createSlotRecorder(file);
  expect(record([{ host: "alpha", cores: 8, load15: 2, busy: 10 }], base + 1000)).toBeNull();
  const cold = record([{ host: "alpha", cores: 8, load15: 2.5, busy: 30 }], base + 16_000);
  expect(cold).toEqual([{ slot: s0, host: "alpha", cores: 8, load15: 2.5, busy: 20 }]);
  expect(record([{ host: "alpha", cores: 8, load15: 3, busy: 80 }], base + 5 * MINUTE_MS)).toBeNull();
  const final = record([{ host: "alpha", cores: 8, load15: 1, busy: 50 }], base + SLOT_MS + 1000);
  expect(final).toEqual([{ slot: s0, host: "alpha", cores: 8, load15: 3, busy: 40 }]);
  expect(readLoad(file)).toEqual([{ slot: s0, host: "alpha", cores: 8, load15: 3, busy: 40 }]);

  const second = createSlotRecorder(file);
  expect(second([{ host: "alpha", cores: 8, load15: 1, busy: 5 }], base + SLOT_MS + 2000)).toBeNull();
  expect(second([{ host: "alpha", cores: 8, load15: 1, busy: 15 }], base + SLOT_MS + 18_000)).toEqual([
    { slot: s0 + 1, host: "alpha", cores: 8, load15: 1, busy: 10 },
  ]);
  const third = createSlotRecorder(file);
  expect(third([{ host: "alpha", cores: 8, load15: 9, busy: 90 }], base + SLOT_MS + 20_000)).toBeNull();
  expect(third([{ host: "alpha", cores: 8, load15: 9, busy: 90 }], base + SLOT_MS + 40_000)).toBeNull();
});

test("seeded LCG: 15m slot deduplication is invariant to duplicate slot writes and bounds observed <= total", () => {
  const rand = lcg(20261211);
  const now = new Date(2026, 11, 11, 14, 22).getTime();
  const nowSlot = slotOf(now);
  for (let trial = 0; trial < 25; trial += 1) {
    const base: LoadRow[] = [];
    const duped: LoadRow[] = [];
    for (let offset = 0; offset < 8; offset += 1) {
      if (rand() < 0.25) continue;
      const row: LoadRow = {
        slot: nowSlot - offset,
        host: "box",
        cores: 8,
        load15: Math.round(rand() * 1200) / 100,
        busy: Math.round(rand() * 1000) / 10,
      };
      base.push(row);
      const reps = 1 + Math.floor(rand() * 10);
      for (let k = 0; k < reps; k += 1) duped.push(row);
    }
    const [a, b] = [loadHistory(base, now), loadHistory(duped, now)];
    expect(b).toEqual(a);
    for (const h of a.hosts) {
      expect(h.h1.observed).toBeLessThanOrEqual(h.h1.total);
      expect(h.h24.observed).toBeLessThanOrEqual(h.h24.total);
      expect(h.d7.observed).toBeLessThanOrEqual(h.d7.total);
    }
    for (const row of a.hourly) {
      const avg = row.hosts.box;
      if (avg !== undefined) expect(avg.observed).toBeLessThanOrEqual(avg.total);
    }
  }
  const steady = loadHistory(
    [1, 2, 3, 4].map((back) => ({ slot: nowSlot - back, host: "box", cores: 8, load15: 2, busy: 25 })),
    now,
  );
  expect(steady.hosts[0]?.h1).toEqual({ cpu: 25, loadPerCore: 0.25, observed: 4, total: 4 });
  const shifted = loadHistory(
    [
      ...[1, 2, 3, 4].map((back) => ({ slot: nowSlot - back, host: "quiet", cores: 8, load15: 2, busy: 25 })),
      { slot: nowSlot, host: "busy", cores: 8, load15: 4, busy: 50 },
    ],
    now,
    ["busy", "quiet"],
  );
  expect(shifted.hosts[0]?.h1.observed).toBe(1);
  expect(shifted.hosts[1]?.h1.observed).toBe(3);
});

test("CLI --history, --history --json, and -w 1h/24h render rolling, hourly, and daily averages", async () => {
  const file = join(dir, "cli.tsv");
  const now = Date.now();
  appendLoad(
    [
      { slot: slotOf(now - DAY_MS), host: "air", cores: 8, load15: 4, busy: 40 },
      { slot: slotOf(now - 2 * HOUR_MS), host: "air", cores: 8, load15: 2, busy: 20 },
      { slot: slotOf(now), host: "air", cores: 8, load15: 1, busy: 10 },
      { slot: slotOf(now), host: "linux", cores: 8, load15: 1.6, busy: 25 },
    ],
    file,
  );
  const text = await captureLogs(() => loadwatch(["--history"], file));
  expect(text).toContain("load history (3 slots");
  expect(text).toContain("hourly (last 24h):");
  expect(text).toContain("daily (last 14d):");
  expect(text).toContain("10% (0.13/c 1/4)");

  const parsed: unknown = JSON.parse(await captureLogs(() => loadwatch(["--history", "--json"], file)));
  expect(parsed).toMatchObject({ samples: 4 });

  const short1h = await captureLogs(() => loadwatch(["-s", "-w", "1h"], file));
  expect(short1h).toContain("last 1h:");
  expect(short1h).toContain("air 10%");
  expect(short1h).toContain("linux 25%");

  const bare24h = await captureLogs(() => loadwatch(["-w", "24h"], file));
  expect(bare24h).toContain("last 24h:");
  expect(bare24h).toContain("air 15%");

  expect(await captureLogs(() => loadwatch(["--history"], join(dir, "missing.tsv")))).toContain(
    "no load history yet",
  );
  await expect(loadwatch(["-w", "2h"], file)).rejects.toThrow("-w takes");

  const live = await liveLoads([undefined], 5000);
  expect(live.silent).toEqual([]);
  expect(live.order).toHaveLength(1);
  expect(live.order[0]?.busy).toBeGreaterThanOrEqual(0);
  expect(live.order[0]?.busy).toBeLessThanOrEqual(1);
  expect(live.order[0]?.system.length).toBeGreaterThan(0);
});
