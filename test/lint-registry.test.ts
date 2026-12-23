import { describe, expect, it } from "bun:test";
import config from "../.oxlintrc.json" with { type: "json" };
import { parseJsonAs } from "../src/meta/json-runtime.ts";
import type { JsonValue } from "../src/meta/json-shape.ts";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { gitText } from "../src/meta/git.ts";
import { tmpdir } from "../src/meta/os.ts";
import { capturedExecPath } from "../src/meta/process.ts";
import { dirname, join, resolve } from "../src/meta/path.ts";
import { decodeOutput, runSync } from "../src/meta/subprocess.ts";
import {
  type Answer,
  formatLedger,
  ledgerOnDisk,
  NOT_SLOP_LEDGER,
  readLedger,
  siteId,
  staleLedgerProblems,
  TREE_RULE_PREFIX,
  unanswerable,
} from "../tools/oxlint/not-slop-ledger.ts";
import { isExemptComment, isSubstantiveSafetyComment } from "../tools/oxlint/comment-markers.ts";
import { PLUGINS } from "../tools/oxlint/plugins.ts";
import { TREE_FINDING_ARGUMENTS, treeFindings, treeSites } from "../tools/oxlint/tree-findings.ts";
import { BUN_LINT_ARGS, type Diagnostic, lintSite } from "../tools/runtime/lint.ts";
import { present } from "./helpers/matchers.ts";

const RULE_NAME = /^(?:no|prefer|require|max)-[a-z]+(?:-[a-z]+)*$/u;
const DOCUMENTS = [
  "tools/oxlint/HABITS.md",
  "tools/oxlint/FIXER-DECISIONS.md",
  "tools/oxlint/rules-off.tsv",
  ".claude/skills/simplify/SKILL.md",
];
const PREFIXED = /(?<![\w./-])(?:ana|anti-slop|tree)\/[a-z][a-z0-9-]*[a-z0-9](?![\w/.-])/gu;
const BACKTICKED = /`((?:no|prefer|require|max)-[a-z-]+)`/gu;
const FIXABLE = /fixable: "code"/u;
const TOP: Readonly<Record<string, JsonValue>> = config.rules;
const HEADER = "id\trule\tpath\tanswered\treason\texcerpt";

const REPO = resolve(import.meta.dirname, "..");
const OXLINT = join(REPO, "tools/oxlint");
const read = (path: string): string => readFileSync(join(REPO, path), "utf8");

const RULES = [...PLUGINS].flatMap(([plugin, { rules }]) =>
  Object.keys(rules).map((rule) => `${plugin}/${rule}`),
);
const KINDS = Object.keys(TREE_FINDING_ARGUMENTS).map((kind) => `${TREE_RULE_PREFIX}${kind}`);
const KNOWN = new Set([...RULES, ...KINDS]);
const nameOf = (id: string): string => id.slice(id.indexOf("/") + 1);

const SOURCES = [...PLUGINS.keys()].flatMap((plugin) =>
  readdirSync(join(OXLINT, plugin, "rules"))
    .filter((file) => file.endsWith(".ts"))
    .map((file) => ({
      id: `${plugin}/${file.slice(0, -3)}`,
      source: read(`tools/oxlint/${plugin}/rules/${file}`),
    })),
);

describe("the rule registry", () => {
  it("names every rule and scan for what it rejects or asks for, by no-, prefer-, require- or max-", () => {
    expect([...KNOWN].filter((id) => !RULE_NAME.test(nameOf(id)))).toStrictEqual([]);
  });

  it("registers each rule file under its own name, in the plugin its folder names", () => {
    const folders = readdirSync(OXLINT).filter((name) => existsSync(join(OXLINT, name, "index.ts")));
    expect(folders.toSorted()).toStrictEqual([...PLUGINS.keys()].toSorted());
    expect(SOURCES.map(({ id }) => id).toSorted()).toStrictEqual(RULES.toSorted());
  });

  it("runs every rule from .oxlintrc.json, and configures none that does not exist", () => {
    const configured = [
      ...Object.keys(config.rules),
      ...config.overrides.flatMap((override) => Object.keys(override.rules)),
    ].filter((id) => PLUGINS.has(id.split("/")[0] ?? ""));
    expect(configured.filter((id) => !KNOWN.has(id))).toStrictEqual([]);
    expect(RULES.filter((id) => !configured.includes(id))).toStrictEqual([]);
  });

  it("spells no rule or scan that does not exist in the documents and the ledger that name them", () => {
    const spelled = DOCUMENTS.flatMap((path) => [...read(path).matchAll(PREFIXED)].map(([id]) => id));
    const { answers, unread } = readLedger(read(NOT_SLOP_LEDGER));
    expect(unread).toStrictEqual([]);
    expect(
      [...spelled, ...answers.map((answer) => answer.rule)].filter((id) => !KNOWN.has(id)),
    ).toStrictEqual([]);
    const names = new Set(RULES.map(nameOf));
    const fixers = [...read("tools/oxlint/FIXER-DECISIONS.md").matchAll(BACKTICKED)].map(
      ([, name = ""]) => name,
    );
    expect(fixers.filter((name) => !names.has(name))).toStrictEqual([]);
  });
});

describe("the fixer declarations", () => {
  const decisions = read("tools/oxlint/FIXER-DECISIONS.md");

  it("makes every rule declare a fixer or write 'no fix', and appear in the record of why", () => {
    expect(SOURCES.filter(({ source }) => !FIXABLE.test(source) && !/no fix/iu.test(source))).toStrictEqual(
      [],
    );
    expect(SOURCES.filter(({ id }) => !decisions.includes(nameOf(id))).map(({ id }) => id)).toStrictEqual([]);
  });

  it("keeps the declaration and the fix agreeing, because oxlint drops a fix from an undeclared rule", () => {
    const disagree = SOURCES.filter(({ source }) => FIXABLE.test(source) !== /\bfix: \(fixer/u.test(source));
    expect(disagree.map(({ id }) => id)).toStrictEqual([]);
  });
});

const OFF = read("tools/oxlint/rules-off.tsv")
  .trimEnd()
  .split("\n")
  .slice(1)
  .map((line) => {
    const [rule = "", files = "", sites = "", status = "", reason = ""] = line.split("\t");
    return { rule, files, sites, status, reason };
  });
const isOff = (severity: unknown): boolean =>
  severity === "off" || (Array.isArray(severity) && severity[0] === "off");

describe("the core rules left off", () => {
  it("names a file that exists in every override entry that is not a glob, and only turns rules off there", () => {
    const listing = config.overrides.filter((override) =>
      override.files.every((entry) => !entry.includes("*")),
    );
    expect(
      listing.flatMap((override) => override.files.filter((entry) => !existsSync(join(REPO, entry)))),
    ).toEqual([]);
    expect(
      listing.flatMap((override) => Object.entries(override.rules).filter(([, level]) => level !== "off")),
    ).toEqual([]);
  });

  it("turns no rule off at the top level, and one off for some files only beside its row", () => {
    expect(Object.keys(TOP).filter((rule) => isOff(TOP[rule]))).toEqual([]);
    const unrecorded = config.overrides.flatMap((override) =>
      Object.entries(override.rules)
        .filter(([, severity]) => isOff(severity))
        .map(([rule]) => `${rule} ${override.files.join(",")}`)
        .filter((entry) => !OFF.some((row) => `${row.rule} ${row.files}` === entry)),
    );
    expect(unrecorded).toEqual([]);
    const malformed = OFF.filter(
      (row) => !/^\d+$/u.test(row.sites) || row.status !== "off" || row.reason === "",
    );
    expect(malformed).toEqual([]);
  });

  it("decides every rule Oxlint offers in scope: configured, or a row with its sentence", () => {
    const folder = mkdtempSync(join(tmpdir(), "ana-oxlint-rules-"));
    const listing = join(folder, "rules.json");
    const listed = Bun.spawnSync({
      cmd: [capturedExecPath, ...BUN_LINT_ARGS, "--rules", "-f", "json"],
      cwd: REPO,
      stdout: Bun.file(listing),
      timeout: 30_000,
    });
    expect(listed.exitCode).toBe(0);
    const text = readFileSync(listing, "utf8");
    rmSync(folder, { recursive: true });
    const scopes = new Set(["eslint", "import", "node", "oxc", "promise", "typescript", "unicorn"]);
    const categories = new Set(["correctness", "suspicious", "perf", "pedantic", "style", "restriction"]);
    const offered = parseJsonAs<{ scope: string; value: string; category: string }[]>(text)
      .filter(({ scope, category }) => scopes.has(scope) && categories.has(category))
      .map(({ scope, value }) => `${scope}/${value}`);
    const everywhere = new Set(OFF.filter((row) => row.files === "*").map((row) => row.rule));
    expect(offered.filter((rule) => TOP[rule] === undefined && !everywhere.has(rule))).toEqual([]);
    expect([...everywhere].filter((rule) => TOP[rule] !== undefined || !offered.includes(rule))).toEqual([]);
  });
});

const row = (overrides: Partial<Answer>): Answer => ({
  id: "0123456789ab",
  rule: "anti-slop/no-runtime-typeof",
  path: "src/meta/json-shape.ts",
  answered: "2026-09-21",
  reason: "the one typeof behind isString",
  excerpt: 'return typeof value === "string";',
  ...overrides,
});

function finding(source: string, line: number, head: string): Diagnostic {
  const lines = source.split("\n");
  const offset =
    new TextEncoder().encode(lines.slice(0, line - 1).join("\n")).length +
    (line > 1 ? 1 : 0) +
    present(lines[line - 1]).indexOf(head);
  return {
    message: "m",
    code: "anti-slop(no-runtime-typeof)",
    severity: "error",
    filename: "src/example.ts",
    labels: [{ span: { offset, length: new TextEncoder().encode(head).length, line, column: 1 } }],
  };
}

describe("the not-slop ledger", () => {
  it("ids a site by every place it spans, ignoring order and spacing", () => {
    const first = { path: "src/a.ts", text: "const kept = rows.filter(Boolean);" };
    const second = { path: "src/b.ts", text: first.text };
    const id = siteId("tree/no-duplicate-block", [first, second]);
    expect(siteId("tree/no-duplicate-block", [second, { ...first, text: `  ${first.text}\n` }])).toBe(id);
    expect(
      siteId("tree/no-duplicate-block", [first, { ...second, text: "rows.filter(isString);" }]),
    ).not.toBe(id);
  });

  it("keeps a lint site's id when lines arrive above it, and loses it when its line changes", () => {
    const source = 'export function isString(value: unknown) {\n  return typeof value === "string";\n}\n';
    const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
    const site = lintSite(finding(source, 2, "typeof value"), bytes(source));
    const moved = `// a note\n\n${source}`;
    const edited = source.replace('"string"', '"number"');
    expect(site).not.toBeNull();
    expect(lintSite(finding(moved, 4, "typeof value"), bytes(moved))?.id).toBe(site?.id);
    expect(lintSite(finding(edited, 2, "typeof value"), bytes(edited))?.id).not.toBe(site?.id);
  });

  it("refuses a short reason, a bad id, a bad date, an unknown header, and rules it cannot answer", () => {
    const rows = [row({ reason: "not slop" }), row({ id: "b468e7f2" }), row({ answered: "yesterday" })];
    const ledger = readLedger([HEADER, ...rows.map((one) => Object.values(one).join("\t"))].join("\n"));
    expect([ledger.answers, ledger.unread.length]).toStrictEqual([[], 3]);
    expect(readLedger("id shape path why\n").unread).toHaveLength(1);
    for (const [rule, refused] of [
      ["eslint/no-shadow", true],
      ["anti-slop/prefer-subpath-import", true],
      ["ana/no-such-rule", true],
      ["ana/no-inline-slop-answer", true],
      ["ana/no-comments", true],
      ["anti-slop/no-runtime-typeof", false],
      ["tree/no-duplicate-block", false],
    ] as const) {
      expect([rule, unanswerable(rule) !== null]).toStrictEqual([rule, refused]);
    }
  });

  it("writes one row per id, sorted, with the later of two answers to one site", () => {
    const text = formatLedger([
      row({ id: "bbbbbbbbbbbb", path: "src/z.ts" }),
      row({ id: "aaaaaaaaaaaa", reason: "the first answer, since replaced" }),
      row({ id: "aaaaaaaaaaaa", reason: "the answer a union merge kept last" }),
    ]);
    const { answers } = readLedger(text);
    expect(answers.map((answer) => [answer.id, answer.reason])).toStrictEqual([
      ["aaaaaaaaaaaa", "the answer a union merge kept last"],
      ["bbbbbbbbbbbb", "the one typeof behind isString"],
    ]);
  });

  it("reports unread rows and stale rows only within the caller's selected rule slice", () => {
    const treeAnswer = row({ id: "111111111111", rule: "tree/no-duplicate-block", path: "src/a.ts" });
    const liveTree = row({ id: "222222222222", rule: "tree/no-unused-export", path: "src/b.ts" });
    const lintAnswer = row({ id: "333333333333", rule: "anti-slop/no-runtime-typeof", path: "src/c.ts" });
    const ledger = { answers: [treeAnswer, liveTree, lintAnswer], unread: ["line 2: bad row"] };
    const seen = new Set([liveTree.id]);
    expect(
      staleLedgerProblems(ledger, seen, (answer) => answer.rule.startsWith(TREE_RULE_PREFIX)),
    ).toStrictEqual([
      `${NOT_SLOP_LEDGER}: line 2: bad row`,
      `${NOT_SLOP_LEDGER}: ${treeAnswer.id} ${treeAnswer.rule} ${treeAnswer.path}: no finding has this id any more; bun run not-slop -- prune`,
    ]);
    expect(
      staleLedgerProblems(ledger, seen, (answer) => !answer.rule.startsWith(TREE_RULE_PREFIX)),
    ).toStrictEqual([
      `${NOT_SLOP_LEDGER}: line 2: bad row`,
      `${NOT_SLOP_LEDGER}: ${lintAnswer.id} ${lintAnswer.rule} ${lintAnswer.path}: no finding has this id any more; bun run not-slop -- prune`,
    ]);
  });
});

describe("the comment markers", () => {
  it("classifies exempt comments", () => {
    expect([
      isExemptComment({ value: "!/usr/bin/env bun", placement: "shebang", fileRole: "other" }),
      isExemptComment({
        value: " SAFETY: checked under flock before rename",
        placement: "normal",
        fileRole: "other",
      }),
      isExemptComment({ value: " SAFETY: ok", placement: "normal", fileRole: "other" }),
      isExemptComment({ value: "* @invariant ", placement: "normal", fileRole: "other" }),
      isExemptComment({ value: " oxlint-disable-next-line", placement: "normal", fileRole: "other" }),
      isExemptComment({ value: " no fix: ambiguous", placement: "normal", fileRole: "rule" }),
      isExemptComment({ value: " mentions `SAFETY:` in prose", placement: "normal", fileRole: "other" }),
      isExemptComment({ value: " ordinary comment", placement: "normal", fileRole: "other" }),
    ]).toStrictEqual([true, true, false, true, true, true, false, false]);
    expect([
      isSubstantiveSafetyComment(" SAFETY: `KINDS.has(row.kind)` admitted it above."),
      isSubstantiveSafetyComment(" SAFETY: as above."),
      isSubstantiveSafetyComment(" SAFETY: safe"),
      isSubstantiveSafetyComment(" SAFETY: foo_bar_baz"),
      isSubstantiveSafetyComment(" SAFETY: see above"),
    ]).toStrictEqual([true, false, false, false, false]);
  });
});

describe("tree findings and CLI boundaries", () => {
  it("reads the repository ledger from REPO, reports tree findings on a fixture tree while filtering answered rows, and wires CLI boundaries", async () => {
    const disk = await ledgerOnDisk(REPO);
    expect(disk).toStrictEqual(readLedger(read(NOT_SLOP_LEDGER)));

    const fixture = mkdtempSync(join(tmpdir(), "ana-tree-findings-"));
    try {
      gitText(fixture, "init", "-q");
      const put = (rel: string, content: string) => {
        mkdirSync(dirname(join(fixture, rel)), { recursive: true });
        writeFileSync(join(fixture, rel), content);
      };
      put("src/schema.ts", 'export const TAGS = ["demo/v1", "demo/v2"] as const;\n');
      put("src/main.ts", 'import { TAGS } from "./schema.ts";\nexport const first = TAGS[0];\n');
      put(
        "docs/guide.md",
        "See `src/missing-file.ts`, [broken](missing-doc.md), [escaped](../../escape.md), `` `[ignored](not-real.md)` ``, and arr[i](arg).\n````\n```\n[fenced](also-not-real.md)\n```\n````\n",
      );
      put("README.md", "Entry is `src/main.ts` and [guide](docs/guide.md).\n");

      const sites = treeSites(fixture);
      const kinds = new Set(sites.map((site) => site.kind));
      expect(kinds.has("no-superseded-schema-tag")).toBe(true);
      expect(kinds.has("no-stale-reference")).toBe(true);
      expect(
        sites.some((site) => site.kind === "no-stale-reference" && site.detail.includes("`missing-doc.md`")),
      ).toBe(true);
      expect(
        sites.some((site) => site.kind === "no-stale-reference" && site.detail.includes("`../../escape.md`")),
      ).toBe(true);
      expect(
        sites.some(
          (site) =>
            site.detail.includes("not-real.md") ||
            site.detail.includes("also-not-real.md") ||
            site.detail.includes("`arg`"),
        ),
      ).toBe(false);
      const schemaSite = present(sites.find((site) => site.kind === "no-superseded-schema-tag"));
      expect(schemaSite.id).toMatch(/^[0-9a-f]{12}$/u);
      expect(schemaSite.excerpt).toContain("demo/v1");
      expect(treeFindings(fixture).some((site) => site.id === schemaSite.id)).toBe(true);

      const tool = (name: string, ...args: string[]) => {
        const ran = runSync([capturedExecPath, join(OXLINT, name), ...args], { cwd: fixture });
        return [ran.exitCode, decodeOutput(ran.stdout) + decodeOutput(ran.stderr)] as const;
      };
      const [found, census] = tool("simplify-census.ts", "--gate", "schema-tag");
      expect([found, census.includes(`src/schema.ts:1`), census.includes(`[${schemaSite.id}]`)]).toEqual([
        1,
        true,
        true,
      ]);
      expect(tool("not-slop.ts", "answer", "0123456789ab", "no such site here")[0]).toBe(1);
      expect(tool("not-slop.ts", "answer", schemaSite.id, "short")[0]).toBe(1);
      expect(tool("not-slop.ts", "answer", schemaSite.id, "old logs carry it")[0]).toBe(0);
      const { answers } = await ledgerOnDisk(fixture);
      expect(answers.map(({ id, reason }) => [id, reason])).toEqual([[schemaSite.id, "old logs carry it"]]);
      expect(treeFindings(fixture).some((site) => site.id === schemaSite.id)).toBe(false);
      expect(tool("simplify-census.ts", "--gate", "schema-tag")[0]).toBe(0);
      expect(tool("not-slop.ts")[0]).toBe(0);
      put("src/schema.ts", 'export const TAGS = ["demo/v2"] as const;\n');
      expect(tool("not-slop.ts")[0]).toBe(1);
      expect(tool("not-slop.ts", "prune")[0]).toBe(0);
      expect((await ledgerOnDisk(fixture)).answers).toEqual([]);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }

    const notSlop = Bun.spawnSync([capturedExecPath, join(OXLINT, "not-slop.ts"), "__unknown__"], {
      cwd: REPO,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(notSlop.exitCode).toBe(1);
    expect(notSlop.stderr.toString()).toContain("usage: bun run not-slop");
    const census = Bun.spawnSync(
      [capturedExecPath, join(OXLINT, "simplify-census.ts"), "__no_such_shape__"],
      { cwd: REPO, stdout: "pipe", stderr: "pipe" },
    );
    expect(census.exitCode).toBe(0);
    expect(census.stdout.toString().trim().split("\n")).toHaveLength(1);
    expect(census.stdout.toString()).toContain("Simplify census: 0 findings");
  });
});
