import { mkdirSync, writeFileSync } from "#src/meta/filesystem.ts";
import { dirname, join } from "#src/meta/path.ts";

type Text = string | Uint8Array;

export function lay(folder: string, held: Record<string, Text | readonly [Text, mode: number] | null>): void {
  for (const [path, content] of Object.entries(held)) {
    const at = join(folder, path);
    mkdirSync(content === null ? at : dirname(at), { recursive: true });
    if (content === null) continue;
    const [text, mode] = Array.isArray(content) ? content : [content];
    writeFileSync(at, text, { mode });
  }
}
