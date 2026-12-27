import { solveIsolationPolicy } from "../src/sandbox/isolation.ts";
import { describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { runtimeProcess } from "../src/meta/process.ts";
import { basename, dirname, join } from "../src/meta/path.ts";
import {
  type CommandSandbox,
  heldSeconds,
  makeSolveDirs,
  networkReach,
  type NetworkReach,
  runSandboxed,
  UNREACHED_MS,
} from "../src/tools/command.ts";
import { claimRoot, hostScratch, releaseRoot, solveDirs } from "../src/sandbox/policy.ts";
import { toolchainTemp } from "./helpers/toolchain-temp.ts";
import { CLOSED, osIsolationSupport } from "./helpers/wall.ts";

async function inSeat(
  repoRoot: string,
  use: (wall: CommandSandbox) => Promise<void>,
  options: {
    otherTrees?: string[];
    readAllowRoots?: readonly string[];
    limits?: CommandSandbox["limits"];
  } = {},
) {
  const dirs = solveDirs(`command-${crypto.randomUUID()}`);
  const release = await claimRoot(dirs.root);
  try {
    makeSolveDirs(dirs);
    const base = solveIsolationPolicy({
      repoRoot,
      otherTrees: options.otherTrees ?? [],
      ...(options.readAllowRoots === undefined ? {} : { readAllowRoots: options.readAllowRoots }),
    });
    if ("unsupported" in base) throw new Error(`this host cannot run the isolation: ${base.unsupported}`);
    await use({
      base,
      dirs,
      toolTree: null,
      limits: options.limits ?? { shellDefaultSeconds: 30, shellMaxSeconds: 30 },
    });
  } finally {
    await release();
  }
}

async function run(wall: CommandSandbox, command: string, stage?: (into: string) => void, timeout?: number) {
  let output = "";
  const onData = (data: Buffer) => {
    output += data.toString("utf8");
  };
  const result = await runSandboxed(wall, command, { onData, timeout, stage });
  return { exitCode: result.exitCode, output };
}

const beating = (name: string) =>
  `sh -c 'i=0; while :; do i=$((i+1)); echo $i > "$HOME/${name}"; sleep 0.05; done'`;

async function stillBeats(beat: string): Promise<boolean> {
  const count = () => (existsSync(beat) ? readFileSync(beat, "utf8") : "");
  await Bun.sleep(100);
  const before = count();
  await Bun.sleep(400);
  return count() !== before;
}

describe.concurrent("a solve's walled commands", () => {
  it.skipIf(!osIsolationSupport().ok)(
    "keep the home, drop each command's folder, and read neither the host folder, the repository nor a reader's home",
    async () => {
      const repoRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-command-repo-")));
      writeFileSync(join(repoRoot, "secret"), "repo-canary");
      const reader = realpathSync.native(hostScratch("claude-cli-reader-"));
      writeFileSync(join(reader, "session"), "reader-canary");
      try {
        await inSeat(
          repoRoot,
          async (wall) => {
            const { dirs } = wall;
            writeFileSync(join(dirs.host, "config"), "host-canary");

            const first = await run(wall, 'echo kept > "$HOME/note" && pwd && cat staged', (into) =>
              writeFileSync(join(into, "staged"), "staged-input"),
            );
            expect(first.exitCode).toBe(0);
            expect(first.output).toContain("staged-input");
            const firstFolder = first.output.split("\n")[0] ?? "";

            const second = await run(wall, `cat "$HOME/note"; ls ${JSON.stringify(firstFolder)} 2>&1; true`);
            expect(second.output).toContain("kept");
            expect(second.output).toContain("No such file");

            const host = await run(wall, `cat ${JSON.stringify(join(dirs.host, "config"))} 2>&1; true`);
            expect(host.output).not.toContain("host-canary");
            const repo = await run(wall, `cat ${JSON.stringify(join(repoRoot, "secret"))} 2>&1; true`);
            expect(repo.output).not.toContain("repo-canary");
            const read = await run(wall, `cat ${JSON.stringify(join(reader, "session"))} 2>&1; true`);
            expect(read.output).toContain(CLOSED);

            for (const [name, command] of [
              ["left", `nohup ${beating("left")} >/dev/null 2>&1 &`],
              ["apart", `set -m; ${beating("apart")} >/dev/null 2>&1 &`],
              ["away", `cd / && nohup ${beating("away")} >/dev/null 2>&1 &`],
              ["below", `cd / && (set -m; ${beating("below")} >/dev/null 2>&1 & wait) >/dev/null 2>&1 &`],
            ] as const) {
              const left = await run(wall, command);
              expect(left.exitCode).toBe(0);
              expect(await stillBeats(join(dirs.home, name))).toBe(false);
            }

            await expect(run(wall, "sleep 5")).rejects.toThrow("timeout:1");
            await expect(run(wall, "sleep 5", undefined, 60)).rejects.toThrow("timeout:2");
            await expect(run(wall, `set -m; ${beating("cut")} & wait`)).rejects.toThrow("timeout:1");
            expect(await stillBeats(join(dirs.home, "cut"))).toBe(false);

            const slow = run(
              wall,
              'touch "$HOME/ready"; until test -f "$HOME/done"; do sleep 0.01; done; echo slow-done',
              undefined,
              2,
            );
            const observe = async () => {
              const fast = await run(
                wall,
                `until test -f "$HOME/ready"; do sleep 0.01; done
                nohup ${beating("overlap")} >/dev/null 2>&1 & pid=$!
                until test -s "$HOME/overlap"; do sleep 0.01; done
                kill -0 "$pid" && echo fast-done`,
                undefined,
                2,
              );
              expect([fast.exitCode, fast.output.trim()]).toEqual([0, "fast-done"]);
              expect(await stillBeats(join(dirs.home, "overlap"))).toBe(false);
            };
            const [slowOut] = await Promise.all([
              slow,
              observe().finally(() => writeFileSync(join(dirs.home, "done"), "")),
            ]);
            expect([slowOut.exitCode, slowOut.output.trim()]).toEqual([0, "slow-done"]);
          },
          { limits: { shellDefaultSeconds: 1, shellMaxSeconds: 2 } },
        );
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
        await releaseRoot(reader);
      }
    },
    60_000,
  );

  it.skipIf(!osIsolationSupport().ok)(
    "read, list and write nothing of another campaign's seat running beside them, nor a verifier's cell",
    async () => {
      const repoRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-command-two-")));
      const cell = hostScratch("cell-");
      writeFileSync(join(cell, "hidden.json"), "cell-canary");
      const tries = (theirs: CommandSandbox["dirs"]) =>
        [
          `cat ${JSON.stringify(join(theirs.home, "note"))} 2>/dev/null || echo home-refused`,
          `cat ${JSON.stringify(join(theirs.host, "config"))} 2>/dev/null || echo host-refused`,
          `ls ${JSON.stringify(dirname(theirs.root))} 2>/dev/null | grep -F ${JSON.stringify(basename(theirs.root))} || echo listing-refused`,
          `readlink ${JSON.stringify(`${theirs.root}.owner`)} 2>/dev/null || echo claim-refused`,
          `touch ${JSON.stringify(join(theirs.home, "planted"))} 2>/dev/null || echo write-refused`,
          `cat ${JSON.stringify(join(cell, "hidden.json"))} 2>/dev/null || echo cell-refused`,
          'cat "$HOME/note"',
        ].join("; ");
      const refused =
        "home-refused\nhost-refused\nlisting-refused\nclaim-refused\nwrite-refused\ncell-refused\n";
      try {
        await inSeat(repoRoot, async (first) => {
          await inSeat(repoRoot, async (second) => {
            for (const [wall, canary] of [
              [first, "first-canary"],
              [second, "second-canary"],
            ] as const) {
              writeFileSync(join(wall.dirs.home, "note"), `${canary}\n`);
              writeFileSync(join(wall.dirs.host, "config"), canary);
            }
            const [one, other] = await Promise.all([
              run(first, tries(second.dirs)),
              run(second, tries(first.dirs)),
            ]);
            expect(one.output).toBe(`${refused}first-canary\n`);
            expect(other.output).toBe(`${refused}second-canary\n`);
            expect(existsSync(join(first.dirs.home, "planted"))).toBe(false);
            expect(existsSync(join(second.dirs.home, "planted"))).toBe(false);
          });
        });
      } finally {
        await releaseRoot(cell);
        rmSync(repoRoot, { recursive: true, force: true });
      }
    },
    60_000,
  );

  it("refuse a command the repository, its other worktree and the host's folder in the seat, and let it write and read its own", async () => {
    const repoRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-command-reads-")));
    writeFileSync(join(repoRoot, "secret"), "repo-canary");
    const sibling = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-command-sibling-")));
    writeFileSync(join(sibling, "package.json"), '{ "name": "sibling-canary" }');
    try {
      await inSeat(
        repoRoot,
        async (wall) => {
          const { dirs } = wall;
          const read = await run(
            wall,
            [
              `cat ${join(repoRoot, "secret")} 2>/dev/null || echo repo-refused`,
              `cat ${join(sibling, "package.json")} 2>/dev/null || echo sibling-refused`,
              `echo x 2>/dev/null > ${join(dirs.staged, "made")} || echo kept-refused`,
              `ln -s / ${join(dirs.staged, "link")} 2>/dev/null || echo link-refused`,
              `rmdir ${dirs.staged} 2>/dev/null || echo removal-refused`,
              "echo own-canary > own && cat own",
            ].join("; "),
          );
          expect(read.output).toBe(
            "repo-refused\nsibling-refused\nkept-refused\nlink-refused\nremoval-refused\nown-canary\n",
          );
        },
        { otherTrees: [sibling] },
      );
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(sibling, { recursive: true, force: true });
    }
  }, 60_000);

  it("keep campaign exam-shared sealed from Builder while Examiner can read it", async () => {
    const repoRoot = toolchainTemp("ana-command-exam-shared-repo");
    const examShared = join(repoRoot, ".ana", "d2", "camp", "exam-shared");
    const sealedFile = join(examShared, "practice", "SEALED.json");
    mkdirSync(join(examShared, "practice"), { recursive: true });
    writeFileSync(sealedFile, '{"taskId":"SEALED","note":"sealed-canary"}');
    try {
      await inSeat(repoRoot, async (wall) => {
        const denied = await run(
          wall,
          `cat ${JSON.stringify(sealedFile)} 2>/dev/null && echo leaked || echo sealed-refused`,
        );
        expect(denied.output).toBe("sealed-refused\n");
        expect(denied.output).not.toContain("sealed-canary");
        expect(existsSync(join(wall.dirs.staged, "exam-shared"))).toBe(false);
      });
      await inSeat(
        repoRoot,
        async (wall) => {
          const allowed = await run(wall, `cat ${JSON.stringify(sealedFile)}`);
          expect(allowed.exitCode).toBe(0);
          expect(allowed.output).toContain("sealed-canary");
        },
        { readAllowRoots: [examShared] },
      );
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  }, 60_000);

  it("tell uv that no project lies above the home, and keep the rest of that folder closed", async () => {
    const repoRoot = toolchainTemp("ana-command-uv-repo");
    const tmpCanary = join(tmpdir(), `ana-uv-canary-${crypto.randomUUID()}`);
    writeFileSync(tmpCanary, "tmp-canary");
    try {
      await inSeat(repoRoot, async (wall) => {
        writeFileSync(join(wall.dirs.root, "host-note"), "host-canary");
        for (const path of [".venv", "pyproject.toml", "uv.toml"].flatMap((name) => [
          `../${name}`,
          `../../${name}`,
          `../../../${name}`,
        ])) {
          expect((await run(wall, `ls -ld ${path}`)).output, path).toContain("No such file or directory");
        }
        expect((await run(wall, "cat ../../../pyproject.toml")).output).toContain(
          "No such file or directory",
        );
        const closed = await run(
          wall,
          [
            `cat ../host-note; echo "host:$?"`,
            `cat ${JSON.stringify(tmpCanary)}; echo "tmp:$?"`,
            `echo x > ../uv.toml; echo "parent:$?"`,
            `echo x > ../../../uv.toml; echo "top:$?"`,
          ].join("; "),
        );
        expect(closed.output).not.toContain("tmp-canary");
        expect(closed.output).not.toContain("tmp:0");
        if (runtimeProcess.platform === "darwin") {
          expect(closed.output).not.toContain("host-canary");
          expect(closed.output).not.toContain("host:0");
          expect(closed.output).not.toContain("parent:0");
          expect(closed.output).not.toContain("top:0");
        }
        expect(existsSync(join(wall.dirs.root, "uv.toml"))).toBe(false);
        expect(existsSync(join(tmpdir(), "uv.toml"))).toBe(false);
      });
    } finally {
      rmSync(tmpCanary, { force: true });
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it("refuse a command a signal to a process outside its wall, and let it signal its own", async () => {
    const repoRoot = toolchainTemp("ana-command-signal-repo");
    const outside = Bun.spawn(["sleep", "60"], { stdout: "ignore", stderr: "ignore" });
    try {
      await inSeat(repoRoot, async (wall) => {
        const sent = await run(
          wall,
          [
            `kill -0 ${String(outside.pid)} 2>/dev/null && echo outside-reached || echo outside-refused`,
            "sleep 5 & kill $! && echo own-signalled",
          ].join("; "),
        );
        expect(sent.output).toBe("outside-refused\nown-signalled\n");
        expect(outside.exitCode).toBeNull();
      });
    } finally {
      outside.kill();
      await outside.exited;
      rmSync(repoRoot, { recursive: true, force: true });
    }
  }, 60_000);

  it("refuse a command a stored pack by the pack's path, which no folder's name stands in for", async () => {
    const repoRoot = toolchainTemp("ana-command-pack-repo");
    const pack = toolchainTemp("ana-command-pack");
    const bundle = join(pack, "fixture", "workspace");
    const hidden = join(bundle, "correctness-model", "expected.json");
    mkdirSync(dirname(hidden), { recursive: true });
    writeFileSync(hidden, "pack-canary\n");
    try {
      await inSeat(repoRoot, async (wall) => {
        const readUnder = async (otherTrees: string[]) => {
          const base = solveIsolationPolicy({ repoRoot, otherTrees });
          if ("unsupported" in base) {
            throw new Error(`this host cannot run the isolation: ${base.unsupported}`);
          }
          return (await run({ ...wall, base }, `cat ${hidden} 2>/dev/null || echo pack-refused`)).output;
        };
        expect(await readUnder([pack, bundle])).toBe("pack-refused\n");
        if (runtimeProcess.platform === "darwin") expect(await readUnder([])).toBe("pack-canary\n");
      });
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(pack, { recursive: true, force: true });
    }
  }, 60_000);

  it.skipIf(runtimeProcess.platform !== "linux")(
    "give a seat a temporary directory of its own under its root, and each command a /tmp that shows nothing another left in the host's",
    async () => {
      const repoRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-command-private-tmp-")));
      const canary = join("/tmp", `ana-h1-canary-${String(runtimeProcess.pid)}`);
      writeFileSync(canary, "left by the host");
      try {
        await inSeat(repoRoot, async (wall) => {
          const { dirs } = wall;
          const first = await run(
            wall,
            `echo "$TMPDIR"; ls /tmp; cat ${canary} 2>&1 || echo unseen; echo first > /tmp/left; echo second > "$TMPDIR/left"`,
          );
          expect(first.output).toContain(join(basename(dirs.root), "tmp"));
          expect(first.output).not.toContain("left by the host");
          expect(first.output).toContain("unseen");
          const second = await run(
            wall,
            'ls /tmp; cat /tmp/left 2>/dev/null || echo gone; cat "$TMPDIR/left"',
          );
          expect(second.output).toContain("gone");
          expect(second.output).toMatch(/^second$/mu);
          expect(existsSync("/tmp/left")).toBe(false);
          expect(readFileSync(canary, "utf8")).toBe("left by the host");
        });
      } finally {
        rmSync(canary, { force: true });
        rmSync(repoRoot, { recursive: true, force: true });
      }
    },
    60_000,
  );

  it.skipIf(!osIsolationSupport().ok)(
    "keep a seat's temporary directory across its commands, and close it to every other seat",
    async () => {
      const repoRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-command-seat-tmp-")));
      try {
        await inSeat(repoRoot, async (own) => {
          await inSeat(repoRoot, async (other) => {
            const left = join(own.dirs.temp, "left");
            const planted = join(own.dirs.temp, "planted");
            const first = await run(own, 'echo "$TMPDIR"; echo own-canary > "$TMPDIR/left"');
            expect(first.output).toBe(`${own.dirs.temp}\n`);
            expect(own.dirs.temp.startsWith(`${own.dirs.root}/`)).toBe(true);
            expect((await run(own, 'cat "$TMPDIR/left"')).output).toBe("own-canary\n");
            const refused = await run(
              other,
              [
                'echo "$TMPDIR"',
                `cat ${left} 2>/dev/null || echo unread`,
                `ls ${own.dirs.temp} >/dev/null 2>&1 && echo listed || echo unlisted`,
                `test -e ${left} && echo seen || echo unseen`,
                `{ echo x > ${planted}; } 2>/dev/null || echo unwritten`,
                `mkdir ${join(own.dirs.temp, "made")} 2>/dev/null || echo unmade`,
                `rm ${left} 2>/dev/null || echo unremoved`,
                `ls ${dirname(own.dirs.root)} 2>/dev/null`,
              ].join("; "),
            );
            const [said, ...rest] = refused.output.split("\n");
            expect(said).toBe(other.dirs.temp);
            expect(rest.slice(0, 6)).toEqual([
              "unread",
              "unlisted",
              "unseen",
              "unwritten",
              "unmade",
              "unremoved",
            ]);
            expect(refused.output).not.toContain(basename(own.dirs.root));
            expect(existsSync(planted)).toBe(false);
            expect(readFileSync(left, "utf8")).toBe("own-canary\n");
          });
        });
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    },
    60_000,
  );

  it.skipIf(runtimeProcess.platform !== "darwin")(
    "close the host's /tmp and /var/tmp to a command: what another seat left there is neither read nor run, and a command leaves nothing there",
    async () => {
      const repoRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-command-closed-tmp-")));
      const canary = join("/tmp", `ana-h1-canary-${String(runtimeProcess.pid)}`);
      const program = join("/tmp", `ana-h1-program-${String(runtimeProcess.pid)}`);
      const left = join("/tmp", `ana-h1-left-${String(runtimeProcess.pid)}`);
      const kept = join("/private/var/tmp", `ana-h1-canary-${String(runtimeProcess.pid)}`);
      writeFileSync(canary, "left by the host");
      writeFileSync(program, "#!/bin/sh\necho ran\n", { mode: 0o755 });
      writeFileSync(kept, "left in var tmp");
      try {
        await inSeat(repoRoot, async (wall) => {
          const { dirs } = wall;
          const closed = await run(
            wall,
            [
              `cat ${canary} 2>/dev/null || echo unseen`,
              `${program} 2>/dev/null || echo unrun`,
              `echo x > ${left} 2>/dev/null || echo unwritten`,
              `mkdir ${left}.d 2>/dev/null || echo unmade`,
              `cat ${kept} 2>/dev/null || echo unkept`,
              `cat /var/tmp/${basename(kept)} 2>/dev/null || echo unkept`,
              `ls /private/var/tmp 2>/dev/null || echo unlisted`,
              `ls /var/tmp/ 2>/dev/null || echo unlisted`,
            ].join("; "),
          );
          expect(closed.output).not.toContain("left by the host");
          expect(closed.output).not.toContain("left in var tmp");
          expect(closed.output).not.toContain(basename(kept));
          expect(closed.output.match(/^unkept$/gmu)).toHaveLength(2);
          expect(closed.output.match(/^unlisted$/gmu)).toHaveLength(2);
          expect(closed.output).not.toMatch(/^ran$/mu);
          for (const word of ["unseen", "unrun", "unwritten", "unmade"]) {
            expect(closed.output).toContain(word);
          }
          expect(existsSync(left)).toBe(false);
          expect(existsSync(`${left}.d`)).toBe(false);
          const followed = await run(
            wall,
            "cat <<'EOF'\nheredoc\nEOF\nmktemp -d\npython3 -c 'import tempfile; print(tempfile.mkdtemp())'",
          );
          const [said, made, python] = followed.output.trim().split("\n");
          expect(said).toBe("heredoc");
          expect(made).toMatch(/^\/(?!tmp\/|private\/tmp\/)/u);
          expect(python).toContain(join(basename(dirs.root), "tmp"));
        });
      } finally {
        rmSync(canary, { force: true });
        rmSync(program, { force: true });
        rmSync(kept, { force: true });
        rmSync(repoRoot, { recursive: true, force: true });
      }
    },
    60_000,
  );

  it.skipIf(!osIsolationSupport().ok)(
    "keeps Python, make and every Bun launch in the seat's own temporary directory",
    async () => {
      const repoRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-command-temp-")));
      try {
        await inSeat(repoRoot, async (wall) => {
          const { dirs } = wall;
          const own = join(basename(dirs.root), "tmp");
          const pythonTemp = await run(wall, "python3 -c 'import tempfile; print(tempfile.mkdtemp())'");
          expect(pythonTemp.output).toContain(own);
          expect(existsSync(pythonTemp.output.trim())).toBe(true);
          const recipe = await run(wall, String.raw`printf 'all:\n\t@echo $$TMPDIR\n' > Makefile && make`);
          expect(recipe.output).toContain(own);
          const built = await run(
            wall,
            String.raw`printf '#include <stdio.h>\nint main(void){puts("built");return 0;}\n' > h.c && cc h.c -o h && ./h`,
          );
          expect(built.output).toBe("built\n");
          const probe = String.raw`const os = require("os"); const fs = require("fs"); const path = require("path");
const made = fs.mkdtempSync(path.join(os.tmpdir(), "p-")); fs.writeFileSync(path.join(made, "f"), "x");
console.log(JSON.stringify({ probe: process.argv.at(-1), said: process.env.TMPDIR, taken: os.tmpdir(), made }));`;
          const written = await run(
            wall,
            [
              `cat > probe.js <<'EOF'\n${probe}\nEOF`,
              "bun probe.js script",
              `bun -e "$(cat probe.js)" eval`,
              "sh -c 'bun probe.js shell'",
              `bun -e 'console.log(Bun.spawnSync(["bun", "probe.js", "spawned"]).stdout.toString().trim()); console.log(require("child_process").execFileSync("bun", ["probe.js", "exec"]).toString().trim())'`,
            ].join("\n"),
          );
          const rows = written.output
            .split("\n")
            .filter((row) => row.startsWith('{"probe":'))
            .map(
              (row) =>
                /* SAFETY: the filter keeps only the rows the probe printed, each one object of four strings. */ JSON.parse(
                  row,
                ) as { probe: string; said: string; taken: string; made: string },
            );
          expect(rows.map((row) => row.probe)).toEqual(["script", "eval", "shell", "spawned", "exec"]);
          for (const { said, taken, made } of rows) {
            expect(said).toContain(own);
            expect(taken).toContain(own);
            expect(made).toContain(own);
            expect(readFileSync(join(made, "f"), "utf8")).toBe("x");
          }
          const named = (await run(wall, "command -v bun")).output.trim();
          expect(realpathSync.native(named)).toBe(realpathSync.native(runtimeProcess.execPath));
        });
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    },
    60_000,
  );
});

describe.concurrent("a wall's network reach", () => {
  it.skipIf(!osIsolationSupport().ok)(
    "probes again once an unreached reading is ten minutes old, and keeps a reached one",
    async () => {
      const repoRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-command-reach-")));
      try {
        await inSeat(repoRoot, async (wall) => {
          const readings: NetworkReach[] = ["unreached", "uv", "unreached"];
          let probes = 0;
          const probe = async (): Promise<NetworkReach> => {
            const value = readings[probes] ?? "unreached";
            probes += 1;
            return value;
          };
          const at = (now: number) => networkReach(wall, { now, probe });
          expect(await at(0)).toBe("unreached");
          expect(await at(UNREACHED_MS - 1)).toBe("unreached");
          expect(probes).toBe(1);
          expect(await at(UNREACHED_MS)).toBe("uv");
          expect(await at(10 * UNREACHED_MS)).toBe("uv");
          expect(probes).toBe(2);
        });
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!osIsolationSupport().ok)(
    "starts one probe for callers that find the same unreached reading stale at once",
    async () => {
      const repoRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-command-reach-")));
      try {
        await inSeat(repoRoot, async (wall) => {
          let probes = 0;
          const probe = async (): Promise<NetworkReach> => {
            const first = probes === 0;
            probes += 1;
            return first ? "unreached" : "pip";
          };
          expect(await networkReach(wall, { now: 0, probe })).toBe("unreached");
          const batch = await Promise.all(
            [1, 2, 3, 4].map(() => networkReach(wall, { now: UNREACHED_MS, probe })),
          );
          expect(batch).toEqual(["pip", "pip", "pip", "pip"]);
          expect(probes).toBe(2);
        });
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!osIsolationSupport().ok)(
    "pins one network reach reading across a named comparison even past UNREACHED_MS, while a later comparison probes fresh",
    async () => {
      const repoRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-command-comp-reach-")));
      try {
        await inSeat(repoRoot, async (wall) => {
          let probes = 0;
          const probe = async (): Promise<NetworkReach> => {
            const first = probes === 0;
            probes += 1;
            return first ? "unreached" : "uv";
          };
          expect(await networkReach(wall, { now: 0, probe, comparison: "g-1" })).toBe("unreached");
          expect(await networkReach(wall, { now: UNREACHED_MS + 1, probe, comparison: "g-1" })).toBe(
            "unreached",
          );
          expect(probes).toBe(1);
          expect(await networkReach(wall, { now: UNREACHED_MS + 1, probe, comparison: "g-2" })).toBe("uv");
          expect(probes).toBe(2);
        });
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    },
  );

  it("honours explicit short timeouts below shellDefaultSeconds without clamping upward", () => {
    const limits = { shellDefaultSeconds: 300, shellMaxSeconds: 900 };
    expect(heldSeconds(undefined, { limits })).toEqual({ asked: 300, seconds: 300, nearEnd: false });
    expect(heldSeconds(0, { limits })).toEqual({ asked: 1, seconds: 1, nearEnd: false });
    expect(heldSeconds(50, { limits })).toEqual({ asked: 50, seconds: 50, nearEnd: false });
    expect(heldSeconds(600, { limits })).toEqual({ asked: 600, seconds: 600, nearEnd: false });
    expect(heldSeconds(5000, { limits })).toEqual({ asked: 5000, seconds: 900, nearEnd: false });
  });
});
