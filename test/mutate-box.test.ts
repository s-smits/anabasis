import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { gitText } from "../src/meta/git.ts";
import { tmpdir } from "../src/meta/os.ts";
import { capturedExecPath } from "../src/meta/process.ts";
import { join } from "../src/meta/path.ts";
import { afterAll, expect, it } from "bun:test";
import {
  boxOnly,
  boxRun,
  boxVerdict,
  inBox,
  memoryKills,
} from "../.claude/skills/test-code-alignment/scripts/box.ts";

const home = mkdtempSync(join(tmpdir(), "ana-box-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));
const MUTATE = join(import.meta.dir, "../.claude/skills/test-code-alignment/scripts/mutate.ts");

const commit = (tree: string) => {
  gitText(tree, "init", "-q");
  gitText(tree, "add", "-A");
  gitText(tree, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "tree");
};

it.skipIf(inBox())(
  "keeps to a box what ends processes or deletes folders, and what the first imports",
  () => {
    const guarded = boxOnly(join(import.meta.dir, ".."));
    for (const file of [
      "tools/runtime/test-suite.ts",
      "src/meta/subprocess.ts",
      "src/meta/process.ts",
      "src/sandbox/isolation.ts",
      "src/sandbox/linux-bwrap.ts",
      "tools/runs/retire.ts",
      "tools/runs/manage.ts",
    ]) {
      expect([file, guarded.has(file)]).toEqual([file, true]);
    }
    expect(guarded.has("src/examiner/prompt.ts")).toBe(false);
  },
);

it.skipIf(inBox())("mixes hosts with and without a box, and starts guarded mutants in a box alone", () => {
  const tree = join(home, "tree");
  const ran = join(home, "ran");
  mkdirSync(join(tree, "test"), { recursive: true });
  for (const [name, body] of [
    ["plain", "export const plain = (n: number) => n > 0;\n"],
    ["helper", "export const helper = (n: number) => n > 0;\n"],
    [
      "ender",
      'import { helper } from "./helper.ts";\nexport const ender = (n: number) => (n > 0 && helper(n) ? n : 0);\nexport const end = (pid: number) => process.kill(pid);\n',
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
    const { ANA_BOX: _, ...env } = Bun.env;
    const done = Bun.spawnSync(
      [capturedExecPath, MUTATE, "run", tree, `${file}.ts`, "--suites", suites].concat(
        ["--out", out, "--local", "1"],
        flags,
      ),
      { env: { ...env, ANA_CHECK_HOST: "here", ANA_HOSTS: "[]" }, stdout: "pipe", stderr: "pipe" },
    );
    return { said: done.stderr.toString(), tests: readFileSync(ran, "utf8") };
  };
  expect(run("anabasis", "plain").tests).toContain("plain\n");
  expect(run("anabasis", "plain", "--fleet").tests).toContain("plain\n");
  for (const file of ["ender", "helper"]) {
    const refused = run("anabasis", file);
    expect(refused.said).toContain(`${file}.ts: near code that ends processes`);
    const unrun = run("anabasis", file, "--fleet");
    expect(unrun.said).toMatch(/\d+ mutants stay unrun: .* no box takes part/u);
    expect(refused.tests + unrun.tests).toBe("");
    expect(run("toy", file).tests).toContain(`${file}\n`);
  }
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

it.skipIf(inBox())("starts no engine, and leaves out a host whose engine does not run", () => {
  const tree = join(home, "asked");
  const bin = join(home, "stopped");
  mkdirSync(tree);
  mkdirSync(bin);
  writeFileSync(join(tree, "package.json"), JSON.stringify({ name: "anabasis" }));
  writeFileSync(join(tree, "bun.lock"), "");
  mkdirSync(join(tree, "packages/ui"), { recursive: true });
  for (const name of ["package.json", "bun.lock"]) writeFileSync(join(tree, "packages/ui", name), "{}");
  const recipe = ".claude/skills/test-code-alignment/scripts/box";
  mkdirSync(join(tree, recipe), { recursive: true });
  writeFileSync(join(tree, recipe, "Dockerfile"), "FROM scratch\n");
  writeFileSync(join(tree, "keep.ts"), "export const keep = (n: number) => n > 0;\n");
  writeFileSync(join(home, "none.json"), JSON.stringify({ keep: ["test/keep.test.ts"] }));
  writeFileSync(join(bin, "podman"), `#!/bin/sh\necho "$@" >>"${bin}/calls"\nexit 1\n`, { mode: 0o755 });
  commit(tree);
  writeFileSync(join(tree, ".env.runs"), "ANA_BOX=podman\n");
  const { ANA_CHECK_HOST: _, ANA_BOX: __, ...env } = Bun.env;
  const said = (hosts: readonly Readonly<Record<string, string>>[], serving: typeof hosts = []) =>
    Bun.spawnSync(
      [capturedExecPath, MUTATE, "run", tree, "keep.ts", "--fleet"].concat(
        ["--suites", join(home, "none.json")],
        ["--out", join(home, "none.jsonl")],
      ),
      {
        env: {
          ...env,
          HOME: home,
          PATH: `${bin}:${env.PATH}`,
          ANA_HOSTS: JSON.stringify(hosts),
          ANA_REMOTE_HOSTS: JSON.stringify(serving),
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    ).stderr.toString();
  expect(said([])).toContain("the container engine asked for does not run there");
  const peer = { name: "peer", ssh: "peer.invalid", tree: "~/x", bun: "bun", box: "vmware" };
  expect(said([peer])).toContain("peer: box takes docker or podman");
  const { box: _box, ...bare } = peer;
  for (const wrong of ["-x", "a b", ""]) {
    expect(said([], [{ ...bare, ssh: wrong }])).toContain("peer: ssh takes one destination");
  }
  expect(said([], [bare, bare])).toContain("ANA_REMOTE_HOSTS repeats peer");
  for (const twin of [
    { ...bare, name: "PEER", ssh: "other.invalid" },
    { ...bare, name: "other" },
  ]) {
    expect(said([twin], [bare])).toContain("peer: ANA_HOSTS and ANA_REMOTE_HOSTS both list it");
  }
  writeFileSync(join(tree, "package.json"), JSON.stringify({ name: "toy" }));
  expect(said([], [bare])).not.toContain("ANA_REMOTE_HOSTS");
  expect(readFileSync(join(bin, "calls"), "utf8")).toBe("info\n");
});

it.each(["docker", "podman"] as const)(
  "gives a %s box its own process list and only the run's folders",
  (engine) => {
    const dir = `runs/${engine}`;
    const tree = join(home, dir);
    const shared = join(home, `${engine}-shared`);
    mkdirSync(join(tree, ".git/objects/info"), { recursive: true });
    mkdirSync(shared);
    writeFileSync(join(tree, ".git/objects/info/alternates"), `${shared}\n`);
    const bin = join(home, engine);
    mkdirSync(bin);
    writeFileSync(
      join(bin, engine),
      `#!/bin/sh\ncase "$*" in *Rootless*) echo true; exit ;; info*) printf "$SIZE"; exit ;; esac\nprintf '%s\\n' "$@" "" >>"${bin}/calls"\n`,
      { mode: 0o755 },
    );
    const script = `set -eu\n${boxRun(engine, "box:1", dir, "bun x.ts")}`;
    const start = (size: string) =>
      Bun.spawnSync(["/bin/bash", "--norc", "-c", script], {
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, ANA_SECRET: "leaked", SIZE: size },
        stdout: "pipe",
        stderr: "pipe",
      });
    for (const size of ["", "a b", "4 8GiB", "4 1", "1 8134713344", "4", "x\n4 8134713344"]) {
      const refused = start(size);
      expect([size, refused.exitCode]).toEqual([size, 1]);
      expect(refused.stderr.toString()).toContain("no size with room for a box");
    }
    expect(existsSync(join(bin, "calls"))).toBe(false);
    expect(start("4 8134713344\n9 9").exitCode).toBe(0);
    const [ended = "", started = ""] = readFileSync(join(bin, "calls"), "utf8").split("\n\n");
    expect(ended.split("\n")).toEqual(["rm", "-fv", `ana-mutate-${engine}`]);
    const words = started.split("\n");
    const mounts = words.flatMap((word, at) => (word === "-v" ? [words[at + 1]] : []));
    expect(mounts).toEqual([
      `${tree}:${tree}`,
      `${tree}-side:${tree}-side`,
      "/tmp",
      `${shared}:${shared}:ro`,
    ]);
    expect(words.join(" ")).toContain("--network none --cap-drop ALL");
    expect(words.join(" ")).toContain("--cpus 3 --memory 4067356672 --pids-limit 4096");
    expect(start("16 68719476736").exitCode).toBe(0);
    expect(readFileSync(join(bin, "calls"), "utf8").replaceAll("\n", " ")).toContain(
      "--cpus 4 --memory 8589934592 --pids-limit 4096",
    );
    expect(
      words.filter((word) => /^--(?:pid|privileged|ipc|cap-add|env-file)\b|docker\.sock|leaked/u.test(word)),
    ).toEqual([]);
    expect(words.includes("--userns=keep-id")).toBe(engine === "podman");
    expect(words.slice(-3)).toEqual(["box:1", "bun", "x.ts"]);
  },
);
