import { compareCodeUnits, hashJsonValue } from "#src/meta/digest.ts";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from "#src/meta/filesystem.ts";
import { gitText } from "#src/meta/git.ts";
import { capturedJsonStringify, parseJsonAs } from "#src/meta/json-runtime.ts";
import type { JsonValue } from "#src/meta/json-shape.ts";
import { join } from "#src/meta/path.ts";
import { within } from "#tools/runtime/gate.ts";
import * as ts from "typescript5";
import { type Fault, faultsOf, scriptKindOf } from "./faults.ts";
import { pathGraph, remembered } from "./scope.ts";
import { TYPES } from "./types.ts";

export interface Fact {
  readonly id: string;
  readonly code: string;
  readonly fn: string;
  readonly caught?: readonly [test: string, version: string] | undefined;
  readonly passed?: Readonly<Record<string, string>> | undefined;
  readonly stuck?: string | undefined;
}
interface Known {
  readonly caught: Map<string, Set<string>>;
  readonly passed: Map<string, Set<string>>;
  stuck: string | undefined;
}
interface Yield {
  readonly runs: number;
  readonly catches: number;
}

const DEAR_MS = 600_000;
export const LEDGER = ".claude/skills/test-code-alignment/answered-survivors.tsv";
export const UNMEASURED_MS = 20_000;
const KINDS = new Set(["equivalent", "presentation", "unit-only"]);
const UNKNOWN: Known = { caught: new Map(), passed: new Map(), stuck: undefined };
const NONE: Yield = { runs: 0, catches: 0 };
const NAMED = " > ";

export const fileOf = (test: string): string => test.split(NAMED, 1)[0] ?? test;

export const folderOf = (tree: string): string =>
  join(gitText(tree, "rev-parse", "--path-format=absolute", "--git-common-dir"), "ana-mutants");

const isTestSide = (file: string) => /(?:^|\/)test\//u.test(file);

function blocksOf(text: string, test: string) {
  const tree = ts.createSourceFile(test, text, ts.ScriptTarget.Latest, true, scriptKindOf(test));
  const blocks: { title: string; inside: string; start: number; end: number }[] = [];
  const visit = (node: ts.Node, inside: string): void => {
    const called = ts.isCallExpression(node) ? node.expression.getText(tree) : "";
    const title = ts.isCallExpression(node) ? node.arguments[0] : undefined;
    if (title !== undefined && ts.isStringLiteralLike(title) && /^(?:it|test)\b/u.test(called)) {
      blocks.push({ title: title.text, inside, start: node.getStart(tree), end: node.getEnd() });
    } else {
      const group = called.startsWith("describe")
        ? `${inside}${called} ${title?.getText(tree) ?? ""}\n`
        : inside;
      ts.forEachChild(node, (child) => visit(child, group));
    }
  };
  visit(tree, "");
  const rest = blocks
    .toReversed()
    .reduce((left, one) => left.slice(0, one.start) + left.slice(one.end), text);
  return {
    rest: rest.replaceAll(/[\s;]+/gu, " "),
    blocks: blocks.map(({ title, inside, start, end }) => ({ title, text: inside + text.slice(start, end) })),
  };
}

export function versionsOf(tree: string) {
  const short = (value: JsonValue) => hashJsonValue(value).slice(0, 12);
  const textOf = (file: string) =>
    existsSync(join(tree, file)) ? readFileSync(join(tree, file), "utf8") : "";
  const hashOf = remembered((file) => short(textOf(file)));
  const hashesOf = (files: Iterable<string>) =>
    [...files].toSorted(compareCodeUnits).map((file) => [file, hashOf(file)]);
  const graph = pathGraph(tree);
  const reachedFrom = remembered((file) => [...within(tree, file, Number.POSITIVE_INFINITY)]);
  const helpersOf = (test: string) =>
    hashesOf([...graph.leadsTo(test)].filter((file) => file !== test && isTestSide(file)));
  const blocksIn = remembered((test) => blocksOf(textOf(test), test));
  const checked = remembered((file) =>
    short(hashesOf(new Set([...within(tree, file, 1), file, "tsconfig.json"]))),
  );
  const versionOf = remembered((test) => {
    const path = fileOf(test);
    if (path === test) return short([hashOf(test), helpersOf(test)]);
    const { rest, blocks } = blocksIn(path);
    const own = blocks.filter(({ title }) => `${path}${NAMED}${title}` === test).map(({ text }) => text);
    return short([rest, own, helpersOf(path)]);
  });
  return {
    graph,
    hashOf,
    // SAFETY: a catch is bound to the one test that failed and to what lies outside every test, so a test added beside it asks for no new run.
    namedIn: (test: string, name: string | undefined): string => {
      const titles = blocksIn(test).blocks.map(({ title }) => title);
      const own = titles.filter((title) => name === title || name?.endsWith(`${NAMED}${title}`) === true);
      return own.length === 1 ? `${test}${NAMED}${own[0] ?? ""}` : test;
    },
    of: (test: string, file: string): string => (test === TYPES ? checked(file) : versionOf(test)),
    whole: (test: string, reached: readonly string[]): string =>
      short(hashesOf(new Set([test, ...reached].flatMap(reachedFrom)))),
  };
}
export type Versions = ReturnType<typeof versionsOf>;

export function openNotebook(folder: string, msOf: (test: string) => number) {
  mkdirSync(folder, { recursive: true });
  const path = join(folder, "facts.jsonl");
  const [known, yields] = [new Map<string, Known>(), new Map<string, Yield>()];
  let offset = 0;
  const keyOf = ({ id, code }: Pick<Fact, "id" | "code">) => `${id} ${code}`;
  const yieldOf = (...key: readonly string[]) => yields.get(key.join("\0")) ?? NONE;
  const count = ({ id, fn }: Fact, test: string, catches: number) => {
    const [file = ""] = id.split(":", 1);
    for (const key of [[test], [file, test], [file, fn, test]]) {
      const { runs, catches: before } = yieldOf(...key);
      yields.set(key.join("\0"), { runs: runs + 1, catches: before + catches });
    }
  };
  const note = (seen: Map<string, Set<string>>, test: string, version: string) =>
    seen.set(test, (seen.get(test) ?? new Set()).add(version));
  const learn = (fact: Fact) => {
    const each = known.get(keyOf(fact)) ?? { caught: new Map(), passed: new Map(), stuck: undefined };
    known.set(keyOf(fact), each);
    if (fact.caught !== undefined) {
      note(each.caught, ...fact.caught);
      count(fact, fileOf(fact.caught[0]), 1);
    }
    for (const [test, version] of Object.entries(fact.passed ?? {})) {
      note(each.passed, test, version);
      count(fact, test, 0);
    }
    each.stuck = fact.stuck;
  };
  const refresh = () => {
    const size = existsSync(path) ? statSync(path).size : 0;
    if (size <= offset) return;
    const [fd, bytes] = [openSync(path, "r"), Buffer.alloc(size - offset)];
    try {
      readSync(fd, bytes, 0, bytes.length, offset);
    } finally {
      closeSync(fd);
    }
    const whole = bytes.subarray(0, bytes.lastIndexOf("\n") + 1);
    offset += whole.length;
    for (const line of whole.toString("utf8").split("\n"))
      if (line.startsWith("{") && line.endsWith("}")) learn(parseJsonAs<Fact>(line));
  };
  refresh();
  return {
    refresh,
    add: (facts: readonly Fact[]) => {
      if (facts.length === 0) return;
      const at = new Date().toISOString();
      // SAFETY: a writer cut off mid-line leaves no line end, and what follows must not join its half.
      appendFileSync(
        path,
        `\n${facts.map((fact) => `${capturedJsonStringify({ at, ...fact })}\n`).join("")}`,
      );
      refresh();
    },
    of: (fault: Pick<Fault, "id" | "code">): Known => known.get(keyOf(fault)) ?? UNKNOWN,
    // SAFETY: a test that costs over ten minutes of running for each fault it noticed, and none in this file, only slows the answer where another test enters the function; the sweep of a change asks it too, after the likelier ones.
    isPasserBy: (file: string, test: string): boolean => {
      const { runs, catches } = yieldOf(test);
      return yieldOf(file, test).catches === 0 && (runs * msOf(test)) / Math.max(1, catches) > DEAR_MS;
    },
    likeliest: <T extends { readonly test: string }>(
      { file, fn }: Pick<Fault, "file" | "fn">,
      tests: readonly T[],
    ): T[] => {
      const own = `/${file.replaceAll(/^.*\/|\.tsx?$/gu, "")}.test.ts`;
      const odds = ({ runs, catches }: Yield, floor: number) => (catches + floor) / (runs + 1);
      const worth = ({ test }: T) => {
        const named = test.endsWith(own) ? 0.5 : 0;
        const chance = odds(yieldOf(file, fn, test), named) * 10 + odds(yieldOf(file, test), 0.1);
        return chance / Math.max(50, msOf(test));
      };
      const ranked = new Map(tests.map((each) => [each, worth(each)]));
      return tests.toSorted((a, b) => (ranked.get(b) ?? 0) - (ranked.get(a) ?? 0));
    },
  };
}
export type Notebook = ReturnType<typeof openNotebook>;

export function answeredIn(tree: string): ReadonlySet<string> {
  const path = join(tree, LEDGER);
  if (!existsSync(path)) return new Set();
  const [header, ...rows] = readFileSync(path, "utf8").split(/\r?\n/u);
  if (header !== "path\tlabel\tsource\tkind\treason") throw new Error(`${LEDGER}: invalid header`);
  const [ids, wrong] = [new Set<string>(), new Array<string>()];
  const faultsIn = remembered((file) => (existsSync(join(tree, file)) ? faultsOf(tree, file) : []));
  for (const row of rows.filter(Boolean)) {
    const [file = "", label, source, kind = "", reason = "", ...more] = row.split("\t");
    const sites = faultsIn(file).filter((fault) => fault.label === label && fault.source === source);
    const [site] = sites;
    if (more.length > 0 || !KINDS.has(kind) || reason.trim() === "") wrong.push(`invalid row: ${row}`);
    else if (site === undefined || sites.length > 1 || ids.has(site.id))
      wrong.push(`a row must match one current fault, once: ${[file, label, source].join("  ")}`);
    else ids.add(site.id);
  }
  if (wrong.length > 0) throw new Error(wrong.map((each) => `${LEDGER}: ${each}`).join("\n"));
  return ids;
}
