import { join, resolve } from "#src/meta/path.ts";
import { existsSync, readFileSync, writeFileSync } from "#src/meta/filesystem.ts";
import { availableParallelism } from "#src/meta/os.ts";
import { runCaptured } from "#src/meta/subprocess.ts";
import { isBoolean } from "#src/meta/json-shape.ts";
import type { FleetJob } from "./fleet.ts";
import { TEST_COMMAND } from "#tools/runtime/test-suite.ts";
import { mutationScratch, prepareClones } from "./local-runner.ts";
import { within } from "#tools/runtime/gate.ts";
import {
  cleanLocalTestEnv,
  functionsOf,
  LEDGER,
  MODULE,
  productionSpawners,
  type Result,
  timingsOf,
} from "./shared.ts";

export type Entered = Readonly<Record<string, readonly string[]>>;
export type EnteredFiles = Readonly<Record<string, Entered>>;
export type TestNames = Readonly<Record<string, readonly string[]>>;
export interface EnteredMap {
  readonly commit: string | null;
  readonly entered: EnteredFiles;
  readonly names?: TestNames;
}

interface Marked {
  readonly file: string;
  readonly name: string;
}

const SLOW_MS = 10_000;
const MOST_MS_PER_CATCH = 60 * 60_000;
const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

const said = (what: string, path: string) =>
  `(process as any).getBuiltinModule("node:fs").appendFileSync(${JSON.stringify(path)},[${what},process["p"+"id"],process["pp"+"id"],process.env.ANA_ENTERED_BY??""].join("\\t")+"\\n")`;

function markFile(clone: string, file: string, first: number, marks: string) {
  const functions = functionsOf(clone, file);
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
    let text = readFileSync(join(clone, file), "utf8");
    for (const { at, put } of edits.toSorted((one, other) => other.at - one.at))
      text = text.slice(0, at) + put + text.slice(at);
    writeFileSync(
      join(clone, file),
      `${text}\n;function __anaMark(n:number){try{const s=((globalThis as any).__anaSeen??=new Set());if(!s.has(n)){s.add(n);${said("n", marks)}}}catch{}}\n`,
    );
  }
  return functions.map(({ name }) => ({ file, name }));
}

function announce(clone: string, suite: string, at: number, marks: string, byTest: boolean) {
  const begin = `.ana-begin-${String(at)}.ts`;
  const own = JSON.stringify(suite);
  const eachTest = `let n=0;beforeEach(()=>now(${own}+"#"+String(n++)));afterEach(()=>now(${own}));`;
  writeFileSync(
    join(clone, suite, "..", begin),
    `import{afterEach,beforeEach}from"bun:test";const now=(by:string)=>{process.env.ANA_ENTERED_BY=by;(globalThis as any).__anaSeen=new Set();${said('"begin"', marks)}};now(${own});${byTest ? eachTest : ""}export {};\n`,
  );
  const path = join(clone, suite);
  writeFileSync(path, `import ${JSON.stringify(`./${begin}`)};${readFileSync(path, "utf8")}`);
}

function enteredFrom(marks: string, marked: readonly Marked[]): EnteredFiles {
  const [lately, parents] = [new Map<string, readonly string[]>(), new Map<string, string>()];
  const suiteOf = (pid: string, left = 20): string | undefined => {
    const parent = parents.get(pid);
    return (
      lately.get(pid)?.[0] ?? (parent === undefined || left === 0 ? undefined : suiteOf(parent, left - 1))
    );
  };
  const hits = marks
    .split("\n")
    .filter(Boolean)
    .flatMap((line): EnteredFiles[] => {
      const [what = "", pid = "", parent = "", inherited = ""] = line.split("\t");
      parents.set(pid, parent);
      if (what === "begin") lately.set(pid, [inherited, ...(lately.get(pid) ?? []).slice(0, 1)]);
      const hit = marked[Number(what)];
      if (hit === undefined) return [];
      const by = inherited || suiteOf(pid);
      // SAFETY: a process nobody can trace belongs to a test each worker runs now or ran just before.
      return [{ [hit.file]: { [hit.name]: by === undefined ? [...lately.values()].flat() : [by] } }];
    });
  return joinEntered(hits);
}

export function joinEntered(all: readonly EnteredFiles[]): EnteredFiles {
  const files = new Map<string, Map<string, Set<string>>>();
  for (const [file, functions] of all.flatMap((one) => Object.entries(one))) {
    const into = files.get(file) ?? new Map<string, Set<string>>();
    files.set(file, into);
    for (const [name, by] of Object.entries(functions))
      into.set(name, new Set([...(into.get(name) ?? []), ...by]));
  }
  return Object.fromEntries(
    [...files].map(([file, functions]) => [
      file,
      Object.fromEntries([...functions].map(([name, by]) => [name, [...by]])),
    ]),
  );
}

export const testsOf = (entered: Entered | undefined, name: string) =>
  entered !== undefined && Object.hasOwn(entered, name) ? entered[name] : undefined;

const testFile = (test: string) => test.split("#")[0] ?? test;

export function withoutPassersBy<J extends Pick<FleetJob, "file" | "suites" | "entered">>(
  jobs: readonly J[],
  earlier: readonly Pick<Result, "file" | "fn" | "killed">[],
  timings: Readonly<Record<string, number>>,
): J[] {
  const rows = Map.groupBy(earlier, ({ file }) => file);
  const runs = jobs.flatMap(({ file, suites, entered }) =>
    (rows.get(file) ?? []).flatMap(({ fn = "", killed }) => {
      const met = new Set(testsOf(entered, fn)?.map(testFile));
      return Object.entries(suites).flatMap(([name, paths]) =>
        isBoolean(killed[name])
          ? paths.filter((path) => met.has(path)).map((path) => ({ file, path, caught: killed[name] }))
          : [],
      );
    }),
  );
  const [spent, caught, useful] = [new Map<string, number>(), new Map<string, number>(), new Set<string>()];
  for (const run of runs) {
    spent.set(run.path, (spent.get(run.path) ?? 0) + (timings[run.path] ?? 0));
    if (run.caught !== true) continue;
    caught.set(run.path, (caught.get(run.path) ?? 0) + 1);
    useful.add(`${run.file}\0${run.path}`);
  }
  const passes = (file: string, path: string) =>
    (spent.get(path) ?? 0) / (caught.get(path) ?? 1) > MOST_MS_PER_CATCH && !useful.has(`${file}\0${path}`);
  return jobs.map((job) => {
    if (job.entered === undefined) return job;
    const entered = Object.entries(job.entered).map(([name, by]) => {
      const near = by.filter((test) => !passes(job.file, testFile(test)));
      return [name, near.length > 0 ? near : by] as const;
    });
    return { ...job, entered: Object.fromEntries(entered) };
  });
}

function namesIn(report: string): TestNames {
  const names: Record<string, string[]> = {};
  const cases = /<testcase name="(?<name>[^"]*)"[^>]* file="(?<file>[^"]*)"[^>]*>(?<skipped>\s*<skipped)?/gu;
  for (const { groups } of report.matchAll(cases)) {
    if (groups?.file === undefined || groups.skipped !== undefined) continue;
    const name = (groups.name ?? "").replaceAll(
      /&(\w+);/gu,
      (whole, each: string) => ENTITIES[each] ?? whole,
    );
    (names[groups.file] ??= []).push(name);
  }
  return names;
}

export function onlyThese(
  tests: readonly string[],
  suite: readonly string[],
  names: TestNames | undefined,
): string | undefined {
  const met = tests.map((each) => each.split("#")).filter(([file = ""]) => suite.includes(file));
  const named = met.flatMap(([file = "", at]) => names?.[file]?.[Number(at ?? "none")] ?? []);
  if (named.length < met.length) return undefined;
  const exact = named.map((name) =>
    name.replaceAll(/[$()*+.?[\\\]^{|}]/gu, String.raw`\$&`).replaceAll(" > ", "(?: >)? "),
  );
  return `^(?:${exact.join("|")})$`;
}

function workerCount() {
  const envW = Number(Bun.env.ANA_TEST_WORKERS);
  return Number.isInteger(envW) && envW > 0
    ? envW
    : Math.max(2, Math.min(6, Math.floor(availableParallelism() / 2)));
}

function withTests(whole: EnteredFiles, slow: readonly string[], byTest: EnteredFiles): EnteredFiles {
  const partsOf = (file: string, name: string, suite: string) => {
    const parts = byTest[file]?.[name]?.filter((by) => by.split("#")[0] === suite) ?? [];
    return parts.length === 0 || parts.includes(suite) ? [suite] : parts;
  };
  return Object.fromEntries(
    Object.entries(whole).map(([file, functions]) => [
      file,
      Object.fromEntries(
        Object.entries(functions).map(([name, by]) => [
          name,
          by.flatMap((suite) => (slow.includes(suite) ? partsOf(file, name, suite) : [suite])),
        ]),
      ),
    ]),
  );
}

function withSilentChildren(root: string, files: readonly string[], entered: EnteredFiles): EnteredFiles {
  const children = [...productionSpawners(root, files)].filter(([child]) => entered[child] === undefined);
  const added = children.flatMap(([child, hosts]) => {
    const starts = hosts.flatMap((host) => {
      const text = readFileSync(join(root, host), "utf8");
      return functionsOf(root, host)
        .filter(({ body }) => /spawn/iu.test(text.slice(body.start, body.end)))
        .flatMap(({ name }) => testsOf(entered[host], name) ?? []);
    });
    if (starts.length === 0) return [];
    const [used, reached] = [
      new Set(readFileSync(join(root, child), "utf8").match(/\w+/gu)),
      within(root, child, Number.POSITIVE_INFINITY),
    ];
    return files
      .filter((file) => reached.has(file))
      .map((file): EnteredFiles => {
        const names = functionsOf(root, file).map(({ name }) => name);
        const run = file === child ? [MODULE, ...names] : names.filter((name) => used.has(name));
        return { [file]: Object.fromEntries(run.map((name) => [name, starts])) };
      });
  });
  return joinEntered([entered, ...added]);
}

export async function mapEntered(
  root: string,
  files: readonly string[],
  suites: readonly string[],
  seconds: number,
) {
  const times = timingsOf(root);
  const whole = await runMarked(root, files, suites, seconds);
  const slow = suites.filter((suite) => (times.get(suite) ?? 0) > SLOW_MS);
  if (slow.length === 0) return whole;
  const { entered, names, failed } = await runMarked(root, files, slow, seconds, true);
  return failed === null
    ? { entered: withTests(whole.entered, slow, entered), names, failed: whole.failed }
    : { ...whole, failed };
}

export async function runMarked(
  root: string,
  files: readonly string[],
  suites: readonly string[],
  seconds: number,
  byTest = false,
): Promise<{ readonly entered: EnteredFiles; readonly names: TestNames; readonly failed: string | null }> {
  const [copy, scratch] = [await mutationScratch("reach"), await mutationScratch("tmp")];
  try {
    const [clone = ""] = prepareClones(root, join(copy.path, "marked"), 1);
    const marks = join(scratch.path, "marks.tsv");
    writeFileSync(marks, "");
    const marked: Marked[] = [];
    for (const file of files) marked.push(...markFile(clone, file, marked.length, marks));
    if (existsSync(join(clone, LEDGER)))
      writeFileSync(join(clone, LEDGER), "path\tlabel\tsource\tkind\treason\n");
    for (const [at, suite] of suites.entries()) announce(clone, suite, at, marks, byTest);
    const report = join(scratch.path, "report.xml");
    const ran = await runCaptured(
      [
        ...TEST_COMMAND,
        `--parallel=${String(workerCount())}`,
        ...(byTest
          ? [
              "--max-concurrency=1",
              "--reporter=junit",
              "--reporter-junit-suites=flat",
              `--reporter-outfile=${report}`,
            ]
          : ["--max-concurrency=4", "--retry=1", "--update-timings"]),
        "--timeout=60000",
        `--timings=${resolve(root, "test/.test-timings.json")}`,
        ...suites.map((suite) => `./${suite}`),
      ],
      { cwd: clone, env: cleanLocalTestEnv(scratch.path), timeout: seconds * 1000 },
    );
    const last = (ran.stderr || ran.stdout).trim().split("\n").slice(-20).join("\n");
    const failed =
      ran.exitCode === 0 ? null : `test run failed (${ran.signal ?? String(ran.exitCode)}):\n${last}`;
    if (failed !== null && ran.exitCode !== 1) throw new Error(failed);
    const names = byTest ? namesIn(readFileSync(report, "utf8")) : {};
    const entered = enteredFrom(readFileSync(marks, "utf8"), marked);
    return { entered: withSilentChildren(root, files, entered), names, failed };
  } finally {
    await Promise.all([copy.release(), scratch.release()]);
  }
}
