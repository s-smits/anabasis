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
import { boxRun, inBox, needsBox } from "../.claude/skills/test-code-alignment/scripts/box.ts";

const home = mkdtempSync(join(tmpdir(), "ana-box-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));
const MUTATE = join(import.meta.dir, "../.claude/skills/test-code-alignment/scripts/mutate.ts");

it.skipIf(inBox())("starts no mutant of this repository outside the box", () => {
  const tree = join(home, "tree");
  mkdirSync(join(tree, "test"), { recursive: true });
  writeFileSync(join(tree, "keep.ts"), "export const keep = (n: number) => n > 0;\n");
  writeFileSync(
    join(tree, "test/keep.test.ts"),
    `import { expect, it } from "bun:test";\nimport { appendFileSync } from "node:fs";\nimport { keep } from "../keep.ts";\nit("keeps", () => { appendFileSync("${home}/ran", "ran\\n"); expect(keep(1)).toBe(true); });\n`,
  );
  writeFileSync(join(home, "ran"), "");
  writeFileSync(join(home, "suites.json"), JSON.stringify({ keep: ["test/keep.test.ts"] }));
  const run = (name: string) => {
    writeFileSync(join(tree, "package.json"), JSON.stringify({ name }));
    const out = join(home, `${name}.jsonl`);
    const ran = Bun.spawnSync(
      [
        capturedExecPath,
        MUTATE,
        "run",
        tree,
        "keep.ts",
        "--suites",
        join(home, "suites.json"),
        "--out",
        out,
        "--local",
        "1",
      ],
      { env: { ...Bun.env, ANA_CHECK_HOST: "here" }, stdout: "pipe", stderr: "pipe" },
    );
    return { said: ran.stderr.toString(), tests: readFileSync(join(home, "ran"), "utf8") };
  };
  expect(needsBox(join(import.meta.dir, ".."))).toBe(true);
  const refused = run("anabasis");
  expect(refused.said).toContain("run only inside the box");
  expect(refused.tests).toBe("");
  expect(run("toy").tests).not.toBe("");
});

it.skipIf(inBox())("uses no host without a box asked for, nor an engine that does not run", () => {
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
  gitText(tree, "init", "-q");
  gitText(tree, "add", "-A");
  gitText(tree, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "tree");
  writeFileSync(join(tree, ".env.runs"), "ANA_BOX=podman\n");
  writeFileSync(join(bin, "ssh"), `#!/bin/sh\necho "$@" >>"${bin}/ssh-calls"\nexit 1\n`, { mode: 0o755 });
  const { ANA_CHECK_HOST: _, ANA_BOX: __, ...env } = Bun.env;
  const said = (box: string | undefined) => {
    const peer = { name: "peer", ssh: "peer.invalid", tree: "~/x", bun: "bun", box };
    const ran = Bun.spawnSync(
      [capturedExecPath, MUTATE, "run", tree, "keep.ts", "--fleet"].concat([
        "--suites",
        join(home, "none.json"),
        "--out",
        join(home, "none.jsonl"),
      ]),
      {
        env: { ...env, HOME: home, PATH: `${bin}:${env.PATH}`, ANA_HOSTS: JSON.stringify([peer]) },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    return `${ran.stdout.toString()}${ran.stderr.toString()}`;
  };
  const unasked = said(undefined);
  expect(unasked).toContain("no box is asked for there");
  expect(unasked).toContain("the container engine asked for does not run there");
  expect(said("vmware")).toContain("peer: box takes docker or podman");
  expect(readFileSync(join(bin, "calls"), "utf8")).toBe("info\n");
  expect(existsSync(join(bin, "ssh-calls"))).toBe(false);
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
      `#!/bin/sh\nif [ "$1" = info ]; then echo true; exit; fi\nprintf '%s\\n' "$@" "" >>"${bin}/calls"\n`,
      { mode: 0o755 },
    );
    const script = `set -eu\n${boxRun(engine, "box:1", dir, "bun x.ts")}`;
    const ran = Bun.spawnSync(["/bin/bash", "--norc", "-c", script], {
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, ANA_SECRET: "leaked" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(ran.exitCode).toBe(0);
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
    expect(
      words.filter((word) => /^--(?:pid|privileged|ipc|cap-add|env-file)\b|docker\.sock|leaked/u.test(word)),
    ).toEqual([]);
    expect(words.includes("--userns=keep-id")).toBe(engine === "podman");
    expect(words.slice(-3)).toEqual(["box:1", "bun", "x.ts"]);
  },
);
