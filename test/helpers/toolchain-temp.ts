import { mkdirSync, realpathSync } from "../../src/meta/filesystem.ts";
import { tmpdir } from "../../src/meta/os.ts";
import { join } from "../../src/meta/path.ts";
import { userTempRules } from "../../src/sandbox/policy.ts";

export function toolchainTemp(prefix: string): string {
  const name = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
  const dir = join(userTempRules().roots[0] ?? tmpdir(), `${prefix}.${name}`);
  mkdirSync(dir);
  return realpathSync.native(dir);
}
