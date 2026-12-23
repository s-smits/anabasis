import { join, resolve } from "#src/meta/path.ts";
import { existsSync, readFileSync, writeFileSync } from "#src/meta/filesystem.ts";
import { availableParallelism } from "#src/meta/os.ts";
import { runCaptured } from "#src/meta/subprocess.ts";
import { TEST_COMMAND } from "#tools/runtime/test-suite.ts";
import { mutationScratch, prepareClones } from "./local-runner.ts";
import { cleanLocalTestEnv, functionsOf, LEDGER } from "./shared.ts";

export type Entered = Readonly<Record<string, readonly string[]>>;
export type EnteredFiles = Readonly<Record<string, Entered>>;
export interface EnteredMap {
  readonly commit: string | null;
  readonly entered: EnteredFiles;
}

interface Marked {
  readonly file: string;
  readonly name: string;
}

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

function announce(clone: string, suite: string, at: number, marks: string) {
  const begin = `.ana-begin-${String(at)}.ts`;
  writeFileSync(
    join(clone, suite, "..", begin),
    `process.env.ANA_ENTERED_BY=${JSON.stringify(suite)};(globalThis as any).__anaSeen=new Set();${said('"begin"', marks)};export {};\n`,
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

function workerCount() {
  const envW = Number(Bun.env.ANA_TEST_WORKERS);
  return Number.isInteger(envW) && envW > 0
    ? envW
    : Math.max(2, Math.min(6, Math.floor(availableParallelism() / 2)));
}

export async function runMarked(
  root: string,
  files: readonly string[],
  suites: readonly string[],
  seconds: number,
): Promise<{ readonly entered: EnteredFiles; readonly failed: string | null }> {
  const [copy, scratch] = [await mutationScratch("reach"), await mutationScratch("tmp")];
  try {
    const [clone = ""] = prepareClones(root, join(copy.path, "marked"), 1);
    const marks = join(scratch.path, "marks.tsv");
    writeFileSync(marks, "");
    const marked: Marked[] = [];
    for (const file of files) marked.push(...markFile(clone, file, marked.length, marks));
    if (existsSync(join(clone, LEDGER)))
      writeFileSync(join(clone, LEDGER), "path\tlabel\tsource\tkind\treason\n");
    for (const [at, suite] of suites.entries()) announce(clone, suite, at, marks);
    const ran = await runCaptured(
      [
        ...TEST_COMMAND,
        `--parallel=${String(workerCount())}`,
        "--max-concurrency=4",
        "--timeout=60000",
        "--retry=1",
        `--timings=${resolve(root, "test/.test-timings.json")}`,
        "--update-timings",
        ...suites.map((suite) => `./${suite}`),
      ],
      { cwd: clone, env: cleanLocalTestEnv(scratch.path), timeout: seconds * 1000 },
    );
    const last = (ran.stderr || ran.stdout).trim().split("\n").slice(-20).join("\n");
    const failed =
      ran.exitCode === 0 ? null : `test run failed (${ran.signal ?? String(ran.exitCode)}):\n${last}`;
    if (failed !== null && ran.exitCode !== 1) throw new Error(failed);
    return { entered: enteredFrom(readFileSync(marks, "utf8"), marked), failed };
  } finally {
    await Promise.all([copy.release(), scratch.release()]);
  }
}
