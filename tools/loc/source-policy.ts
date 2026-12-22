import * as ts from "typescript5";
import { AGENTS_MD } from "#src/meta/bundle-layout.ts";
import { lstatSync, readFileSync } from "#src/meta/filesystem.ts";
import { gitOutput } from "#src/meta/git.ts";
import { join } from "#src/meta/path.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import { nonblankLines } from "#src/meta/text.ts";
import { importsOf } from "../runtime/gate.ts";

function longestFunction(path: string, text: string): { readonly lines: number; readonly name: string } {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest);
  const lineAt = (position: number): number => file.getLineAndCharacterOfPosition(position).line + 1;
  let worst = { lines: 0, name: "" };
  const visit = (node: ts.Node, around: string): void => {
    const named =
      (ts.isVariableDeclaration(node) ||
        ts.isPropertyAssignment(node) ||
        ts.isPropertyDeclaration(node) ||
        ts.isFunctionLike(node)) &&
      node.name !== undefined &&
      ts.isIdentifier(node.name)
        ? node.name.text
        : around;
    if (ts.isFunctionLike(node) && "body" in node && node.body !== undefined) {
      const start = lineAt(node.getStart(file));
      const lines = lineAt(node.body.end) - start + 1;
      if (lines > worst.lines) worst = { lines, name: `${named}@${String(start)}` };
    }
    ts.forEachChild(node, (child) => visit(child, named));
  };
  visit(file, "<anonymous>");
  return worst;
}

export const NEW_FILE_CEILING = 800;
export const NEW_FUNCTION_CEILING = 115;
export const AGENTS_MD_BYTE_CEILING = 24_000;

export const AUTHORED_ROOTS = ["src", "tools", "packages/ui/src"] as const;
const SOURCE_ROOTS = [...AUTHORED_ROOTS, "vendor", ".claude/skills"] as const;
const PRODUCTION_ROOTS = ["src", "vendor", "packages", "tools"] as const;
const SKILL_MAIN_ROOT = ".claude/skills/main";
const SKILL_MAIN = `${SKILL_MAIN_ROOT}/`;
const HELPER_ROOTS = [".claude/", "tools/wri/", "studies/", "test/"] as const;
const CHECK_CHILD = "src/kernel/check-child.ts";
const META_LAYER = "src/meta/";
const EXAM = ["src/examiner/", "src/audit/"];
const BUILD_AND_EXAM = ["src/builder/", ...EXAM, "src/campaign/"];
const CAMPAIGN = [...BUILD_AND_EXAM, "src/solver/"];
const LAYER_FORBIDDEN: readonly (readonly [string, readonly string[]])[] = [
  ["src/kernel/", CAMPAIGN],
  ["src/sandbox/", CAMPAIGN],
  ["src/solver/", BUILD_AND_EXAM],
  ["src/tools/", CAMPAIGN],
  ["src/builder/", EXAM],
  ["src/harness/", [...CAMPAIGN, "src/agent/", "src/kernel/"]],
  ["src/agent/", [...CAMPAIGN, "src/harness/"]],
];
const SOURCE_EXT = /\.[cm]?[jt]sx?$/u;
const PACKAGE_TEST = /^packages\/[^/]+\/test\//u;

interface SourcePolicyFinding {
  check: "file-size" | "function-size" | "dependency-direction";
  path: string;
  detail: string;
}

const helperOf = (path: string): string | null =>
  HELPER_ROOTS.find((root) => path.startsWith(root)) ?? (PACKAGE_TEST.test(path) ? "test/" : null);

const boundaryOf = (file: string, imported: string): string | null => {
  if (file.startsWith(SKILL_MAIN)) return imported.startsWith(SKILL_MAIN) ? null : helperOf(imported);
  const helper = helperOf(imported);
  if (helper !== null) return helper;
  if (file === CHECK_CHILD && !imported.startsWith(META_LAYER)) return "offline-cell";
  if (file.startsWith(META_LAYER) && !imported.startsWith(META_LAYER)) return META_LAYER;
  for (const [layer, forbidden] of LAYER_FORBIDDEN) {
    if (file.startsWith(layer)) {
      return forbidden.find((target) => imported.startsWith(target)) ?? null;
    }
  }
  return null;
};

const production = (path: string): boolean =>
  SOURCE_EXT.test(path) &&
  PRODUCTION_ROOTS.some((root) => path.startsWith(`${root}/`)) &&
  helperOf(path) === null;

export const directionChecked = (path: string): boolean =>
  production(path) || (SOURCE_EXT.test(path) && path.startsWith(SKILL_MAIN));

export function breaches(
  files: readonly string[],
  graph: (file: string) => readonly string[],
): { file: string; imported: string; root: string }[] {
  return files.filter(directionChecked).flatMap((file) =>
    graph(file).flatMap((imported) => {
      const root = boundaryOf(file, imported);
      return root === null ? [] : [{ file, imported, root }];
    }),
  );
}

function filesUnder(roots: readonly string[], base = "."): string[] {
  const listed = ["--cached", "--others", "--exclude-standard", "--deduplicate"];
  return gitOutput(base, "ls-files", "-z", ...listed, "--", ...roots)
    .split("\0")
    .filter((path) => lstatSync(join(base, path), { throwIfNoEntry: false })?.isFile() === true)
    .toSorted();
}

export function corpus(
  roots: readonly string[],
  suffixes: readonly string[],
  base = ".",
): Map<string, string> {
  return new Map(
    filesUnder(roots, base)
      .filter((path) => suffixes.some((suffix) => path.endsWith(suffix)))
      .map((path) => [path, readFileSync(join(base, path), "utf8")]),
  );
}

export function sourceTextFindings(path: string, text: string): SourcePolicyFinding[] {
  const findings: SourcePolicyFinding[] = [];
  if (path === AGENTS_MD) {
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > AGENTS_MD_BYTE_CEILING) {
      findings.push({
        check: "file-size",
        path,
        detail: `${bytes} bytes exceeds ${AGENTS_MD_BYTE_CEILING} (per-file rule cap)`,
      });
    }
  }
  const lines = nonblankLines(text);
  if (lines > NEW_FILE_CEILING && !/\.(?:css|md)$/u.test(path)) {
    findings.push({
      check: "file-size",
      path,
      detail: `${lines} nonblank lines exceeds ${NEW_FILE_CEILING}`,
    });
  }
  if (SOURCE_EXT.test(path)) {
    const worst = longestFunction(path, text);
    if (worst.lines > NEW_FUNCTION_CEILING) {
      findings.push({
        check: "function-size",
        path,
        detail: `${worst.name} is ${worst.lines} lines; ceiling ${NEW_FUNCTION_CEILING}`,
      });
    }
  }
  return findings;
}

function sourcePolicyFindings(): SourcePolicyFinding[] {
  const cwd = runtimeProcess.cwd();
  return [
    ...filesUnder([...SOURCE_ROOTS, AGENTS_MD]).flatMap((path) =>
      sourceTextFindings(path, readFileSync(path, "utf8")),
    ),
    ...breaches(filesUnder([...PRODUCTION_ROOTS, SKILL_MAIN_ROOT]), (file) => importsOf(cwd, file)).map(
      ({ file, imported, root }) => ({
        check: "dependency-direction" as const,
        path: file,
        detail: `imports ${imported} (${root})`,
      }),
    ),
  ];
}

if (import.meta.main) {
  const findings = sourcePolicyFindings();
  for (const { check, path, detail } of findings) console.error(`${check}: ${path}: ${detail}`);
  if (findings.length === 0) console.log("source-policy: all checks passed");
  else {
    console.error(`source-policy: FAILED — ${findings.length} finding(s)`);
    runtimeProcess.exit(1);
  }
}
