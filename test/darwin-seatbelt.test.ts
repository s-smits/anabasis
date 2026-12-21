import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { solveIsolationPolicy } from "../src/sandbox/isolation.ts";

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
