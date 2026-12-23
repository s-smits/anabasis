import { afterAll, describe, expect, it } from "bun:test";
import { copyHarness, stagedState } from "../src/builder/store.ts";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { unknownToolSpecKeys } from "../src/harness/files.ts";
import { openHarness } from "../src/harness/programs.ts";
import { writeHarness } from "./helpers/write-harness.ts";

const scratchRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-harness-open-")));
const GUIDE = "Use the checker.\n";
const PLAIN = { spec: { presets: ["bash"], tools: [] }, guide: GUIDE };
const NO_TOOLS = `import type { DomainHarnessFactory } from "@ana/agent-bundle";

export const createDomainHarness: DomainHarnessFactory = () => ({
  tools: [],
});
`;

afterAll(() => rmSync(scratchRoot, { recursive: true, force: true }));

function written(name: string, harness: Parameters<typeof writeHarness>[1] = PLAIN): string {
  const dir = join(scratchRoot, name);
  writeHarness(dir, harness);
  return dir;
}

describe("opening a harness", () => {
  it("opens with its guide and pi's tools as selected, and requires both lists", async () => {
    const opened = await openHarness(
      written("plain", { ...PLAIN, spec: { presets: ["read", "bash"], tools: [] } }),
    );
    expect(opened).toMatchObject({ presets: ["read", "bash"], guide: GUIDE, toolTree: null });
    expect((await openHarness(written("unguided", { spec: PLAIN.spec }))).guide).toBeNull();
    const listless = written("listless");
    writeFileSync(join(listless, "agent", "tools-spec.json"), '{ "presets": ["bash"] }');
    await expect(openHarness(listless)).rejects.toThrow(
      "agent/tools-spec.json needs presets and tools lists",
    );
  });

  it("requires distinct tools with typed parameters and executable programs inside the tree", async () => {
    const tool = { name: "count_hours", description: "Count hours.", parameters: { rota: "string" } };
    const dir = written("declared", {
      ...PLAIN,
      programs: { count_hours: "#!/bin/sh\nexit 0\n", "ana-tool": "#!/bin/sh\nexit 0\n" },
    });
    for (const tools of [
      [tool, tool],
      [{ ...tool, description: " " }],
      [{ ...tool, parameters: { rota: "unknown" } }],
      [{ ...tool, parameters: { rota: { type: "string", description: "" } } }],
      [{ ...tool, parameters: { rota: { type: "string", description: "Path", optional: "true" } } }],
      ...[[], ["hrs", "hrs"], ["days", 1], "hours", null].map((choices) => [
        { ...tool, parameters: { unit: { type: "string", description: "Unit", enum: choices } } },
      ]),
      [{ ...tool, parameters: { unit: { type: "integer", description: "Unit", enum: ["hours"] } } }],
      [{ ...tool, parameters: { "bad field": "number" } }],
      ...["ana-tool", "bash", "web_search", "submit", "missing", "../outside", "x$HOME"].map((name) => [
        { ...tool, name },
      ]),
    ]) {
      writeHarness(dir, { spec: { presets: [], tools } });
      await expect(openHarness(dir)).rejects.toThrow("agent/tools-spec.json");
    }
    writeHarness(dir, {
      spec: {
        presets: [],
        tools: [
          { ...tool, parameters: { unit: { type: "string", description: "Unit", choices: ["hours"] } } },
        ],
      },
    });
    expect((await openHarness(dir)).tools.map(({ name }) => name)).toEqual(["count_hours"]);
    expect(unknownToolSpecKeys(dir)).toEqual(["count_hours.unit: choices"]);
    writeHarness(dir, { spec: { presets: [], tools: [tool] } });
    const original = await openHarness(dir);
    const long46 = `a${"b".repeat(45)}`;
    const max64 = `a${"b".repeat(63)}`;
    const over65 = `a${"b".repeat(64)}`;
    const capDir = written("id-cap", {
      ...PLAIN,
      programs: {
        [long46]: "#!/bin/sh\nexit 0\n",
        [max64]: "#!/bin/sh\nexit 0\n",
        [over65]: "#!/bin/sh\nexit 0\n",
      },
    });
    writeHarness(capDir, {
      spec: {
        presets: ["bash"],
        tools: [
          { name: long46, description: "Historical 46-char tool.", parameters: { [long46]: "string" } },
          { name: max64, description: "Max 64-char tool.", parameters: { [max64]: "string" } },
        ],
      },
    });
    expect((await openHarness(capDir)).tools.map(({ name }) => name)).toEqual([long46, max64]);
    writeHarness(capDir, {
      spec: { presets: ["bash"], tools: [{ name: over65, description: "Over 64.", parameters: {} }] },
    });
    await expect(openHarness(capDir)).rejects.toThrow("agent/tools-spec.json");
    writeHarness(capDir, {
      spec: {
        presets: ["bash"],
        tools: [{ name: long46, description: "Over-64 param.", parameters: { [over65]: "string" } }],
      },
    });
    await expect(openHarness(capDir)).rejects.toThrow("agent/tools-spec.json");
    writeHarness(dir, { spec: { presets: [], tools: [{ ...tool, description: "Check hours." }] } });
    expect((await openHarness(dir)).digest).not.toBe(original.digest);
    for (const [parameters, required] of [
      [{ start_date: "integer", startDate: "string" }, ["startDate", "start_date"]],
      [{ startDate: "string", start_date: "integer" }, ["startDate", "start_date"]],
      [{ startDate: "string" }, ["startDate"]],
    ] as const) {
      writeHarness(dir, { spec: { presets: ["bash"], tools: [{ ...tool, parameters }] } });
      expect((await openHarness(dir)).tools[0]?.parameters).toMatchObject({
        required,
        additionalProperties: false,
      });
    }
    for (const parameters of [{}, { rota: { type: "string", description: "Path", optional: true } }]) {
      writeHarness(dir, { spec: { presets: [], tools: [{ ...tool, parameters }] } });
      expect((await openHarness(dir)).tools[0]?.parameters).not.toHaveProperty("required");
    }
    const bin = join(dir, ".toolchain/bin/count_hours");
    for (const mode of [0o644, 0o641]) {
      chmodSync(bin, mode);
      await expect(openHarness(dir)).rejects.toThrow("executable");
    }
    rmSync(bin);
    symlinkSync("/bin/sh", bin);
    await expect(openHarness(dir)).rejects.toThrow("executable");
  });

  it("names a harness without a tool as the opener that bundled its tool module named it", async () => {
    expect((await openHarness(written("named"))).digest).toBe(
      "a3cd175d636a164ed528a48a80b67368f3caf7c68dd147340980dbd35dfa1c6b",
    );
    expect((await openHarness(written("named-unguided", { spec: { presets: [], tools: [] } }))).digest).toBe(
      "5da9068884e8cdb2911092a1026f8c31c74e43a5aad614db36a91cae4d3c26ef",
    );
    const kept = written("named-with-module");
    writeFileSync(join(kept, "agent", "tools.ts"), NO_TOOLS);
    expect((await openHarness(kept)).digest).toBe((await openHarness(join(scratchRoot, "named"))).digest);
  });

  it("refuses a guide or a spec that links outside the harness", async () => {
    const secret = join(scratchRoot, "host-secret.txt");
    writeFileSync(secret, '{ "presets": ["bash"], "tools": [] }');
    const guide = written("linked-guide");
    rmSync(join(guide, "agent", "BUILT_AGENTS.md"));
    symlinkSync(secret, join(guide, "agent", "BUILT_AGENTS.md"));
    await expect(openHarness(guide)).rejects.toThrow("agent/BUILT_AGENTS.md links outside the harness");
    const internal = written("internal");
    rmSync(join(internal, "agent", "tools-spec.json"));
    symlinkSync("BUILT_AGENTS.md", join(internal, "agent", "tools-spec.json"));
    await expect(openHarness(internal)).rejects.toThrow("regular file");
    const spec = written("linked-spec");
    rmSync(join(spec, "agent", "tools-spec.json"));
    symlinkSync(secret, join(spec, "agent", "tools-spec.json"));
    await expect(openHarness(spec)).rejects.toThrow("agent/tools-spec.json links outside the harness");
  });

  it("changes its digest with any file or mode in the tool tree, whatever its times say", async () => {
    const dir = join(scratchRoot, "tree");
    mkdirSync(dir);
    await expect(openHarness(dir)).rejects.toThrow();
    const bin = join(dir, ".toolchain", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "tool"), "#!/bin/sh\necho one\n");
    symlinkSync("..", join(bin, "loop"));
    const treeOnly = await openHarness(dir);
    expect(treeOnly).toMatchObject({ guide: null, toolTree: join(dir, ".toolchain") });
    mkdirSync(join(dir, "agent"));
    expect(await openHarness(dir)).toEqual(treeOnly);
    writeHarness(dir, PLAIN);
    const digests = [(await openHarness(dir)).digest];
    writeFileSync(join(bin, "tool"), "#!/bin/sh\necho two\n");
    digests.push((await openHarness(dir)).digest);
    chmodSync(join(bin, "tool"), 0o755);
    const then = new Date("2026-10-01T00:00:00Z");
    utimesSync(join(bin, "tool"), then, then);
    digests.push((await openHarness(dir)).digest);
    const settled = statSync(join(bin, "tool")).ctimeMs + 20;
    while (Date.now() < settled) await Bun.sleep(5);
    writeFileSync(join(bin, "tool"), "#!/bin/sh\necho six\n");
    utimesSync(join(bin, "tool"), then, then);
    digests.push((await openHarness(dir)).digest);
    expect(new Set(digests).size).toBe(4);
    expect(digests[3]).toBe((await openHarness(dir)).digest);
    expect(digests).not.toContain((await openHarness(written("treeless"))).digest);
  });

  it("leaves the bytecode caches a run of its Python programs writes out of its digest, and a sourceless .pyc in", async () => {
    const dir = written("bytecode");
    const lib = join(dir, ".toolchain", "lib");
    mkdirSync(join(lib, "deeper"), { recursive: true });
    writeFileSync(join(lib, "method.py"), "print(1)\n");
    writeFileSync(join(lib, "deeper", "other.py"), "print(2)\n");
    const clean = (await openHarness(dir)).digest;
    for (const [at, name] of [
      [lib, "method.cpython-310.pyc"],
      [join(lib, "deeper"), "other.cpython-312.pyc"],
    ] as const) {
      mkdirSync(join(at, "__pycache__"));
      writeFileSync(join(at, "__pycache__", name), "bytecode");
    }
    expect((await openHarness(dir)).digest).toBe(clean);
    writeFileSync(join(lib, "sourceless.pyc"), "bytecode");
    expect((await openHarness(dir)).digest).not.toBe(clean);
  });

  it("keeps its digest through freezing and handover, and a changed program is another harness", async () => {
    const root = join(scratchRoot, "freezing");
    const source = join(root, "source");
    writeHarness(source, { ...PLAIN, programs: { fit: "#!/bin/sh\necho fitted\n" } });
    const original = await openHarness(source);
    const states = join(root, "states");
    const keptTree = join(states, "tree-one");
    cpSync(join(source, ".toolchain"), keptTree, { recursive: true });
    const frozen = stagedState(source, states, keptTree, "freezing-");
    expect((await openHarness(frozen)).digest).toBe(original.digest);
    const handed = join(root, "handover", "harness");
    copyHarness(frozen, handed);
    expect((await openHarness(handed)).digest).toBe(original.digest);
    writeFileSync(join(handed, ".toolchain", "bin", "fit"), "#!/bin/sh\necho refitted\n");
    expect((await openHarness(handed)).digest).not.toBe(original.digest);
  });
});
