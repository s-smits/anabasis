/**
 * Local vector store and embedding readers (`restated`, `nearness`) for WRI. Only `tools/wri/`
 * imports it so `@huggingface/transformers` stays outside every seat's reach.
 *
 *   bun tools/wri/embed.ts restated <log> [--store <dir>]
 *   bun tools/wri/embed.ts nearness <log> [--store <dir>]
 */
import { differenceOf } from "#src/kernel/compare.ts";
import { proposalsOf } from "#src/kernel/history.ts";
import { type LogEvent, read, TRACE_KINDS } from "#src/kernel/log.ts";
import { lastReports, pairsReported } from "#src/kernel/reports.ts";
import { blockingOf } from "#src/kernel/verify.ts";
import { sha256 } from "#src/meta/digest.ts";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "#src/meta/filesystem.ts";
import { dropCutWrites } from "#src/meta/holder.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { isString } from "#src/meta/json-shape.ts";
import { homedir } from "#src/meta/os.ts";
import { dirname, join } from "#src/meta/path.ts";
import { parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { countBy } from "#src/meta/tally.ts";
import { folderOf, storeOf } from "#tools/runs/pulse-readers.ts";
import { indexOf, text } from "./folds.ts";

export type Embed = (texts: readonly string[]) => Promise<readonly Float32Array[]>;

interface EmbedWays {
  readonly store: string;
  readonly load: () => Promise<Embed>;
}

const BATCH = 16;
const MODEL = "Xenova/bge-small-en-v1.5";
const REVISION = "ea104dacec62c0de699686887e3f920caeb4f3e3";
const MODEL_FILES = ["config.json", "tokenizer.json", "tokenizer_config.json", "onnx/model.onnx"];
export const CUT_PART = /\.tmp\.(\d+)\.[^/]*$/;
const SAME_COMPLAINT = 0.93;
const NAMED_FROM = 3;
const NAMED_CHECKS = 2;
const NEAR = 0.98;

const keyOf = (words: string) => sha256(words).slice(0, 32);
const firstLine = (message: string) => (message.split("\n")[0] ?? "").slice(0, 200);

function rowOf(line: string): readonly [string, Float32Array] | null {
  try {
    const row = capturedJsonParse(line);
    if (!Array.isArray(row) || !isString(row[0]) || !isString(row[1])) return null;
    const bytes = Buffer.from(row[1], "base64");
    return [row[0], new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length))];
  } catch {
    return null;
  }
}

function kept(file: string, keys: readonly string[], made: readonly Float32Array[]): string | null {
  const lines = keys.map((key, at) => {
    const vector = made[at] ?? new Float32Array();
    const bytes = Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
    return capturedJsonStringify([key, bytes.toString("base64")]);
  });
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `\n${lines.join("\n")}\n`);
    return null;
  } catch (error) {
    return firstLine(errorMessage(error));
  }
}

async function embedMissing(
  vectors: Map<string, Float32Array>,
  wanted: readonly string[],
  { file, load }: { readonly file: string; readonly load: EmbedWays["load"] },
) {
  const missing = [...new Set(wanted)]
    .filter((words) => !vectors.has(keyOf(words)))
    .toSorted((one, other) => one.length - other.length);
  let embedded = 0;
  let unkept: string | null = null;
  let stopped: string | null = null;
  if (missing.length === 0) return { embedded, unkept, stopped, missing: 0 };
  try {
    const embed = await load();
    for (let at = 0; at < missing.length; at += BATCH) {
      const batch = missing.slice(at, at + BATCH);
      const keys = batch.map(keyOf);
      const made = await embed(batch);
      for (const [index, key] of keys.entries()) vectors.set(key, made[index] ?? new Float32Array());
      embedded += batch.length;
      unkept ??= kept(file, keys, made);
    }
  } catch (error) {
    stopped = firstLine(errorMessage(error));
  }
  return { embedded, unkept, stopped, missing: missing.length };
}

export async function vectorLines(
  name: string,
  log: string,
  wanted: readonly string[],
  { store, load }: EmbedWays,
) {
  const file = join(folderOf(store, log), `vectors-${sha256(`${MODEL}@${REVISION}`).slice(0, 8)}.jsonl`);
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];
  const vectors = new Map(lines.map(rowOf).filter((row) => row !== null));
  const { embedded, missing, stopped, unkept } = await embedMissing(vectors, wanted, { file, load });
  return {
    vectorOf: (words: string) => vectors.get(keyOf(words)) ?? new Float32Array(),
    embedded,
    stopped:
      stopped === null
        ? null
        : `${name}: no reading, the local model did not finish, ${String(embedded)} of ${String(missing)} texts embedded: ${stopped}`,
    unkept:
      unkept === null ? [] : [`${name}: the vector store cannot be written, so nothing is kept: ${unkept}`],
  };
}

function dot(one: Float32Array, other: Float32Array): number {
  let sum = 0;
  for (let at = 0; at < one.length; at += 1) sum += (one[at] ?? 0) * (other[at] ?? 0);
  return sum;
}

function groupsOf(vectors: readonly Float32Array[], least: number): number[] {
  const parent = vectors.map((_, at) => at);
  const root = (at: number): number => {
    let found = at;
    while ((parent[found] ?? found) !== found) found = parent[found] ?? found;
    return found;
  };
  for (const [at, vector] of vectors.entries()) {
    for (const [other, near] of vectors.slice(at + 1).entries()) {
      if (dot(vector, near) >= least) parent[root(at + 1 + other)] = root(at);
    }
  }
  return vectors.map((_, at) => root(at));
}

async function localModel(): Promise<Embed> {
  const { env, pipeline } = await import("@huggingface/transformers");
  const cache = join(homedir(), ".cache", "huggingface", "transformers.js");
  const folder = join(cache, MODEL, REVISION);
  env.cacheDir = cache;
  const whole = MODEL_FILES.every((name) => existsSync(join(folder, name)));
  if (!whole && existsSync(folder)) dropCutWrites(folder, CUT_PART, { deep: true });
  const extract = await pipeline("feature-extraction", whole ? folder : MODEL, {
    dtype: "fp32",
    revision: REVISION,
    session_options: { intraOpNumThreads: 1, interOpNumThreads: 1 },
  });
  return async (texts) => {
    const { data, dims } = await extract([...texts], { pooling: "mean", normalize: true });
    const width = dims[1] ?? 0;
    return texts.map((_, at) => Float32Array.from(data.slice(at * width, (at + 1) * width)));
  };
}

interface Ruled {
  readonly words: string;
  readonly ruling: string;
  readonly task: string;
  readonly checks: readonly string[];
}

async function restatedOf(log: string, ways: EmbedWays): Promise<string[]> {
  const index = indexOf(read(log, TRACE_KINDS));
  const said = [...index.rulings].flatMap(([solve, data]): Ruled[] => {
    const words = text(data.reason).trim();
    return words === ""
      ? []
      : [
          {
            words,
            ruling: text(data.ruling),
            task: text(data.task),
            checks: blockingOf(index.verdicts.get(solve)?.checker),
          },
        ];
  });
  if (said.length === 0) return ["restated: no ruling on record holds a reason"];
  const { vectorOf, embedded, unkept, stopped } = await vectorLines(
    "restated",
    log,
    said.map(({ words }) => words),
    ways,
  );
  if (stopped !== null) return [stopped];
  const roots = groupsOf(
    said.map(({ words }) => vectorOf(words)),
    SAME_COMPLAINT,
  );
  const twoWays = (ruled: readonly Ruled[]) => new Set(ruled.map(({ ruling }) => ruling)).size > 1;
  const key = (item: Ruled | undefined) =>
    `${item?.task ?? ""}\u0000${(item?.checks ?? []).toSorted().join(",")}`;
  const exactSplits = [...Map.groupBy(said, key).values()].filter(twoWays);
  const embedGroups = [...Map.groupBy(said, (_, at) => roots[at]).values()].filter(
    (ruled) => !(twoWays(ruled) && new Set(ruled.map(key)).size === 1),
  );
  const groups = [...exactSplits, ...embedGroups];
  const named = groups
    .filter((ruled) => ruled.length >= NAMED_FROM || twoWays(ruled))
    .toSorted((one, other) => Number(twoWays(other)) - Number(twoWays(one)) || other.length - one.length);
  const large = groups.filter((ruled) => ruled.length >= NAMED_FROM).flat().length;
  return [
    `restated: ${String(said.length)} rulings in ${String(groups.length)} groups at ${String(SAME_COMPLAINT)}; ${String(large)} in a group of ${String(NAMED_FROM)} or more; ${String(groups.filter(twoWays).length)} groups ruled two ways; embedded ${String(embedded)} this read`,
    ...unkept,
    ...named.map((ruled) => {
      const tasks = new Set(ruled.map(({ task }) => task)).size;
      const head = twoWays(ruled) ? "ruled two ways" : "restated";
      const rulings = Object.entries(countBy(ruled, ({ ruling }) => ruling))
        .toSorted(([one], [other]) => one.localeCompare(other))
        .map(([ruling, n]) => `${ruling} ${String(n)}`)
        .join(", ");
      const names = [...new Set(ruled.flatMap(({ checks }) => checks))].toSorted();
      const past = names.length - NAMED_CHECKS;
      const checks =
        names.length === 0
          ? "no check named"
          : `check ${names.slice(0, NAMED_CHECKS).join(", ")}${past > 0 ? ` and ${String(past)} more` : ""}`;
      return `${head}: ${String(ruled.length)} rulings on ${String(tasks)} tasks, ${rulings}; ${checks}`;
    }),
  ];
}

interface Written {
  readonly version: string;
  readonly session: string | null;
  readonly vector: Float32Array;
  readonly nearest: number | null;
}

function nearnessComparisonRows(events: readonly LogEvent[], written: readonly Written[]): string[] {
  const vectors = new Map(written.map(({ version, vector }) => [version, vector]));
  return lastReports(events).flatMap((report) => {
    const scored = pairsReported(events, report).flatMap((pair) => {
      const vector = vectors.get(pair.task);
      return vector === undefined ? [] : [{ vector, won: differenceOf(pair) > 0 }];
    });
    if (scored.length === 0) return [];
    const roots = groupsOf(
      scored.map(({ vector }) => vector),
      NEAR,
    );
    const groups = [...Map.groupBy(scored, (_, at) => roots[at]).values()];
    const largest = groups.toSorted((one, other) => other.length - one.length)[0] ?? [];
    const wins = (tasks: typeof scored) => tasks.filter(({ won }) => won).length;
    const reading = isString(report.data.reading) ? report.data.reading : "unread";
    return [
      `${report.session} ${reading}: ${String(scored.length)} scored tasks in ${String(groups.length)} groups at ${String(NEAR)}, the largest ${String(largest.length)}, with ${String(wins(largest))} of ${String(wins(scored))} wins`,
    ];
  });
}

async function nearnessOf(log: string, ways: EmbedWays): Promise<string[]> {
  const events = read(log, TRACE_KINDS);
  const tasks = proposalsOf(events).flatMap(({ version, session, task }) => {
    const input = task?.publicInput ?? null;
    if (input === null) return [];
    return [{ version, session, words: isString(input) ? input : capturedJsonStringify(input) }];
  });
  if (tasks.length === 0) return ["nearness: no task's public input is on record in this log"];
  const { vectorOf, embedded, unkept, stopped } = await vectorLines(
    "nearness",
    log,
    tasks.map(({ words }) => words),
    ways,
  );
  if (stopped !== null) return [stopped];
  const written: Written[] = [];
  for (const { version, session, words } of tasks) {
    const vector = vectorOf(words);
    const closeness = written.map((earlier) => dot(vector, earlier.vector));
    written.push({
      version,
      session,
      vector,
      nearest: closeness.length === 0 ? null : Math.max(...closeness),
    });
  }
  const near = written.filter(({ nearest }) => nearest !== null && nearest >= NEAR).length;
  const own = Map.groupBy(
    written.filter(({ session }) => session !== null),
    ({ session }) => session,
  );
  const sessionRows = [...own].flatMap(([session, sessionTasks]) => {
    const sorted = sessionTasks
      .flatMap(({ nearest }) => (nearest === null ? [] : [nearest]))
      .toSorted((one, other) => one - other);
    const middle = sorted[sorted.length >> 1];
    return middle === undefined
      ? []
      : [
          `session ${String(session)}: ${String(sessionTasks.length)} tasks, median nearest earlier ${middle.toFixed(2)}, ${String(sorted.filter((each) => each >= NEAR).length)} at ${String(NEAR)} or above`,
        ];
  });
  return [
    `nearness: ${String(tasks.length)} tasks, ${String(near)} at ${String(NEAR)} or above to an earlier one; embedded ${String(embedded)} this read`,
    ...unkept,
    ...sessionRows,
    ...nearnessComparisonRows(events, written),
  ];
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    args: runtimeProcess.argv.slice(2),
    allowPositionals: true,
    options: { store: { type: "string" } },
  });
  const [mode, log] = positionals;
  const reader = mode === "restated" ? restatedOf : mode === "nearness" ? nearnessOf : null;
  if (reader === null || log === undefined) {
    throw new Error("usage: bun tools/wri/embed.ts <restated|nearness> <log> [--store <dir>]");
  }
  const store = values.store ?? storeOf(runtimeProcess.cwd());
  console.log((await reader(log, { store, load: localModel })).join("\n"));
}
