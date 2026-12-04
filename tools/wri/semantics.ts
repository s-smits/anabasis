import { differenceOf } from "#src/kernel/compare.ts";
import { proposalsOf } from "#src/kernel/history.ts";
import { type LogEvent, read } from "#src/kernel/log.ts";
import { lastReports, pairsReported } from "#src/kernel/reports.ts";
import { blockingOf } from "#src/kernel/verify.ts";
import { sha256 } from "#src/meta/digest.ts";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "#src/meta/filesystem.ts";
import { dropCutWrites, held, hold, release } from "#src/meta/holder.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { isString } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { homedir } from "#src/meta/os.ts";
import { dirname, join } from "#src/meta/path.ts";
import { capturedExecPath, parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { runSync } from "#src/meta/subprocess.ts";
import { countBy } from "#src/meta/tally.ts";
import { mainTree } from "#src/meta/git.ts";
import { indexOf, text } from "./folds.ts";

const storeOf = (cwd: string): string => join(mainTree(cwd), ".ana", "pulse", "moments");
export const folderOf = (store: string, log: string): string => join(store, sha256(log).slice(0, 16));

export type Embed = (texts: readonly string[]) => Promise<readonly Float32Array[]>;

interface SemanticWays {
  readonly store: string;
  readonly load: () => Promise<Embed | null>;
}

interface MedoidCluster {
  readonly members: readonly number[];
  readonly medoid: number;
}

interface TransformersModule {
  readonly env: { cacheDir: string };
  readonly pipeline: (
    task: "feature-extraction",
    model: string,
    options: {
      readonly dtype: string;
      readonly revision: string;
      readonly local_files_only?: boolean;
      readonly session_options: { readonly intraOpNumThreads: number; readonly interOpNumThreads: number };
    },
  ) => Promise<
    (
      texts: readonly string[],
      options: { readonly pooling: "cls"; readonly normalize: true },
    ) => Promise<{ readonly data: Float32Array | readonly number[]; readonly dims: readonly number[] }>
  >;
}

const PACKAGE_NAME = "@huggingface/transformers";
const PACKAGE_VERSION = "4.2.0";
const MODEL = "Xenova/bge-small-en-v1.5";
const REVISION = "ea104dacec62c0de699686887e3f920caeb4f3e3";
const DTYPE = "q8";
const BATCH = 16;
const TASK_CLONE_FLOOR = 0.7;
const RULING_CLUSTER_FLOOR = 0.85;
const ERROR_CLUSTER_FLOOR = 0.55;
const HARNESS_ONLY_MIN = 4;
const NAMED_CHECKS = 2;
const CUT_PART = /\.tmp\.(\d+)\.[^/]*$/;
const CACHE_TAG = sha256(`${MODEL}@${REVISION}:${DTYPE}:cls`).slice(0, 8);

const keyOf = (words: string) => sha256(words).slice(0, 32);
const oneLine = (value: string, max = 160) => value.replaceAll(/\s+/g, " ").trim().slice(0, max);

const sidecarHome = (): string =>
  runtimeProcess.env.ANA_EMBED_HOME ?? join(homedir(), ".cache", "anabasis", "embed");

const sidecarEntry = (dir: string): string =>
  join(dir, "node_modules", "@huggingface", "transformers", "dist", "transformers.node.mjs");

export function dot(one: Float32Array, other: Float32Array): number {
  let sum = 0;
  for (let at = 0; at < one.length; at += 1) sum += (one[at] ?? 0) * (other[at] ?? 0);
  return sum;
}

function normalize(vector: Float32Array): Float32Array {
  let normSq = 0;
  for (const val of vector) normSq += val * val;
  const scale = normSq > 0 ? Math.sqrt(normSq) : 1;
  return Float32Array.from(vector, (val) => val / scale);
}

export function centerVectors(vectors: readonly Float32Array[]): Float32Array[] {
  const width = vectors[0]?.length ?? 0;
  if (vectors.length < 2 || width === 0) return vectors.map((each) => Float32Array.from(each));
  const mean = new Float32Array(width);
  for (const vector of vectors) {
    for (let at = 0; at < width; at += 1) mean[at] = (mean[at] ?? 0) + (vector[at] ?? 0) / vectors.length;
  }
  return vectors.map((vector) => normalize(Float32Array.from(vector, (val, at) => val - (mean[at] ?? 0))));
}

export function medoidClusters(vectors: readonly Float32Array[], threshold: number): MedoidCluster[] {
  const groups: { members: number[]; sum: Float32Array; centroid: Float32Array }[] = [];
  for (const [index, vector] of vectors.entries()) {
    let bestGroup = -1;
    let bestScore = threshold;
    for (const [groupIndex, group] of groups.entries()) {
      const score = dot(vector, group.centroid);
      if (score >= bestScore) {
        bestScore = score;
        bestGroup = groupIndex;
      }
    }
    if (bestGroup === -1) {
      groups.push({ members: [index], sum: Float32Array.from(vector), centroid: vector });
    } else {
      const target = groups[bestGroup];
      if (target === undefined) continue;
      target.members.push(index);
      for (let at = 0; at < target.sum.length; at += 1) {
        target.sum[at] = (target.sum[at] ?? 0) + (vector[at] ?? 0);
      }
      target.centroid = normalize(target.sum);
    }
  }
  return groups
    .map((group) => {
      let medoid = group.members[0] ?? 0;
      let best = -2;
      for (const member of group.members) {
        const candidate = vectors[member];
        if (candidate === undefined) continue;
        const score = dot(candidate, group.centroid);
        if (score > best) {
          best = score;
          medoid = member;
        }
      }
      return { members: group.members, medoid };
    })
    .toSorted((one, other) => other.members.length - one.members.length);
}

export function cleanTaskInput(input: unknown): string {
  const raw = isString(input) ? input : capturedJsonStringify(input ?? null);
  return raw
    .replaceAll(/[{}[\]":,]+/g, " ")
    .replaceAll(/\b\d+(?:\.\d+)?\b/g, "<N>")
    .replaceAll(/\s+/g, " ")
    .trim()
    .slice(0, 600);
}

export function cleanErrorText(raw: string): string {
  const lines = raw
    .replaceAll(/\[Solve time used:[^\]]*\]/g, "")
    .replaceAll(/Command exited with (?:status|code) \d+\.?/gi, "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const exception = [...lines]
    .toReversed()
    .find((line) => /[A-Za-z]*Error:|Exception:|FAILED|not found|denied|refused/i.test(line));
  const picked = exception ?? lines.at(-1) ?? "";
  return picked
    .replaceAll(/\/[^\s:"')]+/g, "<PATH>")
    .replaceAll(/\b\d+(?:\.\d+)?\b/g, "<N>")
    .replaceAll(/\s+/g, " ")
    .trim()
    .slice(0, 260);
}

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

function keepBatch(file: string, keys: readonly string[], made: readonly Float32Array[]): string | null {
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
    return oneLine(errorMessage(error), 160);
  }
}

export async function ensureSidecar(dir: string, autoInstall: boolean): Promise<string | null> {
  const entry = sidecarEntry(dir);
  if (existsSync(entry)) return entry;
  if (!autoInstall) return null;
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, "install.lock");
  if (!hold(lock)) {
    const deadline = performance.now() + 120_000;
    while (held(lock) && performance.now() < deadline) await Bun.sleep(200);
    return existsSync(entry) ? entry : null;
  }
  try {
    if (existsSync(entry)) return entry;
    writeFileSync(
      join(dir, "package.json"),
      `${capturedJsonStringify({ private: true, dependencies: { [PACKAGE_NAME]: PACKAGE_VERSION } })}\n`,
    );
    const { PATH, HOME } = runtimeProcess.env;
    const installed = runSync([capturedExecPath, "install", "--cwd", dir], {
      cwd: dir,
      env: { ...keyIfDefined("PATH", PATH), ...keyIfDefined("HOME", HOME) },
      timeout: 120_000,
    });
    if (installed.exitCode !== 0 || !existsSync(entry)) {
      const detail =
        Buffer.from(installed.stderr).toString("utf8") ||
        Buffer.from(installed.stdout).toString("utf8") ||
        "sidecar install failed";
      throw new Error(oneLine(detail, 180));
    }
    return entry;
  } finally {
    release(lock);
  }
}

async function localEmbedder(options: {
  readonly autoInstall: boolean;
  readonly threads: number;
  readonly dir?: string;
}): Promise<Embed | null> {
  const entry = await ensureSidecar(options.dir ?? sidecarHome(), options.autoInstall);
  if (entry === null) return null;
  // SAFETY: ensureSidecar pins @huggingface/transformers@4.2.0 whose node entry exports env and pipeline.
  const loaded = (await import(Bun.pathToFileURL(entry).href)) as TransformersModule;
  const cache = join(homedir(), ".cache", "huggingface", "transformers.js");
  const folder = join(cache, MODEL, REVISION);
  loaded.env.cacheDir = cache;
  if (existsSync(folder)) dropCutWrites(folder, CUT_PART, { deep: true });
  const extract = await loaded.pipeline("feature-extraction", MODEL, {
    dtype: DTYPE,
    revision: REVISION,
    local_files_only: !options.autoInstall,
    session_options: { intraOpNumThreads: options.threads, interOpNumThreads: 1 },
  });
  return async (texts) => {
    const { data, dims } = await extract([...texts], { pooling: "cls", normalize: true });
    const width = dims[1] ?? 0;
    return texts.map((_, at) => Float32Array.from(data.slice(at * width, (at + 1) * width)));
  };
}

async function runBatches(
  vectors: Map<string, Float32Array>,
  missing: readonly string[],
  file: string,
  embed: Embed,
): Promise<{ readonly embedded: number; readonly unkept: string | null }> {
  let embedded = 0;
  let unkept: string | null = null;
  for (let at = 0; at < missing.length; at += BATCH) {
    const batch = missing.slice(at, at + BATCH);
    const keys = batch.map(keyOf);
    const made = await embed(batch);
    for (const [index, key] of keys.entries()) vectors.set(key, made[index] ?? new Float32Array());
    embedded += batch.length;
    unkept ??= keepBatch(file, keys, made);
  }
  return { embedded, unkept };
}

async function embedWithCache(log: string, wanted: readonly string[], { store, load }: SemanticWays) {
  const file = join(folderOf(store, log), `vectors-${CACHE_TAG}.jsonl`);
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];
  const vectors = new Map(lines.map(rowOf).filter((row) => row !== null));
  const missing = [...new Set(wanted)]
    .filter((words) => words !== "" && !vectors.has(keyOf(words)))
    .toSorted((one, other) => one.length - other.length);
  let embedded = 0;
  let unkept: string | null = null;
  let stopped: string | null = null;
  let uninstalled = false;
  if (missing.length > 0) {
    try {
      const embed = await load();
      if (embed === null) {
        uninstalled = true;
      } else {
        ({ embedded, unkept } = await runBatches(vectors, missing, file, embed));
      }
    } catch (error) {
      stopped = oneLine(errorMessage(error), 180);
    }
  }
  return {
    vectorOf: (words: string) => vectors.get(keyOf(words)) ?? new Float32Array(),
    embedded,
    cached: new Set(wanted.filter((words) => words !== "")).size - missing.length,
    missing: missing.length,
    uninstalled,
    stopped,
    unkept,
  };
}

function taskSection(events: readonly LogEvent[], vectorOf: (words: string) => Float32Array): string[] {
  const tasks = proposalsOf(events).flatMap(({ version, session, family, task }) => {
    const words = task?.publicInput === undefined ? "" : cleanTaskInput(task.publicInput);
    return words === "" ? [] : [{ version, session, family: family ?? "none", words }];
  });
  if (tasks.length < 2) return [`tasks: ${String(tasks.length)} proposed task on record`];
  const centered = centerVectors(tasks.map(({ words }) => vectorOf(words)));
  const nearest = centered.map((vec, at) => {
    if (at === 0) return null;
    let best = -1;
    for (let earlier = 0; earlier < at; earlier += 1) {
      const prev = centered[earlier];
      if (prev !== undefined) best = Math.max(best, dot(vec, prev));
    }
    return best;
  });
  const scores = nearest.filter((score) => score !== null).toSorted((one, other) => one - other);
  const median = scores[scores.length >> 1] ?? 0;
  const max = scores.at(-1) ?? 0;
  const clones = scores.filter((score) => score >= TASK_CLONE_FLOOR).length;
  const clusters = medoidClusters(centered, TASK_CLONE_FLOOR);
  const crossFamily = clusters.filter(
    (cluster) => new Set(cluster.members.map((at) => tasks[at]?.family ?? "none")).size > 1,
  );
  const sessionLines = [
    ...Map.groupBy(
      tasks.map((task, at) => ({ ...task, nearest: nearest[at] ?? null })),
      ({ session }) => session ?? "none",
    ),
  ].flatMap(([session, group]) => {
    const vals = group
      .map(({ nearest: val }) => val)
      .filter((val) => val !== null)
      .toSorted((one, other) => one - other);
    const mid = vals[vals.length >> 1];
    if (mid === undefined) return [];
    const nearCount = vals.filter((val) => val >= TASK_CLONE_FLOOR).length;
    return [
      `task session ${session}: ${String(group.length)} tasks, centred median ${mid.toFixed(2)}, ${String(nearCount)} >= ${TASK_CLONE_FLOOR.toFixed(2)}`,
    ];
  });
  const vecByVersion = new Map(tasks.map(({ version }, at) => [version, centered[at]]));
  const compLines = lastReports(events).flatMap((report) => {
    const scored = pairsReported(events, report).flatMap((pair) => {
      const vec = vecByVersion.get(pair.task);
      return vec === undefined ? [] : [{ vec, won: differenceOf(pair) > 0 }];
    });
    if (scored.length < 2) return [];
    const compClusters = medoidClusters(
      scored.map(({ vec }) => vec),
      TASK_CLONE_FLOOR,
    );
    const largest = compClusters[0]?.members ?? [];
    const wins = scored.filter(({ won }) => won).length;
    const largestWins = largest.filter((at) => scored[at]?.won === true).length;
    const reading = isString(report.data.reading) ? report.data.reading : "unread";
    return [
      `task comparison ${report.session ?? "none"} ${reading}: ${String(scored.length)} scored in ${String(compClusters.length)} clusters, largest ${String(largest.length)} (${String(largestWins)}/${String(wins)} wins)`,
    ];
  });
  return [
    `tasks: ${String(tasks.length)} proposed, centred nearest median ${median.toFixed(2)} (max ${max.toFixed(2)}), ${String(clones)} >= ${TASK_CLONE_FLOOR.toFixed(2)}, ${String(crossFamily.length)} cross-family clone clusters`,
    ...crossFamily.map((cluster) => {
      const families = [...new Set(cluster.members.map((at) => tasks[at]?.family ?? "none"))].toSorted();
      return `cross-family clone: ${String(cluster.members.length)} tasks across ${String(families.length)} families (${families.join(", ")})`;
    }),
    ...sessionLines,
    ...compLines,
  ];
}

function errorKindOf(cleaned: string, tool: string): string {
  const match = /\b([A-Za-z][A-Za-z0-9_.]*(?:Error|Exception))\b/.exec(cleaned);
  return match?.[1] ?? `tool:${tool || "unknown"}`;
}

function rulingSection(events: readonly LogEvent[], vectorOf: (words: string) => Float32Array): string[] {
  const index = indexOf(events);
  const items = [...index.rulings].flatMap(([solve, data]) => {
    const words = oneLine(text(data.reason), 600);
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
  if (items.length === 0) return ["rulings: none with a reason on record"];
  const clusters = medoidClusters(
    items.map(({ words }) => vectorOf(words)),
    RULING_CLUSTER_FLOOR,
  );
  const twoWays = (members: readonly number[]) =>
    new Set(members.map((at) => items[at]?.ruling ?? "")).size > 1;
  const shown = clusters
    .filter(({ members }) => members.length >= 2 || twoWays(members))
    .toSorted(
      (one, other) =>
        Number(twoWays(other.members)) - Number(twoWays(one.members)) ||
        other.members.length - one.members.length,
    );
  const splitCount = clusters.filter(({ members }) => twoWays(members)).length;
  return [
    `rulings: ${String(items.length)} in ${String(clusters.length)} medoid clusters (>= ${RULING_CLUSTER_FLOOR.toFixed(2)}), ${String(splitCount)} split across rulings`,
    ...shown.slice(0, 12).map(({ members }) => {
      const group = members.map((at) => items[at]).filter((each) => each !== undefined);
      const tasks = new Set(group.map(({ task }) => task)).size;
      const head = twoWays(members) ? "split ruling" : "restated ruling";
      const tallies = Object.entries(countBy(group, ({ ruling }) => ruling))
        .toSorted(([one], [other]) => one.localeCompare(other))
        .map(([ruling, count]) => `${ruling} ${String(count)}`)
        .join(", ");
      const checks = [...new Set(group.flatMap(({ checks: list }) => list))].toSorted();
      const extra = checks.length - NAMED_CHECKS;
      const checkPart =
        checks.length === 0
          ? "no check"
          : `check ${checks.slice(0, NAMED_CHECKS).join(", ")}${extra > 0 ? ` +${String(extra)}` : ""}`;
      return `${head}: ${String(group.length)} on ${String(tasks)} tasks (${tallies}; ${checkPart})`;
    }),
  ];
}

function errorSection(events: readonly LogEvent[], vectorOf: (words: string) => Float32Array): string[] {
  const harnessBySolve = new Map<string, string>();
  for (const event of events) {
    if (event.kind === "solve.finished" && isString(event.data.solve) && isString(event.data.harness)) {
      harnessBySolve.set(event.data.solve, event.data.harness.slice(0, 8));
    }
  }
  const items = events.flatMap((event) => {
    if (event.kind !== "solve.call" || event.data.isError !== true || !isString(event.data.text)) return [];
    const words = cleanErrorText(event.data.text);
    if (words === "") return [];
    const solve = isString(event.data.solve) ? event.data.solve : "";
    const tool = isString(event.data.tool) ? event.data.tool : "";
    return [
      { words, solve, harness: harnessBySolve.get(solve) ?? "unknown", kind: errorKindOf(words, tool) },
    ];
  });
  if (items.length === 0) return ["errors: no solver tool errors on record"];
  const clusters = medoidClusters(
    centerVectors(items.map(({ words }) => vectorOf(words))),
    ERROR_CLUSTER_FLOOR,
  );
  const shown = clusters.filter(({ members }) => members.length >= 2);
  const harnessOnly = shown.filter(
    ({ members }) =>
      members.length >= HARNESS_ONLY_MIN &&
      new Set(members.map((at) => items[at]?.harness ?? "unknown")).size === 1,
  );
  return [
    `errors: ${String(items.length)} tool errors in ${String(clusters.length)} clusters (>= ${ERROR_CLUSTER_FLOOR.toFixed(2)}), ${String(harnessOnly.length)} harness-only`,
    ...shown.slice(0, 12).map(({ members, medoid }) => {
      const group = members.map((at) => items[at]).filter((each) => each !== undefined);
      const solves = new Set(group.map(({ solve }) => solve)).size;
      const byHarness = Object.entries(countBy(group, ({ harness }) => harness)).toSorted(
        ([, one], [, other]) => other - one,
      );
      const exclusive = group.length >= HARNESS_ONLY_MIN && byHarness.length === 1;
      const head = exclusive ? "harness-only error" : "error cluster";
      const breakdown = byHarness
        .slice(0, 4)
        .map(([harness, count]) => `${harness}:${String(count)}`)
        .join(" ");
      const kind = items[medoid]?.kind ?? "tool:unknown";
      return `${head}: ${String(group.length)} calls across ${String(solves)} solves (${breakdown}; kind ${kind})`;
    }),
  ];
}

export async function semanticLines(
  log: string,
  events: readonly LogEvent[],
  ways: SemanticWays,
): Promise<string[]> {
  const wanted = [
    ...proposalsOf(events).map(({ task }) =>
      task?.publicInput === undefined ? "" : cleanTaskInput(task.publicInput),
    ),
    ...[...indexOf(events).rulings.values()].map((data) => oneLine(text(data.reason), 600)),
    ...events.flatMap((event) =>
      event.kind === "solve.call" && event.data.isError === true && isString(event.data.text)
        ? [cleanErrorText(event.data.text)]
        : [],
    ),
  ].filter((words) => words !== "");
  if (wanted.length === 0) return ["semantics: no tasks, rulings, or solver errors to embed"];
  const cache = await embedWithCache(log, wanted, ways);
  if (cache.uninstalled) {
    return [
      `semantics: optional embed sidecar not installed at ${sidecarHome()}; run \`bun run wri derive\` to install once`,
    ];
  }
  if (cache.stopped !== null) {
    return [
      `semantics: local model did not finish (${String(cache.embedded)}/${String(cache.missing)} embedded): ${cache.stopped}`,
    ];
  }
  return [
    `semantics: ${MODEL} (${DTYPE} cls), ${String(cache.embedded)} embedded, ${String(cache.cached)} cached`,
    ...(cache.unkept === null ? [] : [`semantics: vector cache not writable: ${cache.unkept}`]),
    ...taskSection(events, cache.vectorOf),
    ...rulingSection(events, cache.vectorOf),
    ...errorSection(events, cache.vectorOf),
  ];
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: runtimeProcess.argv.slice(2),
    allowPositionals: true,
    options: {
      store: { type: "string" },
      "no-install": { type: "boolean", default: false },
      threads: { type: "string" },
    },
  });
  const [log] = positionals;
  if (log === undefined) {
    throw new Error("usage: bun tools/wri/semantics.ts <log> [--store <dir>] [--no-install] [--threads <n>]");
  }
  const autoInstall = !values["no-install"] && runtimeProcess.env.ANA_SEMANTICS_NO_INSTALL !== "1";
  const rawThreads = Number(values.threads ?? runtimeProcess.env.ANA_SEMANTICS_THREADS ?? "4");
  const threads = Number.isFinite(rawThreads) && rawThreads >= 1 ? Math.floor(rawThreads) : 4;
  const store = values.store ?? storeOf(runtimeProcess.cwd());
  const events = read(log);
  const lines = await semanticLines(log, events, {
    store,
    load: () => localEmbedder({ autoInstall, threads }),
  });
  console.log(lines.join("\n"));
  if (lines[0]?.startsWith("semantics: local model did not finish") === true) {
    runtimeProcess.exitCode = 1;
  }
}

if (import.meta.main) await main();
