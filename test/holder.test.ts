import { afterAll, describe, expect, it } from "bun:test";
import {
  lstatSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  withAsyncFileLock,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { hostname, tmpdir } from "../src/meta/os.ts";
import { capturedExecPath, capturedSpawn, runtimeProcess } from "../src/meta/process.ts";
import { join } from "../src/meta/path.ts";
import { decodeOutput, held, hold, holderOf, release, runSync, take } from "../src/meta/subprocess.ts";

const scratches: string[] = [];
const scratch = (): string => {
  const made = mkdtempSync(join(tmpdir(), "ana-holder-"));
  scratches.push(made);
  return made;
};
afterAll(() => {
  for (const made of scratches) rmSync(made, { recursive: true, force: true });
});

const startOf = (pid: number): string =>
  decodeOutput(
    runSync(["/bin/ps", "-o", "lstart=", "-p", String(pid)], {
      env: { ...runtimeProcess.env, TZ: "UTC", LC_ALL: "C" },
    }).stdout,
  ).trim();
const record = (file: string, pid: number, host = hostname(), start = startOf(pid)): void => {
  rmSync(file, { force: true });
  symlinkSync(`${String(pid)} ${host} ${start}`, file);
};
const there = (file: string): boolean => lstatSync(file, { throwIfNoEntry: false }) !== undefined;
const holderPath = JSON.stringify(join(import.meta.dir, "..", "src", "meta", "subprocess.ts"));

describe("holder", () => {
  it("holds while its process lives, however long past any window", async () => {
    const file = join(scratch(), "pass.lock");
    const holder = capturedSpawn(["sleep", "30"]);
    record(file, holder.pid);
    expect(held(file)).toBe(true);
    expect(hold(file)).toBe(false);
    holder.kill();
    await holder.exited;
    expect(held(file)).toBe(false);
  });

  it("is taken over once its process is gone", async () => {
    const file = join(scratch(), "pass.lock");
    const gone = capturedSpawn(["true"]);
    await gone.exited;
    record(file, gone.pid);
    expect(held(file)).toBe(false);
    expect(hold(file)).toBe(true);
    expect(readlinkSync(file)).toBe(`${String(process.pid)} ${hostname()} ${startOf(process.pid)}`);
    expect(hold(file)).toBe(false);
    release(file);
    expect(there(file)).toBe(false);
  });

  it("reads a holder whose pid names a later process as gone", () => {
    const file = join(scratch(), "pass.lock");
    record(file, process.pid, hostname(), "Thu Jan  1 00:00:00 1970");
    expect(held(file)).toBe(false);
    expect(hold(file)).toBe(true);
    release(file);
  });

  it("reads a record another host wrote as free, since only this host's processes take these locks", () => {
    const file = join(scratch(), "pass.lock");
    for (const pid of [process.pid, 99_999_999]) {
      record(file, pid, "a-peer-host", startOf(process.pid));
      expect(held(file)).toBe(false);
    }
  });

  it("reads a live holder's record as held throughout a stretch of its hold", async () => {
    const folder = scratch();
    const file = join(folder, "pass.lock");
    const holder = capturedSpawn([
      capturedExecPath,
      "-e",
      `import { hold } from ${holderPath}; hold(${JSON.stringify(file)}); await Bun.sleep(30000);`,
    ]);
    const until = performance.now() + 15_000;
    while (!held(file) && performance.now() < until) await Bun.sleep(20);
    let free = 0;
    const reading = performance.now() + 300;
    while (performance.now() < reading) {
      if (!held(file)) free += 1;
      await Bun.sleep(25);
    }
    holder.kill();
    await holder.exited;
    expect(free).toBe(0);
    expect(held(file)).toBe(false);
  }, 40_000);

  it("reads a file that names no process as free, and gives up only its own record", () => {
    const file = join(scratch(), "pass.lock");
    writeFileSync(file, String(process.pid));
    expect(held(file)).toBe(false);
    rmSync(file);
    for (const bad of ["NaN", "-1", "0", "99999999"]) {
      rmSync(file, { force: true });
      symlinkSync(`${bad} ${hostname()} Thu Jan  1 00:00:00 1970`, file);
      expect(held(file)).toBe(false);
    }
    record(file, 1);
    expect(held(file)).toBe(true);
    release(file);
    expect(there(file)).toBe(true);
    rmSync(file);
    expect(take(file, "", () => false)).toBeNull();
    expect(there(file)).toBe(false);
    expect(take(file, "a note")).toBe("");
    expect(holderOf(file)).toEqual({ pid: process.pid, note: "a note" });
    release(file);
    record(file, process.pid, hostname(), "Thu Jan  1 00:00:00 1970");
    release(file);
    expect(there(file)).toBe(true);
  });

  it("lets one caller of this process in at a time, also after another gives up", async () => {
    const lock = join(scratch(), "async.lock");
    const order: string[] = [];
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const first = withAsyncFileLock(lock, async () => {
      order.push("first-in");
      entered.resolve();
      await gate.promise;
      order.push("first-out");
    });
    await entered.promise;
    const abort = new AbortController();
    const second = withAsyncFileLock(lock, async () => order.push("second"), { signal: abort.signal });
    abort.abort();
    await expect(second).rejects.toThrow("aborted");
    const third = withAsyncFileLock(lock, async () => {
      order.push("third-in");
    });
    await Bun.sleep(20);
    expect(order).toEqual(["first-in"]);
    gate.resolve();
    await Promise.all([first, third]);
    expect(order).toEqual(["first-in", "first-out", "third-in"]);
  });

  it("reads a lock held under another TZ environment as live", async () => {
    const file = join(scratch(), "tz.lock");
    const holder = capturedSpawn(
      [
        capturedExecPath,
        "-e",
        `import { hold } from ${holderPath}; hold(${JSON.stringify(file)}); await Bun.sleep(30000);`,
      ],
      { env: { ...runtimeProcess.env, TZ: "America/New_York" } },
    );
    try {
      const until = performance.now() + 10_000;
      while (!there(file) && performance.now() < until) await Bun.sleep(20);
      expect(held(file)).toBe(true);
      expect(hold(file)).toBe(false);
    } finally {
      holder.kill();
      await holder.exited;
    }
    expect(() => release(join(scratch(), "missing-folder", "holder"))).not.toThrow();
  });

  it("lets one of many takers win over a dead holder", async () => {
    const folder = scratch();
    const file = join(folder, "pass.lock");
    const gone = capturedSpawn(["true"]);
    await gone.exited;
    record(file, gone.pid);
    const taker = join(folder, "taker.ts");
    const go = join(folder, "go");
    writeFileSync(
      taker,
      [
        `import { existsSync, readFileSync, writeFileSync } from "node:fs";`,
        `import { hold } from ${holderPath};`,
        `writeFileSync(${JSON.stringify(join(folder, "ready-"))} + process.pid, "");`,
        `while (!existsSync(${JSON.stringify(go)})) await Bun.sleep(5);`,
        `const at = Number(readFileSync(${JSON.stringify(go)}, "utf8"));`,
        "while (Date.now() < at);",
        `console.log(hold(${JSON.stringify(file)}));`,
        "await Bun.sleep(30_000);",
      ].join("\n"),
    );
    const takers = Array.from({ length: 8 }, () =>
      capturedSpawn([capturedExecPath, taker], { stdout: "pipe" }),
    );
    try {
      const until = performance.now() + 20_000;
      while (readdirSync(folder).filter((name) => name.startsWith("ready-")).length < 8) {
        if (performance.now() > until) throw new Error("the takers never all started");
        await Bun.sleep(10);
      }
      writeFileSync(`${go}.part`, String(Date.now() + 50));
      renameSync(`${go}.part`, go);
      const said = await Promise.all(
        takers.map(async (one) =>
          decodeOutput((await one.stdout.getReader().read()).value ?? new Uint8Array()).trim(),
        ),
      );
      expect(said.toSorted()).toEqual([...Array.from({ length: 7 }, () => "false"), "true"]);
      expect(holderOf(file)?.pid).toBe(takers[said.indexOf("true")]?.pid);
    } finally {
      for (const one of takers) one.kill();
    }
  }, 30_000);
});
