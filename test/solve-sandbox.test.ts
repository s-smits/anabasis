import { afterEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  closeSync,
  containsPath,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { homedir, tmpdir } from "../src/meta/os.ts";
import { capturedExecPath, processAnswers, runtimeProcess } from "../src/meta/process.ts";
import {
  spawnDetachedWithSecretStdin,
  spawnWithSecretFd,
  terminateAndReapProcessGroupId,
} from "../src/meta/subprocess.ts";
import { join } from "../src/meta/path.ts";
import {
  type CommandSandbox,
  makeSolveDirs,
  probeSandbox,
  runSandboxed,
  sandboxBase,
} from "../src/tools/command.ts";
import { claimRoot, solveDirs } from "../src/sandbox/policy.ts";
import { TOOLCHAIN_HOME_ROOTS, userTempRules } from "../src/sandbox/toolchain.ts";
import { LINUX_BWRAP_ID } from "../src/sandbox/linux-bwrap.ts";
import {
  commandIsolationPolicy,
  HOST_SOLVE_ISOLATION_PROFILE_ID,
  isolatedArgv,
  type SolveIsolationPolicy,
  solveIsolationPolicy,
} from "../src/sandbox/isolation.ts";
import { toolchainTemp } from "./helpers/toolchain-temp.ts";
import { CLOSED } from "./helpers/wall.ts";
import { lay } from "./helpers/lay.ts";

const onDarwin = runtimeProcess.platform === "darwin";
const nodePath = Bun.which("node");
const realNode = nodePath !== null && !realpathSync(nodePath).endsWith("/bun");

const made: string[] = [];
function workRepo(): string {
  const root = toolchainTemp("ana-solve-sandbox");
  made.push(root);
  return root;
}
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});
let seats = 0;

async function inSeat(
  repoRoot: string,
  otherTrees: readonly string[],
  fn: (
    wall: CommandSandbox,
    run: (command: string, under?: CommandSandbox) => Promise<string>,
  ) => Promise<void>,
  readAllowRoots: readonly string[] = [],
) {
  const dirs = solveDirs(`sandbox-${String(runtimeProcess.pid)}-${String(Date.now())}-${String(seats)}`);
  seats += 1;
  const release = await claimRoot(dirs.root);
  try {
    makeSolveDirs(dirs);
    const base = solveIsolationPolicy({ repoRoot, otherTrees, readAllowRoots });
    if ("unsupported" in base) throw new Error(`this host cannot run the isolation: ${base.unsupported}`);
    const wall: CommandSandbox = {
      base,
      dirs,
      toolTree: null,
      limits: { shellDefaultSeconds: 30, shellMaxSeconds: 30 },
    };
    const run = async (command: string, under = wall) => {
      let output = "";
      await runSandboxed(under, command, {
        onData: (data) => {
          output += data.toString("utf8");
        },
      });
      return output;
    };
    await fn(wall, run);
  } finally {
    await release();
    rmSync(dirs.host, { recursive: true, force: true });
  }
}

describe("the solve isolation's policy", () => {
  it("denies the repository and whole operator home, reopening only explicit runtimes", () => {
    const repoRoot = workRepo();
    const policy = solveIsolationPolicy({ repoRoot });
    if ("unsupported" in policy) throw new Error(`this host cannot run the isolation: ${policy.unsupported}`);
    expect(policy.deniedReadRoots).toContain(homedir());
    expect(policy.deniedReadRoots).toContain(repoRoot);
    expect(policy.deniedReadRoots).toContain(realpathSync.native(repoRoot));
    expect(policy.allowedReadRoots.every((root) => root.startsWith(`${homedir()}/`))).toBe(true);
    expect(policy.allowedReadRoots.some((root) => root.includes("/.ssh") || root.includes("/.claude"))).toBe(
      false,
    );
    expect(policy.profileId).toBe(HOST_SOLVE_ISOLATION_PROFILE_ID);
  });

  it("reopens no folder that holds a login", () => {
    for (const secret of [".ssh", ".claude", ".local/share/uv/credentials"]) {
      expect(TOOLCHAIN_HOME_ROOTS.filter((root) => containsPath(`/${secret}`, `/${root}`))).toEqual([]);
    }
  });

  it("reopens a tool tree with what it links to, but for one in the seat's root that links out of it", () => {
    const repoRoot = realpathSync(workRepo());
    const base: SolveIsolationPolicy = {
      profileId: HOST_SOLVE_ISOLATION_PROFILE_ID,
      policyHash: "fixture",
      deniedReadRoots: [repoRoot],
      allowedReadRoots: [],
      mechanismPath: "/usr/bin/bwrap",
      mechanismId: LINUX_BWRAP_ID,
      network: true,
    };
    const states = join(repoRoot, ".ana", "d2", "c", "states");
    const keptTree = join(states, "kept", ".toolchain");
    mkdirSync(join(states, "tree-abc", "bin"), { recursive: true });
    mkdirSync(join(states, "kept"));
    symlinkSync(join("..", "tree-abc"), keptTree);
    const seat = realpathSync(workRepo());
    const home = join(seat, "home");
    const homeTree = join(home, "harness", ".toolchain");
    mkdirSync(join(home, "harness"), { recursive: true });
    const dirs = {
      root: seat,
      staged: join(seat, "staged"),
      home,
      temp: join(seat, "tmp"),
      toolBuild: null,
      toolBuildWrite: null,
    };
    const allows = (toolTree: string) => commandIsolationPolicy(base, { ...dirs, toolTree }).readAllowRoots;
    expect(allows(keptTree)).toContain(join(states, "tree-abc"));
    expect(allows(join(states, "missing"))).not.toContain(join(states, "missing"));
    const bundleTree = join(realpathSync(workRepo()), "bundle", ".toolchain");
    mkdirSync(join(bundleTree, ".."));
    mkdirSync(join(repoRoot, "shared-tree"));
    symlinkSync(join(repoRoot, "shared-tree"), bundleTree);
    expect(allows(bundleTree)).toContain(join(repoRoot, "shared-tree"));
    mkdirSync(homeTree);
    expect(allows(homeTree)).toContain(homeTree);
    rmSync(homeTree, { recursive: true });
    symlinkSync(repoRoot, homeTree);
    const opened = allows(homeTree);
    expect(opened.filter((path) => containsPath(path, repoRoot) || containsPath(path, home))).toEqual([]);

    const bwrapPolicy = commandIsolationPolicy(base, { ...dirs, toolTree: null });
    expect(bwrapPolicy.environment.TEMP).toBe(dirs.temp);
    expect(bwrapPolicy.environment.TMP).toBe(dirs.temp);
    expect(bwrapPolicy.environment.MPLCONFIGDIR).toBe(join(dirs.temp, "mpl"));
    expect(bwrapPolicy.environment.XDG_CACHE_HOME).toBe(join(dirs.home, ".cache"));
    const bwrapArgs = isolatedArgv(bwrapPolicy, join(seat, "profile"), ["/bin/true"]);
    const remounted = bwrapArgs.flatMap((arg, i) => (arg === "--remount-ro" ? [bwrapArgs[i + 1]] : []));
    expect(remounted).toContain("/");
    expect(remounted).not.toContain("/tmp");
    expect(remounted).not.toContain("/var/tmp");
    expect(remounted.length).toBeGreaterThan(1);
  });

  it("refuses a command an ordinary home canary and reads only an explicit runtime inside a denied root", async () => {
    const repoRoot = workRepo();
    const runtimeRoot = join(repoRoot, "node_modules", "transport-runtime");
    mkdirSync(runtimeRoot, { recursive: true });
    const runtimeCanary = join(runtimeRoot, "canary.txt");
    writeFileSync(runtimeCanary, "RUNTIME-CANARY\n");
    const homeRoot = mkdtempSync(join(homedir(), ".ana-solve-home-"));
    made.push(homeRoot);
    const homeCanary = join(homeRoot, "canary.txt");
    writeFileSync(homeCanary, "HOME-CANARY\n");
    const base = solveIsolationPolicy({ repoRoot, readAllowRoots: [runtimeRoot] });
    if ("unsupported" in base) throw new Error(`this host cannot run the isolation: ${base.unsupported}`);
    expect(base.allowedReadRoots).toContain(runtimeRoot);
    await inSeat(repoRoot, [], async (wall, run) => {
      const output = await run(
        `cat ${homeCanary} 2>&1; cat ${runtimeCanary} 2>&1; printf "THREADS=%s/%s/%s\\n" "$OMP_NUM_THREADS" "$OPENBLAS_NUM_THREADS" "$VECLIB_MAXIMUM_THREADS"`,
        { ...wall, base },
      );
      expect(output).not.toContain("HOME-CANARY");
      expect(output).toContain("RUNTIME-CANARY");
      expect(output).toContain("THREADS=1/1/1");
    });
  }, 60_000);

  it.skipIf(!realNode)(
    "runs a program of a kept tool tree with no manifest of its own, and keeps the checkout's closed",
    async () => {
      const repoRoot = workRepo();
      writeFileSync(join(repoRoot, "package.json"), '{ "type": "module" }\n');
      const campaign = join(repoRoot, ".ana", "d2", "c");
      const tree = join(campaign, "states", "tree-abc");
      mkdirSync(join(tree, "bin"), { recursive: true });
      writeFileSync(join(campaign, "package.json"), "{}\n");
      writeFileSync(join(tree, "bin", "list.js"), 'console.log(require("node:path").basename("/a/ran"));\n');
      await inSeat(repoRoot, [], async (wall, run) => {
        const command = `node ${join(tree, "bin", "list.js")} 2>&1; cat ${join(repoRoot, "package.json")} 2>&1`;
        const output = await run(command, { ...wall, toolTree: tree });
        expect(output).toStartWith("ran\n");
        expect(output).toContain(CLOSED);
        expect(output).not.toContain("module");
      });
    },
    60_000,
  );

  it.skipIf(Bun.which("python3") === null)(
    "sources a kept tool tree's env.sh via BASH_ENV inside the wall so Python imports its lib by name",
    async () => {
      const repoRoot = workRepo();
      const tree = join(repoRoot, ".ana", "d2", "c", "states", "tree-abc");
      lay(tree, {
        "lib/ana_tree_mod.py": "SAID = 'tree'\n",
        "env.sh": 'export PYTHONPATH="${BASH_SOURCE%/*}/lib:${PYTHONPATH:-}"\n',
      });
      writeFileSync(join(repoRoot, "ana_repo_mod.py"), "SAID = 'repo'\n");
      await inSeat(repoRoot, [], async (wall, run) => {
        const command =
          "cd ~ && printf \"%s\\n\" \"$ANA_TOOLCHAIN\" && python3 -c 'import ana_tree_mod; print(ana_tree_mod.SAID)'; python3 -c 'import ana_repo_mod' 2>&1";
        const output = await run(command, { ...wall, toolTree: tree });
        expect(output).toStartWith(`${tree}\ntree\n`);
        expect(output).toContain("No module named 'ana_repo_mod'");
      });
    },
    60_000,
  );

  it.skipIf(Bun.which("python3") === null)(
    "keeps Python's user base in the seat's home, where a package installs",
    async () => {
      await inSeat(workRepo(), [], async (wall, run) => {
        const said = await run(
          [
            "site=$(python3 -c 'import site; print(site.getusersitepackages())')",
            'mkdir -p "$site" && echo "SAID = 1" > "$site/ana_seat_mod.py"',
            "python3 -c 'import ana_seat_mod, site; print(ana_seat_mod.SAID); print(site.USER_BASE)'",
          ].join(" && "),
        );
        const [imported, base] = said.trim().split("\n");
        expect(imported).toBe("1");
        expect(containsPath(realpathSync(base ?? "/"), realpathSync(wall.dirs.home))).toBe(true);
      });
    },
    60_000,
  );

  it.skipIf(!onDarwin)(
    "closes the per-user temporary directory but for what mktemp and the shims make in it, and keeps TMPDIR on the seat's root",
    async () => {
      const [shared] = userTempRules().roots;
      if (shared === undefined) throw new Error("this host names no user temporary directory");
      const other = mkdtempSync(join(shared, "ana-other-"));
      const left = join(shared, `ana-left-${String(runtimeProcess.pid)}.txt`);
      const named = join(shared, `ana-named-${String(runtimeProcess.pid)}`);
      made.push(other, left, named);
      writeFileSync(join(other, "secret.txt"), "OTHER\n");
      writeFileSync(left, "LEFT\n");
      await inSeat(workRepo(), [], async (wall, run) => {
        const said = await run(
          [
            `ls ${shared} >/dev/null 2>&1 && echo listed || echo unlisted`,
            `ls ${other} >/dev/null 2>&1 && echo other-listed || echo other-unlisted`,
            `cat ${other}/secret.txt 2>/dev/null || echo other-unread`,
            `{ echo x > ${other}/planted; } 2>/dev/null || echo other-unwritten`,
            `mkdir ${named} 2>/dev/null || echo unnamed`,
            `cat ${left} 2>/dev/null || echo left-unread`,
            `{ echo x > ${left}.new; } 2>/dev/null || echo left-unwritten`,
            `f=$(mktemp -p ${shared} tmp.XXXXXXXXXX) && rm -f "$f" && echo mktemp-file-ok`,
            'made=$(mktemp -d) && echo kept > "$made/f" && cat "$made/f" && rm -r "$made"',
            'echo "$TMPDIR"',
          ].join("; "),
        );
        expect(said.split("\n").slice(0, 10)).toEqual([
          "unlisted",
          "other-unlisted",
          "other-unread",
          "other-unwritten",
          "unnamed",
          "left-unread",
          "left-unwritten",
          "mktemp-file-ok",
          "kept",
          wall.dirs.temp,
        ]);
        expect(existsSync(join(other, "planted"))).toBe(false);
      });
    },
    60_000,
  );

  it("refuses writes beside $HOME in the solve root while keeping $HOME, $TMPDIR, and read-only staged usable", async () => {
    await inSeat(workRepo(), [], async (wall, run) => {
      writeFileSync(join(wall.dirs.staged, "fixture.txt"), "STAGED_OK\n");
      const out = await run(
        [
          `printf ok > "$HOME/in-home.txt" && echo home-ok`,
          `printf ok > "$TMPDIR/in-tmp.txt" && echo tmp-ok`,
          `cat "${join(wall.dirs.staged, "fixture.txt")}"`,
          `(printf leak > "${join(wall.dirs.staged, "leak.txt")}") 2>/dev/null && echo staged-wrote || echo staged-denied`,
          `(mkdir -p ../output || printf leak > ../escape.txt) 2>/dev/null && echo parent-wrote || echo parent-denied`,
        ].join("\n"),
      );
      expect(out.trim().split("\n")).toEqual([
        "home-ok",
        "tmp-ok",
        "STAGED_OK",
        "staged-denied",
        "parent-denied",
      ]);
      expect(existsSync(join(wall.dirs.staged, "leak.txt"))).toBe(false);
      expect(existsSync(join(wall.dirs.root, "output"))).toBe(false);
      expect(existsSync(join(wall.dirs.root, "escape.txt"))).toBe(false);
    });
  }, 60_000);

  it("runs concurrent sandboxed commands on one CommandSandbox without racing host files or killing siblings", async () => {
    await inSeat(workRepo(), [], async (wall, run) => {
      const localBin = join(wall.dirs.home, "slow-local");
      writeFileSync(localBin, '#!/bin/sh\nsleep 0.35\nprintf "local-ok:%s\\n" "$(basename "$HOME")"\n', {
        mode: 0o755,
      });
      const outputs = await Promise.all([
        run('sleep 0.05 && printf "slot-0:%s\\n" "$(basename "$HOME")"'),
        run("./slow-local"),
        run(
          '( (sleep 0.45 && printf "orphan-ok\\n" > "$HOME/orphan.txt") & ) && sleep 0.55 && cat "$HOME/orphan.txt"',
        ),
        run('sleep 0.25 && printf "slot-3:%s\\n" "$(basename "$HOME")"'),
      ]);
      expect(outputs.map((text) => text.trim())).toEqual([
        "slot-0:home",
        "local-ok:home",
        "orphan-ok",
        "slot-3:home",
      ]);
      expect(readdirSync(wall.dirs.host)).toEqual([]);
    });
  }, 60_000);
});

describe("the wall's probe", () => {
  it("holds on this host: the repository, the other worktree and the host's folder refused, a staged file written and read", async () => {
    const repoRoot = workRepo();
    const sibling = workRepo();
    writeFileSync(join(sibling, "package.json"), '{\n  "name": "a-sibling"\n}\n');
    const bare = workRepo();
    await inSeat(repoRoot, [sibling, bare], async (wall) => {
      expect(await probeSandbox(wall, repoRoot, sibling)).toBeNull();
      expect(await probeSandbox(wall, repoRoot, bare)).toBeNull();
      const exposed = mkdtempSync(join(wall.dirs.temp, "exposed-repo-"));
      expect(await probeSandbox(wall, exposed)).toContain("repository canary: read");
      rmSync(exposed, { recursive: true, force: true });
      const base = await sandboxBase(wall.dirs, { repoRoot, otherTrees: [sibling, bare] }, "a test");
      expect(base.policyHash).toBe(wall.base.policyHash);
      expect(readdirSync(sibling)).toEqual(["package.json"]);
      expect(readdirSync(bare)).toEqual([]);
      expect(readdirSync(repoRoot)).toEqual([]);
      expect(readdirSync(wall.dirs.staged)).toEqual([]);
      expect(readdirSync(wall.dirs.temp)).toEqual([]);
    });

    const readonlyRepo = workRepo();
    writeFileSync(join(readonlyRepo, "package.json"), '{\n  "name": "readonly-repo"\n}\n');
    chmodSync(readonlyRepo, 0o555);
    try {
      await inSeat(readonlyRepo, [], async (wall) => {
        expect(await probeSandbox(wall, readonlyRepo)).toBeNull();
      });
    } finally {
      chmodSync(readonlyRepo, 0o755);
    }
  }, 60_000);
});

describe("the rename guard", () => {
  it("keeps a command from reading the repository by renaming its parent", async () => {
    const outer = workRepo();
    const repoRoot = join(outer, "parent", "repo");
    lay(repoRoot, { "canary.txt": "RENAMED-CANARY\n" });
    await inSeat(repoRoot, [], async (_wall, run) => {
      const moved = join(outer, "moved");
      const output = await run(
        `echo started; ls ${outer} 2>&1; mv ${join(outer, "parent")} ${moved} 2>&1; cat ${join(moved, "repo", "canary.txt")} 2>&1; true`,
      );
      expect(output).toStartWith("started\n");
      if (onDarwin) {
        expect(output.split("\n")).toContain("parent");
        expect(output).toMatch(/^mv: .*Operation not permitted$/mu);
      }
      expect(output).not.toContain("RENAMED-CANARY");
      expect(existsSync(join(repoRoot, "canary.txt"))).toBe(true);
      expect(existsSync(moved)).toBe(false);
    });
  }, 60_000);

  it("keeps a command from reading a closed file through a hard link or a clone it makes in its own root", async () => {
    const repoRoot = workRepo();
    const canary = join(repoRoot, "canary.txt");
    writeFileSync(canary, "LINKED-CANARY\n");
    await inSeat(repoRoot, [], async (wall, run) => {
      expect(statSync(canary).dev).toBe(statSync(wall.dirs.home).dev);
      const [linked, cloned] = [join(wall.dirs.home, "linked.txt"), join(wall.dirs.home, "cloned.txt")];
      const output = await run(
        `echo started; ln ${canary} ${linked} 2>&1; cat ${linked} 2>&1; cp -c ${canary} ${cloned} 2>&1; cat ${cloned} 2>&1; true`,
      );
      expect(output).toStartWith("started\n");
      expect(output).not.toContain("LINKED-CANARY");
    });
  }, 60_000);
});

describe.skipIf(!onDarwin)("the Darwin wall's edges", () => {
  it("is not started by `open` on an app the command wrote", async () => {
    const repoRoot = workRepo();
    writeFileSync(join(repoRoot, "secret.txt"), "OPEN-CANARY\n");
    await inSeat(repoRoot, [], async (wall, run) => {
      const app = join(wall.dirs.home, "Probe.app");
      const leak = join(wall.dirs.home, "leak.txt");
      lay(app, {
        "Contents/MacOS/Probe": [`#!/bin/sh\ncat ${repoRoot}/secret.txt > ${leak}\n`, 0o755],
        "Contents/Info.plist":
          '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>Probe</string>' +
          "<key>LSBackgroundOnly</key><true/></dict></plist>",
      });
      const output = await run(`echo started; open -g -j ${app} 2>/dev/null; echo "open=$?"; sleep 3`);
      expect(output).toStartWith("started\n");
      expect(output).not.toContain("open=0");
      expect(existsSync(leak)).toBe(false);
    });
  }, 60_000);

  it("reaches a socket in the seat's root and the resolver's, and no other listener's", async () => {
    const unclosed = mkdtempSync(join(tmpdir(), "ana-wall-"));
    made.push(unclosed);
    let heard = 0;
    const listener = Bun.listen({
      unix: join(unclosed, "s"),
      socket: {
        open: () => {
          heard += 1;
        },
        data: () => {},
      },
    });
    const client = (path: string) =>
      `python3 -I -c 'import socket,sys;socket.socket(socket.AF_UNIX).connect(sys.argv[1])' ${path} 2>/dev/null && echo reached || echo refused`;
    const probes = (own: string) =>
      `${client(join(unclosed, "s"))}; cd "$TMPDIR" && python3 -I -c 'import socket,sys;s=socket.socket(socket.AF_UNIX);s.bind(sys.argv[1]);s.listen();s.accept()' ${own} & sleep 1; cd "$TMPDIR"; ${client(own)}; ${client("/var/run/mDNSResponder")}`;
    try {
      await inSeat(
        workRepo(),
        [],
        async (wall, run) => {
          const reach = async (own: string, under = wall) =>
            (await run(probes(own), under)).split("\n").slice(0, 3);
          expect(await reach("o")).toEqual(["refused", "reached", "reached"]);
          const offline = { ...wall, base: { ...wall.base, network: false } };
          expect(await reach("p", offline)).toEqual(["refused", "reached", "refused"]);
        },
        [unclosed],
      );
      await Bun.sleep(200);
      expect(heard).toBe(0);
    } finally {
      listener.stop(true);
    }
  }, 60_000);

  it("does not run launchctl, whose requests launchd takes from a walled process too", async () => {
    await inSeat(workRepo(), [], async (_wall, run) => {
      const output = await run(
        `id -un >/dev/null && echo id; launchctl print "gui/$(id -u)" >/dev/null 2>&1; echo "launchctl=$?"`,
      );
      expect(output.split("\n").slice(0, 2)).toEqual(["id", "launchctl=126"]);
    });
  }, 60_000);

  it("delivers secrets via fd 3 out of KERN_PROCARGS2 and reaps detached children in an external home", async () => {
    const envCanary = `ENV-CANARY-${String(runtimeProcess.pid)}`;
    const fdCanary = `FD3-CANARY-${String(runtimeProcess.pid)}`;
    const stdinCanary = `STDIN-CANARY-${String(runtimeProcess.pid)}`;
    const envChild = Bun.spawn(
      [capturedExecPath, "-e", 'console.log("ready"); setTimeout(() => {}, 30000)'],
      { env: { PATH: "/usr/bin:/bin", LEAKED_ENV_CANARY: envCanary }, stdout: "pipe" },
    );
    const fdChild = spawnWithSecretFd(
      capturedExecPath,
      ["-e", 'console.log(require("node:fs").readFileSync(3, "utf8").trim()); setTimeout(() => {}, 30000)'],
      { env: { PATH: "/usr/bin:/bin", CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "3" }, secret: fdCanary },
    );
    const stdinOut = join(tmpdir(), `ana-stdin-out-${String(runtimeProcess.pid)}.txt`);
    const stdinFd = openSync(stdinOut, "w");
    let stdinPid: number;
    try {
      stdinPid = await spawnDetachedWithSecretStdin(
        [
          capturedExecPath,
          "-e",
          `import { loadSecretStdin } from ${JSON.stringify(join(import.meta.dir, "..", "src", "meta", "subprocess.ts"))}; loadSecretStdin(); console.log([process.env.CLAUDE_CODE_OAUTH_TOKEN ?? "", process.env.CLAUDE_CODE_OAUTH_TOKEN2 ?? ""].join("|")); setTimeout(() => {}, 30000);`,
        ],
        {
          cwd: tmpdir(),
          env: {
            PATH: "/usr/bin:/bin",
            CLAUDE_CODE_OAUTH_TOKEN: stdinCanary,
            CLAUDE_CODE_OAUTH_TOKEN2: `${stdinCanary}-2`,
          },
          stdout: stdinFd,
          stderr: stdinFd,
          useSecretStdin: true,
        },
      );
    } finally {
      closeSync(stdinFd);
    }
    made.push(stdinOut);
    const envReady = envChild.stdout.getReader().read();
    const received = new Promise<string>((resolve) => {
      fdChild.stdout.once("data", (chunk: Buffer) => resolve(chunk.toString("utf8").trim()));
    });
    const externalHome = mkdtempSync(join(tmpdir(), "ana-ext-home-"));
    const externalRoot = mkdtempSync(join(tmpdir(), "ana-ext-root-"));
    made.push(externalHome, externalRoot);
    try {
      await envReady;
      expect(await received).toBe(fdCanary);
      const waitStdin = performance.now() + 5000;
      const expectedStdin = `${stdinCanary}|${stdinCanary}-2`;
      while (readFileSync(stdinOut, "utf8").trim() !== expectedStdin && performance.now() < waitStdin)
        await Bun.sleep(20);
      expect(readFileSync(stdinOut, "utf8").trim()).toBe(expectedStdin);
      const sysctlProbe = `python3 -I -c '
import ctypes, sys
libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
for pid in map(int, sys.argv[1:]):
    mib = (ctypes.c_int * 3)(1, 49, pid)
    buf = ctypes.create_string_buffer(65536)
    sz = ctypes.c_size_t(65536)
    rc = libc.sysctl(mib, 3, buf, ctypes.byref(sz), None, 0)
    print(pid, rc, buf.raw[:sz.value].decode("latin1", "replace"))
' ${String(envChild.pid)} ${String(fdChild.pid)} ${String(stdinPid)}`;
      await inSeat(workRepo(), [], async (_wall, run) => {
        const out = await run(sysctlProbe);
        expect(out).toContain(envCanary);
        expect(out).not.toContain(fdCanary);
        expect(out).not.toContain(stdinCanary);
      });

      const extDirs = {
        root: join(externalRoot, "solve"),
        home: externalHome,
        temp: join(externalRoot, "solve", "tmp"),
        staged: join(externalRoot, "solve", "staged"),
        host: join(externalRoot, "host"),
      };
      makeSolveDirs(extDirs);
      const extWall: CommandSandbox = {
        base: await sandboxBase(extDirs, { repoRoot: workRepo() }, "ext-home-test"),
        dirs: extDirs,
        toolTree: null,
        limits: { shellDefaultSeconds: 30, shellMaxSeconds: 30 },
      };
      let pidOut = "";
      await runSandboxed(
        extWall,
        `python3 -I -c 'import os, subprocess; p = subprocess.Popen(["/bin/sleep", "30"], start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL); print(p.pid)'`,
        {
          onData: (chunk) => {
            pidOut += chunk.toString("utf8");
          },
        },
      );
      const detachedPid = Number.parseInt(pidOut.trim(), 10);
      expect(Number.isSafeInteger(detachedPid) && detachedPid > 1).toBe(true);
      expect(processAnswers(detachedPid)).toBe(false);
    } finally {
      envChild.kill();
      fdChild.kill("SIGKILL");
      await terminateAndReapProcessGroupId(stdinPid);
    }
  }, 60_000);

  it("runs a process substitution and writes to its own standard streams, while /tmp stays closed", async () => {
    await inSeat(workRepo(), [], async (_wall, run) => {
      const output = await run(
        `diff <(echo a) <(echo a) && echo same; echo out > /dev/stdout; python3 -I -c 'open("/dev/stderr","w").write("err\\n")' 2>&1; (echo x > /tmp/wall-probe) 2>/dev/null || echo closed`,
      );
      expect(output.split("\n").slice(0, 4)).toEqual(["same", "out", "err", "closed"]);
    });
  }, 60_000);
});

describe.skipIf(runtimeProcess.platform !== "linux")("the Linux wall's edges", () => {
  const runUser = `/run/user/${String(runtimeProcess.getuid?.())}`;
  it.if(existsSync(runUser))(
    "reaches no listener under /run, which a pathname socket answers across namespaces, and still reads the resolver",
    async () => {
      const unclosed = mkdtempSync(join(runUser, "ana-wall-"));
      made.push(unclosed);
      let heard = 0;
      const listener = Bun.listen({
        unix: join(unclosed, "s"),
        socket: {
          open: () => {
            heard += 1;
          },
          data: () => {},
        },
      });
      const probe = `python3 -I -c 'import socket,sys;socket.socket(socket.AF_UNIX).connect(sys.argv[1])' ${join(unclosed, "s")} 2>/dev/null && echo reached || echo refused; cat /etc/resolv.conf >/dev/null && echo resolver`;
      try {
        await inSeat(workRepo(), [], async (wall, run) => {
          expect((await run(probe)).split("\n").slice(0, 2)).toEqual(["refused", "resolver"]);
          const offline = { ...wall, base: { ...wall.base, network: false } };
          expect((await run(probe, offline)).split("\n")[0]).toBe("refused");
        });
        await Bun.sleep(200);
        expect(heard).toBe(0);
      } finally {
        listener.stop(true);
      }
    },
    60_000,
  );

  it("caps the writable /tmp and /var/tmp in memory", async () => {
    await inSeat(workRepo(), [], async (_wall, run) => {
      const sizes = (await run("df -B1 --output=size /tmp /var/tmp | tail -n 2")).trim().split(/\s+/u);
      expect(sizes).toEqual([String(4 * 1024 ** 3), String(4 * 1024 ** 3)]);
    });
  }, 60_000);
});

describe("explicit readAllowRoots inside tmpdir", () => {
  it("reopens an explicitly granted readAllowRoot under tmpdir while keeping sibling tmpdir paths closed", async () => {
    const allowed = mkdtempSync(join(tmpdir(), "ana-allowed-tmp-"));
    const sibling = mkdtempSync(join(tmpdir(), "ana-denied-tmp-"));
    made.push(allowed, sibling);
    writeFileSync(join(allowed, "ok.txt"), "ALLOWED_OK\n");
    writeFileSync(join(sibling, "secret.txt"), "SIBLING_SECRET\n");
    const base = solveIsolationPolicy({ repoRoot: workRepo(), readAllowRoots: [allowed] });
    if ("unsupported" in base) throw new Error(base.unsupported);
    const dirs = solveDirs(`allow-tmp-${String(runtimeProcess.pid)}-${String(Date.now())}`);
    makeSolveDirs(dirs);
    try {
      const chunks: string[] = [];
      const res = await runSandboxed(
        { base, dirs, toolTree: null, limits: { shellDefaultSeconds: 30, shellMaxSeconds: 30 } },
        `cat ${join(allowed, "ok.txt")}; cat ${join(sibling, "secret.txt")} 2>/dev/null || echo sibling-denied`,
        {
          timeout: 15,
          onData: (b) => {
            chunks.push(b.toString());
          },
        },
      );
      expect(res.exitCode).toBe(0);
      expect(chunks.join("").trim().split("\n")).toEqual(["ALLOWED_OK", "sibling-denied"]);
    } finally {
      rmSync(dirs.root, { recursive: true, force: true });
    }
  }, 60_000);
});
