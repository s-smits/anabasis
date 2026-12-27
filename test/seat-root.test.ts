import { describe, expect, it } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
} from "../src/meta/filesystem.ts";
import { hostname, tmpdir } from "../src/meta/os.ts";
import { capturedExecPath, runtimeProcess } from "../src/meta/process.ts";
import { join, resolve } from "../src/meta/path.ts";
import { processTable } from "../src/meta/darwin.ts";
import {
  claimed,
  claimRoot,
  endHolders,
  hostScratch,
  releaseLeft,
  releaseRoot,
  solveDirsAt,
} from "../src/sandbox/policy.ts";
import { runSandboxed, sandboxBase } from "../src/tools/command.ts";

const onDarwin = runtimeProcess.platform === "darwin";
const DAY = 86_400_000;
const there = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
const claimOf = (root: string): string => `${root}.owner`;
const hostFolder = (root: string): string => solveDirsAt(root).host;
const quoted = (...parts: string[]): string => JSON.stringify(join(...parts));

const IMPORTS = [
  `const { claimRoot, releaseLeft, solveDirsAt } = await import(${quoted(import.meta.dir, "..", "src", "sandbox", "policy.ts")});`,
  "const hostFolder = (root: string): string => solveDirsAt(root).host;",
  `const { existsSync, mkdirSync, writeFileSync } = await import(${quoted(import.meta.dir, "..", "src", "meta", "filesystem.ts")});`,
];

function script(...source: string[]) {
  return Bun.spawn([capturedExecPath, "-e", [...IMPORTS, ...source].join("\n")], {
    stdio: ["ignore", "pipe", "inherit"],
  });
}

function claimant(root: string, ...before: string[]) {
  return script(
    ...before,
    `await claimRoot(${quoted(root)}).catch((error) => { console.log(error.message); process.exit(0); });`,
    `mkdirSync(hostFolder(${quoted(root)}));`,
    `mkdirSync(${quoted(root, "home")});`,
    "await Bun.sleep(60_000);",
  );
}

function aged(days: number, ...paths: string[]): void {
  const then = new Date(Date.now() - days * DAY);
  for (const path of paths) utimesSync(path, then, then);
}

function unclaimed(): { parent: string; root: string } {
  const parent = mkdtempSync(join(tmpdir(), "ana-seat-root-"));
  return { parent, root: join(parent, "solve") };
}

async function ready(check: () => boolean): Promise<void> {
  const deadline = performance.now() + 10_000;
  while (!check() && performance.now() < deadline) await Bun.sleep(10);
  expect(check()).toBe(true);
}

describe("a seat's root", () => {
  it("is claimed once, refused to a second claim before anything in it is touched, and free again once released", async () => {
    const { parent, root } = unclaimed();
    const release = await claimRoot(root);
    mkdirSync(join(root, "home"));
    await expect(claimRoot(root)).rejects.toThrow("EEXIST");
    expect(existsSync(join(root, "home"))).toBe(true);
    await release();
    expect(existsSync(root)).toBe(false);
    await (
      await claimRoot(root)
    )();
    rmSync(parent, { recursive: true, force: true });
  });

  it.skipIf(!onDarwin)("keeps its claim where the root outlives a failed release", async () => {
    const { parent, root } = unclaimed();
    const release = await claimRoot(root);
    const stuck = join(root, "stuck");
    mkdirSync(stuck);
    Bun.spawnSync(["/usr/bin/chflags", "uchg", stuck]);
    try {
      await expect(release()).rejects.toThrow();
      expect(existsSync(root)).toBe(true);
      for (const until = performance.now() + 250; performance.now() < until; await Bun.sleep(10)) {
        expect(there(claimOf(root))).toBe(true);
      }
    } finally {
      Bun.spawnSync(["/usr/bin/chflags", "nouchg", stuck]);
      await releaseRoot(root);
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it.skipIf(!onDarwin)(
    "ends a process working in it, and spares one working beside it",
    async () => {
      const { parent, root } = unclaimed();
      await claimRoot(root);
      const home = join(root, "home");
      mkdirSync(home);
      const beside = join(parent, "beside");
      mkdirSync(beside);
      const loop = (at: string) =>
        Bun.spawn(["/bin/sh", "-c", `while :; do mkdir -p ${at}/cache; echo x > ${at}/cache/f; done`], {
          cwd: at,
          stdio: ["ignore", "ignore", "ignore"],
        });
      const left = loop(home);
      const spared = loop(beside);
      try {
        await ready(() => existsSync(join(home, "cache", "f")) && existsSync(join(beside, "cache", "f")));
        await releaseRoot(root);
        await left.exited;
        expect(left.signalCode).toBe("SIGKILL");
        expect(spared.exitCode).toBeNull();
        expect(existsSync(root)).toBe(false);
      } finally {
        spared.kill("SIGKILL");
        await spared.exited;
        rmSync(parent, { recursive: true, force: true });
      }
    },
    20_000,
  );

  it.skipIf(!onDarwin)(
    "ends a process running a program from it, wherever that process works",
    async () => {
      const { parent, root } = unclaimed();
      const release = await claimRoot(root);
      const program = join(root, "sleeper");
      copyFileSync("/bin/sleep", program);
      chmodSync(program, 0o755);
      const left = Bun.spawn([program, "60"], {
        cwd: realpathSync.native(tmpdir()),
        stdio: ["ignore", "ignore", "ignore"],
      });
      try {
        await ready(() =>
          processTable().some((row) => row.pid === left.pid && row.program === realpathSync(program)),
        );
        endHolders(root);
        await left.exited;
        expect(left.signalCode).toBe("SIGKILL");
      } finally {
        left.kill("SIGKILL");
        await release();
        rmSync(parent, { recursive: true, force: true });
      }
    },
    20_000,
  );

  it.each([
    ["everything in it", {}, [2.5, 101.5, 102.5, 103.5, 104.5, 106.5, 110.5, 111.5, 112.5, 120.5, 130.5]],
    [
      "a command's group too",
      { group: 120.5 },
      [2.5, 101.5, 102.5, 103.5, 104.5, 106.5, 110.5, 111.5, 112.5, 120.5, 121.5, 130.5],
    ],
    [
      "none that this process started for itself",
      { group: 120.5, spareOwn: true },
      [2.5, 101.5, 102.5, 103.5, 104.5, 106.5, 112.5, 120.5, 121.5, 130.5],
    ],
  ])("ends %s, and looks again until two listings in a row are empty", (_, options, expected) => {
    const { parent, root } = unclaimed();
    mkdirSync(root);
    const [real, self] = [realpathSync(root), runtimeProcess.pid];
    const row = (
      pid: number,
      ppid: number,
      cwd: string | null,
      pgid = pid,
      program: string | null = null,
    ) => ({ pid, ppid, pgid, cwd, program });
    const first = [
      row(1, 0, real),
      row(50.5, 1, real),
      row(51.5, 50.5, "/elsewhere"),
      row(self, 50.5, real),
      row(2.5, 1, real),
      row(103.5, 102.5, null),
      row(102.5, 101.5, null),
      row(101.5, 1, join(real, "home")),
      row(104.5, 1, null, 104.5, join(real, "tool")),
      row(105.5, 1, `${real}-beside`),
      row(106.5, 1, real),
      row(110.5, self, real),
      row(111.5, 110.5, real),
      row(112.5, self, null, 112.5, join(real, "tool")),
      row(120.5, self, real, 0),
      row(121.5, self, null, 120.5),
    ];
    const listings = [first, [], [row(130.5, 1, real)], [], []];
    const ended: number[] = [];
    const end = (pid: number) => {
      ended.push(pid);
      if (pid === 104.5) throw new Error("it is gone already");
    };
    endHolders(join(parent, "absent"), { group: 120.5, table: () => first, end });
    const quiet = [[], []];
    endHolders(root, { table: () => quiet.shift() ?? [], end });
    expect([ended, quiet.length]).toEqual([[], 1]);
    endHolders([root, join(parent, "absent")], { ...options, table: () => listings.shift() ?? first, end });
    rmSync(parent, { recursive: true, force: true });
    expect(ended.toSorted((a, b) => a - b)).toEqual(expected);
    expect(listings).toEqual([]);
  });

  it.skipIf(!onDarwin)(
    "ends a loop that forks children which live on, and every child it forked",
    async () => {
      const { parent, root } = unclaimed();
      await claimRoot(root);
      const home = join(root, "home");
      mkdirSync(home);
      const marker = `61.${String(runtimeProcess.pid)}`;
      const alive = () =>
        Bun.spawnSync(["/usr/bin/pgrep", "-f", `sleep ${marker}`])
          .stdout.toString()
          .trim()
          .split("\n")
          .filter(Boolean).length;
      const loop = Bun.spawn(["/bin/sh", "-c", `while :; do /bin/sleep ${marker} & done`], {
        cwd: home,
        stdio: ["ignore", "ignore", "ignore"],
      });
      try {
        await ready(() => alive() > 0);
        expect(alive()).toBeGreaterThan(0);
        await releaseRoot(root);
        await loop.exited;
        expect(loop.signalCode).toBe("SIGKILL");
        expect(alive()).toBe(0);
      } finally {
        loop.kill("SIGKILL");
        await releaseRoot(root);
        Bun.spawnSync(["/usr/bin/pkill", "-9", "-f", `sleep ${marker}`]);
        rmSync(parent, { recursive: true, force: true });
      }
    },
    20_000,
  );

  it.skipIf(!onDarwin)(
    "spares a live host-spawned seat child working in dirs.home during runSandboxed, kills bash leftovers, and reaps the seat on releaseRoot",
    async () => {
      const { parent, root } = unclaimed();
      await claimRoot(root);
      const dirs = {
        root,
        home: join(root, "home"),
        temp: join(root, "tmp"),
        staged: join(root, "staged"),
        host: hostFolder(root),
      };
      const base = await sandboxBase(dirs, { repoRoot: resolve(import.meta.dir, "..") }, "seat-root-test");
      const seat = Bun.spawn(["/bin/sh", "-c", "while :; do /bin/sleep 60; done"], {
        cwd: dirs.home,
        stdio: ["ignore", "ignore", "ignore"],
      });
      let seatChildPid = 0;
      try {
        await ready(() => processTable().some((row) => row.pid === seat.pid && row.cwd !== null));
        await ready(() => {
          seatChildPid = processTable().find((row) => row.ppid === seat.pid)?.pid ?? 0;
          return seatChildPid > 0;
        });
        const { exitCode } = await runSandboxed(
          { base, dirs, toolTree: null, limits: { shellDefaultSeconds: 15, shellMaxSeconds: 15 } },
          "/bin/sleep 60 </dev/null >/dev/null 2>&1 &\necho $! > bg.pid",
          { onData: () => undefined },
        );
        expect(exitCode).toBe(0);
        const bgPid = Number.parseInt(readFileSync(join(dirs.home, "bg.pid"), "utf8").trim(), 10);
        expect(Number.isInteger(bgPid)).toBe(true);
        expect(processTable().some((row) => row.pid === bgPid)).toBe(false);
        expect(seat.exitCode).toBeNull();
        expect(seat.signalCode).toBeNull();
        expect(processTable().some((row) => row.pid === seat.pid)).toBe(true);
        expect(processTable().some((row) => row.pid === seatChildPid)).toBe(true);
        await releaseRoot(root);
        await seat.exited;
        expect(seat.signalCode).toBe("SIGKILL");
        await ready(() => !processTable().some((row) => row.pid === seatChildPid));
        expect(existsSync(root)).toBe(false);
      } finally {
        seat.kill("SIGKILL");
        await seat.exited;
        await releaseRoot(root);
        rmSync(parent, { recursive: true, force: true });
      }
    },
    20_000,
  );
});

describe("what a seat left", () => {
  it("is let go whole by its release: the root, the host's folder beside it and the claim", async () => {
    const { parent, root } = unclaimed();
    const release = await claimRoot(root);
    mkdirSync(join(hostFolder(root), "model"), { recursive: true });
    expect(claimed(root)).toBe(true);
    await release();
    expect([root, hostFolder(root), claimOf(root)].map(there)).toEqual([false, false, false]);
    expect(claimed(root)).toBe(false);
    rmSync(parent, { recursive: true, force: true });
  });

  it("claims a folder of the host's scratch as it is made, and lets it go the same way", async () => {
    const folder = hostScratch("seat-root-test-");
    expect(claimed(folder)).toBe(true);
    await releaseRoot(folder);
    expect([folder, claimOf(folder)].map(there)).toEqual([false, false]);
  });

  it("is released by a sweep once its claimant is gone, and never while that process lives", async () => {
    const { parent, root } = unclaimed();
    const holder = claimant(root);
    try {
      await ready(() => existsSync(join(root, "home")));
      aged(30, join(root, "home"), root, hostFolder(root));
      for (const act of ["describe", "release"] as const)
        expect(await releaseLeft([parent], Date.now() + DAY, act)).toEqual([]);
      expect(existsSync(join(root, "home"))).toBe(true);
      holder.kill("SIGKILL");
      await holder.exited;
      mkdirSync(join(root, "tmp"));
      symlinkSync("half written", `${claimOf(root)}.next`);
      expect(await releaseLeft([parent], 0, "describe")).toEqual([root]);
      expect(existsSync(join(root, "home"))).toBe(true);
      expect(await releaseLeft([parent], 0, "release")).toEqual([root]);
      expect(readdirSync(parent)).toEqual([]);
    } finally {
      holder.kill("SIGKILL");
      await holder.exited;
      rmSync(parent, { recursive: true, force: true });
    }
  }, 20_000);

  it("is released by the next claim of it once its claimant is gone, whatever cannot be moved or deleted in it, and refused to it while that process lives", async () => {
    const { parent, root } = unclaimed();
    const holder = claimant(root);
    try {
      await ready(() => existsSync(join(root, "home")));
      await expect(claimRoot(root)).rejects.toThrow("EEXIST");
      expect(existsSync(join(root, "home"))).toBe(true);
      holder.kill("SIGKILL");
      await holder.exited;
      symlinkSync("half written", `${claimOf(root)}.next`);
      if (onDarwin) {
        const flag = (value: "uchg" | "nouchg", path: string) =>
          expect(Bun.spawnSync(["/usr/bin/chflags", value, path]).exitCode).toBe(0);
        flag("uchg", root);
        await expect(claimRoot(root)).rejects.toThrow("EPERM");
        flag("nouchg", root);
        flag("uchg", join(root, "home"));
      }
      const raced = await Promise.allSettled([claimRoot(root), claimRoot(root)]);
      const won = raced.flatMap((each) => (each.status === "fulfilled" ? [each.value] : []));
      const lost = raced.flatMap((each) => (each.status === "rejected" ? [String(each.reason)] : []));
      expect(won).toHaveLength(1);
      expect(lost).toHaveLength(1);
      expect(lost[0]).toContain("EEXIST");
      expect([existsSync(join(root, "home")), there(hostFolder(root)), claimed(root)]).toEqual([
        false,
        false,
        true,
      ]);
      await won[0]?.();
      expect(readdirSync(parent).filter((name) => name.endsWith(".owner"))).toHaveLength(onDarwin ? 1 : 0);
    } finally {
      holder.kill("SIGKILL");
      await holder.exited;
      if (onDarwin) Bun.spawnSync(["/usr/bin/chflags", "-R", "nouchg", parent]);
      rmSync(parent, { recursive: true, force: true });
    }
  }, 20_000);

  it.each([
    ["claimRoot(root)", 1000],
    ['releaseLeft([parent], 0, "release")', 10_000],
  ])(
    "stays with the process that claims it while a late %s still reads its old claimant as gone",
    async (call, patience) => {
      const { parent, root } = unclaimed();
      const home = join(root, "home");
      const [checked, tried] = [join(parent, "checked"), join(parent, "tried")];
      const gone = claimant(root);
      await ready(() => existsSync(home));
      gone.kill("SIGKILL");
      await gone.exited;
      rmSync(home, { recursive: true });
      rmSync(claimOf(root));
      symlinkSync(`${String(process.pid)} ${hostname()} Thu Jan  1 00:00:00 1970`, claimOf(root));
      const late = script(
        `const [parent, root] = [${quoted(parent)}, ${quoted(root)}];`,
        "const { spawnSync } = Bun;",
        "const wait = (path, ms) => {",
        "  for (const until = performance.now() + ms; !existsSync(path) && performance.now() < until; ) Bun.sleepSync(5);",
        "};",
        "Bun.spawnSync = (options) => {",
        "  const result = spawnSync(options);",
        `  if (options.cmd.includes("${String(process.pid)}") && !existsSync(${quoted(checked)})) {`,
        `    writeFileSync(${quoted(checked)}, "");`,
        `    wait(${quoted(tried)}, 10_000);`,
        `    wait(${quoted(home)}, ${String(patience)});`,
        "  }",
        "  return result;",
        "};",
        `await ${call};`,
      );
      await ready(() => existsSync(checked));
      const next = claimant(root, `writeFileSync(${quoted(tried)}, "");`);
      try {
        expect(await late.exited).toBe(0);
        expect(existsSync(tried)).toBe(true);
        await ready(() => next.exitCode === 0 || (existsSync(home) && claimed(root)));
        if (next.exitCode === 0) expect(await new Response(next.stdout).text()).toContain("EEXIST");
      } finally {
        next.kill("SIGKILL");
        await next.exited;
        rmSync(parent, { recursive: true, force: true });
      }
    },
    20_000,
  );

  it.each([
    'throw new Error("no ps")',
    'return { exitCode: 1, stdout: new Uint8Array(), stderr: new TextEncoder().encode("ps: failed") }',
  ])(
    "counts its claimant as live where `ps` gives no answer: %s",
    async (failure) => {
      const { parent, root } = unclaimed();
      const holder = claimant(root);
      try {
        await ready(() => existsSync(join(root, "home")));
        const blind = script(
          "const { spawnSync } = Bun;",
          "Bun.spawnSync = (options) => {",
          `  if (options.cmd.includes("${String(holder.pid)}")) ${failure};`,
          "  return spawnSync(options);",
          "};",
          `console.log((await releaseLeft([${quoted(parent)}], 0, "release")).length);`,
          `await claimRoot(${quoted(root)}).catch((error) => console.log(error.message));`,
        );
        const said = await new Response(blind.stdout).text();
        expect(said).toStartWith("0\nEEXIST");
        expect([existsSync(join(root, "home")), claimed(root)]).toEqual([true, true]);
      } finally {
        holder.kill("SIGKILL");
        await holder.exited;
        rmSync(parent, { recursive: true, force: true });
      }
    },
    20_000,
  );

  it("refuses an unclaimed root, dangling symlink, or orphan host folder without writing a claim beside it", async () => {
    for (const make of [
      (root: string) => mkdirSync(join(root, "home"), { recursive: true }),
      (root: string) => symlinkSync("/no-such-target", root),
      (root: string) => mkdirSync(hostFolder(root), { recursive: true }),
    ]) {
      const { parent, root } = unclaimed();
      make(root);
      aged(1, parent);
      const before = lstatSync(parent).mtimeMs;
      await expect(claimRoot(root)).rejects.toThrow("EEXIST");
      expect(there(claimOf(root))).toBe(false);
      expect(lstatSync(parent).mtimeMs).toBe(before);
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it.skipIf(!onDarwin)(
    "leaves no orphan aside claim when moving an unmovable abandoned root fails",
    async () => {
      const { parent, root } = unclaimed();
      const holder = claimant(root);
      try {
        await ready(() => existsSync(join(root, "home")));
        holder.kill("SIGKILL");
        await holder.exited;
        expect(Bun.spawnSync(["/usr/bin/chflags", "uchg", root]).exitCode).toBe(0);
        await expect(claimRoot(root)).rejects.toThrow();
        expect(readdirSync(parent).filter((name) => name.includes(".left-"))).toEqual([]);
        expect([there(claimOf(root)), claimed(root)]).toEqual([true, false]);
      } finally {
        holder.kill("SIGKILL");
        await holder.exited;
        Bun.spawnSync(["/usr/bin/chflags", "-R", "nouchg", parent]);
        rmSync(parent, { recursive: true, force: true });
      }
    },
    20_000,
  );

  it("takes an unclaimed root only once nothing has written it since the bound, and none it is told to spare", async () => {
    const parent = mkdtempSync(join(tmpdir(), "ana-seat-root-"));
    const at = (name: string) => join(parent, name);
    for (const name of ["old", "fresh", "named", "written", "edge"]) {
      mkdirSync(join(at(name), "home"), { recursive: true });
    }
    mkdirSync(hostFolder(at("orphan")));
    mkdirSync(hostFolder(at("written")));
    aged(
      8,
      join(at("old"), "home"),
      at("old"),
      join(at("named"), "home"),
      at("named"),
      hostFolder(at("orphan")),
    );
    aged(8, at("written"), hostFolder(at("written")));
    aged(1, join(at("written"), "home"));
    const bound = new Date(Math.floor(Date.now() / 1000) * 1000 - 7 * DAY);
    for (const path of [join(at("edge"), "home"), at("edge")]) utimesSync(path, bound, bound);
    const released = await releaseLeft(
      [parent, at("no-such-parent")],
      bound.getTime(),
      "release",
      new Set([at("named")]),
    );
    expect(released.toSorted()).toEqual([at("old"), at("orphan")]);
    expect([at("old"), hostFolder(at("orphan"))].map(there)).toEqual([false, false]);
    const kept = ["fresh", "named", "written", "edge"];
    expect(kept.filter((name) => there(at(name)))).toEqual(kept);
    expect(there(hostFolder(at("written")))).toBe(true);
    rmSync(parent, { recursive: true, force: true });
  });

  it.skipIf(!onDarwin)(
    "ends a process working in the host's folder, so nothing is written back after the release",
    async () => {
      const { parent, root } = unclaimed();
      const release = await claimRoot(root);
      const model = join(hostFolder(root), "model");
      const caches = join(model, "Library", "Caches");
      mkdirSync(model, { recursive: true });
      const late = Bun.spawn(["/bin/sh", "-c", 'while :; do mkdir -p "$0"; touch "$0/f"; done', caches], {
        cwd: model,
        stdio: ["ignore", "ignore", "ignore"],
      });
      try {
        await ready(() => existsSync(join(caches, "f")));
        await release();
        await late.exited;
        expect(late.signalCode).toBe("SIGKILL");
        expect(there(hostFolder(root))).toBe(false);
      } finally {
        late.kill("SIGKILL");
        await late.exited;
        rmSync(parent, { recursive: true, force: true });
      }
    },
    20_000,
  );
});
