import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { gitText } from "../src/meta/git.ts";
import { homedir, systemType, tmpdir } from "../src/meta/os.ts";
import { capturedExecPath, capturedSpawn, processAnswers } from "../src/meta/process.ts";
import { join } from "../src/meta/path.ts";
import { afterAll, expect, it } from "bun:test";
import {
  barredFrom,
  boxOnly,
  boxVerdict,
  inBox,
  memoryKills,
  shutIn,
} from "../.claude/skills/test-code-alignment/scripts/box.ts";
import { runBunTest } from "../.claude/skills/test-code-alignment/scripts/local-runner.ts";
import { lay } from "./helpers/lay.ts";

const home = mkdtempSync(join(tmpdir(), "ana-box-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));
const MUTATE = join(import.meta.dir, "../.claude/skills/test-code-alignment/scripts/mutate.ts");

const commit = (tree: string) => {
  gitText(tree, "init", "-q");
  gitText(tree, "add", "-A");
  gitText(tree, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "tree");
};

it("keeps to a box what ends processes, deletes folders or hands either a path or a process number", () => {
  const guarded = (file: string) => boxOnly(join(import.meta.dir, ".."), [file]).has(file);
  for (const file of [
    "tools/runtime/test-suite.ts",
    "src/meta/subprocess.ts",
    "src/meta/process.ts",
    "src/meta/path.ts",
    "tools/runtime/follow.ts",
    "tools/runs/cli.ts",
    ".claude/skills/test-code-alignment/scripts/shared.ts",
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

it.skipIf(inBox())("runs plain mutants without a box, and leaves guarded ones unrun", () => {
  const tree = join(home, "tree");
  const ran = join(home, "ran");
  mkdirSync(join(tree, "test"), { recursive: true });
  for (const [name, body] of [
    ["plain", "export const plain = (n: number) => n > 0;\n"],
    [
      "ender",
      "export const ender = (n: number) => (n > 0 ? n : 0);\nexport const end = (pid: number) => process.kill(pid);\n",
    ],
  ] as const) {
    writeFileSync(join(tree, `${name}.ts`), body);
    writeFileSync(
      join(tree, `test/${name}.test.ts`),
      `import { expect, it } from "bun:test";\nimport { appendFileSync } from "node:fs";\nimport { ${name} } from "../${name}.ts";\nit("holds", () => { appendFileSync(${JSON.stringify(ran)}, "${name}\\n"); expect(Boolean(${name}(1))).toBe(true); });\n`,
    );
  }
  commit(tree);
  const run = (project: string, file: string, ...flags: readonly string[]) => {
    writeFileSync(ran, "");
    writeFileSync(join(tree, "package.json"), JSON.stringify({ name: project }));
    const suites = join(home, `${file}.json`);
    writeFileSync(suites, JSON.stringify({ [file]: [`test/${file}.test.ts`] }));
    const out = join(home, `${project}-${file}-${String(flags.length)}.jsonl`);
    const done = Bun.spawnSync(
      [capturedExecPath, MUTATE, "run", tree, `${file}.ts`, "--suites", suites].concat(
        ["--out", out, "--local", "1"],
        flags,
      ),
      { env: { ...Bun.env, ANA_CHECK_HOST: "here", ANA_HOSTS: "[]" }, stdout: "pipe", stderr: "pipe" },
    );
    return { said: done.stderr.toString(), tests: readFileSync(ran, "utf8") };
  };
  expect(run("anabasis", "plain").tests).toContain("plain\n");
  expect(run("anabasis", "plain", "--fleet").tests).toContain("plain\n");
  const refused = run("anabasis", "ender");
  expect(refused.said).toContain("ender.ts: it ends processes");
  const unrun = run("anabasis", "ender", "--fleet");
  expect(unrun.said).toMatch(/\d+ mutants stay unrun: .* no box takes part/u);
  expect(refused.tests + unrun.tests).toBe("");
  expect(run("toy", "ender").tests).toContain("ender\n");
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
    boxVerdict(1, two, two),
    boxVerdict(137, two, three),
    boxVerdict(1, two, three),
    boxVerdict(137, none, none),
  ]).toEqual([true, undefined, null, null, null]);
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
    const limits = { maxConcurrency: 1, seconds: 30, deadline: Date.now() + 30_000 };
    const { said } = await runBunTest(tree, [["leave", ["leave.test.ts"]]], limits);
    expect(said).toBe(false);
    const pid = Number(readFileSync(left, "utf8"));
    for (let waited = 0; processAnswers(pid) && waited < 2000; waited += 20) await Bun.sleep(20);
    expect([processAnswers(pid), processAnswers(ours.pid)]).toEqual([false, true]);
  } finally {
    ours.kill();
    await ours.exited;
  }
});

it.skipIf(inBox())("refuses a server outside that no login fits, or that is listed twice", () => {
  const tree = join(home, "asked");
  lay(tree, { "keep.ts": "export const keep = (n: number) => n > 0;\n" });
  writeFileSync(join(home, "none.json"), JSON.stringify({ keep: ["test/keep.test.ts"] }));
  writeFileSync(join(tree, "package.json"), JSON.stringify({ name: "anabasis" }));
  commit(tree);
  const { ANA_CHECK_HOST: _, ...env } = Bun.env;
  const said = (hosts: readonly Readonly<Record<string, string>>[], outside: typeof hosts) =>
    Bun.spawnSync(
      [capturedExecPath, MUTATE, "run", tree, "keep.ts", "--fleet"].concat(
        ["--suites", join(home, "none.json")],
        ["--out", join(home, "none.jsonl")],
      ),
      {
        env: { ...env, ANA_HOSTS: JSON.stringify(hosts), ANA_REMOTE_HOSTS: JSON.stringify(outside) },
        stdout: "pipe",
        stderr: "pipe",
      },
    ).stderr.toString();
  const peer = { name: "peer", ssh: "peer.invalid", tree: "~/x", bun: "bun" };
  for (const wrong of ["-x", "a b", ""]) {
    expect(said([], [{ ...peer, ssh: wrong }])).toContain("peer: ssh takes one destination");
  }
  expect(said([], [peer, peer])).toContain("ANA_REMOTE_HOSTS repeats peer");
  for (const twin of [
    { ...peer, name: "PEER", ssh: "other.invalid" },
    { ...peer, name: "other" },
  ]) {
    expect(said([twin], [peer])).toContain("peer: ANA_HOSTS and ANA_REMOTE_HOSTS both list it");
  }
  writeFileSync(join(tree, "package.json"), JSON.stringify({ name: "toy" }));
  expect(said([], [{ ...peer, ssh: "-x" }])).not.toContain("ANA_REMOTE_HOSTS");
});

it("leaves a command alone outside a box", () => {
  expect(shutIn(["bun", "x.ts"], ["/a"], false)).toEqual(["bun", "x.ts"]);
});

it.skipIf(systemType() !== "Linux")("shuts a run in: it ends and deletes nothing beside it", async () => {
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
});
