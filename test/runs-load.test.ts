import { afterAll, expect, test } from "bun:test";
import { DAY_MS, HOUR_MS, MINUTE_MS } from "#src/meta/clock.ts";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "#src/meta/filesystem.ts";
import { tmpdir } from "#src/meta/os.ts";
import { join } from "#src/meta/path.ts";
import {
  appendLoad,
  createLoadSampler,
  loadHistory,
  type LoadRow,
  loadwatch,
  readLoad,
} from "../tools/runs/load.ts";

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

test("appendLoad and readLoad round-trip rows, ignore corrupt lines, and filter by sinceMs", () => {
  const file = join(dir, "roundtrip.tsv");
  const base = new Date(2026, 11, 11, 10, 0).getTime();
  appendLoad(
    [
      { at: base + 10 * MINUTE_MS, host: "beta", cores: 8, load15: 2.4, busy: null },
      { at: base, host: "alpha", cores: 12, load15: 6, busy: 33.4 },
    ],
    file,
  );
  writeFileSync(file, "\nnot-a-row\n-1\tbad\t8\t1\t50\n100\tzero\t0\t1\t50\n", { flag: "a" });
  const all = readLoad(file);
  expect(all).toEqual([
    { at: base, host: "alpha", cores: 12, load15: 6, busy: 33.4 },
    { at: base + 10 * MINUTE_MS, host: "beta", cores: 8, load15: 2.4, busy: null },
  ]);
  expect(readLoad(file, base + 5 * MINUTE_MS)).toEqual([
    { at: base + 10 * MINUTE_MS, host: "beta", cores: 8, load15: 2.4, busy: null },
  ]);
});

test("createLoadSampler averages busy between flushes and respects mtime staleness", () => {
  const file = join(dir, "sampler.tsv");
  const t0 = new Date(2026, 11, 11, 11, 0).getTime();
  const sample = createLoadSampler(file, 5 * MINUTE_MS, 15_000);
  expect(sample([{ label: "alpha", cores: 8, load15: 2, busy: 10 }], t0)).toBeNull();
  expect(sample([{ label: "alpha", cores: 8, load15: 2.5, busy: 30 }], t0 + 10_000)).toBeNull();
  const flushed = sample([{ label: "alpha", cores: 8, load15: 3, busy: 50 }], t0 + 15_000);
  expect(flushed).toEqual([{ at: t0 + 15_000, host: "alpha", cores: 8, load15: 3, busy: 30 }]);
  expect(sample([{ label: "alpha", cores: 8, load15: 4, busy: 90 }], t0 + 4 * MINUTE_MS)).toBeNull();
  const second = sample([{ label: "alpha", cores: 8, load15: 4, busy: 70 }], t0 + 5 * MINUTE_MS + 15_000);
  expect(second).toEqual([{ at: t0 + 5 * MINUTE_MS + 15_000, host: "alpha", cores: 8, load15: 4, busy: 80 }]);
  const freshNow = Date.now();
  utimesSync(file, freshNow / 1000, freshNow / 1000);
  const immediate = createLoadSampler(file, 5 * MINUTE_MS, 0);
  expect(immediate([{ label: "alpha", cores: 8, load15: 1, busy: 5 }], freshNow)).toBeNull();
  expect(readLoad(file)).toHaveLength(2);
});

test("loadHistory infers CPU from load15 when busy is absent and keeps measured busy unpolluted", () => {
  const now = new Date(2026, 11, 11, 12, 30).getTime();
  const rows: LoadRow[] = [
    { at: now - 5 * MINUTE_MS, host: "load-only", cores: 8, load15: 2, busy: null },
    { at: now - 20 * MINUTE_MS, host: "load-only", cores: 8, load15: 6, busy: null },
    { at: now - 5 * MINUTE_MS, host: "measured", cores: 12, load15: 36, busy: 25 },
    { at: now - 20 * MINUTE_MS, host: "measured", cores: 12, load15: 48, busy: null },
  ];
  const { hosts } = loadHistory(rows, now, ["measured"]);
  expect(hosts.map((h) => h.host)).toEqual(["measured", "load-only"]);
  expect(hosts[0]?.h1).toEqual({
    cores: 12,
    cpu: 25,
    inferred: false,
    loadPerCore: 3.5,
    observed: 2,
    total: 4,
  });
  expect(hosts[1]?.h1).toEqual({
    cores: 8,
    cpu: 50,
    inferred: true,
    loadPerCore: 0.5,
    observed: 2,
    total: 4,
  });
});

test("seeded LCG: 15m slot bucketing is invariant to uneven sampling and bounds observed <= total", () => {
  const rand = lcg(20261211);
  const now = new Date(2026, 11, 11, 14, 22).getTime();
  for (let trial = 0; trial < 25; trial += 1) {
    const base: LoadRow[] = [];
    const skewed: LoadRow[] = [];
    for (let slot = 0; slot < 8; slot += 1) {
      if (rand() < 0.25) continue;
      const at = now - slot * 15 * MINUTE_MS - Math.floor(rand() * 14 * MINUTE_MS) - 1000;
      const load15 = Math.round(rand() * 1200) / 100;
      const busy = rand() < 0.7 ? Math.round(rand() * 1000) / 10 : null;
      const row: LoadRow = { at, host: "box", cores: 8, load15, busy };
      base.push(row);
      const reps = 1 + Math.floor(rand() * 12);
      for (let k = 0; k < reps; k += 1) skewed.push(row);
    }
    const [a, b] = [loadHistory(base, now), loadHistory(skewed, now)];
    expect(b.hosts.length).toBe(a.hosts.length);
    for (const [i, ha] of a.hosts.entries()) {
      const hb = b.hosts[i];
      expect(hb?.host).toBe(ha.host);
      expect(hb?.cores).toBe(ha.cores);
      for (const key of ["h1", "h24", "d7"] as const) {
        const [wa, wb] = [ha[key], hb?.[key]];
        expect(wb?.observed).toBe(wa.observed);
        expect(wb?.total).toBe(wa.total);
        expect(wb?.inferred).toBe(wa.inferred);
        expect(wa.observed).toBeLessThanOrEqual(wa.total);
        if (wa.cpu !== null && wb?.cpu !== null && wb?.cpu !== undefined) {
          expect(Math.abs(wb.cpu - wa.cpu)).toBeLessThanOrEqual(0.11);
        }
        if (wa.loadPerCore !== null && wb?.loadPerCore !== null && wb?.loadPerCore !== undefined) {
          expect(Math.abs(wb.loadPerCore - wa.loadPerCore)).toBeLessThanOrEqual(0.011);
        }
      }
    }
    for (const row of a.hourly) {
      const avg = row.hosts.box;
      if (avg !== undefined) expect(avg.observed).toBeLessThanOrEqual(row.total);
    }
  }
});

test("loadHistory groups hourly and daily buckets and CLI --history and -s -w 1h/24h render cleanly", async () => {
  const file = join(dir, "cli.tsv");
  const now = Date.now();
  const rows: LoadRow[] = [
    { at: now - DAY_MS - 10 * MINUTE_MS, host: "air", cores: 8, load15: 4, busy: 40 },
    { at: now - 2 * HOUR_MS, host: "air", cores: 8, load15: 2, busy: 20 },
    { at: now - 5 * MINUTE_MS, host: "air", cores: 8, load15: 1, busy: 10 },
    { at: now - 5 * MINUTE_MS, host: "linux", cores: 8, load15: 1.6, busy: null },
  ];
  appendLoad(rows, file);

  const text = await captureLogs(() => loadwatch(["--history"], file));
  expect(text).toContain("load history (4 readings");
  expect(text).toContain("hourly (last 24h):");
  expect(text).toContain("daily (last 14d):");
  expect(text).toContain("~20%");
  expect(text).toContain("10%");

  const rawJson = await captureLogs(() => loadwatch(["--history", "--json"], file));
  const parsed: unknown = JSON.parse(rawJson);
  expect(parsed).toMatchObject({ samples: 4 });

  const short1h = await captureLogs(() => loadwatch(["-s", "-w", "1h"], file));
  expect(short1h).toContain("last 1h:");
  expect(short1h).toContain("air 10%");
  expect(short1h).toContain("linux ~20%");

  const bare24h = await captureLogs(() => loadwatch(["-w", "24h"], file));
  expect(bare24h).toContain("last 24h:");
  expect(bare24h).toContain("air 15%");

  const empty = await captureLogs(() => loadwatch(["--history"], join(dir, "missing.tsv")));
  expect(empty).toContain("no load history yet");

  await expect(loadwatch(["-s", "-w", "2h"], file)).rejects.toThrow("-w takes");
});
