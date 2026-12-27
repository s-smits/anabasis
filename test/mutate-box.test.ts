import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { homedir, systemType, tmpdir } from "../src/meta/os.ts";
import { capturedExecPath, capturedSpawn, processAnswers } from "../src/meta/process.ts";
import { join } from "../src/meta/path.ts";
import { afterAll, expect, it } from "bun:test";
import {
  barredFrom,
  boxOnly,
  boxVerdict,
  memoryKills,
  shutIn,
} from "../.claude/skills/test-code-alignment/scripts/box.ts";
import { runTests } from "../.claude/skills/test-code-alignment/scripts/runner.ts";

const home = mkdtempSync(join(tmpdir(), "ana-box-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));
const HOSTS = join(import.meta.dir, "../tools/runs/host-config.ts");

it("keeps to a box what ends processes, deletes folders or hands either a path or a process number", () => {
  const guarded = (file: string) => boxOnly(join(import.meta.dir, ".."), [file]).has(file);
  for (const file of [
    "tools/runtime/test-suite.ts",
    "src/meta/subprocess.ts",
    "src/meta/process.ts",
    "src/meta/path.ts",
    "tools/runtime/follow.ts",
    "tools/runs/cli.ts",
    ".claude/skills/test-code-alignment/scripts/runner.ts",
    "src/sandbox/isolation.ts",
    "src/sandbox/linux-bwrap.ts",
    "tools/runs/retire.ts",
    "tools/runs/manage.ts",
  ]) {
    expect([file, guarded(file)]).toEqual([file, true]);
  }
  for (const file of [
    "src/examiner/prompt.ts",
    "src/sandbox/darwin-seatbelt.ts",
    "src/kernel/compare.ts",
    "src/campaign/climb.ts",
    "src/campaign/round.ts",
    "src/solver/run.ts",
    "src/agent/backends/claude-transcript.ts",
  ]) {
    expect([file, guarded(file)]).toEqual([file, false]);
  }
  const runs = (host: Parameters<typeof barredFrom>[0]) =>
    ["plain.ts", "ender.ts", "darwin-x.ts"].map(
      (file) => barredFrom(host, file, new Set(["ender.ts"])) === null,
    );
  expect([runs("box"), runs("mac"), runs("bare")]).toEqual([
    [true, true, false],
    [true, false, true],
    [true, false, false],
  ]);
});

it("reads a mutant as caught only while no memory ran out", () => {
  const events = join(home, "memory.events");
  expect(memoryKills(events)).toBeUndefined();
  writeFileSync(events, "oom 4\noom_kill 2\noom_group_kill 0\n");
  const [none, two] = [undefined, memoryKills(events)];
  writeFileSync(events, "oom 5\noom_kill 3\noom_group_kill 0\n");
  const three = memoryKills(events);
  expect([
    boxVerdict(137, two, two),
    boxVerdict(129, two, two),
    boxVerdict(1, two, two),
    boxVerdict(137, two, three),
    boxVerdict(1, two, three),
    boxVerdict(137, none, none),
  ]).toEqual([true, true, undefined, null, null, null]);
});

it("ends what a test started apart and left behind, and nothing that merely names its copy", async () => {
  const tree = join(home, "leaves");
  mkdirSync(tree);
  const wait = `await Bun.write(process.argv[2] ?? "", String(process.pid)); await Bun.sleep(60_000);`;
  writeFileSync(join(tree, "wait.ts"), wait);
  const [left, kept] = [join(tree, "left"), join(tree, "kept")];
  writeFileSync(
    join(tree, "leave.test.ts"),
    `import { expect, it } from "bun:test";\nimport { existsSync } from "node:fs";\nit("leaves one", async () => { Bun.spawn([process.execPath, process.cwd() + "/wait.ts", process.cwd() + "/left"], { detached: true, stdio: ["ignore", "ignore", "ignore"] }).unref(); while (!existsSync(${JSON.stringify(left)})) await Bun.sleep(20); expect(1).toBe(1); });\n`,
  );
  const ours = capturedSpawn([capturedExecPath, join(tree, "wait.ts"), kept], { stdout: "ignore" });
  try {
    const { said } = await runTests(tree, ["leave.test.ts"], { ms: 1000, spareMs: 20_000 });
    expect(said).toBe(false);
    const pid = Number(readFileSync(left, "utf8"));
    for (let waited = 0; processAnswers(pid) && waited < 2000; waited += 20) await Bun.sleep(20);
    expect([processAnswers(pid), processAnswers(ours.pid)]).toEqual([false, true]);
  } finally {
    ours.kill();
    await ours.exited;
  }
});

it("refuses a server outside that no login fits, or that is listed twice", () => {
  const said = (hosts: readonly Readonly<Record<string, string>>[], outside: typeof hosts) => {
    const env = { ANA_HOSTS: JSON.stringify(hosts), ANA_REMOTE_HOSTS: JSON.stringify(outside) };
    return Bun.spawnSync(
      [
        capturedExecPath,
        "-e",
        `import { remoteHostsFor } from ${JSON.stringify(HOSTS)}; remoteHostsFor(".")`,
      ],
      { env: { ...Bun.env, ...env }, stderr: "pipe" },
    ).stderr.toString();
  };
  const peer = { name: "peer", ssh: "peer.invalid", tree: "~/x", bun: "bun" };
  for (const wrong of ["-x", "a b", ""])
    expect(said([], [{ ...peer, ssh: wrong }])).toContain("peer: ssh takes one destination");
  expect(said([], [peer, peer])).toContain("ANA_REMOTE_HOSTS repeats peer");
  for (const twin of [
    { ...peer, name: "PEER", ssh: "other.invalid" },
    { ...peer, name: "other" },
  ])
    expect(said([twin], [peer])).toContain("peer: ANA_HOSTS and ANA_REMOTE_HOSTS both list it");
});

it("leaves a command alone outside a box", () => {
  expect(shutIn(["bun", "x.ts"], ["/a"], false)).toEqual(["bun", "x.ts"]);
});

const FIRST = "/proc/1/comm";
const nested = existsSync(FIRST) && readFileSync(FIRST, "utf8").trim() === "bwrap";
it.skipIf(systemType() !== "Linux" || nested)(
  "shuts a run in: it ends and deletes nothing beside it",
  async () => {
    const own = join(home, "own");
    const beside = join(home, "beside");
    for (const dir of [own, beside]) mkdirSync(dir);
    writeFileSync(join(beside, "kept"), "kept");
    const bystander = Bun.spawn(["sleep", "60"]);
    const run = (script: string) =>
      Bun.spawnSync([...shutIn(["/bin/sh", "-c", script], [own], true)], { stdout: "pipe", stderr: "pipe" });
    try {
      expect(run(`echo mine >"${own}/made"`).exitCode).toBe(0);
      expect(readFileSync(join(own, "made"), "utf8")).toBe("mine\n");
      run(`rm -rf "${beside}"; kill -9 ${String(bystander.pid)}`);
      expect(run("[ -w /var/tmp ]").exitCode).toBe(1);
      const left = join(homedir(), `.ana-box-test-${String(process.pid)}`);
      expect(run(`echo gone >"${left}" && cat "${left}"`).stdout.toString()).toBe("gone\n");
      expect(existsSync(left)).toBe(false);
      expect(await Promise.race([bystander.exited, Bun.sleep(200).then(() => "alive")])).toBe("alive");
      expect(readFileSync(join(beside, "kept"), "utf8")).toBe("kept");
      expect(run("ps -e | wc -l").stdout.toString().trim()).toMatch(/^[1-5]$/u);
    } finally {
      bystander.kill("SIGKILL");
    }
  },
);
