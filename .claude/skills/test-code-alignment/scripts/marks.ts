import { existsSync, mkdirSync, readFileSync, replaceFile, writeFileSync } from "#src/meta/filesystem.ts";
import { capturedJsonStringify, parseJsonAs } from "#src/meta/json-runtime.ts";
import { asRecord, isNumber } from "#src/meta/json-shape.ts";
import { join } from "#src/meta/path.ts";
import { runCaptured } from "#src/meta/subprocess.ts";
import { within } from "#tools/runtime/gate.ts";
import { TEST_COMMAND } from "#tools/runtime/test-suite.ts";
import { functionsOf, MODULE } from "./faults.ts";
import { folderOf, LEDGER, UNMEASURED_MS, type Versions } from "./notebook.ts";
import { cleanCopy, cleanTestEnv, scratchFor } from "./runner.ts";
import { discoverSuites, filesInScope, readConfig, remembered, timingsOf } from "./scope.ts";

type Parts = readonly number[];
export interface Marks {
  readonly test: string;
  readonly ms: number;
  readonly enters: Readonly<Record<string, Readonly<Record<string, Parts>>>>;
  readonly names: readonly string[];
  readonly skips?: boolean;
}
interface Kept extends Marks {
  readonly own: string;
  readonly whole: string;
  readonly files: Readonly<Record<string, string>>;
}
export interface Candidate {
  readonly test: string;
  readonly only?: string;
}

const SLOW_MS = 10_000;
const TWIN = /@\d+$/u;
const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

const said = (what: string, path: string) =>
  `(process as any).getBuiltinModule("node:fs").appendFileSync(${JSON.stringify(path)},[${what},process["p"+"id"],process["pp"+"id"],process.env.ANA_ENTERED_BY??""].join("\\t")+"\\n")`;

function markFile(copy: string, file: string, first: number, marks: string) {
  const functions = functionsOf(copy, file);
  const edits = functions.flatMap(({ body }, at) => {
    const mark = `typeof __anaMark==="function"&&__anaMark(${String(first + at)})`;
    return body.block
      ? [{ at: body.start + 1, put: `${mark};` }]
      : [
          { at: body.start, put: `(${mark},` },
          { at: body.end, put: ")" },
        ];
  });
  if (edits.length > 0) {
    let text = readFileSync(join(copy, file), "utf8");
    for (const { at, put } of edits.toSorted((one, other) => other.at - one.at))
      text = text.slice(0, at) + put + text.slice(at);
    writeFileSync(
      join(copy, file),
      `${text}\n;function __anaMark(n:number){try{const s=((globalThis as any).__anaSeen??=new Set());if(!s.has(n)){s.add(n);${said("n", marks)}}}catch{}}\n`,
    );
  }
  return functions.map(({ name }) => ({ file, name: name.replace(TWIN, "") }));
}

function announce(copy: string, test: string, at: number, marks: string, byPart: boolean) {
  const begin = `.ana-begin-${String(at)}.ts`;
  const own = JSON.stringify(test);
  const each = `let n=0;beforeEach(()=>now(${own}+"#"+String(n++)));afterEach(()=>now(${own}));`;
  writeFileSync(
    join(copy, test, "..", begin),
    `import{afterEach,beforeEach}from"bun:test";const now=(by:string)=>{process.env.ANA_ENTERED_BY=by;(globalThis as any).__anaSeen=new Set();${said('"begin"', marks)}};now(${own});${byPart ? each : ""}export {};\n`,
  );
  const path = join(copy, test);
  writeFileSync(path, `import ${JSON.stringify(`./${begin}`)};${readFileSync(path, "utf8")}`);
}

function entriesIn(marks: string, marked: readonly { readonly file: string; readonly name: string }[]) {
  const [lately, parents] = [new Map<string, readonly string[]>(), new Map<string, string>()];
  const testOf = (pid: string, left = 20): string | undefined => {
    const parent = parents.get(pid);
    return (
      lately.get(pid)?.[0] ?? (parent === undefined || left === 0 ? undefined : testOf(parent, left - 1))
    );
  };
  return marks
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      const [what = "", pid = "", parent = "", inherited = ""] = line.split("\t");
      parents.set(pid, parent);
      if (what === "begin") lately.set(pid, [inherited, ...(lately.get(pid) ?? []).slice(0, 1)]);
      const hit = marked[Number(what)];
      if (hit === undefined) return [];
      const by = inherited || testOf(pid);
      // SAFETY: a process nobody can trace belongs to a test each worker runs now or ran just before.
      return (by === undefined ? [...lately.values()].flat() : [by]).map((each) => {
        const [test = "", part] = each.split("#");
        return { ...hit, test, part };
      });
    });
}

const CASES = /<testcase name="(?<name>[^"]*)"[^>]* file="(?<file>[^"]*)"[^>]*>(?<skipped>\s*<skipped)?/gu;

const skipsIn = (report: string): ReadonlySet<string> =>
  new Set(
    [...report.matchAll(CASES)].flatMap(({ groups }) =>
      groups?.file === undefined || groups.skipped === undefined ? [] : [groups.file],
    ),
  );

function namesIn(report: string): ReadonlyMap<string, readonly string[]> {
  const ran = [...report.matchAll(CASES)].flatMap(({ groups }) =>
    groups?.file === undefined || groups.skipped !== undefined
      ? []
      : [{ file: groups.file, name: groups.name ?? "" }],
  );
  const plain = (name: string) =>
    name.replaceAll(/&(\w+);/gu, (whole, each: string) => ENTITIES[each] ?? whole);
  return new Map(
    [...Map.groupBy(ran, ({ file }) => file)].map(([file, all]) => [
      file,
      all.map(({ name }) => plain(name)),
    ]),
  );
}

function failedIn(output: string): ReadonlySet<string> {
  let [now, failed] = ["", new Set<string>()];
  for (const line of output.split("\n")) {
    now = /^(?:\.\/)?(?<test>\S+\.\w+):$/u.exec(line)?.groups?.test ?? now;
    if (/^(?:\(fail\)|error:|✗) /u.test(line)) failed.add(now);
  }
  return failed;
}

const partsOf = (entries: readonly { readonly part: string | undefined }[]): Parts => {
  const parts = entries.map(({ part }) => part);
  return parts.includes(undefined) ? [] : [...new Set(parts.map(Number))];
};

async function marksOf(
  copy: string,
  tests: readonly string[],
  given: {
    readonly files: readonly string[];
    readonly workers: number;
    readonly signal: AbortSignal;
    readonly byPart: boolean;
  },
): Promise<{ readonly found: Marks[]; readonly failed: string }> {
  const scratch = await scratchFor("tmp");
  try {
    const inScratch = (name: string) => join(scratch.path, name);
    const [marks, report, times] = [inScratch("marks.tsv"), inScratch("report.xml"), inScratch("times.json")];
    writeFileSync(marks, "");
    const marked: { file: string; name: string }[] = [];
    for (const file of given.files) marked.push(...markFile(copy, file, marked.length, marks));
    if (existsSync(join(copy, LEDGER)))
      writeFileSync(join(copy, LEDGER), "path\tlabel\tsource\tkind\treason\n");
    for (const [at, test] of tests.entries()) announce(copy, test, at, marks, given.byPart);
    const ran = await runCaptured(
      [
        ...TEST_COMMAND,
        `--parallel=${String(given.workers)}`,
        `--max-concurrency=${given.byPart ? "1" : "4"}`,
        ...(given.byPart ? [] : ["--retry=1"]),
        "--reporter=junit",
        "--reporter-junit-suites=flat",
        `--reporter-outfile=${report}`,
        "--timeout=60000",
        "--update-timings",
        `--timings=${times}`,
        ...tests.map((test) => `./${test}`),
      ],
      { cwd: copy, env: cleanTestEnv(scratch.path), signal: given.signal },
    );
    if (ran.exitCode !== 0 && ran.exitCode !== 1) throw new Error(`marks: ${ran.stderr.trim().slice(-600)}`);
    const cases = existsSync(report) ? readFileSync(report, "utf8") : "";
    const [names, skips] = [namesIn(given.byPart ? cases : ""), skipsIn(cases)];
    const spent = existsSync(times)
      ? asRecord(asRecord(parseJsonAs(readFileSync(times, "utf8")))?.files)
      : null;
    const known = ran.exitCode === 0 ? new Set<string>() : failedIn(ran.stderr);
    const failed = ran.exitCode !== 0 && known.size === 0 ? new Set(tests) : known;
    const entries = Map.groupBy(entriesIn(readFileSync(marks, "utf8"), marked), ({ test }) => test);
    const found = tests
      .filter((test) => !failed.has(test))
      .map((test): Marks => {
        const own = Map.groupBy(entries.get(test) ?? [], ({ file }) => file);
        const enters = Object.fromEntries(
          [...own].map(([file, all]) => [
            file,
            Object.fromEntries(
              [...Map.groupBy(all, ({ name }) => name)].map(([name, each]) => [name, partsOf(each)]),
            ),
          ]),
        );
        const ms = spent?.[test];
        const spentMs = isNumber(ms) ? ms : UNMEASURED_MS;
        return { test, ms: spentMs, enters, names: names.get(test) ?? [], skips: skips.has(test) };
      });
    return { found, failed: [...failed].join(", ") };
  } finally {
    await scratch.release();
  }
}

export async function markTests(
  tree: string,
  commit: string,
  copy: string,
  tests: readonly string[],
  given: {
    readonly files: readonly string[];
    readonly workers: number;
    readonly signal: AbortSignal;
    readonly slow: ReadonlySet<string>;
    readonly say: (marks: Marks) => void;
  },
): Promise<string> {
  const failed: string[] = [];
  for (const byPart of [false, true]) {
    const own = tests.filter((test) => given.slow.has(test) === byPart);
    if (own.length === 0) continue;
    cleanCopy(tree, commit, copy);
    const ran = await marksOf(copy, own, { ...given, byPart });
    for (const each of ran.found) given.say(each);
    if (ran.failed !== "") failed.push(ran.failed);
  }
  return failed.join(", ");
}

const onlyThese = (names: readonly string[], parts: Parts): string | undefined => {
  const named = parts.flatMap((part) => names[part] ?? []);
  if (parts.length === 0 || named.length < parts.length) return undefined;
  const exact = named.map((name) =>
    name.replaceAll(/[$()*+.?[\\\]^{|}]/gu, String.raw`\$&`).replaceAll(" > ", "(?: >)? "),
  );
  return `^(?:${exact.join("|")})$`;
};

export function openMarks(tree: string, home: string, asked: readonly string[], versions: Versions) {
  const usual = new Set(filesInScope(tree));
  const files = [...usual.union(new Set(filesInScope(tree, asked)))];
  const folder = join(folderOf(home), "marks");
  mkdirSync(folder, { recursive: true });
  const pathOf = (test: string) => join(folder, `${test.replaceAll("/", "+")}.json`);
  const suites = discoverSuites(tree, readConfig(tree).suites);
  const { graph } = versions;
  const reaching = new Map(
    files.map((file) => [file, suites.filter((test) => graph.leadsTo(test).has(file))]),
  );
  const tests = suites.filter((test) => files.some((file) => graph.leadsTo(test).has(file)));
  const [kept, measured] = [new Map<string, Kept>(), timingsOf(home)];
  for (const test of tests)
    if (existsSync(pathOf(test))) kept.set(test, parseJsonAs<Kept>(readFileSync(pathOf(test), "utf8")));
  const wholeOf = (test: string) => {
    const reached = files.filter((file) => graph.leadsTo(test).has(file));
    return [versions.whole(test, reached), ...reached.filter((file) => !usual.has(file))].join(" ");
  };
  const namesOf = remembered(
    (file) => new Set(functionsOf(tree, file).map(({ name }) => name.replace(TWIN, ""))),
  );
  const children = new Map<string, readonly { readonly host: string; readonly name: string }[]>();
  for (const child of files) {
    const starts = files
      .filter((host) => graph.starts(host).includes(child))
      .flatMap((host) => {
        const text = readFileSync(join(tree, host), "utf8");
        return functionsOf(tree, host)
          .filter(({ body }) => /spawn/iu.test(text.slice(body.start, body.end)))
          .map(({ name }) => ({ host, name: name.replace(TWIN, "") }));
      });
    if (starts.length === 0) continue;
    const used = new Set(readFileSync(join(tree, child), "utf8").match(/\w+/gu));
    const reached = within(tree, child, Number.POSITIVE_INFINITY);
    for (const file of files.filter((each) => reached.has(each)))
      for (const name of [MODULE, ...namesOf(file)])
        if (file === child || used.has(name.split(".")[0] ?? ""))
          children.set(`${file}\0${name}`, [...(children.get(`${file}\0${name}`) ?? []), ...starts]);
  }
  const partsIn = (row: Kept, file: string, fn: string): Parts | undefined => {
    const own = row.enters[file];
    return own !== undefined && Object.hasOwn(own, fn) ? own[fn] : undefined;
  };
  const testsIn = (file: string, fn: string): readonly string[] => {
    const name = fn.replace(TWIN, "");
    const direct = [...kept.values()].filter((row) => partsIn(row, file, name) !== undefined);
    const starts = children.get(`${file}\0${name}`) ?? [];
    return [
      ...new Set([
        ...direct.map(({ test }) => test),
        ...starts.flatMap(({ host, name: from }) =>
          [...kept.values()].filter((row) => partsIn(row, host, from) !== undefined).map(({ test }) => test),
        ),
      ]),
    ];
  };
  return {
    files,
    forget: (test: string) => kept.delete(test),
    msOf: (test: string) => kept.get(test)?.ms ?? measured.get(test) ?? UNMEASURED_MS,
    slow: (test: string) => (kept.get(test)?.ms ?? measured.get(test) ?? 0) > SLOW_MS,
    learn: (marks: Marks) => {
      const own = versions.of(marks.test, "");
      const held = Object.fromEntries(Object.keys(marks.enters).map((file) => [file, versions.hashOf(file)]));
      const row = { ...marks, own, whole: wholeOf(marks.test), files: held };
      kept.set(marks.test, row);
      replaceFile(pathOf(marks.test), capturedJsonStringify(row));
    },
    // SAFETY: a sweep starts on marks that are right for the files it asks about; a miss stands only after every test that could reach its file has marks of this very tree.
    stale: (wanted: ReadonlySet<string>, exact: boolean): string[] =>
      tests.filter((test) => {
        const row = kept.get(test);
        const reached = [...wanted].some((file) => graph.leadsTo(test).has(file));
        if (!reached || row === undefined) return reached;
        if (exact) return row.whole !== wholeOf(test);
        const changed = ([file, hash]: [string, string]) =>
          wanted.has(file) && versions.hashOf(file) !== hash;
        return row.own !== versions.of(test, "") || Object.entries(row.files).some(changed);
      }),
    candidates: (file: string, fn: string): Candidate[] => {
      const reached = reaching.get(file) ?? [];
      const starts = children.get(`${file}\0${fn}`) ?? [];
      const near = reached.flatMap((test): Candidate[] => {
        const row = kept.get(test);
        // SAFETY: a test edited since its marks were made may enter anything it reaches.
        if (row === undefined || row.own !== versions.of(test, file)) return [{ test }];
        const parts = [
          partsIn(row, file, fn),
          ...starts.map(({ host, name }) => partsIn(row, host, name)),
        ].filter((each) => each !== undefined);
        if (parts.length === 0) return [];
        const whole = row.skips === true || parts.some((each) => each.length === 0);
        const only = whole ? undefined : onlyThese(row.names, parts.flat());
        return [only === undefined ? { test } : { test, only }];
      });
      // SAFETY: code that runs while a file loads, and a function no mark names, may still run in any test that reaches the file.
      if (near.length === 0 || fn === MODULE) return reached.map((test) => ({ test }));
      // SAFETY: a test skipped where the marks were made may enter anything it reaches on another system.
      const unsure = reached.filter(
        (test) => kept.get(test)?.skips === true && !near.some((one) => one.test === test),
      );
      return [...near, ...unsure.map((test) => ({ test }))];
    },
    entered: (file: string, fn: string): boolean =>
      testsIn(file, fn).length > 0 || !namesOf(file).has(fn.replace(TWIN, "")),
    coverageOf: (suite: string) => {
      const row = kept.get(suite);
      const enters = Object.entries(row?.enters ?? {});
      const met = enters.flatMap(([file, own]) => Object.keys(own).map((name) => ({ file, name })));
      const alone = met.filter(({ file, name }) => testsIn(file, name).length === 1);
      return { suite, functions: met.length, alone };
    },
  };
}
export type MarkBook = ReturnType<typeof openMarks>;
