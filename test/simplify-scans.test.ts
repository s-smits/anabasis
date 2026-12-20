import { afterAll, describe, expect, it } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { capturedExecPath } from "../src/meta/process.ts";
import { join } from "../src/meta/path.ts";
import { buildImportGraph, deadExports, parsedSources, unusedReexports } from "../tools/oxlint/tree-ast.ts";
import { execTextSync, spawnTextSync } from "./helpers/bun-spawn-sync.ts";

function parsed(entries: Record<string, string>) {
  return parsedSources(new Map(Object.entries(entries)));
}

describe("AST structural simplify scans", () => {
  it("distinguishes unused, aliased, default, live, and test-only exports through the import graph", () => {
    const files = parsed({
      "src/a.ts": [
        "export function live(x: number) { return x + 1; }",
        "export function unused(x: number) { return x + 2; }",
        "export function onlyTested(x: number) { return x + 3; }",
        "export function selfAndTested(x: number) { return x + 4; }",
        "export const local = 1;",
        "export const usesSelf = () => selfAndTested(local);",
        "export function localFn(x: number) { return x + 5; }",
        "function aliasedTestOnly(x: number) { return x + 6; }",
        "export { localFn as aliasedLive, aliasedTestOnly as testAlias };",
        "export default function mainEntry() { return 0; }",
      ].join("\n"),
      "src/b.ts":
        'import mainEntry, { aliasedLive, live, usesSelf } from "./a.ts";\nconsole.log(mainEntry(), live(1), aliasedLive(2), usesSelf());\n',
      "test/a.test.ts":
        'import { onlyTested, selfAndTested, testAlias } from "../src/a.ts";\nconsole.log(onlyTested(1), selfAndTested(2), testAlias(3));\n',
    });
    const owned = new Map([...files].filter(([path]) => path.startsWith("src/")));
    const findings = deadExports(owned, buildImportGraph(files)).map(
      ({ kind, detail }) => [kind, detail] as const,
    );
    expect(findings).toHaveLength(5);
    const unused = findings.filter(([kind]) => kind === "no-unused-export");
    expect(unused[0]?.[1]).toContain("`unused` has no references");
    expect(unused[1]?.[1]).toContain("`local` has local references only");
    expect(unused[2]?.[1]).toContain("keep the other names");
    expect(
      findings.some(([kind, detail]) => kind === "no-test-only-export" && detail.includes("`onlyTested`")),
    ).toBe(true);
    expect(
      findings.some(([kind, detail]) => kind === "no-test-only-export" && detail.includes("`testAlias`")),
    ).toBe(true);
  });

  it("flags unused re-exports while ignoring live forwards and node: re-exports", () => {
    const files = parsed({
      "src/owner.ts": "export const a = 1;\nexport const b = 2;\n",
      "src/fwd.ts": 'export { a, b } from "./owner.ts";\nexport { readFileSync } from "node:fs";\n',
      "src/use.ts": 'import { a } from "./fwd.ts";\nconsole.log(a);\n',
    });
    const graph = buildImportGraph(files);
    const findings = unusedReexports(files, graph, new Set(files.keys()));
    expect(findings.map((one) => one.detail)).toEqual([
      "`b` is re-exported here and no file imports it from this module",
    ]);
  });
});

const STAGED_SLOP = join(import.meta.dir, "..", "tools/oxlint/staged-slop.ts");
const SLOP_FILES = {
  "tools/a.ts": [
    'import { readRows } from "./b.ts";',
    "console.log(readRows);",
    "export function lonely(): number {",
    "  return 2;",
    "}",
  ],
  "tools/b.ts": [
    "export function readRows(): number {",
    "  return existing() + internal();",
    "}",
    "function internal() { return 1; }",
    "export function existing() { return 2; }",
  ],
  "tools/b.test.ts": ['import { internal, existing } from "./b.ts";', "console.log(internal(), existing());"],
};
const slopRoot = mkdtempSync(join(tmpdir(), "ana-staged-slop-"));
const slopTemplate = join(slopRoot, "template");
const gitAt = (cwd: string, ...args: string[]): string => execTextSync("git", args, { cwd }).trim();
mkdirSync(join(slopTemplate, "tools"), { recursive: true });
for (const [path, lines] of Object.entries(SLOP_FILES)) {
  writeFileSync(join(slopTemplate, path), `${lines.join("\n")}\n`);
}
gitAt(slopTemplate, "init", "-q");
gitAt(slopTemplate, "config", "user.email", "fixture@localhost");
gitAt(slopTemplate, "config", "user.name", "fixture");
gitAt(slopTemplate, "add", "-A");
gitAt(slopTemplate, "commit", "-qm", "base");
afterAll(() => rmSync(slopRoot, { recursive: true, force: true }));

type Place = readonly [path: string, line: number, replacement?: string];
interface Change {
  staged?: readonly Place[];
  unstaged?: readonly Place[];
  added?: string;
}

function touch(root: string, [path, line, replacement]: Place): void {
  const lines = readFileSync(join(root, path), "utf8").split("\n");
  lines[line - 1] = replacement ?? `${lines[line - 1]} `;
  writeFileSync(join(root, path), lines.join("\n"));
}

function stagedSlop({ staged = [], unstaged = [], added }: Change) {
  const root = mkdtempSync(join(slopRoot, "case-"));
  cpSync(slopTemplate, root, { recursive: true });
  for (const place of staged) touch(root, place);
  if (added !== undefined) writeFileSync(join(root, added), "console.log(1);\n");
  gitAt(root, "add", "-A");
  for (const place of unstaged) touch(root, place);
  const { status, stderr } = spawnTextSync(capturedExecPath, [STAGED_SLOP], { cwd: root });
  const report = join(gitAt(root, "rev-parse", "--absolute-git-dir"), "ana", "slop-report.md");
  return {
    status,
    canAnswer: stderr.includes("bun run not-slop -- answer"),
    sites: [...stderr.matchAll(/^ {2}\d+\. (\S+) (\S+) \[/gmu)].map(([, kind, where]) => `${kind} ${where}`),
    tally: existsSync(report) ? readFileSync(report, "utf8").split("\n")[2] : null,
  };
}

const tallyOf = (elsewhere: number): string =>
  `1 sites touch the lines this commit changes; ${elsewhere} more sit elsewhere in the files it stages.`;
const CLEAN = { status: 0, canAnswer: false, sites: [], tally: null };
const EXPORT_LINE = {
  status: 1,
  canAnswer: true,
  sites: ["no-unused-export tools/a.ts:3"],
  tally: tallyOf(1),
};

describe("the pre-commit slop gate over a fixture repository's staged lines", () => {
  it.each([
    ["nothing staged", {}, CLEAN],
    ["edits inside a previously exposed helper", { staged: [["tools/b.ts", 5]] }, CLEAN],
    [
      "a private helper exposed only to tests",
      { staged: [["tools/b.ts", 4, "export function internal() { return 1; }"]] },
      { status: 1, canAnswer: false, sites: ["no-test-only-export tools/b.ts:4"], tally: tallyOf(0) },
    ],
    [
      "a default assignment exposed only to tests",
      {
        staged: [
          ["tools/b.ts", 6, "export default internal;"],
          ["tools/b.test.ts", 1, 'import internal, { existing } from "./b.ts";'],
        ],
      },
      { status: 1, canAnswer: false, sites: ["no-test-only-export tools/b.ts:6"], tally: tallyOf(0) },
    ],
    ["an unused export's own line", { staged: [["tools/a.ts", 3]] }, EXPORT_LINE],
    ["only the line after it", { staged: [["tools/a.ts", 4]] }, CLEAN],
    ["the export's line changed but unstaged", { unstaged: [["tools/a.ts", 3]] }, CLEAN],
    [
      "a staged file judged on disk",
      { staged: [["tools/a.ts", 4]], unstaged: [["tools/a.ts", 3]] },
      EXPORT_LINE,
    ],
    [
      "a new file nothing imports",
      { added: "tools/d.ts" },
      { status: 1, canAnswer: true, sites: ["no-unused-module tools/d.ts"], tally: tallyOf(0) },
    ],
  ] satisfies [string, Change, ReturnType<typeof stagedSlop>][])("%s", (_name, change, expected) => {
    expect(stagedSlop(change)).toEqual(expected);
  });
});
