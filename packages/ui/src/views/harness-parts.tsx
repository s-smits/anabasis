import { useState } from "react";
import {
  AGENT_DIR,
  BYTECODE,
  GENERATED_TOOLS_FILE,
  GUIDE_FILE,
  TOOL_TREE_DIR,
  TOOLS_SPEC_FILE,
} from "../../../../src/meta/bundle-layout.ts";
import { plural } from "../../../../src/meta/text.ts";
import { useHarness } from "../live.ts";
import type { Of } from "../live.ts";
import { useHeld } from "./held.ts";

const PARTS: readonly (readonly [string, (path: string) => boolean])[] = [
  ["Guide", (path) => path === `${AGENT_DIR}${GUIDE_FILE}`],
  ["Tools", (path) => path === TOOLS_SPEC_FILE || path === GENERATED_TOOLS_FILE],
  ["Programs", (path) => path.startsWith(`${TOOL_TREE_DIR}/bin/`)],
  ["Library", (path) => path.startsWith(`${TOOL_TREE_DIR}/lib/`)],
  ["Docs", (path) => path.startsWith(`${TOOL_TREE_DIR}/docs/`)],
  ["Toolchain", (path) => path.startsWith(`${TOOL_TREE_DIR}/`)],
];
export const PART_NAMES: readonly string[] = [...PARTS.map(([part]) => part), "Other"];

export function partOf(path: string): string {
  return PARTS.find(([, holds]) => holds(path))?.[0] ?? "Other";
}

function inPartOrder<File extends { readonly path: string }>(files: readonly File[]): File[] {
  const rank = (path: string) => PART_NAMES.indexOf(partOf(path));
  return files.toSorted((a, b) => rank(a.path) - rank(b.path) || a.path.localeCompare(b.path));
}

export function useBuildFiles<File extends { readonly path: string }>(
  files: readonly File[],
): { listed: File[]; toggle: React.JSX.Element | null } {
  const [shown, setShown] = useState(false);
  const built = files.filter(({ path }) => BYTECODE.test(path)).length;
  const listed = inPartOrder(shown ? files : files.filter(({ path }) => !BYTECODE.test(path)));
  const toggle =
    built === 0 ? null : (
      <button type="button" className="ana-evidence-link ana-build-toggle" onClick={() => setShown(!shown)}>
        {shown
          ? `Hide ${plural(built, "bytecode cache file")}`
          : `${plural(built, "bytecode cache file")} hidden`}
      </button>
    );
  return { listed, toggle };
}

export function useHarnessFiles(of: Of, digest: string) {
  const files = useHarness(of, digest);
  const held = useHeld(digest, files.current ? files.data : null);
  return { files, ...held, ...useBuildFiles(held.view?.files ?? []) };
}
