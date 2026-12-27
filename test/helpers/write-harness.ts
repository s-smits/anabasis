import { AGENT_DIR, GUIDE_FILE, TOOL_HOST_DIR, TOOLS_SPEC_FILE } from "#src/meta/bundle-layout.ts";
import { mkdirSync, writeFileSync } from "#src/meta/filesystem.ts";
import { capturedJsonStringify } from "#src/meta/json-runtime.ts";
import type { JsonObject } from "#src/meta/json-shape.ts";
import { join } from "#src/meta/path.ts";

interface Written {
  readonly spec: { readonly presets: readonly string[]; readonly tools: readonly JsonObject[] };
  readonly guide?: string;
  readonly env?: string;
  readonly libraries?: Readonly<Record<string, string>>;
  readonly programs?: Readonly<Record<string, string>>;
  readonly hooks?: Readonly<Record<string, string>>;
  readonly hostPrograms?: Readonly<Record<string, string>>;
}

export function writeHarness(dir: string, harness: Written): void {
  mkdirSync(join(dir, AGENT_DIR), { recursive: true });
  writeFileSync(join(dir, TOOLS_SPEC_FILE), `${capturedJsonStringify(harness.spec, null, 2)}\n`);
  if (harness.guide !== undefined) writeFileSync(join(dir, AGENT_DIR, GUIDE_FILE), harness.guide);
  if (harness.env !== undefined) {
    mkdirSync(join(dir, ".toolchain"), { recursive: true });
    writeFileSync(join(dir, ".toolchain/env.sh"), harness.env);
  }
  for (const [sub, entries] of [
    ["lib", harness.libraries],
    ["bin", harness.programs],
    ["hooks", harness.hooks],
    [TOOL_HOST_DIR, harness.hostPrograms],
  ] as const) {
    const dest = join(dir, ".toolchain", sub);
    for (const [name, source] of Object.entries(entries ?? {})) {
      mkdirSync(dest, { recursive: true });
      writeFileSync(join(dest, name), source, { mode: sub === "lib" ? 0o644 : 0o755 });
    }
  }
}
