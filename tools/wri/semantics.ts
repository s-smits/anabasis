import { differenceOf } from "#src/kernel/compare.ts";
import { proposalsOf } from "#src/kernel/history.ts";
import { read } from "#src/kernel/log.ts";
import type { LogEvent } from "#src/kernel/log.ts";
import { lastReports, pairsReported } from "#src/kernel/reports.ts";
import { taskSets } from "#src/kernel/task.ts";
import { blockingOf } from "#src/kernel/verify.ts";
import { sha256 } from "#src/meta/digest.ts";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "#src/meta/filesystem.ts";
import { mainTree } from "#src/meta/git.ts";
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
import { indexOf, text } from "./folds.ts";

export type Embed = (texts: readonly string[]) => Promise<readonly Float32Array[]>;
interface SemanticWays {
  readonly store: string;
  readonly load: () => Promise<Embed | null>;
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

const [PACKAGE_NAME, PACKAGE_VERSION] = ["@huggingface/transformers", "4.2.0"];
const [MODEL, REVISION, DTYPE] = [
  "Xenova/bge-small-en-v1.5",
  "ea104dacec62c0de699686887e3f920caeb4f3e3",
  "q8",
];
const [BATCH, TASK_CLONE_FLOOR, RULING_CLUSTER_FLOOR, ERROR_CLUSTER_FLOOR, HARNESS_ONLY_MIN, NAMED_CHECKS] = [
  16, 0.7, 0.85, 0.55, 4, 2,
];
const CUT_PART = /\.tmp\.(?<num>\d+)\.[^/]*$/u;
const CACHE_TAG = sha256(`${MODEL}@${REVISION}:${DTYPE}:cls`).slice(0, 8);

export const folderOf = (store: string, log: string): string => join(store, sha256(log).slice(0, 16));
const keyOf = (w: string) => sha256(w).slice(0, 32);
const oneLine = (v: string, max = 160) => v.replaceAll(/\s+/gu, " ").trim().slice(0, max);
const sidecarHome = () => runtimeProcess.env.ANA_EMBED_HOME ?? join(homedir(), ".cache", "anabasis", "embed");
const sidecarEntry = (dir: string) =>
  join(dir, "node_modules", "@huggingface", "transformers", "dist", "transformers.node.mjs");

export function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) {
    sum += (a[i] ?? 0) * (b[i] ?? 0);
  }
  return sum;
}

function normalize(v: Float32Array): Float32Array {
  let sq = 0;
  for (const x of v) {
    sq += x * x;
  }
  const s = sq > 0 ? Math.sqrt(sq) : 1;
  return Float32Array.from(v, (x) => x / s);
}

export function centerVectors(vectors: readonly Float32Array[]): Float32Array[] {
  const width = vectors[0]?.length ?? 0;
  if (vectors.length < 2 || width === 0) {
    return vectors.map((v) => Float32Array.from(v));
  }
  const mean = new Float32Array(width);
  for (const v of vectors) {
    for (let i = 0; i < width; i += 1) mean[i] = (mean[i] ?? 0) + (v[i] ?? 0) / vectors.length;
  }
  return vectors.map((v) => normalize(Float32Array.from(v, (x, i) => x - (mean[i] ?? 0))));
}

export function medoidClusters(vectors: readonly Float32Array[], threshold: number) {
  const groups: { members: number[]; sum: Float32Array; centroid: Float32Array }[] = [];
  for (const [index, v] of vectors.entries()) {
    let [bestGroup, bestScore] = [-1, threshold];
    for (const [gi, g] of groups.entries()) {
      const score = dot(v, g.centroid);
      if (score >= bestScore) {
        bestScore = score;
        bestGroup = gi;
      }
    }
    const target = bestGroup === -1 ? undefined : groups[bestGroup];
    if (target === undefined) {
      groups.push({ members: [index], sum: Float32Array.from(v), centroid: v });
    } else {
      target.members.push(index);
      for (let i = 0; i < target.sum.length; i += 1) {
        target.sum[i] = (target.sum[i] ?? 0) + (v[i] ?? 0);
      }
      target.centroid = normalize(target.sum);
    }
  }
  return groups
    .map((g) => {
      let [medoid, best] = [g.members[0] ?? 0, -2];
      for (const m of g.members) {
        const c = vectors[m];
        if (c !== undefined && dot(c, g.centroid) > best) {
          best = dot(c, g.centroid);
          medoid = m;
        }
      }
      return { members: g.members, medoid };
    })
    .toSorted((a, b) => b.members.length - a.members.length);
}

export const cleanTaskInput = (input: unknown): string =>
  (isString(input) ? input : capturedJsonStringify(input ?? null))
    .replaceAll(/[{}[\]":,]+/gu, " ")
    .replaceAll(/\b\d+(?:\.\d+)?\b/gu, "<N>")
    .replaceAll(/\s+/gu, " ")
    .trim()
    .slice(0, 600);

export function cleanErrorText(raw: string): string {
  const lines = raw
    .replaceAll(/\[Solve time used:[^\]]*\]/gu, "")
    .replaceAll(/Command exited with (?:status|code) \d+\.?/giu, "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const picked =
    [...lines]
      .toReversed()
      .find((l) => /[A-Za-z]*Error:|Exception:|FAILED|not found|denied|refused/iu.test(l)) ??
    lines.at(-1) ??
    "";
  return picked
    .replaceAll(/\/[^\s:"')]+/gu, "<PATH>")
    .replaceAll(/\b\d+(?:\.\d+)?\b/gu, "<N>")
    .replaceAll(/\s+/gu, " ")
    .trim()
    .slice(0, 260);
}

export async function ensureSidecar(dir: string, autoInstall: boolean): Promise<string | null> {
  const entry = sidecarEntry(dir);
  if (existsSync(entry) || !autoInstall) {
    return existsSync(entry) ? entry : null;
  }
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, "install.lock");
  if (!hold(lock)) {
    const deadline = performance.now() + 120_000;
    while (held(lock) && performance.now() < deadline) {
      await Bun.sleep(200);
    }
    return existsSync(entry) ? entry : null;
  }
  try {
    if (existsSync(entry)) {
      return entry;
    }
    writeFileSync(
      join(dir, "package.json"),
      `${capturedJsonStringify({ private: true, dependencies: { [PACKAGE_NAME]: PACKAGE_VERSION } })}\n`,
    );
    const { PATH, HOME } = runtimeProcess.env;
    const ran = runSync([capturedExecPath, "install", "--cwd", dir], {
      cwd: dir,
      env: { ...keyIfDefined("PATH", PATH), ...keyIfDefined("HOME", HOME) },
      timeout: 120_000,
    });
    if (ran.exitCode !== 0 || !existsSync(entry)) {
      throw new Error(
        oneLine(
          Buffer.from(ran.stderr).toString("utf8") ||
            Buffer.from(ran.stdout).toString("utf8") ||
            "sidecar install failed",
          180,
        ),
      );
    }
    return entry;
  } finally {
    release(lock);
  }
}

async function localEmbedder(autoInstall: boolean, threads: number): Promise<Embed | null> {
  const entry = await ensureSidecar(sidecarHome(), autoInstall);
  if (entry === null) {
    return null;
  }
  // SAFETY: ensureSidecar pins @huggingface/transformers@4.2.0 whose node entry exports env and pipeline.
  const loaded = (await import(Bun.pathToFileURL(entry).href)) as TransformersModule;
  const cache = join(homedir(), ".cache", "huggingface", "transformers.js");
  loaded.env.cacheDir = cache;
  if (existsSync(join(cache, MODEL, REVISION))) {
    dropCutWrites(join(cache, MODEL, REVISION), CUT_PART, { deep: true });
  }
  const extract = await loaded.pipeline("feature-extraction", MODEL, {
    dtype: DTYPE,
    revision: REVISION,
    local_files_only: !autoInstall,
    session_options: { intraOpNumThreads: threads, interOpNumThreads: 1 },
  });
  return async (texts) => {
    const { data, dims } = await extract([...texts], { pooling: "cls", normalize: true });
    const width = dims[1] ?? 0;
    return texts.map((_, i) => Float32Array.from(data.slice(i * width, (i + 1) * width)));
  };
}

function appendVectors(file: string, keys: readonly string[], made: readonly Float32Array[]): string | null {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const rows = keys.map((k, i) => {
      const v = made[i] ?? new Float32Array();
      return capturedJsonStringify([k, Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("base64")]);
    });
    appendFileSync(file, `\n${rows.join("\n")}\n`);
    return null;
  } catch (error) {
    return oneLine(errorMessage(error), 160);
  }
}

async function embedWithCache(log: string, wanted: readonly string[], { store, load }: SemanticWays) {
  const file = join(folderOf(store, log), `vectors-${CACHE_TAG}.jsonl`);
  const vectors = new Map<string, Float32Array>();
  if (existsSync(file)) {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      try {
        const row = capturedJsonParse(line);
        if (Array.isArray(row) && isString(row[0]) && isString(row[1])) {
          const b = Buffer.from(row[1], "base64");
          vectors.set(row[0], new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)));
        }
      } catch {
        continue;
      }
    }
  }
  const missing = [...new Set(wanted)]
    .filter((w) => w !== "" && !vectors.has(keyOf(w)))
    .toSorted((a, b) => a.length - b.length);
  const done = (embedded: number, uninstalled: boolean, stopped: string | null, unkept: string | null) => ({
    vectorOf: (w: string) => vectors.get(keyOf(w)) ?? new Float32Array(),
    embedded,
    cached: new Set(wanted.filter(Boolean)).size - missing.length,
    missing: missing.length,
    uninstalled,
    stopped,
    unkept,
  });
  if (missing.length === 0) return done(0, false, null, null);
  let [embedded, unkept]: [number, string | null] = [0, null];
  try {
    const embed = await load();
    if (embed === null) return done(0, true, null, null);
    for (let at = 0; at < missing.length; at += BATCH) {
      const batch = missing.slice(at, at + BATCH);
      const [keys, made] = [batch.map(keyOf), await embed(batch)];
      for (const [i, k] of keys.entries()) vectors.set(k, made[i] ?? new Float32Array());
      embedded += batch.length;
      unkept ??= appendVectors(file, keys, made);
    }
    return done(embedded, false, null, unkept);
  } catch (error) {
    return done(embedded, false, oneLine(errorMessage(error), 180), unkept);
  }
}

function taskSection(events: readonly LogEvent[], vectorOf: (w: string) => Float32Array): string[] {
  const { states } = taskSets(events);
  const tasks = proposalsOf(events)
    .filter(({ version }) => states.get(version) !== "refused")
    .flatMap(({ version, session, family, task }) => {
      const words = task?.publicInput === undefined ? "" : cleanTaskInput(task.publicInput);
      return words === "" ? [] : [{ version, session, family: family ?? "none", words }];
    });
  if (tasks.length < 2) {
    return [`tasks: ${String(tasks.length)} proposed task on record`];
  }
  const centered = centerVectors(tasks.map(({ words }) => vectorOf(words)));
  const nearest = centered.map((v, i) => {
    if (i === 0) {
      return null;
    }
    let best = -1;
    for (let j = 0; j < i; j += 1) {
      const p = centered[j];
      if (p !== undefined) {
        best = Math.max(best, dot(v, p));
      }
    }
    return best;
  });
  const scores = nearest.filter((s) => s !== null).toSorted((a, b) => a - b);
  const crossFamily = medoidClusters(centered, TASK_CLONE_FLOOR).filter(
    (c) => new Set(c.members.map((i) => tasks[i]?.family ?? "none")).size > 1,
  );
  const vecByVersion = new Map(tasks.map(({ version }, i) => [version, centered[i]]));
  return [
    `tasks: ${String(tasks.length)} proposed, centred nearest median ${(scores[scores.length >> 1] ?? 0).toFixed(2)} (max ${(scores.at(-1) ?? 0).toFixed(2)}), ${String(scores.filter((s) => s >= TASK_CLONE_FLOOR).length)} >= ${TASK_CLONE_FLOOR.toFixed(2)}, ${String(crossFamily.length)} cross-family clone clusters`,
    ...crossFamily.map((c) => {
      const fams = [...new Set(c.members.map((i) => tasks[i]?.family ?? "none"))].toSorted();
      return `cross-family clone: ${String(c.members.length)} tasks across ${String(fams.length)} families (${fams.join(", ")})`;
    }),
    ...[
      ...Map.groupBy(
        tasks.map((t, i) => ({ ...t, nearest: nearest[i] ?? null })),
        ({ session }) => session ?? "none",
      ),
    ].flatMap(([session, grp]) => {
      const vals = grp
        .map((x) => x.nearest)
        .filter((x) => x !== null)
        .toSorted((a, b) => a - b);
      const mid = vals[vals.length >> 1];
      return mid === undefined
        ? []
        : [
            `task session ${session}: ${String(grp.length)} tasks, centred median ${mid.toFixed(2)}, ${String(vals.filter((v) => v >= TASK_CLONE_FLOOR).length)} >= ${TASK_CLONE_FLOOR.toFixed(2)}`,
          ];
    }),
    ...lastReports(events).flatMap((report) => {
      const scored = pairsReported(events, report).flatMap((p) => {
        const v = vecByVersion.get(p.task);
        return v === undefined ? [] : [{ v, won: differenceOf(p) > 0 }];
      });
      if (scored.length < 2) {
        return [];
      }
      const cs = medoidClusters(
        scored.map(({ v }) => v),
        TASK_CLONE_FLOOR,
      );
      const largest = cs[0]?.members ?? [];
      return [
        `task comparison ${report.session ?? "none"} ${isString(report.data.reading) ? report.data.reading : "unread"}: ${String(scored.length)} scored in ${String(cs.length)} clusters, largest ${String(largest.length)} (${String(largest.filter((i) => scored[i]?.won === true).length)}/${String(scored.filter(({ won }) => won).length)} wins)`,
      ];
    }),
  ];
}

function rulingAndErrorSections(
  events: readonly LogEvent[],
  vectorOf: (w: string) => Float32Array,
): string[] {
  const index = indexOf(events);
  const rulings = [...index.rulings].flatMap(([solve, d]) => {
    const words = oneLine(text(d.reason), 600);
    return words === ""
      ? []
      : [
          {
            words,
            ruling: text(d.ruling),
            task: text(d.task),
            checks: blockingOf(index.verdicts.get(solve)?.checker),
          },
        ];
  });
  const rClusters =
    rulings.length === 0
      ? []
      : medoidClusters(
          rulings.map(({ words }) => vectorOf(words)),
          RULING_CLUSTER_FLOOR,
        );
  const twoWays = (ms: readonly number[]) => new Set(ms.map((i) => rulings[i]?.ruling ?? "")).size > 1;
  const rLines =
    rulings.length === 0
      ? ["rulings: none with a reason on record"]
      : [
          `rulings: ${String(rulings.length)} in ${String(rClusters.length)} medoid clusters (>= ${RULING_CLUSTER_FLOOR.toFixed(2)}), ${String(rClusters.filter(({ members }) => twoWays(members)).length)} split across rulings`,
          ...rClusters
            .filter(({ members }) => members.length >= 2 || twoWays(members))
            .toSorted(
              (a, b) =>
                Number(twoWays(b.members)) - Number(twoWays(a.members)) ||
                b.members.length - a.members.length,
            )
            .slice(0, 12)
            .map(({ members }) => {
              const group = members.map((i) => rulings[i]).filter((x) => x !== undefined);
              const tallies = Object.entries(countBy(group, ({ ruling }) => ruling))
                .toSorted(([a], [b]) => a.localeCompare(b))
                .map(([r, n]) => `${r} ${String(n)}`)
                .join(", ");
              const checks = [...new Set(group.flatMap(({ checks: cs }) => cs))].toSorted();
              const checkPart =
                checks.length === 0
                  ? "no check"
                  : `check ${checks.slice(0, NAMED_CHECKS).join(", ")}${checks.length > NAMED_CHECKS ? ` +${String(checks.length - NAMED_CHECKS)}` : ""}`;
              return `${twoWays(members) ? "split ruling" : "restated ruling"}: ${String(group.length)} on ${String(new Set(group.map(({ task }) => task)).size)} tasks (${tallies}; ${checkPart})`;
            }),
        ];
  const harnessBySolve = new Map(
    events.flatMap((e) =>
      e.kind === "solve.finished" && isString(e.data.solve) && isString(e.data.harness)
        ? [[e.data.solve, e.data.harness.slice(0, 8)] as const]
        : [],
    ),
  );
  const errors = events.flatMap((e) => {
    if (e.kind !== "solve.call" || e.data.isError !== true || !isString(e.data.text)) {
      return [];
    }
    const words = cleanErrorText(e.data.text);
    if (words === "") {
      return [];
    }
    const [solve, tool] = [
      isString(e.data.solve) ? e.data.solve : "",
      isString(e.data.tool) ? e.data.tool : "",
    ];
    return [
      {
        words,
        solve,
        harness: harnessBySolve.get(solve) ?? "unknown",
        kind:
          /\b(?<part>[A-Za-z][A-Za-z0-9_.]*(?:Error|Exception))\b/u.exec(words)?.[1] ??
          `tool:${tool || "unknown"}`,
      },
    ];
  });
  const eClusters =
    errors.length === 0
      ? []
      : medoidClusters(centerVectors(errors.map(({ words }) => vectorOf(words))), ERROR_CLUSTER_FLOOR);
  const shownErr = eClusters.filter(({ members }) => members.length >= 2);
  const eLines =
    errors.length === 0
      ? ["errors: no solver tool errors on record"]
      : [
          `errors: ${String(errors.length)} tool errors in ${String(eClusters.length)} clusters (>= ${ERROR_CLUSTER_FLOOR.toFixed(2)}), ${String(shownErr.filter(({ members }) => members.length >= HARNESS_ONLY_MIN && new Set(members.map((i) => errors[i]?.harness ?? "unknown")).size === 1).length)} harness-only`,
          ...shownErr.slice(0, 12).map(({ members, medoid }) => {
            const group = members.map((i) => errors[i]).filter((x) => x !== undefined);
            const byH = Object.entries(countBy(group, ({ harness }) => harness)).toSorted(
              ([, a], [, b]) => b - a,
            );
            return `${group.length >= HARNESS_ONLY_MIN && byH.length === 1 ? "harness-only error" : "error cluster"}: ${String(group.length)} calls across ${String(new Set(group.map(({ solve }) => solve)).size)} solves (${byH
              .slice(0, 4)
              .map(([h, n]) => `${h}:${String(n)}`)
              .join(" ")}; kind ${errors[medoid]?.kind ?? "tool:unknown"})`;
          }),
        ];
  return [...rLines, ...eLines];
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
    ...[...indexOf(events).rulings.values()].map((d) => oneLine(text(d.reason), 600)),
    ...events.flatMap((e) =>
      e.kind === "solve.call" && e.data.isError === true && isString(e.data.text)
        ? [cleanErrorText(e.data.text)]
        : [],
    ),
  ].filter(Boolean);
  if (wanted.length === 0) {
    return ["semantics: no tasks, rulings, or solver errors to embed"];
  }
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
    ...rulingAndErrorSections(events, cache.vectorOf),
  ];
}

if (import.meta.main) {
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
  const lines = await semanticLines(log, read(log), {
    store: values.store ?? join(mainTree(runtimeProcess.cwd()), ".ana", "pulse", "moments"),
    load: () =>
      localEmbedder(autoInstall, Number.isFinite(rawThreads) && rawThreads >= 1 ? Math.floor(rawThreads) : 4),
  });
  console.log(lines.join("\n"));
  if (lines[0]?.startsWith("semantics: local model did not finish") === true) {
    runtimeProcess.exitCode = 1;
  }
}
