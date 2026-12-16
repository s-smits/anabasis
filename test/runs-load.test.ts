import { afterAll, expect, test } from "bun:test";
import { rmSync } from "#src/meta/filesystem.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { asRecord, isNumber } from "#src/meta/json-shape.ts";
import { availableParallelism, systemType } from "#src/meta/os.ts";
import { ownName } from "../tools/runs/host-config.ts";
import { loadwatch, minuteLoads } from "../tools/runs/load.ts";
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

  await expect(loadwatch(["-w", "2h"])).rejects.toThrow("-w takes");
  await expect(loadwatch(["5"])).rejects.toThrow("no positional arguments");
  await expect(loadwatch(["--history"])).rejects.toThrow();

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
