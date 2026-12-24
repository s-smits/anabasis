import { afterAll } from "bun:test";
import { append, type EventKind, LOG_FILE, read } from "#src/kernel/log.ts";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "#src/meta/filesystem.ts";
import type { JsonObject } from "#src/meta/json-shape.ts";
import { tmpdir } from "#src/meta/os.ts";
import { join, resolve } from "#src/meta/path.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import type { Host } from "#tools/campaign/campaign-terms.ts";
import { type FixtureTask, layOutPack, OPENED_FROM } from "./fixture-pack.ts";
import { lay } from "./lay.ts";

export const REPO = resolve(import.meta.dir, "..", "..");
export const PROJECT = "fixture-products";
export const ADMIT = ["--admit", "check-product"] as const;

export function campaignRuns(stem: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `ana-${stem}-`)));
  const made = new Set<string>();
  const folder = (name: string) => join(REPO, ".ana", "d2", name);
  const log = (name: string) => join(folder(name), LOG_FILE);
  const named = (part: string) => {
    const name = `test-${stem}-${String(runtimeProcess.pid)}-${part}`;
    made.add(name);
    return name;
  };
  afterAll(() => {
    for (const dir of [root, ...[...made].map(folder)]) rmSync(dir, { recursive: true, force: true });
  });
  return {
    root,
    folder,
    log,
    named,
    events: (name: string) => read(log(name)),
    add: (name: string, kind: EventKind, data: JsonObject) => append(log(name), kind, data),
    of: (name: string, kind: EventKind) =>
      read(log(name)).flatMap((event) => (event.kind === kind ? [event.data] : [])),
    seeded: (name: string, tasks: readonly FixtureTask[]) => {
      if (!existsSync(log(name))) layOutPack(folder(name), tasks);
      lay(folder(name), { "seed.json": `${JSON.stringify({ from: null, events: 0 })}\n` });
      return ["--name", name, "--project", PROJECT, ...OPENED_FROM];
    },
  };
}

export function clockedHost(slept: (ms: number, nth: number) => number | undefined) {
  const sleeps: number[] = [];
  let now = Date.now();
  const host: Host = {
    load: () => 0,
    cores: 1,
    waitMs: 1,
    now: () => now,
    sleep: async (ms) => {
      now += slept(ms, sleeps.push(ms)) ?? 0;
    },
  };
  return { host, sleeps };
}
