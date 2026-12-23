import { join } from "#src/meta/path.ts";
import { readFileSync, writeFileSync } from "#src/meta/filesystem.ts";
import { availableParallelism } from "#src/meta/os.ts";
import { runCaptured } from "#src/meta/subprocess.ts";
import { TEST_COMMAND } from "#tools/runtime/test-suite.ts";
import { mutationScratch, prepareClones } from "./local-runner.ts";
import { cleanLocalTestEnv, functionsOf } from "./shared.ts";

// SAFETY: null stands for a function some test entered through a process nobody could trace, so no test may be left out for it.
export type Entered = Readonly<Record<string, readonly string[] | null>>;
export type EnteredFiles = Readonly<Record<string, Entered>>;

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

export function enteredFrom(marks: string, marked: readonly Marked[]): EnteredFiles {
  const [running, parents] = [new Map<string, string>(), new Map<string, string>()];
  const suiteOf = (pid: string, left = 20): string | null => {
    const parent = parents.get(pid);
    return running.get(pid) ?? (parent === undefined || left === 0 ? null : suiteOf(parent, left - 1));
  };
  const hits = marks
    .split("\n")
    .filter(Boolean)
    .flatMap((line): EnteredFiles[] => {
      const [what = "", pid = "", parent = "", inherited = ""] = line.split("\t");
      parents.set(pid, parent);
      if (what === "begin") running.set(pid, inherited);
      const hit = marked[Number(what)];
      if (hit === undefined) return [];
      const by = running.get(pid) ?? (inherited || suiteOf(pid));
      return [{ [hit.file]: { [hit.name]: by === null ? null : [by] } }];
    });
  return joinEntered(hits);
}

export function joinEntered(all: readonly EnteredFiles[]): EnteredFiles {
  const files = new Map<string, Map<string, Set<string> | null>>();
  for (const [file, functions] of all.flatMap((one) => Object.entries(one))) {
    const into = files.get(file) ?? new Map<string, Set<string> | null>();
    files.set(file, into);
    for (const [name, by] of Object.entries(functions)) {
      const known = into.get(name);
      into.set(name, by === null || known === null ? null : new Set([...(known ?? []), ...by]));
    }
  }
  return Object.fromEntries(
    [...files].map(([file, functions]) => [
      file,
      Object.fromEntries([...functions].map(([name, by]) => [name, by === null ? null : [...by]])),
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
): Promise<EnteredFiles> {
  const [copy, scratch] = [await mutationScratch("reach"), await mutationScratch("tmp")];
  try {
    const [clone = ""] = prepareClones(root, join(copy.path, "marked"), 1);
    const marks = join(scratch.path, "marks.tsv");
    writeFileSync(marks, "");
    const marked: Marked[] = [];
    for (const file of files) marked.push(...markFile(clone, file, marked.length, marks));
    for (const [at, suite] of suites.entries()) announce(clone, suite, at, marks);
    const ran = await runCaptured(
      [
        ...TEST_COMMAND,
        `--parallel=${String(workerCount())}`,
        "--max-concurrency=4",
        "--timeout=60000",
        "--retry=1",
        ...suites.map((suite) => `./${suite}`),
      ],
      { cwd: clone, env: cleanLocalTestEnv(scratch.path), timeout: seconds * 1000 },
    );
    if (ran.exitCode !== 0) {
      const why = ran.signal === null ? `exit ${String(ran.exitCode)}` : `signal ${ran.signal}`;
      const last = (ran.stderr || ran.stdout).trim().split("\n").slice(-20).join("\n");
      throw new Error(`test run failed (${why}) ${suites.join(", ")}:\n${last}`);
    }
    return enteredFrom(readFileSync(marks, "utf8"), marked);
  } finally {
    await Promise.all([copy.release(), scratch.release()]);
  }
}
