import { runCommand } from "#skills/main/cli.ts";
import { containsPath, existsSync, readFileSync, realpathSync, writeFileSync } from "#src/meta/filesystem.ts";
import { capturedJsonStringify, parseJsonAs } from "#src/meta/json-runtime.ts";
import { keyIfDefined } from "#src/meta/json-shape.ts";
import { runtimeProcess } from "#src/meta/process.ts";
import { join, resolve } from "#src/meta/path.ts";
import type { Fault } from "./faults.ts";
import { type Candidate, type Marks, markTests } from "./marks.ts";
import { cleanCopy, runTests } from "./runner.ts";

export interface Asked extends Candidate {
  readonly ms: number;
}
export interface Trial extends Pick<Fault, "id" | "file" | "start" | "end" | "text"> {
  readonly tests: readonly Asked[];
}
export interface Batch {
  readonly commit: string;
  readonly workers: number;
  readonly turnMs: number;
  readonly spareMs: number;
  readonly sound: readonly string[];
  readonly faults: readonly Trial[];
  readonly mark: readonly string[];
  readonly files: readonly string[];
  readonly slow: readonly string[];
}
export interface Answer {
  readonly id: string;
  readonly passed: readonly string[];
  readonly caught?: string | undefined;
  readonly by?: string | undefined;
  readonly unread?: readonly [test: string, why: string] | undefined;
}
export type Said =
  | { readonly answer: Answer }
  | { readonly sound: string }
  | { readonly unfit: string; readonly why: string }
  | { readonly marks: Marks }
  | { readonly done: true };

export const SAID = "@ana ";
const [ALONE, TOGETHER] = [2, 6];

const keyOf = ({ test, only }: Candidate) => (only === undefined ? test : `${test} -t ${only}`);
const failing = (stderr: string) =>
  /^\(fail\) (?<name>.*?)(?: \[[\d.]+ ?m?s\])?$/mu.exec(stderr)?.groups?.name;
const lastLine = (text: string) => text.trim().split("\n").at(-1)?.slice(0, 160) ?? "";

export async function serve(
  tree: string,
  side: string,
  batch: Batch,
  { say, signal }: { readonly say: (said: Said) => void; readonly signal: AbortSignal },
): Promise<void> {
  const [began, { spareMs }] = [performance.now(), batch];
  let idle = false;
  const stop = () => signal.aborted || idle || performance.now() - began >= batch.turnMs;
  const health = new Map(batch.sound.map((key) => [key, Promise.resolve(true)]));
  const isSound = (copy: string, asked: Asked) => {
    const key = keyOf(asked);
    const checked =
      health.get(key) ??
      (async () => {
        cleanCopy(tree, batch.commit, copy);
        const run = () => runTests(copy, [asked.test], { ...asked, spareMs, signal });
        const first = await run();
        const { said, stderr } = first.said === null && !signal.aborted ? await run() : first;
        if (signal.aborted) return false;
        if (said === false) say({ sound: key });
        else say({ unfit: key, why: failing(stderr) ?? lastLine(stderr) });
        return said === false;
      })();
    health.set(key, checked);
    return checked;
  };
  const tryFault = async (copy: string, trial: Trial): Promise<Answer> => {
    const plant = () => {
      cleanCopy(tree, batch.commit, copy);
      const path = join(copy, trial.file);
      if (!existsSync(path) || !containsPath(realpathSync(path), realpathSync(copy)))
        throw new Error(`${trial.file} leaves the copy`);
      const text = readFileSync(path, "utf8");
      writeFileSync(path, text.slice(0, trial.start) + trial.text + text.slice(trial.end));
    };
    const passed: string[] = [];
    const tryTest = async (asked: Asked): Promise<Omit<Answer, "id" | "passed"> | null> => {
      const run = () => runTests(copy, [asked.test], { ...asked, spareMs, signal });
      const first = await run();
      const { said, cut, stderr } = first.cut ? await run() : first;
      if (signal.aborted) return {};
      if (said === false) {
        passed.push(asked.test);
        return null;
      }
      if (cut || said === true) {
        if (await isSound(copy, asked)) return { caught: asked.test, by: failing(stderr) };
        plant();
      }
      if (asked.only !== undefined) return tryTest({ test: asked.test, ms: asked.ms });
      return cut || said === true ? null : { unread: [asked.test, lastLine(stderr)] };
    };
    plant();
    const left = [...trial.tests];
    let unread: Answer["unread"];
    while (left.length > 0 && !stop()) {
      const parted = left.findIndex(({ only }) => only !== undefined);
      const many =
        trial.tests.length - left.length < ALONE ? 1 : parted === -1 ? TOGETHER : Math.max(1, parted);
      const next = left.splice(0, Math.min(many, TOGETHER));
      if (next.length > 1) {
        const [files, ms] = [next.map(({ test }) => test), next.reduce((sum, each) => sum + each.ms, 0)];
        const { said, stderr } = await runTests(copy, files, { ms, spareMs, signal });
        if (signal.aborted) break;
        if (said === false) {
          passed.push(...files);
          continue;
        }
        plant();
        next.sort((a, b) => Number(stderr.includes(b.test)) - Number(stderr.includes(a.test)));
      }
      for (const asked of next) {
        const found = await tryTest(asked);
        if (signal.aborted) break;
        if (found?.caught !== undefined) return { id: trial.id, passed, ...found };
        unread ??= found?.unread;
      }
    }
    return { id: trial.id, passed, ...keyIfDefined("unread", unread) };
  };
  const copyOf = (at: number) => join(side, `copy-${String(at)}`);
  if (batch.mark.length > 0) {
    const { files, slow } = batch;
    const given = { files, workers: batch.workers * 2, signal, slow: new Set(slow) };
    const failed = await markTests(tree, batch.commit, copyOf(0), batch.mark, {
      ...given,
      say: (marks) => say({ marks }),
    });
    if (failed !== "") console.error(`tests that fail on sound code: ${failed}`);
  }
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(batch.workers, batch.faults.length) }, async (_, at) => {
      for (let trial = batch.faults[next++]; trial !== undefined && !stop(); trial = batch.faults[next++]) {
        const answer = await tryFault(copyOf(at), trial);
        if (signal.aborted && answer.passed.length === 0) return;
        say({ answer });
      }
      // SAFETY: one hard fault can take minutes, so once a worker has none left the others hand theirs back with what passed.
      idle ||= batch.faults.length > batch.workers;
    }),
  );
  if (!signal.aborted) say({ done: true });
}

async function serveStdin(side: string): Promise<number> {
  const [reader, decoder, stop] = [Bun.stdin.stream().getReader(), new TextDecoder(), new AbortController()];
  let text = "";
  while (!text.includes("\n")) {
    const chunk = await reader.read();
    if (chunk.done) break;
    text += decoder.decode(chunk.value, { stream: true });
  }
  // SAFETY: the sender's end closes when it stops or its connection breaks, and then nothing may keep running here.
  const watch = async () => {
    while (!(await reader.read()).done);
    stop.abort();
  };
  watch().catch(() => stop.abort());
  for (const name of ["SIGINT", "SIGTERM"] as const) runtimeProcess.on(name, () => stop.abort());
  await serve(runtimeProcess.cwd(), resolve(side), parseJsonAs<Batch>(text), {
    say: (said) => console.log(`${SAID}${capturedJsonStringify(said)}`),
    signal: stop.signal,
  });
  return runtimeProcess.exit(0);
}

if (import.meta.main) {
  await runCommand(
    { name: "serve", usage: "usage: serve.ts <folder for the copies>, the batch on stdin", positionals: 1 },
    ({ positionals: [side = ""] }) => serveStdin(side),
  );
}
