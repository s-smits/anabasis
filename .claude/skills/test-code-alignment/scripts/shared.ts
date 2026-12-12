import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "#src/meta/filesystem.ts";
import { mainTree } from "#src/meta/git.ts";
import { capturedJsonParse, parseJsonAs } from "#src/meta/json-runtime.ts";
import { asRecord, isNumber } from "#src/meta/json-shape.ts";
import { basename, dirname, join, relative, resolve } from "#src/meta/path.ts";
import { compareCodeUnits } from "#src/meta/stable-json.ts";
import { within } from "#tools/runtime/gate.ts";
import * as ts from "typescript5";
import { spawnPathLiterals } from "./reverse.ts";

interface Mutant {
  readonly id: string;
  readonly file: string;
  readonly line: number;
  readonly label: string;
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly fn: string;
  readonly fnOnly: boolean;
}
export interface NamedFunction {
  readonly file: string;
  readonly name: string;
  readonly declLine: number;
  readonly firstBodyLine: number;
  readonly endLine: number;
  readonly ambiguousSigLine: boolean;
}
interface SurvivorCluster {
  readonly file: string;
  readonly fn: string;
  readonly declLine: number;
  readonly survived: number;
  readonly fileSurvived: number;
  readonly fileTotal: number;
  readonly commitR: boolean;
}
export interface FileCoverage {
  readonly lines: Map<number, number>;
  anyHit: boolean;
  allHit: boolean;
}
interface ParsedLiterals {
  readonly spawns: boolean;
  readonly spawnLines: ReadonlySet<number>;
  readonly strings: readonly string[];
  readonly joinedPaths: readonly string[];
  readonly spawnStrings: readonly string[];
  readonly spawnJoined: readonly string[];
  readonly codeChunks: readonly string[];
}
export interface SpawnerGate {
  readonly host: string;
  readonly lines: ReadonlySet<number>;
}

const SPAWN_CALL_RE =
  /^(?:spawn|spawnSync|capturedSpawn|runSync|runCaptured|runTextSync|runTextSyncOrThrow|runTextOrThrow|execFileSync|execTextSync|spawnTextSync|runScript|runScriptAsync|capturedExecPath|child_process)$/u;
const SPAWN_HINT_RE =
  /\b(?:spawn|spawnSync|capturedSpawn|runSync|runCaptured|runTextSync|runTextSyncOrThrow|runTextOrThrow|execFileSync|execTextSync|spawnTextSync|runScript|runScriptAsync|capturedExecPath|child_process)\b/u;
const DA_RE = /^DA:(?<line>\d+),(?<hits>\d+)(?:,|$)/u;
const FN_COUNT_RE = /^FN(?<kind>[FH]):(?<count>\d+)$/u;
const SWAPS: Readonly<Record<string, string>> = {
  "<": "<=",
  "<=": "<",
  ">": ">=",
  ">=": ">",
  "===": "!==",
  "!==": "===",
  "&&": "||",
  "||": "&&",
  "+": "-",
  "-": "+",
  "??": "&&",
};
const SCRUB_ENV = new Set([
  "ANA_HOSTS",
  "EVAL_RUNNER",
  "ANA_RUN_HOSTS",
  "ANA_RUNNER_SPARE_HELD",
  "CLAUDECODE",
  "AGENT",
  "REPL_ID",
  "GITHUB_ACTIONS",
]);

export const cleanLocalTestEnv = (runTmp: string): Record<string, string> => ({
  ...Object.fromEntries(
    Object.entries(Bun.env).flatMap(([k, v]) => (v !== undefined && !SCRUB_ENV.has(k) ? [[k, v]] : [])),
  ),
  TMPDIR: runTmp,
  ANA_RUNNER_ACTIVE: "1",
  ANA_CHECK_HOST: "here",
});

export const normRel = (root: string, file: string, realRoot = realpathSync(root)): string => {
  const abs = resolve(realRoot, file);
  return relative(realRoot, existsSync(abs) ? realpathSync(abs) : abs).replaceAll("\\", "/");
};

const scriptKindOf = (file: string) => (file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
const lineOf = (tree: ts.SourceFile, pos: number) => tree.getLineAndCharacterOfPosition(pos).line + 1;

export function parseLcov(root: string, texts: readonly string[]): Map<string, FileCoverage> {
  const realRoot = realpathSync(root);
  const merged = new Map<string, FileCoverage>();
  for (const text of texts) {
    let cur: FileCoverage | undefined;
    let [fnf, fnh, sawFnh, daHit] = [0, 0, false, false];
    const finish = () => {
      if (cur === undefined) return;
      if (fnf > 0 && fnh >= fnf) cur.allHit = true;
      if (!sawFnh && daHit) cur.anyHit = true;
    };
    for (const raw of text.split("\n")) {
      const row = raw.replace(/\r$/u, "");
      if (row.startsWith("SF:")) {
        finish();
        const norm = normRel(root, row.slice(3).trim(), realRoot);
        cur = merged.get(norm) ?? { lines: new Map(), anyHit: false, allHit: false };
        merged.set(norm, cur);
        [fnf, fnh, sawFnh, daHit] = [0, 0, false, false];
      } else if (row === "end_of_record") {
        finish();
        cur = undefined;
      } else if (cur === undefined) {
        continue;
      } else {
        const da = DA_RE.exec(row);
        if (da !== null) {
          const [line, hits] = [Number(da[1]), Number(da[2])];
          cur.lines.set(line, (cur.lines.get(line) ?? 0) + hits);
          daHit ||= hits > 0;
          continue;
        }
        const fnCount = FN_COUNT_RE.exec(row);
        if (fnCount === null) continue;
        const n = Number(fnCount[2]);
        if (fnCount[1] === "F") fnf = n;
        else {
          [sawFnh, fnh] = [true, n];
          cur.anyHit ||= n > 0;
        }
      }
    }
    finish();
  }
  return merged;
}

function timingsOf(tree: string): ReadonlyMap<string, number> {
  const dirs = [tree];
  try {
    const main = mainTree(tree);
    if (main !== tree) dirs.unshift(main);
  } catch {
    dirs.length = 1;
  }
  const out = new Map<string, number>();
  for (const dir of dirs) {
    try {
      const files =
        asRecord(
          asRecord(capturedJsonParse(readFileSync(join(dir, "test/.test-timings.json"), "utf8")))?.files,
        ) ?? {};
      for (const [file, ms] of Object.entries(files)) if (isNumber(ms)) out.set(file, ms);
    } catch {
      continue;
    }
  }
  return out;
}

const literalText = (node: ts.Node): string | null =>
  ts.isStringLiteral(node) ||
  ts.isNoSubstitutionTemplateLiteral(node) ||
  ts.isTemplateHead(node) ||
  ts.isTemplateMiddle(node) ||
  ts.isTemplateTail(node)
    ? node.text
    : null;

const staticString = (node: ts.Node): string | null =>
  (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && !node.text.includes("\n")
    ? node.text
    : null;

function collectJoinPaths(node: ts.CallExpression, out: string[]): void {
  const expr = node.expression;
  const name = ts.isPropertyAccessExpression(expr) ? expr.name.text : ts.isIdentifier(expr) ? expr.text : "";
  if (name !== "join" && name !== "resolve") return;
  let parts: string[] = [];
  for (const arg of node.arguments) {
    const lit = staticString(arg);
    if (lit !== null) {
      parts.push(lit);
    } else if (parts.length > 0) {
      out.push(parts.join("/"));
      parts = [];
    }
  }
  if (parts.length > 0) out.push(parts.join("/"));
}

function parseLiterals(file: string, source: string): ParsedLiterals {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindOf(file));
  let spawns = false;
  const spawnLines = new Set<number>();
  const [strings, joinedPaths, codeChunks]: [string[], string[], string[]] = [[], [], []];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (ts.isIdentifier(node) && SPAWN_CALL_RE.test(node.text)) spawns = true;
    const text = literalText(node);
    if (text !== null) {
      codeChunks.push(text);
      if (staticString(node) !== null) strings.push(text);
    } else if (ts.isCallExpression(node)) {
      collectJoinPaths(node, joinedPaths);
      const callee = ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression;
      if (ts.isIdentifier(callee) && SPAWN_CALL_RE.test(callee.text)) {
        spawnLines.add(tree.getLineAndCharacterOfPosition(node.expression.getStart(tree)).line + 1);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  const spawnLit = spawns ? spawnPathLiterals(tree, SPAWN_CALL_RE) : { strings: [], joinedPaths: [] };
  return {
    spawns,
    spawnLines,
    strings,
    joinedPaths,
    spawnStrings: spawnLit.strings,
    spawnJoined: spawnLit.joinedPaths,
    codeChunks,
  };
}

const hasTail = (list: readonly string[], needle: string) =>
  list.some((s) => s === needle || s.endsWith(`/${needle}`));

function hasEmbeddedPath(text: string, needle: string): boolean {
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
    const [prev, next] = [text[at - 1], text[at + needle.length]];
    const leftOk = prev === undefined || prev === "/" || prev === '"' || prev === "'";
    const rightOk = next === undefined || next === '"' || next === "'" || next === ";";
    if (leftOk && rightOk) return true;
  }
  return false;
}

function mentionsIn(strings: readonly string[], joinedPaths: readonly string[], target: string): boolean {
  const hit = (needle: string) => hasTail(strings, needle) || hasTail(joinedPaths, needle);
  const dir = dirname(target);
  return hit(target) || (dir !== "." && strings.includes(basename(target)) && hit(dir));
}

const mentionsPath = (parsed: ParsedLiterals, target: string): boolean =>
  mentionsIn(parsed.strings, parsed.joinedPaths, target);

const mentionsSpawnPath = (parsed: ParsedLiterals, target: string): boolean =>
  mentionsIn(parsed.spawnStrings, parsed.spawnJoined, target);

function suiteSpawns(root: string, paths: readonly string[]): boolean {
  const seen = new Set(
    paths.flatMap((p) => [
      p,
      ...[...within(root, p, Number.POSITIVE_INFINITY)].filter((d) => d.startsWith("test/")),
    ]),
  );
  for (const file of seen) {
    const abs = join(root, file);
    if (!existsSync(abs)) continue;
    const text = readFileSync(abs, "utf8");
    if (SPAWN_HINT_RE.test(text) && (text.includes("child_process") || parseLiterals(file, text).spawns)) {
      return true;
    }
  }
  return false;
}

function productionSpawnerGates(root: string, repoFiles: readonly string[]) {
  const byDir = Map.groupBy(repoFiles, dirname);
  const gates = new Map<string, SpawnerGate[]>();
  for (const host of repoFiles) {
    const siblings = byDir.get(dirname(host)) ?? [];
    if (siblings.length < 2) continue;
    const text = readFileSync(join(root, host), "utf8");
    if (!/(?:spawn|Spawn|run|exec|Exec|child_process)/u.test(text)) continue;
    const parsed = parseLiterals(host, text);
    if (!parsed.spawns) continue;
    for (const c of siblings) {
      if (c !== host && parsed.strings.includes(basename(c))) {
        gates.set(c, [...(gates.get(c) ?? []), { host, lines: parsed.spawnLines }]);
      }
    }
  }
  return gates;
}

export function productionSpawners(root: string, repoFiles: readonly string[]) {
  return new Map(
    [...productionSpawnerGates(root, repoFiles)].map(([child, list]) => [child, list.map((g) => g.host)]),
  );
}

function dirSpawnerGates(
  root: string,
  dir: string,
  cache: Map<string, ReadonlyMap<string, readonly SpawnerGate[]>>,
) {
  let table = cache.get(dir);
  if (table === undefined) {
    const absDir = join(root, dir);
    const siblings = existsSync(absDir)
      ? readdirSync(absDir)
          .filter(
            (name) => /\.[cm]?tsx?$/u.test(name) && !name.endsWith(".d.ts") && !/\.test\.tsx?$/u.test(name),
          )
          .map((name) => (dir === "." ? name : `${dir}/${name}`))
      : [];
    table = productionSpawnerGates(root, siblings);
    cache.set(dir, table);
  }
  return table;
}

export function spawnerGatesFor(root: string, files: readonly string[]) {
  const byDir = new Map<string, ReadonlyMap<string, readonly SpawnerGate[]>>();
  const out = new Map<string, readonly SpawnerGate[]>();
  for (const file of files) {
    const found = dirSpawnerGates(root, dirname(file), byDir).get(file);
    if (found !== undefined && found.length > 0) out.set(file, found);
  }
  return out;
}

export function indexSuites(rawRoot: string, explicitSuites?: readonly string[]) {
  const root = existsSync(rawRoot) ? realpathSync(resolve(rawRoot)) : resolve(rawRoot);
  const tests =
    explicitSuites ??
    readdirSync(join(root, "test"))
      .filter((name) => name.endsWith(".test.ts"))
      .map((name) => `test/${name}`);
  const imported = new Map<string, Set<string>>();
  const direct = new Map<string, Set<string>>();
  const parsed = new Map<string, ParsedLiterals>();
  const dirSpawners = new Map<string, ReadonlyMap<string, readonly SpawnerGate[]>>();
  for (const suite of tests) {
    const all = within(root, suite, Number.POSITIVE_INFINITY);
    all.delete(suite);
    imported.set(suite, all);
    const hop = within(root, suite, 1);
    hop.delete(suite);
    direct.set(suite, hop);
    parsed.set(suite, parseLiterals(suite, readFileSync(join(root, suite), "utf8")));
  }
  const spawnersOf = (owner: string): readonly string[] =>
    (dirSpawnerGates(root, dirname(owner), dirSpawners).get(owner) ?? []).map((g) => g.host);
  let timings: ReadonlyMap<string, number> | null = null;
  const stemOf = (p: string) => basename(p).replace(/(?:\.test)?\.ts$/u, "");
  return {
    byFile: (file: string) => ({
      direct: tests.filter((s) => imported.get(s)?.has(file) === true),
      spawned: tests.filter((s) => {
        const lit = parsed.get(s);
        return (
          lit?.spawns === true &&
          (mentionsSpawnPath(lit, file) || mentionsSpawnPath(lit, relative(dirname(s), file)))
        );
      }),
    }),
    orderedFor: (owner: string, extras: readonly string[] = []): string[] => {
      timings ??= timingsOf(root);
      const activeTimings = timings;
      const targets = [owner, ...spawnersOf(owner)];
      const affinityOf = (target: string, test: string) => {
        const [o, t] = [stemOf(target), stemOf(test)];
        return t === o
          ? 0
          : o.length >= 4 && t.includes(o)
            ? 1
            : direct.get(test)?.has(target) === true
              ? 2
              : 3;
      };
      const affinity = (test: string) => Math.min(...targets.map((target) => affinityOf(target, test)));
      let matched = tests.filter((s) => {
        const lit = parsed.get(s);
        return targets.some(
          (target) =>
            imported.get(s)?.has(target) === true ||
            (lit !== undefined &&
              (mentionsPath(lit, target) || lit.codeChunks.some((chunk) => hasEmbeddedPath(chunk, target)))),
        );
      });
      const parent = dirname(owner);
      if (matched.length === 0 && parent.includes("/")) {
        matched = tests.filter((s) => {
          const lit = parsed.get(s);
          return lit !== undefined && (hasTail(lit.strings, parent) || hasTail(lit.joinedPaths, parent));
        });
      }
      const sorted = matched.toSorted((a, b) => {
        const near = affinity(a) - affinity(b);
        if (near !== 0) return near;
        const [ta, tb] = [activeTimings.get(a), activeTimings.get(b)];
        if (ta !== undefined && tb !== undefined) return ta - tb;
        if (ta !== undefined || tb !== undefined) return ta === undefined ? 1 : -1;
        return statSync(join(root, a)).size - statSync(join(root, b)).size;
      });
      return [...new Set([...sorted, ...extras])].filter((p) => existsSync(join(root, p)));
    },
  };
}

function unwrapInit(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isParenthesizedExpression(cur) ||
    ts.isTypeAssertionExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function arrowSpan(tree: ts.SourceFile, decl: ts.Node, init: ts.ArrowFunction | ts.FunctionExpression) {
  const declLine = lineOf(tree, decl.getStart(tree));
  const sigEnd = lineOf(
    tree,
    ts.isArrowFunction(init) ? init.equalsGreaterThanToken.getEnd() : init.body.getStart(tree),
  );
  const [bodyStart, endLine] = [lineOf(tree, init.body.getStart(tree)), lineOf(tree, init.body.getEnd())];
  if (!ts.isBlock(init.body)) {
    return {
      declLine,
      firstBodyLine: bodyStart > sigEnd ? bodyStart : sigEnd + 1,
      endLine,
      ambiguousSigLine: bodyStart <= sigEnd,
    };
  }
  const first = init.body.statements[0];
  const after = init.body.statements.find((s) => lineOf(tree, s.getStart(tree)) > sigEnd);
  const firstBodyLine = after === undefined ? bodyStart + 1 : lineOf(tree, after.getStart(tree));
  return {
    declLine,
    firstBodyLine,
    endLine,
    ambiguousSigLine:
      first === undefined || lineOf(tree, first.getStart(tree)) <= sigEnd || firstBodyLine > endLine,
  };
}

function classBodyOf(node: ts.Node, tree: ts.SourceFile): readonly [string, ts.Block] | null {
  if (ts.isConstructorDeclaration(node) && node.body !== undefined) return ["constructor", node.body];
  if (ts.isGetAccessorDeclaration(node) && node.body !== undefined) {
    return [`get ${node.name.getText(tree)}`, node.body];
  }
  if (ts.isSetAccessorDeclaration(node) && node.body !== undefined) {
    return [`set ${node.name.getText(tree)}`, node.body];
  }
  return ts.isMethodDeclaration(node) && node.body !== undefined
    ? [node.name.getText(tree), node.body]
    : null;
}

export function functionsOf(root: string, file: string): NamedFunction[] {
  const tree = ts.createSourceFile(
    file,
    readFileSync(join(root, file), "utf8"),
    ts.ScriptTarget.Latest,
    true,
    scriptKindOf(file),
  );
  const found: NamedFunction[] = [];
  const pushBlock = (name: string, decl: ts.Node, body: ts.Block) =>
    found.push({
      file,
      name,
      declLine: lineOf(tree, decl.getStart(tree)),
      firstBodyLine: lineOf(tree, (body.statements[0] ?? body).getStart(tree)),
      endLine: lineOf(tree, body.getEnd()),
      ambiguousSigLine: false,
    });
  const pushInit = (name: string, decl: ts.Node, expr: ts.Expression | undefined, cls: string | null) => {
    if (expr === undefined) return false;
    const init = unwrapInit(expr);
    if (!ts.isArrowFunction(init) && !ts.isFunctionExpression(init)) return false;
    found.push({ file, name, ...arrowSpan(tree, decl, init) });
    ts.forEachChild(init, (c) => visit(c, cls, name));
    return true;
  };
  function visit(node: ts.Node, cls: string | null, scope: string | null): void {
    if (ts.isFunctionDeclaration(node) && node.body !== undefined) {
      const name = `${scope === null ? "" : `${scope}.`}${node.name?.text ?? "<default>"}`;
      pushBlock(name, node, node.body);
      return ts.forEachChild(node, (c) => visit(c, cls, name));
    }
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const next = node.name?.text ?? `<class>@${String(lineOf(tree, node.getStart(tree)))}`;
      return ts.forEachChild(node, (c) => visit(c, next, null));
    }
    if (cls !== null && ts.isClassLike(node.parent)) {
      const member = classBodyOf(node, tree);
      if (member !== null) {
        const name = `${cls}.${member[0]}`;
        pushBlock(name, node, member[1]);
        return ts.forEachChild(node, (c) => visit(c, cls, name));
      }
      if (
        ts.isPropertyDeclaration(node) &&
        pushInit(`${cls}.${node.name.getText(tree)}`, node, node.initializer, cls)
      ) {
        return;
      }
    } else if (ts.isVariableStatement(node) && node.parent === tree) {
      for (const decl of node.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !pushInit(decl.name.text, decl, decl.initializer, cls)) {
          ts.forEachChild(decl, (c) => visit(c, cls, scope));
        }
      }
      return;
    }
    ts.forEachChild(node, (c) => visit(c, cls, scope));
  }
  visit(tree, null, null);
  return found;
}

export function survivorClusters(
  root: string,
  survived: readonly { readonly file: string; readonly line: number }[],
  totalsByFile: ReadonlyMap<string, number>,
): SurvivorCluster[] {
  const out: SurvivorCluster[] = [];
  for (const [file, rows] of Map.groupBy(survived, (row) => row.file)) {
    const fns = existsSync(join(root, file)) ? functionsOf(root, file) : [];
    const ownerOf = (line: number) =>
      fns
        .filter((fn) => line >= fn.declLine && line <= fn.endLine)
        .toSorted((a, b) => a.endLine - a.declLine - (b.endLine - b.declLine))[0];
    const fileTotal = totalsByFile.get(file) ?? rows.length;
    for (const [fn, group] of Map.groupBy(rows, (row) => ownerOf(row.line)?.name ?? "<module>")) {
      const declLine = Math.min(...group.map((row) => ownerOf(row.line)?.declLine ?? row.line));
      const commitR =
        group.length >= 5 ||
        rows.length >= 10 ||
        (rows.length >= 2 && fileTotal > 0 && rows.length / fileTotal >= 0.2);
      out.push({ file, fn, declLine, survived: group.length, fileSurvived: rows.length, fileTotal, commitR });
    }
  }
  return out.toSorted(
    (a, b) => b.survived - a.survived || compareCodeUnits(a.file, b.file) || a.declLine - b.declLine,
  );
}

const inert = (n: ts.Node) =>
  ts.isTypeNode(n) ||
  ts.isImportDeclaration(n) ||
  ts.isTemplateExpression(n) ||
  ts.isInterfaceDeclaration(n) ||
  ts.isTypeAliasDeclaration(n) ||
  (ts.isCallExpression(n) &&
    ts.isPropertyAccessExpression(n.expression) &&
    ts.isIdentifier(n.expression.expression) &&
    n.expression.expression.text === "console");

function edits(node: ts.Node, tree: ts.SourceFile): [number, number, string, string][] {
  const at = (n: ts.Node) => n.getStart(tree);
  const text = (n: ts.Node) => n.getText(tree);
  if (ts.isBinaryExpression(node)) {
    const op = text(node.operatorToken);
    const to = SWAPS[op];
    return to === undefined
      ? []
      : [[at(node.operatorToken), node.operatorToken.getEnd(), to, `${op} -> ${to}`]];
  }
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
    return [[at(node), at(node.operand), "", "drop !"]];
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) {
    const to = String(node.kind !== ts.SyntaxKind.TrueKeyword);
    return [[at(node), node.getEnd(), to, `${text(node)} -> ${to}`]];
  }
  if (ts.isNumericLiteral(node) && Number.isFinite(Number(node.text.replaceAll("_", "")))) {
    const to = String(Number(node.text.replaceAll("_", "")) + 1);
    return [[at(node), node.getEnd(), `(${to})`, `${node.text} -> ${to}`]];
  }
  if (ts.isIfStatement(node)) return [[at(node), node.getEnd(), ";", "delete if"]];
  if (ts.isConditionalExpression(node)) {
    return [
      [
        at(node),
        node.getEnd(),
        `(${text(node.condition)}) ? (${text(node.whenFalse)}) : (${text(node.whenTrue)})`,
        "swap ?:",
      ],
    ];
  }
  const rows = ts.isArrayLiteralExpression(node) ? node.elements : [];
  const isRow = (e: ts.Expression) =>
    ts.isObjectLiteralExpression(e) && e.properties.some((p) => p.name?.getText(tree) === "code");
  if (rows.length < 3 || !rows.every(isRow)) return [];
  return rows.flatMap((one, i): [number, number, string, string][] => {
    const next = rows[i + 1];
    const del: [number, number, string, string] = [
      at(one),
      one.getEnd(),
      '{ code: "deleted", move: () => null }',
      `delete row ${String(i)}`,
    ];
    return next === undefined
      ? [del]
      : [
          del,
          [at(one), next.getEnd(), `${text(next)}, ${text(one)}`, `swap rows ${String(i)},${String(i + 1)}`],
        ];
  });
}

function isPureInit(node: ts.Node): boolean {
  if (
    ts.isCallExpression(node) ||
    ts.isNewExpression(node) ||
    ts.isTaggedTemplateExpression(node) ||
    ts.isAwaitExpression(node) ||
    ts.isYieldExpression(node) ||
    ts.isDeleteExpression(node) ||
    ts.isFunctionLike(node) ||
    ts.isPostfixUnaryExpression(node) ||
    (ts.isPrefixUnaryExpression(node) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) ||
    (ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment)
  ) {
    return false;
  }
  return ts.forEachChild(node, (child) => (isPureInit(child) ? undefined : false)) ?? true;
}

function privateFnOnlyConsts(tree: ts.SourceFile): ReadonlySet<string> {
  const candidates = new Set<string>();
  for (const stmt of tree.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0;
    const exported = stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) === true;
    if (!isConst || exported) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.initializer !== undefined && isPureInit(decl.initializer)) {
        candidates.add(decl.name.text);
      }
    }
  }
  if (candidates.size === 0) return candidates;
  const usedTop = new Set<string>();
  const scanTop = (node: ts.Node): void => {
    if (ts.isFunctionLike(node)) {
      if (node.name !== undefined) scanTop(node.name);
      return;
    }
    if (ts.isIdentifier(node) && candidates.has(node.text)) {
      const parent = node.parent;
      const isDeclName = ts.isVariableDeclaration(parent) && parent.name === node;
      const isPropKey =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node);
      if (!isDeclName && !isPropKey) usedTop.add(node.text);
    }
    ts.forEachChild(node, scanTop);
  };
  scanTop(tree);
  return new Set([...candidates].filter((name) => !usedTop.has(name)));
}

export function mutantsOf(root: string, file: string): Mutant[] {
  const tree = ts.createSourceFile(
    file,
    readFileSync(join(root, file), "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const fnConsts = privateFnOnlyConsts(tree);
  const found: Mutant[] = [];
  const fnNameOf = (node: ts.Node, fallback: string): string => {
    if (ts.isFunctionDeclaration(node)) return node.name?.text ?? fallback;
    if (ts.isConstructorDeclaration(node)) return "constructor";
    if (
      ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node)
    ) {
      return node.name.getText(tree);
    }
    if (
      (ts.isVariableDeclaration(node.parent) || ts.isPropertyDeclaration(node.parent)) &&
      ts.isIdentifier(node.parent.name)
    ) {
      return node.parent.name.text;
    }
    return fallback;
  };
  const visit = (node: ts.Node, fn: string, fnOnly: boolean): void => {
    if (inert(node)) return;
    const nextFnOnly =
      fnOnly ||
      (ts.isVariableDeclaration(node) &&
        ts.isVariableDeclarationList(node.parent) &&
        ts.isVariableStatement(node.parent.parent) &&
        node.parent.parent.parent === tree &&
        ts.isIdentifier(node.name) &&
        fnConsts.has(node.name.text));
    for (const [start, end, text, label] of edits(node, tree)) {
      found.push({
        id: `${file}:${String(start)}:${label}`,
        file,
        line: lineOf(tree, start),
        label,
        start,
        end,
        text,
        fn,
        fnOnly: nextFnOnly,
      });
    }
    if (ts.isFunctionLike(node)) {
      const innerFn = fnNameOf(node, fn);
      ts.forEachChild(node, (child) => {
        const isComputedName = child === node.name;
        visit(child, isComputedName ? fn : innerFn, isComputedName ? nextFnOnly : true);
      });
      return;
    }
    ts.forEachChild(node, (child) => visit(child, fn, nextFnOnly));
  };
  visit(tree, "<module>", false);
  return found;
}

export function indexActiveSuites(
  root: string,
  realRoot: string,
  suites: ReadonlyMap<string, readonly string[]>,
) {
  const [staticReach, spawners] = [new Map<string, ReadonlySet<string>>(), new Set<string>()];
  for (const [name, paths] of suites) {
    const normPaths = paths.map((p) => normRel(root, p, realRoot));
    staticReach.set(
      name,
      new Set(normPaths.flatMap((p) => [...within(realRoot, p, Number.POSITIVE_INFINITY)])),
    );
    if (suiteSpawns(realRoot, normPaths)) spawners.add(name);
  }
  return { staticReach, spawners };
}

export function collectMutantTasks<
  J extends { readonly file: string; readonly out: string; readonly ids?: ReadonlySet<string> },
>(root: string, jobs: readonly J[], done: ReadonlyMap<string, ReadonlySet<string>>) {
  return jobs.flatMap((job) => {
    const mutants = mutantsOf(root, job.file);
    const wanted = [...(job.ids ?? [])].filter((id) => id.startsWith(`${job.file}:`));
    const current = new Set(mutants.map(({ id }) => id));
    const stale = wanted.filter((id) => !current.has(id)).length;
    if (stale > 0) {
      console.error(
        `stale --only IDs in ${job.file}: ${String(stale)}/${String(wanted.length)} matched no current mutant (code moved since recorded)`,
      );
    }
    return mutants
      .filter(({ id }) => done.get(job.out)?.has(id) !== true && (job.ids?.has(id) ?? true))
      .map((mutant) => ({ mutant, job }));
  });
}

export function orderSuitesForMutant(req: {
  readonly entries: readonly (readonly [string, readonly string[]])[];
  readonly times: ReadonlyMap<string, number | null>;
  readonly yields: ReadonlyMap<string, { readonly runs: number; readonly kills: number }>;
  readonly file: string;
  readonly fn: string;
  readonly stopAtKill: boolean;
}) {
  const { entries, times, yields, file, fn, stopAtKill } = req;
  const yOf = (key: string) => yields.get(key) ?? { runs: 0, kills: 0 };
  const rankOf = (n: string) => {
    if (yOf(`${file}\0${fn}\0${n}`).kills > 0) return 0;
    const fy = yOf(`${file}\0${n}`);
    return fy.kills > 0 ? 1 : fy.runs === 0 ? 2 : 3;
  };
  const oddsOf = (n: string) => {
    const fnY = yOf(`${file}\0${fn}\0${n}`);
    const y = fnY.kills > 0 ? fnY : yOf(`${file}\0${n}`);
    return (y.kills + 0.1) / ((y.runs + 1) * Math.max(50, times.get(n) ?? 0));
  };
  const baselined = entries
    .filter(([n]) => times.has(n))
    .toSorted(([a], [b]) =>
      stopAtKill ? rankOf(a) - rankOf(b) || (rankOf(a) <= 1 ? oddsOf(b) - oddsOf(a) : 0) : 0,
    );
  return { baselined, rankOf };
}

export interface Result {
  readonly id: string;
  readonly file: string;
  readonly line: number;
  readonly label: string;
  readonly killed: Record<string, boolean | null>;
}

export const LEDGER = ".claude/skills/test-code-alignment/answered-survivors.tsv";
export const linesOf = (path: string) =>
  existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
export function resultsOf(path: string): Result[] {
  const byId = new Map<string, Result>();
  for (const line of linesOf(path)) {
    const row = parseJsonAs<Result>(line);
    byId.set(row.id, row);
  }
  return [...byId.values()];
}

export function verdictOf({ killed }: Result): "killed" | "survived" | "unread" {
  const vs = Object.values(killed);
  return vs.includes(true) ? "killed" : vs.length > 0 && vs.every((v) => v === false) ? "survived" : "unread";
}

export function answeredBy(ledger: string, sourceOf: (file: string, line: number) => string) {
  const rows = new Set(ledger.split("\n").map((r) => r.split("\t").slice(0, 3).join("\t")));
  return ({ file, line, label }: Result) =>
    [label, "*"].some((k) => rows.has([file, k, sourceOf(file, line).trim()].join("\t")));
}
