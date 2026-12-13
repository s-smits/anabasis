import type { Plugin } from "@oxlint/plugins";
import anaPlugin from "./ana/index.ts";
import antiSlopPlugin from "./anti-slop/index.ts";

export const PLUGINS: ReadonlyMap<string, Plugin> = new Map(
  [anaPlugin, antiSlopPlugin].map((plugin) => [plugin.meta?.name ?? "", plugin]),
);
