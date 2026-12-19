import { existsSync, readdirSync, readFileSync } from "../../src/meta/filesystem.ts";
import { gitMaybe } from "../../src/meta/git.ts";
import { dirname, join } from "../../src/meta/path.ts";
import { AUTHORED_ROOTS, corpus } from "../loc/source-policy.ts";
import { NOT_SLOP_LEDGER, readLedger, siteExcerpt, siteId, TREE_RULE_PREFIX } from "./not-slop-ledger.ts";
import type { Place } from "./not-slop-ledger.ts";
import type { RuleExample } from "./rule-examples.ts";
import { buildImportGraph, deadExports, isTestPath, parsedSources, unusedReexports } from "./tree-ast.ts";

type TreeFindingKind = keyof typeof TREE_FINDING_ARGUMENTS;

export interface TreeFinding {
  readonly kind: TreeFindingKind;
  readonly path: string;
  readonly line: number;
  readonly detail: string;
  readonly stagedOnly?: boolean;
  readonly places?: readonly { readonly path: string; readonly line: number; readonly end: number }[];
}

export interface TreeSite extends TreeFinding {
  readonly id: string;
  readonly excerpt: string;
}

export const TREE_FINDING_ARGUMENTS = {
  "no-unused-export":
    "A named export that no other module imports (resolved through the AST import graph, including re-exports, namespace imports, dynamic imports, and import types). Drop `export`, or delete the symbol if its own module never uses it.",
  "no-test-only-export":
    "Only tests import this function or class. Delete dead helpers and exercise live private helpers through their production entry point. The staged check also rejects newly exposed internal helpers.",
  "no-unused-reexport":
    'A re-export (`export { a } from "./owner.ts"`, or `export { a }` of an imported binding) that no other module imports from this forwarder. Delete the unused forward. Package `index` files and `node:` forwards are skipped.',
  "no-superseded-schema-tag":
    "A `name/vN` tag spelled in a production file while another production file spells a later version of it. Drop the obsolete reader branch.",
  "no-unused-module":
    "A module no file imports, spawns, or names in source, scripts, hooks, workflows, or docs. Delete it, or wire it where it runs.",
  "no-test-only-module":
    "A production module that only tests import or name. Delete it with its tests, or import it where production needs it.",
  "no-stale-reference":
    "A backticked repository path or relative Markdown link in prose or a TypeScript comment that names no file or directory, or an `ANA_*` setting documented in `.env*.example`, AGENTS.md, or a skill doc under `.claude/skills/` that no code or script reads. Point live docs at the current path or cite `<sha>:path` for history.",
} as const;

export const TREE_FINDING_EXAMPLES: Readonly<Record<TreeFindingKind, readonly RuleExample[]>> = {
  "no-unused-export": [
    {
      before:
        "export function internalSum(values: readonly number[]): number {\n  return values.reduce((total, one) => total + one, 0);\n}",
      after:
        "function internalSum(values: readonly number[]): number {\n  return values.reduce((total, one) => total + one, 0);\n}",
    },
  ],
  "no-test-only-export": [
    {
      before: "export function rankOf(row: Row): number {\n  return row.rank;\n}",
      after:
        "export function ranked(rows: readonly Row[]): number[] {\n  return rows.map((row) => row.rank);\n}",
    },
  ],
  "no-unused-reexport": [
    {
      before: 'export { headroomStatus } from "./room.ts";',
      after: 'import { headroomStatus } from "./room.ts";',
    },
  ],
  "no-superseded-schema-tag": [
    {
      before:
        'if (record.schema === "receipt/\u00761" || record.schema === "receipt/\u00762") return record;',
      after: 'if (record.schema === "receipt/\u00762") return record;',
    },
  ],
  "no-unused-module": [
    {
      before: "export function draftHelpers(): number {\n  return 1;\n}",
      after: 'import { draftHelpers } from "./draft-helpers.ts";\nexport const ready = draftHelpers();',
    },
  ],
  "no-test-only-module": [
    {
      before: 'export function onlyTestReads(): string {\n  return "ok";\n}',
      after: 'import { onlyTestReads } from "./helper.ts";\nexport const status = onlyTestReads();',
    },
  ],
  "no-stale-reference": [
    {
      before: "// Measured on `src/run/admission.ts`.\nexport const FLOOR = 8;",
      after: "// Measured on `5bc9988:src/run/admission.ts`.\nexport const FLOOR = 8;",
    },
    {
      before: "// # \u0041NA_CENTRAL=here",
      after: 'export const SETTINGS = ["\u0041NA_HOSTS"];',
    },
  ],
};

const PARSABLE = /\.(?:ts|tsx|mts|mjs|js)$/u;
const READER_ROOTS = ["src", "tools", "vendor", "test", "packages", "scripts", ".claude", "studies"] as const;
const READ_AS_SOURCE = [".ts", ".tsx", ".mts", ".mjs", ".js", ".py", ".json"];
const DEAD_EXPORT_ROOTS = [...AUTHORED_ROOTS, ".claude/skills/main"] as const;
const OWNED_ROOTS = [...AUTHORED_ROOTS, ".claude"];
const UNREAD = ["vendor/pi-claude-bridge/"];
const PROSE_ROOTS = [...READER_ROOTS, "docs", ".github", ".codex", ".config", ".harness"];
const PROSE_SUFFIXES = [".md", ".cjs", ".zsh", ".sh", ".yml", ".yaml", ".toml", ".html"];
const ROOT_FILES = [
  "package.json",
  "bunfig.toml",
  "biome.json",
  ".oxlintrc.json",
  "tsconfig.json",
  "AGENTS.md",
  "README.md",
  ".githooks/pre-commit",
  ".githooks/pre-push",
];
const CODE_PATH = /\.(?:ts|tsx|mts|mjs|js|cjs)$/u;
const DECLARATION_FILE = /\.d\.m?ts$/u;
const SCHEMA_TAG = /["']([a-z][a-z0-9-]*)\/v(\d+)["']/gu;
const RELATIVE = /["'](\.\.?\/[^"'\s]*)["']/gu;
const SPELLED_PATH = /[\w./-]*[\w-]\.(?:ts|tsx|mts|mjs|js|cjs)(?!\w)/gu;
const REF_PATH = /(?<![\w./#@:$-])((?:src|tools|test|packages|docs|vendor|studies|\.claude)\/[\w./@+-]*)/gu;
const SPAN = /`([^`\n]+)`/gu;
const CODE_SPAN = /(`+)(?:(?!\1)[^`\n])*\1/gu;
const MD_LINK = /\[[^\]]*\]\(([^)\s#?]+)(?:[?#][^)\s]*)?(?:\s+"[^"]*")?\)/gu;
const EXTERNAL_URI = /^(?:[a-z][a-z0-9+.-]*:|#)/iu;
const FILE_LIKE = /\/|\.[a-z0-9]{1,8}$/iu;
const LINK_PLACEHOLDER = /[<*{[$…]/u;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
const PLACEHOLDER_AFTER = /^[<*{[$…]/u;
const ONE_LETTER_STEM = /\/[A-Za-z]\.\w+$/u;
const TRAILING = /[.,;:)]+$/u;
const STALE_UNREAD = ["vendor/", "studies/", "docs/v1.md"];
const COMMENT_LINE = /^\s*(?:\/\/|\/?\*)/u;
const COMMENTED = /\.(?:ts|tsx|mts)$/u;
const SETTING = /\bANA_[A-Z0-9_]*[A-Z0-9]\b/gu;
const ENV_EXAMPLE = /^\.env(?:\.[\w-]+)*\.example$/u;
const SETTING_DOCS = /^AGENTS\.md$|^\.claude\/skills\/.*\.md$/u;
const READS_SETTINGS = /\.(?:ts|tsx|mts|mjs|js|cjs|sh|zsh|py|json|yml|yaml|toml)$|^\.githooks\//u;

const fileName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

function codeOf(path: string, text: string): string {
  if (path.endsWith(".json")) return text;
  const comment = path.endsWith(".py") ? /^\s*#/u : /^\s*(?:\/\/|\/?\*)/u;
  return text
    .split("\n")
    .map((line) => (comment.test(line) ? "" : line))
    .join("\n");
}

function supersededSchemaTags(code: ReadonlyMap<string, string>): TreeFinding[] {
  const tags: { path: string; line: number; name: string; version: number }[] = [];
  for (const [path, text] of code) {
    if (isTestPath(path) || !text.includes("/v")) continue;
    for (const [index, line] of text.split("\n").entries()) {
      for (const match of line.matchAll(SCHEMA_TAG)) {
        tags.push({ path, line: index + 1, name: match[1] ?? "", version: Number(match[2]) });
      }
    }
  }
  const latest = new Map<string, (typeof tags)[number]>();
  for (const tag of tags) if (tag.version > (latest.get(tag.name)?.version ?? -1)) latest.set(tag.name, tag);
  const stale = Map.groupBy(
    tags.filter((tag) => tag.version < (latest.get(tag.name)?.version ?? 0)),
    (tag) => `${tag.path}\0${tag.name}`,
  );
  return [...stale.values()].flatMap(([first, ...rest]): TreeFinding[] => {
    const top = first && latest.get(first.name);
    if (!top) return [];
    const versions = [...new Set([first, ...rest].map((tag) => tag.version))].toSorted((a, b) => a - b);
    const spelled = versions.map((version) => `\`${top.name}/v${String(version)}\``).join(", ");
    const detail = `${spelled} still spelled here after \`${top.name}/v${String(top.version)}\` in ${top.path}:${String(top.line)}`;
    return [{ kind: "no-superseded-schema-tag", path: first.path, line: first.line, detail }];
  });
}

function modulesNamed(
  reader: string,
  text: string,
  byName: ReadonlyMap<string, readonly string[]>,
): Set<string> {
  const named = new Set<string>();
  for (const [, specifier = ""] of text.matchAll(RELATIVE)) {
    const base = join(dirname(reader), specifier);
    const stem = base.replace(/\.m?js$/u, "");
    for (const candidate of [base, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${base}/index.ts`]) {
      if (byName.get(fileName(candidate))?.includes(candidate) === true) named.add(candidate);
    }
  }
  for (const match of text.matchAll(SPELLED_PATH)) {
    const barePath = match[0].replace(/^(?:\.\.?\/|\/)+/u, "");
    const path = text[match.index - 1] === "$" ? barePath.slice(barePath.indexOf("/") + 1) : barePath;
    for (const module of byName.get(fileName(path)) ?? []) {
      if (module === path || module.endsWith(`/${path}`) || path.endsWith(`/${module}`)) named.add(module);
    }
  }
  named.delete(reader);
  return named;
}

export function unreadModules(
  code: ReadonlyMap<string, string>,
  prose: ReadonlyMap<string, string> = new Map(),
): TreeFinding[] {
  const modules = [...code.keys()].filter(
    (path) => CODE_PATH.test(path) && !DECLARATION_FILE.test(path) && !isTestPath(path),
  );
  const byName = Map.groupBy(modules, fileName);
  const readers = new Map(modules.map((path) => [path, { production: 0, tests: 0 }]));
  for (const [reader, text] of [...code, ...prose]) {
    for (const module of modulesNamed(reader, text, byName)) {
      const count = readers.get(module);
      if (count !== undefined) count[isTestPath(reader) ? "tests" : "production"] += 1;
    }
  }
  return [...readers].flatMap(([path, { production, tests }]): TreeFinding[] => {
    if (production > 0) return [];
    if (tests === 0) {
      return [{ kind: "no-unused-module", path, line: 0, detail: "no file imports, spawns or names it" }];
    }
    const detail = `read by ${tests === 1 ? "one test file" : `${String(tests)} test files`} and nothing else`;
    return [{ kind: "no-test-only-module", path, line: 0, detail }];
  });
}

function present(root: string, document: string, path: string): boolean {
  for (let dir = dirname(document); ; dir = dirname(dir)) {
    const candidate = dir === "." ? path : join(dir, path);
    if (existsSync(root === "." ? candidate : join(root, candidate))) return true;
    if (dir === "." || dir === "/" || dir === "") return false;
  }
}

interface Fence {
  readonly ch: string;
  readonly len: number;
}

function nextFence(
  line: string,
  current: Fence | null,
): { readonly matched: boolean; readonly fence: Fence | null } {
  const marker = FENCE.exec(line);
  if (marker === null) return { matched: false, fence: current };
  const [, ticks = "", rest = ""] = marker;
  const ch = ticks[0] ?? "";
  if (current === null) {
    return ch === "`" && rest.includes("`")
      ? { matched: false, fence: null }
      : { matched: true, fence: { ch, len: ticks.length } };
  }
  return ch === current.ch && ticks.length >= current.len && rest.trim() === ""
    ? { matched: true, fence: null }
    : { matched: false, fence: current };
}

function staleReferences(texts: ReadonlyMap<string, string>, root = "."): TreeFinding[] {
  const cited: {
    path: string;
    line: number;
    cited: { readonly ignoreKey: string; readonly display: string }[];
  }[] = [];
  const at = (p: string) => (root === "." ? p : join(root, p));
  for (const [path, text] of texts) {
    const prose = path.endsWith(".md");
    if (STALE_UNREAD.some((rootDir) => path.startsWith(rootDir)) || !(prose || COMMENTED.test(path))) {
      continue;
    }
    let fence: Fence | null = null;
    for (const [index, line] of text.split("\n").entries()) {
      if (prose) {
        const stepped = nextFence(line, fence);
        fence = stepped.fence;
        if (stepped.matched) continue;
      }
      if (!prose && !COMMENT_LINE.test(line)) continue;
      const linked =
        prose && fence === null
          ? [...line.replaceAll(CODE_SPAN, "").matchAll(MD_LINK)].flatMap(([, raw = ""]) => {
              if (
                raw === "" ||
                raw.startsWith("/") ||
                EXTERNAL_URI.test(raw) ||
                LINK_PLACEHOLDER.test(raw) ||
                !FILE_LIKE.test(raw)
              ) {
                return [];
              }
              const target = join(dirname(path), raw);
              const rel = target.startsWith("./") ? target.slice(2) : target;
              if (rel === ".." || rel.startsWith("../")) return [{ ignoreKey: raw, display: raw }];
              return existsSync(at(rel)) ? [] : [{ ignoreKey: rel, display: raw }];
            })
          : [];
      const gone = [
        ...[...line.matchAll(SPAN)]
          .flatMap(([, span = ""]) =>
            [...span.matchAll(REF_PATH)].flatMap((match) => {
              const one = (match[1] ?? "").replace(TRAILING, "");
              const after = span.slice(match.index + match[0].length);
              const skip = PLACEHOLDER_AFTER.test(after) || one.includes("...") || ONE_LETTER_STEM.test(one);
              return skip ? [] : [one];
            }),
          )
          .filter((one) => !present(root, path, one))
          .map((one) => ({ ignoreKey: one, display: one })),
        ...linked,
      ];
      if (gone.length > 0) cited.push({ path, line: index + 1, cited: gone });
    }
  }
  const unique = [...new Set(cited.flatMap((one) => one.cited.map((item) => item.ignoreKey)))];
  const skip =
    unique.length === 0
      ? new Set<string>()
      : new Set(
          (
            gitMaybe(
              root,
              "check-ignore",
              "--no-index",
              ...unique.flatMap((one) => (one.endsWith("/") ? [one] : [one, `${one}/`])),
            ) ?? ""
          )
            .split("\n")
            .map((one) => one.replace(/\/$/u, "")),
        );
  const missing = cited.flatMap(({ path, line, cited: gone }): TreeFinding[] => {
    const names = [
      ...new Set(
        gone.filter((one) => !skip.has(one.ignoreKey.replace(/\/$/u, ""))).map((one) => one.display),
      ),
    ];
    if (names.length === 0) return [];
    const detail = `${names.map((name) => `\`${name}\``).join(", ")} ${names.length === 1 ? "names" : "name"} nothing in this tree`;
    return [{ kind: "no-stale-reference", path, line, detail }];
  });
  const read = new Set(
    [...texts].flatMap(([path, text]) => (READS_SETTINGS.test(path) ? (text.match(SETTING) ?? []) : [])),
  );
  const unread = [...texts].flatMap(([path, text]): TreeFinding[] =>
    SETTING_DOCS.test(path) || ENV_EXAMPLE.test(path)
      ? text.split("\n").flatMap((line, index): TreeFinding[] => {
          const names = [...new Set(line.match(SETTING))].filter((name) => !read.has(name));
          if (names.length === 0) return [];
          const detail = `${names.map((name) => `\`${name}\``).join(", ")} documented, and no code reads it`;
          return [{ kind: "no-stale-reference", path, line: index + 1, detail }];
        })
      : [],
  );
  return [...missing, ...unread];
}

function sitePlaces(finding: TreeFinding, files: ReadonlyMap<string, string>): Place[] {
  if (finding.line === 0) return [{ path: finding.path, text: "" }];
  const places = finding.places ?? [{ path: finding.path, line: finding.line, end: finding.line }];
  return places.map((place) => ({
    path: place.path,
    text: (files.get(place.path) ?? "")
      .split("\n")
      .slice(place.line - 1, place.end)
      .join("\n"),
  }));
}

export function treeSites(root = ".", before?: ReadonlyMap<string, string>): TreeSite[] {
  const at = (path: string) => (root === "." ? path : join(root, path));
  const files = corpus(READER_ROOTS, READ_AS_SOURCE, root);
  const envFiles = readdirSync(root)
    .filter((name) => ENV_EXAMPLE.test(name))
    .map((name) => [name, readFileSync(at(name), "utf8")] as const);
  const prose = new Map([...corpus(PROSE_ROOTS, PROSE_SUFFIXES, root), ...envFiles]);
  for (const path of ROOT_FILES) if (existsSync(at(path))) prose.set(path, readFileSync(at(path), "utf8"));
  const parsable = new Map([...files].filter(([path]) => PARSABLE.test(path) && !path.startsWith("vendor/")));
  const ownedFiles = new Map(
    [...parsable].filter(
      ([path]) =>
        OWNED_ROOTS.some((ownedRoot) => path.startsWith(`${ownedRoot}/`)) &&
        !UNREAD.some((tree) => path.startsWith(tree)),
    ),
  );
  const parsedOwned = parsedSources(ownedFiles);
  const parsedAuthored = new Map(
    [...parsedOwned].filter(([path]) =>
      DEAD_EXPORT_ROOTS.some((ownedRoot) => path.startsWith(`${ownedRoot}/`)),
    ),
  );
  const extraFiles = new Map(
    [...parsable].filter(
      ([path, text]) => !ownedFiles.has(path) && /(?:\bfrom\s*["'][.#]|\bimport\s*\(|\bexport\b)/u.test(text),
    ),
  );
  const parsedAll = new Map([...parsedOwned, ...parsedSources(extraFiles)]);
  const graph = buildImportGraph(parsedAll);
  const code = new Map([...files].map(([path, text]) => [path, codeOf(path, text)]));
  const all = new Map([...files, ...prose]);
  return [
    ...deadExports(parsedAuthored, graph, before),
    ...unusedReexports(parsedOwned, graph, new Set(parsedAll.keys())),
    ...supersededSchemaTags(code),
    ...unreadModules(code, prose),
    ...staleReferences(all, root),
  ]
    .filter((finding) => !UNREAD.some((unreadRoot) => finding.path.startsWith(unreadRoot)))
    .map((finding) => {
      const places = sitePlaces(finding, all);
      return {
        ...finding,
        id: siteId(`${TREE_RULE_PREFIX}${finding.kind}`, places),
        excerpt: siteExcerpt(places),
      };
    });
}

export function treeFindings(root = ".", before?: ReadonlyMap<string, string>): TreeSite[] {
  const ledgerPath = root === "." ? NOT_SLOP_LEDGER : join(root, NOT_SLOP_LEDGER);
  const text = existsSync(ledgerPath) ? readFileSync(ledgerPath, "utf8") : "";
  const answered = new Set(readLedger(text).answers.map((answer) => answer.id));
  return treeSites(root, before).filter((site) => !answered.has(site.id));
}
