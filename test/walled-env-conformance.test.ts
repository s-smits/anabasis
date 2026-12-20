import { solveDirs } from "../src/sandbox/policy.ts";
import { describe, expect, it } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { registerEnvConformance } from "@earendil-works/pi-durable/testing";
import { mkdtempSync, realpathSync, rmSync } from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { sandboxBase } from "../src/tools/command.ts";
import { sandboxedEnv } from "../src/tools/env.ts";
import { claimRoot } from "../src/sandbox/sandbox-root.ts";

const runner = {
  describe,
  expect,
  it: (name: string, test: () => Promise<void>, timeoutMs?: number) =>
    (name.startsWith("watch ") ? it.skip : it)(name, test, timeoutMs),
};

async function withWalledEnv(use: (env: ReturnType<typeof sandboxedEnv>) => Promise<void>): Promise<void> {
  const repoRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-conformance-repo-")));
  const dirs = solveDirs(`conformance-${crypto.randomUUID()}`);
  const release = await claimRoot(dirs.root);
  const base = await sandboxBase(dirs, { repoRoot }, "the conformance suite");
  const env = sandboxedEnv({
    base,
    dirs,
    toolTree: null,
    limits: { shellDefaultSeconds: 30, shellMaxSeconds: 60 },
  });
  try {
    await use(env);
  } finally {
    await env.cleanup(BACKGROUND_CONTEXT);
    await release();
    rmSync(dirs.host, { recursive: true, force: true });
    rmSync(repoRoot, { recursive: true, force: true });
  }
}

registerEnvConformance(runner, "the walled environment", withWalledEnv);

describe("the walled environment watch refusal", () => {
  it("refuses watch with not_supported", async () => {
    await withWalledEnv(async (env) => {
      const watched = await env.watch([], () => {}, BACKGROUND_CONTEXT);
      expect(watched.ok).toBe(false);
      if (!watched.ok) expect(watched.error.code).toBe("not_supported");
    });
  });
});
