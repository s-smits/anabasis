import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  copyHarness,
  type Freezing,
  harnessNow,
  seedSavedHarnesses,
  snapshot,
} from "../src/builder/store.ts";
import {
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { statEntries } from "../src/meta/digest.ts";
import { join } from "../src/meta/path.ts";
import { tmpdir } from "../src/meta/os.ts";
import { errorMessage } from "../src/meta/process.ts";
import { lay } from "./helpers/lay.ts";
import { logged } from "./helpers/logged.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "ana-kept-")));
const states = join(root, "states");
const home = join(root, "home");
beforeAll(() => {
  mkdirSync(states);
  mkdirSync(home);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function keep(kept: string, digest: string, tree: { name: string; bytes: number } | null): void {
  const dir = join(kept, digest);
  mkdirSync(join(dir, "agent"), { recursive: true });
  writeFileSync(join(dir, "agent", "BUILT_AGENTS.md"), `guide of ${digest.slice(0, 8)}\n`);
  if (tree === null) return;
  mkdirSync(join(kept, tree.name, "bin"), { recursive: true });
  writeFileSync(join(kept, tree.name, "bin", "run"), "x".repeat(tree.bytes));
  symlinkSync(join("..", tree.name), join(dir, ".toolchain"));
}

type Written = readonly [path: string, text: (at: string) => string, mode?: number];
function building(files: readonly Written[]): Freezing {
  const at = mkdtempSync(join(root, "building-"));
  lay(
    join(at, "harness"),
    Object.fromEntries(files.map(([path, text, mode = 0o644]) => [path, [text(at), mode] as const])),
  );
  return { home: at, request: { states: `${at}-states` }, tree: null };
}
const inTree = (path: string, text: Written[1], mode = 0o644) =>
  building([[`.toolchain/${path}`, text, mode]]);

describe("a harness frozen from a Builder's home", () => {
  it("may name that home in its data, and never in a file that runs", async () => {
    const script = (at: string) => `#!/bin/sh\ncd ${at}\n`;
    for (const bench of [
      inTree("notes.txt", (at) => at),
      inTree("lib/run.sh", script),
      inTree("bin/native", (at) => `\u007FELF${at}`, 0o755),
    ]) {
      expect(await harnessNow(bench)).toBeString();
    }
    for (const [path, mode] of [
      ["bin/run", 0o755],
      ["setup", 0o644],
      ["env.sh", 0o644],
    ] as const) {
      expect(errorMessage(await harnessNow(inTree(path, script, mode)))).toContain(`${path} name your home`);
    }
  });

  it("is refused for a setup script bash cannot read, and leaves nothing behind where there is none", async () => {
    const broken = inTree("setup", () => "#!/bin/bash\nif\n", 0o755);
    expect(errorMessage(await harnessNow(broken))).toContain("harness/.toolchain/setup: ");
    const none = building([]);
    expect(await harnessNow(none)).toBeInstanceOf(Error);
    for (const { request } of [broken, none]) expect(readdirSync(request.states)).toEqual([]);
  });

  it("copies its programs once while they stay the same, and keeps one folder per digest", async () => {
    const name = "a".repeat(45);
    const bench = building([
      [`.toolchain/bin/${name}`, () => "#!/bin/sh\n", 0o755],
      [
        "agent/tools-spec.json",
        () => JSON.stringify({ presets: ["bash"], tools: [{ name, description: "Echo.", parameters: {} }] }),
      ],
    ]);
    const first = await snapshot(bench);
    const { tree } = bench;
    expect((await snapshot(bench)).dir).toBe(first.dir);
    expect(bench.tree).toBe(tree);
    expect(readdirSync(bench.request.states)).toHaveLength(2);
  });
});

describe("the harnesses a campaign kept, in a Builder's home", () => {
  it("leaves a v1 state's correctness model out at any depth", () => {
    const frozen = "b".repeat(64);
    keep(states, frozen, null);
    for (const at of ["correctness-model", join("agent", ".bundle-snapshots", "s1", "correctness-model")]) {
      mkdirSync(join(states, frozen, at), { recursive: true });
      writeFileSync(join(states, frozen, at, "battery.json"), "hidden-7a1");
    }
    const parent = "a".repeat(64);
    const practice = "d".repeat(64);
    keep(states, parent, null);
    keep(states, practice, null);
    seedSavedHarnesses(
      home,
      states,
      [
        logged("2026-10-19T00:00:00.000Z", "build.finished", { session: "b-1", harness: frozen }),
        logged("2026-10-19T00:00:00.000Z", "build.started", { session: "b-1", parent }),
      ],
      parent,
    );
    expect(readdirSync(join(home, "kept"))).toEqual([frozen.slice(0, 8)]);
    const files = readdirSync(join(home, "kept"), { recursive: true, withFileTypes: true }).filter((entry) =>
      entry.isFile(),
    );
    expect(files.length).toBeGreaterThan(0);
    for (const entry of files) {
      expect(readFileSync(join(entry.parentPath, entry.name), "utf8")).not.toContain("hidden-7a1");
    }
  });

  it("links a tool tree over 100 MB from a shared folder, and copies a small one", () => {
    const [large, small] = ["b".repeat(64), "c".repeat(64)];
    keep(states, large, { name: "tree-1", bytes: 10 });
    keep(states, small, { name: "tree-2", bytes: 10 });
    const trees = join(home, ".trees", "campaign");
    symlinkSync("run", join(states, "tree-2", "bin", "alias"));
    for (const [tree, over] of [
      [join(states, "tree-1"), 1],
      [join(states, "tree-2"), 0],
    ] as const) {
      const engine = openSync(join(tree, "bin", "engine"), "w");
      const others = statEntries(tree).reduce((sum, { stat }) => sum + stat.size, 0);
      ftruncateSync(engine, 100 * 1024 * 1024 + over - others);
      closeSync(engine);
    }
    for (const into of ["one", "two"]) copyHarness(join(states, large), join(home, into), trees);
    copyHarness(join(states, small), join(home, "three"), trees);
    for (const into of ["one", "two"]) {
      expect(readlinkSync(join(home, into, ".toolchain"))).toBe(join("..", ".trees", "campaign", "tree-1"));
      expect(readFileSync(join(home, into, ".toolchain", "bin", "run"), "utf8")).toBe("x".repeat(10));
    }
    expect(readdirSync(trees)).toEqual(["tree-1"]);
    expect(existsSync(join(trees, "tree-1.part"))).toBe(false);
    expect(realpathSync(join(home, "three", ".toolchain", "bin", "run"))).toBe(
      join(home, "three", ".toolchain", "bin", "run"),
    );
    expect(readlinkSync(join(home, "three", ".toolchain", "bin", "alias"))).toBe("run");

    const [largeTwo, parent] = ["e".repeat(64), "f".repeat(64)];
    keep(states, largeTwo, null);
    symlinkSync(join("..", "tree-1"), join(states, largeTwo, ".toolchain"));
    keep(states, parent, null);
    const seededHome = join(root, "seeded-large");
    mkdirSync(seededHome);
    seedSavedHarnesses(
      seededHome,
      states,
      [
        logged("2026-10-19T00:00:00.000Z", "build.finished", { session: "b-1", harness: large }),
        logged("2026-10-19T00:00:01.000Z", "build.finished", { session: "b-2", harness: largeTwo }),
      ],
      parent,
    );
    expect(readdirSync(join(seededHome, "kept")).toSorted()).toEqual(
      [large.slice(0, 8), largeTwo.slice(0, 8)].toSorted(),
    );
    expect(readdirSync(join(seededHome, ".kept-trees"))).toEqual(["tree-1"]);
    for (const digest of [large, largeTwo]) {
      expect(readlinkSync(join(seededHome, "kept", digest.slice(0, 8), ".toolchain"))).toBe(
        join("..", "..", ".kept-trees", "tree-1"),
      );
      expect(
        readFileSync(join(seededHome, "kept", digest.slice(0, 8), ".toolchain", "bin", "run"), "utf8"),
      ).toBe("x".repeat(10));
    }
    expect(existsSync(join(home, ".kept-trees"))).toBe(false);
  });
});
