import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { asNumber, asString, type JsonValue } from "#src/meta/json-shape.ts";
import { tmpdir } from "#src/meta/os.ts";
import { join, resolve } from "#src/meta/path.ts";
import { capturedExecPath } from "#src/meta/process.ts";
import { runCaptured } from "#src/meta/subprocess.ts";
import { within } from "#tools/runtime/gate.ts";
import { PER_TEST_WALL_MS } from "#tools/runtime/test-suite.ts";
import * as ts from "typescript5";
import { estMsOf, runPool, SLOW_SUITE_MS, type SuiteEntry } from "./runner.ts";
import { cleanLocalTestEnv, normRel, type SpawnerGate } from "./shared.ts";

export interface ProbeMutant {
  readonly id: string;
  readonly file: string;
  readonly start: number;
  readonly end: number;
  readonly fn: string;
  readonly fnOnly: boolean;
}

export interface ProbeStep {
  readonly path: string;
  readonly pattern: string | null;
}

export interface SuiteHit {
  star: boolean;
  readonly byFile: Map<string, Set<string>>;
}

export interface SuiteProbe {
  readonly ok: boolean;
  readonly elapsed: number;
  readonly hits: Map<string, SuiteHit>;
}

export interface ProbeContext {
  readonly clone: string;
  readonly preload: string;
  readonly hitDir: string;
  readonly fallbackHit: string;
  readonly mutants: readonly ProbeMutant[];
  readonly fnOnlyByFile: ReadonlyMap<string, readonly number[]>;
  readonly fileIds: ReadonlyMap<string, number>;
  readonly sandboxedFiles: ReadonlySet<string>;
  readonly spawnerBacked: ReadonlySet<string>;
  readonly spawnerGateMutants: ReadonlyMap<number, readonly number[]>;
  readonly probes: Map<string, SuiteProbe>;
  readonly pending: Map<string, Promise<SuiteProbe>>;
  readonly queue: (() => void)[];
  activeProbes: number;
  fallbackTripped: boolean;
}

const REGEX_META_RE = /[.*+?^${}()|[\]\\]/gu;
const CHECK_CHILD = "src/kernel/check-child.ts";
const MAX_NARROW_TESTS = 12;
const MAX_CONCURRENT_PROBES = 2;

export function buildTestPattern(labels: ReadonlySet<string>): string | null {
  if (labels.size === 0 || labels.size > MAX_NARROW_TESTS) return null;
  const parts: string[] = [];
  for (const label of labels) {
    if (label === "" || label.length > 400) return null;
    parts.push(
      label
        .split(" > ")
        .map((part) => part.replace(REGEX_META_RE, "\\$&"))
        .join("(?: > | )"),
    );
  }
  return parts.length === 1 ? `^${parts[0] ?? ""}$` : `^(?:${parts.join("|")})$`;
}

export function isCheckChildReachable(realRoot: string, normFile: string): boolean {
  if (!existsSync(join(realRoot, CHECK_CHILD))) return false;
  return within(realRoot, CHECK_CHILD, Number.POSITIVE_INFINITY).has(normFile);
}

const isNonExprPosition = (node: ts.Node): boolean => {
  const parent = node.parent;
  return (
    ts.isEnumMember(parent) ||
    (ts.isPropertyAssignment(parent) && parent.name === node) ||
    (ts.isMethodDeclaration(parent) && parent.name === node) ||
    (ts.isPropertyDeclaration(parent) && parent.name === node) ||
    (ts.isGetAccessorDeclaration(parent) && parent.name === node) ||
    (ts.isSetAccessorDeclaration(parent) && parent.name === node)
  );
};

const isBodyFunction = (
  node: ts.Node,
): node is
  | ts.FunctionDeclaration
  | ts.FunctionExpression
  | ts.ArrowFunction
  | ts.MethodDeclaration
  | ts.GetAccessorDeclaration
  | ts.SetAccessorDeclaration
  | ts.ConstructorDeclaration =>
  ts.isFunctionDeclaration(node) ||
  ts.isFunctionExpression(node) ||
  ts.isArrowFunction(node) ||
  ts.isMethodDeclaration(node) ||
  ts.isGetAccessorDeclaration(node) ||
  ts.isSetAccessorDeclaration(node) ||
  ts.isConstructorDeclaration(node);

interface Insert {
  readonly pos: number;
  readonly text: string;
  readonly order: number;
}

function collectInserts(
  tree: ts.SourceFile,
  indexedMutants: readonly (readonly [number, ProbeMutant])[],
  fnMarkerId: number,
  lineMarkers?: ReadonlyMap<number, readonly number[]>,
): {
  readonly inserts: Insert[];
  readonly covered: Set<number>;
  readonly fnOnlyModuleIds: number[];
  readonly hitGateLines: Set<number>;
} {
  const bySpan = new Map<string, number[]>();
  const startMap = new Map<number, number[]>();
  const fnOnlyModuleIds: number[] = [];
  for (const [idx, m] of indexedMutants) {
    if (m.fnOnly && m.fn === "<module>") {
      fnOnlyModuleIds.push(idx);
      continue;
    }
    const key = `${String(m.start)}:${String(m.end)}`;
    bySpan.set(key, [...(bySpan.get(key) ?? []), idx]);
    startMap.set(m.start, [...(startMap.get(m.start) ?? []), idx]);
  }
  const inserts: Insert[] = [];
  const covered = new Set<number>();
  const hitGateLines = new Set<number>();
  const wrapExpr = (node: ts.Node, ids: readonly number[]) => {
    const tag = ids.map((i) => `__anaH(${String(i)})`).join(",");
    inserts.push(
      { pos: node.getStart(tree), text: `(${tag},`, order: 1 },
      { pos: node.getEnd(), text: ")", order: -1 },
    );
    for (const i of ids) if (i >= 0) covered.add(i);
  };
  const visit = (node: ts.Node): void => {
    const [start, end] = [node.getStart(tree), node.getEnd()];
    if (lineMarkers !== undefined && ts.isCallExpression(node)) {
      const line = tree.getLineAndCharacterOfPosition(node.expression.getStart(tree)).line + 1;
      const gateIds = lineMarkers.get(line);
      if (gateIds !== undefined && gateIds.length > 0) {
        wrapExpr(node, gateIds);
        hitGateLines.add(line);
      }
    }
    if (isBodyFunction(node) && node.body !== undefined) {
      if (ts.isBlock(node.body)) {
        inserts.push({ pos: node.body.getStart(tree) + 1, text: `__anaH(${String(fnMarkerId)});`, order: 2 });
      } else {
        inserts.push(
          { pos: node.body.getStart(tree), text: `(__anaH(${String(fnMarkerId)}),`, order: 2 },
          { pos: node.body.getEnd(), text: ")", order: -2 },
        );
      }
    }
    if (ts.isBinaryExpression(node)) {
      const ids = (
        bySpan.get(`${String(node.operatorToken.getStart(tree))}:${String(node.operatorToken.getEnd())}`) ??
        []
      ).filter((i) => !covered.has(i));
      if (ids.length > 0) wrapExpr(node, ids);
    } else if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
      const ids = (bySpan.get(`${String(start)}:${String(node.operand.getStart(tree))}`) ?? []).filter(
        (i) => !covered.has(i),
      );
      if (ids.length > 0) wrapExpr(node, ids);
    } else if (ts.isIfStatement(node)) {
      const ids = (bySpan.get(`${String(start)}:${String(end)}`) ?? []).filter((i) => !covered.has(i));
      if (ids.length > 0) wrapExpr(node.expression, ids);
    } else if (
      (node.kind === ts.SyntaxKind.TrueKeyword ||
        node.kind === ts.SyntaxKind.FalseKeyword ||
        ts.isNumericLiteral(node) ||
        ts.isConditionalExpression(node)) &&
      !isNonExprPosition(node)
    ) {
      const ids = (bySpan.get(`${String(start)}:${String(end)}`) ?? []).filter((i) => !covered.has(i));
      if (ids.length > 0) wrapExpr(node, ids);
    } else if (ts.isArrayLiteralExpression(node)) {
      const rowIds = node.elements.flatMap((el) =>
        (startMap.get(el.getStart(tree)) ?? []).filter((i) => !covered.has(i)),
      );
      if (rowIds.length > 0) wrapExpr(node, rowIds);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return { inserts, covered, fnOnlyModuleIds, hitGateLines };
}

export function instrumentForProbe(req: {
  readonly src: string;
  readonly file: string;
  readonly indexedMutants: readonly (readonly [number, ProbeMutant])[];
  readonly fnMarkerId: number;
  readonly fallbackHitFile: string;
  readonly lineMarkers?: ReadonlyMap<number, readonly number[]> | undefined;
}): {
  readonly code: string;
  readonly allCovered: boolean;
  readonly fnOnlyModuleIds: readonly number[];
  readonly hitGateLines: ReadonlySet<number>;
} {
  const { src, file, indexedMutants, fnMarkerId, fallbackHitFile, lineMarkers } = req;
  const tree = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const { inserts, covered, fnOnlyModuleIds, hitGateLines } = collectInserts(
    tree,
    indexedMutants,
    fnMarkerId,
    lineMarkers,
  );
  inserts.sort((a, b) => b.pos - a.pos || a.order - b.order);
  let out = src;
  for (const ins of inserts) {
    out = out.slice(0, ins.pos) + ins.text + out.slice(ins.pos);
  }
  const header = [
    'import { appendFileSync as __anaAppend } from "node:fs";',
    "const __anaSeen = new Set<string>();",
    "function __anaH(id: number): void {",
    "  const g = globalThis as { __anaALS?: { getStore: () => readonly [string, string] | undefined } };",
    "  const cur = g.__anaALS?.getStore();",
    '  const fileTag = cur?.[0] ?? process.env.ANA_TEST_FILE ?? "";',
    '  const label = cur?.[1] ?? process.env.ANA_TEST_LABEL ?? "*";',
    '  const key = fileTag + "\\0" + label + "\\0" + String(id);',
    "  if (__anaSeen.has(key)) return;",
    "  __anaSeen.add(key);",
    "  try {",
    `    const outPath = process.env.ANA_HIT_FILE ?? ${capturedJsonStringify(fallbackHitFile)};`,
    '    __anaAppend(outPath, JSON.stringify([fileTag, label, id]) + "\\n");',
    "  } catch {}",
    "}",
    "",
  ].join("\n");
  return {
    code: header + out,
    allCovered: covered.size + fnOnlyModuleIds.length === indexedMutants.length,
    fnOnlyModuleIds,
    hitGateLines,
  };
}

const PRELOAD_BODY = String.raw`
import { plugin } from "bun";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";

const rootDir = process.env.ANA_PROBE_ROOT || process.cwd();
const als = new AsyncLocalStorage();
globalThis.__anaALS = als;
const stack = [];
let activeRuns = 0;

const runTracked = (ctx, fn, args) =>
  als.run(ctx, () => {
    activeRuns += 1;
    process.env.ANA_TEST_FILE = activeRuns > 1 ? "" : ctx[0];
    process.env.ANA_TEST_LABEL = activeRuns > 1 ? "*" : ctx[1];
    const restore = () => {
      activeRuns -= 1;
      if (activeRuns === 0) {
        delete process.env.ANA_TEST_FILE;
        delete process.env.ANA_TEST_LABEL;
      } else {
        process.env.ANA_TEST_FILE = "";
        process.env.ANA_TEST_LABEL = "*";
      }
    };
    try {
      const res = fn(...args);
      if (res && typeof res.then === "function") return res.finally(restore);
      restore();
      return res;
    } catch (err) {
      restore();
      throw err;
    }
  });

const wrapFn = (ctx, fn) => {
  if (typeof fn !== "function") return fn;
  if (fn.length === 0) return () => runTracked(ctx, fn, []);
  if (fn.length === 1) return (a) => runTracked(ctx, fn, [a]);
  if (fn.length === 2) return (a, b) => runTracked(ctx, fn, [a, b]);
  return fn;
};

globalThis.__anaWrap = (orig, relFile) => {
  const makeTest = (base) =>
    new Proxy(base, {
      apply(target, thisArg, args) {
        const [name, ...rest] = args;
        const fnIdx = rest.findIndex((a) => typeof a === "function");
        if (fnIdx === -1) return Reflect.apply(target, thisArg, args);
        const full = [...stack, String(name)].join(" > ");
        const nextRest = [...rest];
        nextRest[fnIdx] = wrapFn([relFile, full], rest[fnIdx]);
        return Reflect.apply(target, thisArg, [name, ...nextRest]);
      },
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if (prop === "skipIf" || prop === "if") return (cond) => makeTest(v.call(target, cond));
        if (prop === "only" || prop === "concurrent" || prop === "serial") return makeTest(v);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
  const makeDesc = (base) =>
    new Proxy(base, {
      apply(target, thisArg, args) {
        const [name, ...rest] = args;
        const fnIdx = rest.findIndex((a) => typeof a === "function");
        if (fnIdx === -1) return Reflect.apply(target, thisArg, args);
        const cb = rest[fnIdx];
        const nextRest = [...rest];
        nextRest[fnIdx] = () => {
          stack.push(String(name));
          try { return cb(); } finally { stack.pop(); }
        };
        return Reflect.apply(target, thisArg, [name, ...nextRest]);
      },
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if (prop === "skipIf" || prop === "if") return (cond) => makeDesc(v.call(target, cond));
        if (prop === "only" || prop === "concurrent" || prop === "serial") return makeDesc(v);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
  return { ...orig, it: makeTest(orig.it), test: makeTest(orig.test), describe: makeDesc(orig.describe) };
};

plugin({
  name: "ana-probe-tracker",
  setup(build) {
    build.onLoad({ filter: /\.test\.[cm]?[jt]sx?$/ }, ({ path }) => {
      const text = readFileSync(path, "utf8");
      const relFile = relative(resolve(rootDir), resolve(path)).replaceAll("\\", "/");
      const rewritten = text.replace(
        /import\s*\{([^}]+)\}\s*from\s*["']bun:test["']\s*;?/gu,
        (_m, names) =>
          'import * as __anaBT from "bun:test"; const {' +
          names +
          "} = globalThis.__anaWrap(__anaBT, " +
          JSON.stringify(relFile) +
          ");",
      );
      return { contents: rewritten, loader: path.endsWith(".tsx") ? "tsx" : "ts" };
    });
  },
});
`;

export function setupProbeContext(req: {
  readonly clone: string;
  readonly realRoot: string;
  readonly hitDir: string;
  readonly mutants: readonly ProbeMutant[];
  readonly originals: ReadonlyMap<string, string>;
  readonly spawnerGates?: ReadonlyMap<string, readonly SpawnerGate[]> | undefined;
}): ProbeContext | null {
  const { clone, realRoot, hitDir, mutants, originals, spawnerGates } = req;
  mkdirSync(hitDir, { recursive: true });
  const preload = join(hitDir, "probe-preload.mjs");
  const fallbackHit = join(hitDir, "fallback.jsonl");
  writeFileSync(preload, PRELOAD_BODY);
  const byFile = new Map<string, (readonly [number, ProbeMutant])[]>();
  for (const [idx, m] of mutants.entries()) {
    byFile.set(m.file, [...(byFile.get(m.file) ?? []), [idx, m] as const]);
  }
  const fnOnlyByFile = new Map<string, readonly number[]>();
  const fileIds = new Map<string, number>();
  const sandboxedFiles = new Set<string>();
  const spawnerGateMutants = new Map<number, readonly number[]>();
  const hostLineMarkers = new Map<string, Map<number, number[]>>();
  const pendingBacked = new Map<string, readonly SpawnerGate[]>();
  let nextMarker = -1;
  for (const [file, indexed] of byFile) {
    const norm = normRel(clone, file, realRoot);
    if (!isCheckChildReachable(realRoot, norm)) continue;
    sandboxedFiles.add(norm);
    const gates = spawnerGates?.get(norm);
    if (
      gates === undefined ||
      gates.length === 0 ||
      !gates.every(
        ({ host, lines }) =>
          lines.size > 0 && !isCheckChildReachable(realRoot, host) && existsSync(join(clone, host)),
      )
    ) {
      continue;
    }
    const gateId = nextMarker;
    nextMarker -= 1;
    spawnerGateMutants.set(
      gateId,
      indexed.map(([idx]) => idx),
    );
    pendingBacked.set(norm, gates);
    for (const { host, lines } of gates) {
      const byLine = hostLineMarkers.get(host) ?? new Map<number, number[]>();
      hostLineMarkers.set(host, byLine);
      for (const line of lines) byLine.set(line, [...(byLine.get(line) ?? []), gateId]);
    }
  }
  const wrappedByHost = new Map<string, ReadonlySet<number>>();
  for (const file of new Set([...byFile.keys(), ...hostLineMarkers.keys()])) {
    const indexed = byFile.get(file) ?? [];
    const src =
      originals.get(file) ??
      (existsSync(join(clone, file)) ? readFileSync(join(clone, file), "utf8") : undefined);
    if (src === undefined) return null;
    const markerId = nextMarker;
    nextMarker -= 1;
    if (indexed.length > 0) fileIds.set(file, markerId);
    const res = instrumentForProbe({
      src,
      file,
      indexedMutants: indexed,
      fnMarkerId: markerId,
      fallbackHitFile: fallbackHit,
      lineMarkers: hostLineMarkers.get(file),
    });
    if (!res.allCovered) return null;
    writeFileSync(join(clone, file), res.code);
    if (indexed.length > 0) fnOnlyByFile.set(file, res.fnOnlyModuleIds);
    if (hostLineMarkers.has(file)) wrappedByHost.set(file, res.hitGateLines);
  }
  const spawnerBacked = new Set<string>();
  for (const [norm, gates] of pendingBacked) {
    if (gates.every(({ host, lines }) => [...lines].every((l) => wrappedByHost.get(host)?.has(l) === true))) {
      spawnerBacked.add(norm);
    }
  }
  return {
    clone,
    preload,
    hitDir,
    fallbackHit,
    mutants,
    fnOnlyByFile,
    fileIds,
    sandboxedFiles,
    spawnerBacked,
    spawnerGateMutants,
    probes: new Map(),
    pending: new Map(),
    queue: [],
    activeProbes: 0,
    fallbackTripped: false,
  };
}

function parseHitRows(hitFile: string, ctx: ProbeContext): Map<string, SuiteHit> {
  const hits = new Map<string, SuiteHit>();
  const fnHits = new Map<number, { star: boolean; readonly byFile: Map<string, Set<string>> }>();
  const addHit = (id: string, fileTag: string, label: string) => {
    let entry = hits.get(id);
    if (entry === undefined) {
      entry = { star: false, byFile: new Map() };
      hits.set(id, entry);
    }
    if (label === "*" || fileTag === "") {
      entry.star = true;
      return;
    }
    const set = entry.byFile.get(fileTag) ?? new Set<string>();
    set.add(label);
    entry.byFile.set(fileTag, set);
  };
  if (existsSync(hitFile)) {
    for (const line of readFileSync(hitFile, "utf8").split("\n")) {
      if (line.trim() === "") continue;
      let row: JsonValue;
      try {
        row = capturedJsonParse(line);
      } catch {
        continue;
      }
      if (!Array.isArray(row) || row.length < 3) continue;
      const [fileTag, label, idx] = [asString(row[0]) ?? "", asString(row[1]) ?? "*", asNumber(row[2])];
      if (idx === null) continue;
      if (idx < 0) {
        const entry = fnHits.get(idx) ?? { star: false, byFile: new Map<string, Set<string>>() };
        fnHits.set(idx, entry);
        if (label === "*" || fileTag === "") entry.star = true;
        else {
          const set = entry.byFile.get(fileTag) ?? new Set<string>();
          set.add(label);
          entry.byFile.set(fileTag, set);
        }
      } else {
        const m = ctx.mutants[idx];
        if (m !== undefined) addHit(m.id, fileTag, label);
      }
    }
  }
  const expandMarker = (markerId: number, idxs: readonly number[]) => {
    const hit = fnHits.get(markerId);
    if (hit === undefined) return;
    for (const idx of idxs) {
      const m = ctx.mutants[idx];
      if (m === undefined) continue;
      if (hit.star) addHit(m.id, "", "*");
      for (const [f, labels] of hit.byFile) {
        for (const l of labels) addHit(m.id, f, l);
      }
    }
  };
  for (const [file, markerId] of ctx.fileIds) expandMarker(markerId, ctx.fnOnlyByFile.get(file) ?? []);
  for (const [gateId, idxs] of ctx.spawnerGateMutants) expandMarker(gateId, idxs);
  return hits;
}

export async function probeSuite(
  ctx: ProbeContext,
  suiteName: string,
  paths: readonly string[],
  seconds: number,
): Promise<SuiteProbe> {
  const existing = ctx.probes.get(suiteName);
  if (existing !== undefined) return existing;
  const inflight = ctx.pending.get(suiteName);
  if (inflight !== undefined) return inflight;
  const run = (async (): Promise<SuiteProbe> => {
    while (ctx.activeProbes >= MAX_CONCURRENT_PROBES) {
      await new Promise<void>((done) => {
        ctx.queue.push(done);
      });
    }
    ctx.activeProbes += 1;
    const hitFile = join(ctx.hitDir, `${crypto.randomUUID()}.jsonl`);
    const runTmp = join(tmpdir(), `ana-probe-tmp-${crypto.randomUUID()}`);
    mkdirSync(runTmp, { recursive: true });
    const t0 = Date.now();
    try {
      const exact = (p: string) => (/^\.{0,2}\//u.test(p) ? p : `./${p}`);
      const ran = await runCaptured(
        [
          capturedExecPath,
          "test",
          "--max-concurrency=4",
          `--timeout=${String(PER_TEST_WALL_MS)}`,
          "--preload",
          ctx.preload,
          ...paths.map(exact),
        ],
        {
          cwd: ctx.clone,
          env: {
            ...cleanLocalTestEnv(runTmp),
            ANA_HIT_FILE: hitFile,
            ANA_PROBE_ROOT: ctx.clone,
          },
          timeout: seconds * 1000,
        },
      );
      const elapsed = Math.max(1, Date.now() - t0);
      if (existsSync(ctx.fallbackHit)) ctx.fallbackTripped = true;
      const result: SuiteProbe =
        ran.exitCode === 0
          ? { ok: true, elapsed, hits: parseHitRows(hitFile, ctx) }
          : { ok: false, elapsed, hits: new Map() };
      ctx.probes.set(suiteName, result);
      return result;
    } finally {
      ctx.activeProbes -= 1;
      ctx.queue.shift()?.();
      rmSync(hitFile, { force: true });
      rmSync(runTmp, { recursive: true, force: true });
      ctx.pending.delete(suiteName);
    }
  })();
  ctx.pending.set(suiteName, run);
  return run;
}

export function resolveProbePlan(req: {
  readonly ctx: ProbeContext;
  readonly suiteName: string;
  readonly normFile: string;
  readonly isSpawner: boolean;
  readonly mutantId: string;
  readonly paths: readonly string[];
}): "unprobed" | "skip" | "full" | readonly ProbeStep[] {
  const { ctx, suiteName, normFile, isSpawner, mutantId, paths } = req;
  const probe = ctx.probes.get(suiteName);
  if (probe === undefined || !probe.ok) return "unprobed";
  if (
    isSpawner &&
    (ctx.fallbackTripped || (ctx.sandboxedFiles.has(normFile) && !ctx.spawnerBacked.has(normFile)))
  ) {
    return "full";
  }
  const hit = probe.hits.get(mutantId);
  if (hit === undefined) return "skip";
  if (hit.star) return "full";
  const byNorm = new Map<string, string>();
  for (const p of paths) {
    byNorm.set(normRel(ctx.clone, p), p);
    byNorm.set(p.replace(/^\.\//u, ""), p);
  }
  const plan: ProbeStep[] = [];
  for (const [relFile, labels] of hit.byFile) {
    const orig = byNorm.get(relFile);
    if (orig === undefined) return "full";
    plan.push({ path: orig, pattern: buildTestPattern(labels) });
  }
  if (plan.length === 0) return "full";
  const narrowed = plan.length < paths.length || plan.some((item) => item.pattern !== null);
  return narrowed ? plan : "full";
}

export function initProbeFromBase(req: {
  readonly root: string;
  readonly realRoot: string;
  readonly baseClone: string | null;
  readonly clonesPrefix: string;
  readonly mutants: readonly ProbeMutant[];
  readonly originals: ReadonlyMap<string, string>;
  readonly spawnerGates?: ReadonlyMap<string, readonly SpawnerGate[]> | undefined;
}): ProbeContext | null {
  if (req.baseClone === null || req.mutants.length === 0) return null;
  const clone = `${req.clonesPrefix}.probe`;
  const hitDir = `${req.clonesPrefix}.hits`;
  rmSync(clone, { recursive: true, force: true });
  rmSync(hitDir, { recursive: true, force: true });
  cpSync(req.baseClone, clone, { recursive: true, verbatimSymlinks: true });
  const modules = resolve(req.root, "node_modules");
  if (existsSync(modules) && !existsSync(join(clone, "node_modules"))) {
    symlinkSync(modules, join(clone, "node_modules"));
  }
  const ctx = setupProbeContext({
    clone,
    realRoot: req.realRoot,
    hitDir,
    mutants: req.mutants,
    originals: req.originals,
    spawnerGates: req.spawnerGates,
  });
  if (ctx === null) {
    rmSync(clone, { recursive: true, force: true });
    rmSync(hitDir, { recursive: true, force: true });
  }
  return ctx;
}

export function closeProbeContext(ctx: ProbeContext | null): void {
  if (ctx === null) return;
  rmSync(ctx.clone, { recursive: true, force: true });
  rmSync(ctx.hitDir, { recursive: true, force: true });
}

export async function probeLocalSeed(req: {
  readonly probeCtx: ProbeContext;
  readonly seed: readonly SuiteEntry[];
  readonly all: readonly SuiteEntry[];
  readonly lazy: boolean;
  readonly seats: number;
  readonly seconds: number;
  readonly timings: ReadonlyMap<string, number>;
  readonly times: Map<string, number | null>;
  readonly sharedTimes: Map<string, number | null>;
  readonly bgTasks: Promise<void>[];
  readonly bgSignal?: AbortSignal | undefined;
}): Promise<SuiteEntry[]> {
  const { probeCtx, seed, all, lazy, seats, seconds, timings, times, sharedTimes, bgTasks, bgSignal } = req;
  const fallbacks: SuiteEntry[] = [];
  const seedNames = new Set(seed.map(([n]) => n));
  if (lazy) {
    const rest = all
      .filter(([n, ps]) => !seedNames.has(n) && (all.length <= 12 || estMsOf(timings, ps) < SLOW_SUITE_MS))
      .toSorted(([, a], [, b]) =>
        all.length <= 12
          ? estMsOf(timings, b) - estMsOf(timings, a)
          : estMsOf(timings, a) - estMsOf(timings, b),
      );
    const bgLimit = Math.min(2, Math.max(1, seats - 1));
    if (rest.length > 0) {
      bgTasks.push(
        runPool(rest, bgLimit, bgSignal, async ([name, paths]) => {
          if (bgSignal?.aborted === true || !paths.every((p) => existsSync(join(probeCtx.clone, p)))) return;
          const res = await probeSuite(probeCtx, name, paths, seconds);
          if (res.ok) {
            times.set(name, res.elapsed);
            sharedTimes.set(name, res.elapsed);
          }
        }),
      );
    }
  }
  await runPool(seed, Math.max(1, seats), undefined, async (entry) => {
    const [name, paths] = entry;
    if (!paths.every((p) => existsSync(join(probeCtx.clone, p)))) {
      fallbacks.push(entry);
      return;
    }
    const res = await probeSuite(probeCtx, name, paths, seconds);
    if (res.ok) {
      times.set(name, res.elapsed);
      sharedTimes.set(name, res.elapsed);
    } else {
      fallbacks.push(entry);
    }
  });
  return fallbacks;
}
