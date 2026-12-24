import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { commandIsolationPolicy, solveIsolationPolicy } from "../src/sandbox/isolation.ts";

const root = mkdtempSync(join(tmpdir(), "ana-seatbelt-support-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("Darwin Seatbelt support", () => {
  it("identifies its wrapper and refuses another platform, a missing wrapper and a surrounding sandbox", () => {
    const executable = join(root, "sandbox-exec");
    writeFileSync(executable, "fixture executable");
    const runtime = { platform: "darwin" as const, sandboxExecPath: executable, outerSandboxed: false };
    const supported = solveIsolationPolicy({ repoRoot: root, runtime });
    expect(supported).toMatchObject({
      mechanismId: "darwin-seatbelt/v1",
      mechanismPath: realpathSync.native(executable),
    });
    const dirs = { root, staged: root, home: root, temp: root };
    const none = { toolTree: null, toolBuild: null, toolBuildWrite: null };
    const profileOf = (network: boolean, toolTree: string | null) => {
      const base = solveIsolationPolicy({ repoRoot: root, runtime, network });
      if ("unsupported" in base) throw new Error(base.unsupported);
      return commandIsolationPolicy(base, { ...dirs, ...none, toolTree }).profile ?? "";
    };
    expect([true, false].map((network) => profileOf(network, null).includes("trustd"))).toEqual([
      true,
      false,
    ]);
    const ownTree = join(dirs.root, ".toolchain");
    expect(profileOf(false, ownTree)).toContain(`"${ownTree}"`);
    const states = join(realpathSync(root), "states");
    mkdirSync(join(states, "kept"), { recursive: true });
    const profile = profileOf(false, join(states, "kept"));
    const opened = [states, join(states, ".."), join(states, "..", "..")];
    expect(opened.map((dir) => profile.includes(`"${join(dir, "package.json")}"`))).toEqual([
      true,
      false,
      false,
    ]);
    for (const override of [
      { platform: "win32" as const },
      { sandboxExecPath: join(root, "absent") },
      { outerSandboxed: true },
    ]) {
      const refused = solveIsolationPolicy({ repoRoot: root, runtime: { ...runtime, ...override } });
      expect("unsupported" in refused && refused.unsupported.length > 0).toBe(true);
    }
  });
});
