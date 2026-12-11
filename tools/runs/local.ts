import { existsSync, readFileSync } from "#src/meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { asRecord, isNumber, isString } from "#src/meta/json-shape.ts";
import type { JsonObject, JsonValue } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { homedir } from "#src/meta/os.ts";
import { isAbsolute, join } from "#src/meta/path.ts";
import { capturedSpawn, parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { hasText, textOr } from "#src/meta/text.ts";
import { localClusterForRoot } from "./host-config.ts";
import type { LocalCluster } from "./host-config.ts";
import PROMPTS from "./local-prompts.json" with { type: "json" };
import { Misused } from "./registry.ts";

const ACTIONS = [
  "status",
  "health",
  "start",
  "stop",
  "restart",
  "config",
  "chat",
  "prompt",
  "bench",
  "conc",
  "parity",
  "sweep",
] as const;
type Action = (typeof ACTIONS)[number];

const STR = { type: "string" } as const;
const BOOL = { type: "boolean", default: false } as const;
const ALL_OPTS = {
  url: STR,
  ctl: STR,
  timeout: STR,
  json: BOOL,
  yes: BOOL,
  wait: BOOL,
  "wait-seconds": STR,
  "http-port": STR,
  "no-mtp": BOOL,
  "max-concurrency": STR,
  "max-batch-size": STR,
  "max-ring-inflight": STR,
  "default-min-cum-prob": STR,
  "min-cum-prob": STR,
  lookup: BOOL,
  "no-lookup": BOOL,
  "max-tokens": STR,
  temperature: STR,
  "draft-k": STR,
  "no-int8": BOOL,
  "no-int8-h": BOOL,
  system: STR,
  model: STR,
  "no-stream": BOOL,
  "no-metrics": BOOL,
  concurrency: { type: "string", short: "n" },
  "no-chat-template": BOOL,
  prompt: STR,
} as const;
type Values = ReturnType<typeof parseArgs<{ options: typeof ALL_OPTS }>>["values"];

interface Ctx {
  readonly url: string;
  readonly ctl?: string;
  readonly timeoutMs: number;
  readonly json: boolean;
  readonly base: LocalCluster;
  readonly values: Values;
  readonly positionals: readonly string[];
}

const num = (r: JsonObject, k: string): number => (isNumber(r[k]) ? r[k] : 0);
const str = (r: JsonObject, k: string): string => (isString(r[k]) ? r[k] : "");
const bool = (r: JsonObject, k: string): boolean => r[k] === true;
const nums = (r: JsonObject, k: string): number[] => (Array.isArray(r[k]) ? r[k].filter(isNumber) : []);
const dumpJson = (value: JsonValue) => console.log(capturedJsonStringify(value, null, 2));

function bound(raw: string | undefined, name: string, min: number, max?: number, int = false) {
  if (raw === undefined) return;
  const v = Number(raw);
  const ok = int ? Number.isSafeInteger(v) : Number.isFinite(v);
  if (!ok || v < min || (max !== undefined && v > max)) {
    const range = max === undefined ? `>= ${String(min)}` : `${String(min)}..${String(max)}`;
    throw new Misused(`${name} takes ${int ? "an integer" : "a number"} in ${range}, not \`${raw}\``);
  }
  return v;
}

function lookupFlag(v: Values): boolean | undefined {
  if (v.lookup && v["no-lookup"]) throw new Misused("pass either --lookup or --no-lookup, not both");
  return v.lookup ? true : v["no-lookup"] ? false : undefined;
}

function runtimeBounds(v: Values, probFlag: string) {
  if (v["default-min-cum-prob"] !== undefined && v["min-cum-prob"] !== undefined) {
    throw new Misused("pass either --default-min-cum-prob or --min-cum-prob, not both");
  }
  return {
    maxConcurrency: bound(v["max-concurrency"], "--max-concurrency", 1, 16, true),
    maxBatchSize: bound(v["max-batch-size"], "--max-batch-size", 1, 8, true),
    maxRingInflight: bound(v["max-ring-inflight"], "--max-ring-inflight", 1, 8, true),
    minCumProb: bound(v["default-min-cum-prob"] ?? v["min-cum-prob"], probFlag, 0, 0.99),
  };
}

interface DecodeOpts {
  readonly maxTokens: number;
  readonly temperature?: number;
  readonly draftK: number;
  readonly wireInt8?: boolean;
  readonly wireInt8H?: boolean;
  readonly minCumProb?: number;
  readonly enablePromptLookup?: boolean;
}

const decodeBody = (o: DecodeOpts): JsonObject => ({
  max_tokens: o.maxTokens,
  temperature: o.temperature ?? 0,
  draft_k: o.draftK,
  wire_int8: o.wireInt8 ?? true,
  wire_int8_h: o.wireInt8H ?? o.wireInt8 ?? true,
  ...keyIfDefined("min_cum_prob", o.minCumProb),
  ...keyIfDefined("enable_prompt_lookup", o.enablePromptLookup),
});

function decodeFrom(v: Values, defaultMaxTokens: number): JsonObject {
  const wireInt8 = !v["no-int8"];
  return decodeBody({
    maxTokens: bound(v["max-tokens"], "--max-tokens", 1, undefined, true) ?? defaultMaxTokens,
    temperature: bound(v.temperature, "--temperature", 0) ?? 0,
    draftK: bound(v["draft-k"], "--draft-k", 0, 16, true) ?? 3,
    wireInt8,
    wireInt8H: wireInt8 && !v["no-int8-h"],
    ...keyIfDefined("minCumProb", bound(v["min-cum-prob"], "--min-cum-prob", 0, 0.99)),
    ...keyIfDefined("enablePromptLookup", lookupFlag(v)),
  });
}

async function fetchOrThrow(
  url: string,
  path: string,
  timeoutMs: number,
  body?: JsonObject,
  stream = false,
): Promise<Response> {
  const headers: Record<string, string> = {
    ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    ...(stream ? { Accept: "text/event-stream" } : {}),
  };
  try {
    return await fetch(`${url}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: Object.keys(headers).length === 0 ? undefined : headers,
      body: body === undefined ? undefined : capturedJsonStringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Error(`${url}${path} unreachable: ${errorMessage(error)}`, { cause: error });
  }
}

async function reqJson(url: string, path: string, timeoutMs: number, body?: JsonObject): Promise<JsonObject> {
  const res = await fetchOrThrow(url, path, timeoutMs, body);
  const text = await res.text();
  if (!res.ok) throw new Error(`${url}${path} returned HTTP ${String(res.status)}: ${text.slice(0, 240)}`);
  let parsed: ReturnType<typeof asRecord>;
  try {
    parsed = asRecord(capturedJsonParse(text));
  } catch (error) {
    throw new Error(`${url}${path} returned invalid JSON: ${errorMessage(error)}`, { cause: error });
  }
  if (parsed === null) throw new Error(`${url}${path} returned non-object JSON`);
  return parsed;
}

function formatHealth(d: JsonObject, url: string): string {
  const pings = nums(d, "ring_ping_ms")
    .map((ms) => `${ms.toFixed(1)}ms`)
    .join(", ");
  return [
    `status:   ${textOr(str(d, "status"), "unknown")} (${url})`,
    `model:    ${textOr(str(d, "model"), "unknown")} (${textOr(str(d, "version"), "unknown")})`,
    `mtp:      ${bool(d, "mtp_loaded") ? "loaded" : "off"} · streaming: ${bool(d, "streaming") ? "on" : "off"}`,
    `runtime:  concurrency=${String(num(d, "max_concurrency"))} batch=${String(num(d, "max_batch_size"))} inflight=${String(num(d, "max_ring_inflight"))} min_cum_prob=${String(num(d, "default_min_cum_prob"))} lookup=${bool(d, "default_prompt_lookup") ? "on" : "off"}`,
    ...(hasText(pings) ? [`ring:     ${pings}`] : []),
  ].join("\n");
}

function requireCtl(ctl: string | undefined): string {
  if (!hasText(ctl)) {
    throw new Error("ANA_LOCAL has no `ctl` script configured (pass --ctl <path> or set ctl in .env.runs)");
  }
  const path = ctl.startsWith("~/")
    ? join(homedir(), ctl.slice(2))
    : isAbsolute(ctl)
      ? ctl
      : join(homedir(), ctl);
  if (!existsSync(path)) throw new Error(`control script not found: ${path}`);
  return path;
}

async function runCtl(ctl: string, args: readonly string[]): Promise<void> {
  const code = await capturedSpawn([ctl, ...args], { stdin: "inherit", stdout: "inherit", stderr: "inherit" })
    .exited;
  if (code !== 0) throw new Error(`${ctl} ${args.join(" ")} exited with code ${String(code)}`);
}

async function waitHealth(url: string, waitSeconds: number): Promise<JsonObject> {
  const deadline = Date.now() + waitSeconds * 1000;
  let last = "not ready";
  while (Date.now() < deadline) {
    try {
      const data = await reqJson(url, "/health", 5000);
      if (str(data, "status") === "ok") return data;
      last = `status=${str(data, "status")}`;
    } catch (error) {
      last = errorMessage(error);
    }
    await Bun.sleep(1500);
  }
  throw new Error(`local cluster did not become healthy within ${String(waitSeconds)}s (${last})`);
}

const chatMetrics = (m: JsonObject, wall: number, ttft?: number): string =>
  `[${[
    `${num(m, "tok_per_sec").toFixed(2)} tok/s`,
    `${String(num(m, "generated_tokens"))} tok`,
    `avgK=${num(m, "avg_draft_k").toFixed(2)}`,
    `acc=${(num(m, "mtp_accept_rate") * 100).toFixed(1)}%`,
    `pl=${String(num(m, "prompt_lookup_hits"))}`,
    ...(ttft === undefined ? [] : [`ttft=${ttft.toFixed(2)}s`]),
    `wall=${wall.toFixed(2)}s`,
  ].join(" | ")}]`;

async function streamChat(ctx: Ctx, body: JsonObject, showMetrics: boolean): Promise<void> {
  const started = performance.now();
  const res = await fetchOrThrow(ctx.url, "/v1/chat/completions", ctx.timeoutMs, body, true);
  if (!res.ok || res.body === null) {
    throw new Error(`HTTP ${String(res.status)}: ${(await res.text()).slice(0, 240)}`);
  }
  const decoder = new TextDecoder();
  let [buf, done] = ["", false];
  let [ttft, metrics]: [number | undefined, JsonObject | undefined] = [undefined, undefined];
  const consume = (raw: string): void => {
    const line = raw.trim();
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (payload === "[DONE]") {
      done = true;
      return;
    }
    let event: ReturnType<typeof asRecord>;
    try {
      event = asRecord(capturedJsonParse(payload));
    } catch {
      return;
    }
    if (event === null) return;
    if (isString(event.error)) throw new Error(event.error);
    metrics = asRecord(event.metrics) ?? metrics;
    const delta = asRecord(asRecord(Array.isArray(event.choices) ? event.choices[0] : null)?.delta);
    if (isString(delta?.content) && delta.content !== "") {
      ttft ??= (performance.now() - started) / 1000;
      runtimeProcess.stdout.write(delta.content);
    }
  };
  for await (const chunk of res.body) {
    if (chunk instanceof Uint8Array) buf += decoder.decode(chunk, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const raw of lines) {
      consume(raw);
      if (done) break;
    }
    if (done) break;
  }
  if (!done) {
    buf += decoder.decode();
    if (buf.trim() !== "") consume(buf);
  }
  runtimeProcess.stdout.write("\n");
  if (showMetrics && metrics !== undefined) {
    console.log(chatMetrics(metrics, (performance.now() - started) / 1000, ttft));
  }
}

async function handleChat(ctx: Ctx): Promise<void> {
  const joined = ctx.positionals.join(" ").trim();
  const prompt =
    joined !== "" && joined !== "-"
      ? joined
      : runtimeProcess.stdin.isTTY
        ? (() => {
            throw new Misused("chat requires a prompt argument or piped stdin");
          })()
        : readFileSync(0, "utf8").trim();
  if (prompt === "") throw new Misused("chat prompt is empty");
  const stream = !ctx.json && !ctx.values["no-stream"];
  const body: JsonObject = {
    model: ctx.values.model ?? ctx.base.model ?? "inkling-2-mini",
    messages: [
      ...(hasText(ctx.values.system) ? [{ role: "system", content: ctx.values.system }] : []),
      { role: "user", content: prompt },
    ],
    stream,
    ...decodeFrom(ctx.values, 128),
  };
  if (stream) return await streamChat(ctx, body, !ctx.values["no-metrics"]);
  const started = performance.now();
  const data = await reqJson(ctx.url, "/v1/chat/completions", ctx.timeoutMs, body);
  if (ctx.json) return dumpJson(data);
  const msg = asRecord(asRecord(Array.isArray(data.choices) ? data.choices[0] : null)?.message);
  console.log(isString(msg?.content) ? msg.content : "");
  const metrics = asRecord(data.metrics);
  if (!ctx.values["no-metrics"] && metrics !== null) {
    console.log(chatMetrics(metrics, (performance.now() - started) / 1000));
  }
}

async function handleBench(ctx: Ctx, defaultConc: number): Promise<void> {
  const decode = decodeFrom(ctx.values, 64);
  const concurrency = bound(ctx.values.concurrency, "--concurrency", 1, 16, true) ?? defaultConc;
  const custom = ctx.positionals.join(" ").trim();
  const prompts = Array.from({ length: concurrency }, (_, i) =>
    custom === "" ? (PROMPTS.default[i % PROMPTS.default.length] ?? PROMPTS.parity) : custom,
  );
  const started = performance.now();
  const results = await Promise.all(
    prompts.map((prompt) =>
      reqJson(ctx.url, "/bench", ctx.timeoutMs, {
        prompt,
        use_chat_template: !ctx.values["no-chat-template"],
        ...decode,
      }),
    ),
  );
  const wall = Math.max(1e-6, (performance.now() - started) / 1000);
  const total = results.reduce((s, r) => s + num(r, "generated_tokens"), 0);
  const decAgg = results.reduce((s, r) => s + num(r, "tok_per_sec"), 0);
  const avg = (k: string) => results.reduce((s, r) => s + num(r, k), 0) / results.length;
  if (ctx.json) {
    return dumpJson({
      concurrency,
      wall_s: Number(wall.toFixed(2)),
      total_tokens: total,
      wall_agg_tps: Number((total / wall).toFixed(2)),
      decode_agg_tps: Number(decAgg.toFixed(2)),
      mean_user_tps: Number((decAgg / results.length).toFixed(2)),
      results,
    });
  }
  console.log(
    `conc=${String(concurrency)} wall=${wall.toFixed(2)}s | wall_agg=${(total / wall).toFixed(2)} tok/s | decode_agg=${decAgg.toFixed(2)} tok/s (${(decAgg / results.length).toFixed(2)}/user)`,
  );
  console.log(
    `stages: r1=${avg("avg_r1_gpu_ms").toFixed(1)}ms r2=${avg("avg_r2_gpu_ms").toFixed(1)}ms r3=${avg("avg_r3_gpu_ms").toFixed(1)}ms r0=${avg("avg_r0_gpu_ms").toFixed(1)}ms mtp=${avg("avg_mtp_draft_ms").toFixed(1)}ms net=${avg("avg_net_ms").toFixed(1)}ms`,
  );
  for (const [i, r] of results.entries()) {
    console.log(
      `  req[${String(i)}]: ${String(num(r, "generated_tokens")).padStart(3)} tok | ${num(r, "tok_per_sec").toFixed(2).padStart(5)} tok/s | avgK=${num(r, "avg_draft_k").toFixed(2)} acc=${(num(r, "mtp_accept_rate") * 100).toFixed(1).padStart(4)}% pl=${String(num(r, "prompt_lookup_hits"))} | prefill=${num(r, "prefill_ms").toFixed(0)}ms`,
    );
  }
}

const SWEEP_COLS = [
  ["tok/s", 6, (r: JsonObject) => num(r, "tok_per_sec").toFixed(2)],
  ["avgK", 4, (r: JsonObject) => num(r, "avg_draft_k").toFixed(2)],
  ["tok/r", 5, (r: JsonObject) => num(r, "tokens_per_round").toFixed(2)],
  ["acc%", 5, (r: JsonObject) => `${(num(r, "mtp_accept_rate") * 100).toFixed(1)}%`],
  ["pl", 2, (r: JsonObject) => String(num(r, "prompt_lookup_hits"))],
  ["step", 6, (r: JsonObject) => num(r, "avg_step_total_ms").toFixed(1)],
  ["r1", 5, (r: JsonObject) => num(r, "avg_r1_gpu_ms").toFixed(1)],
  ["r2", 5, (r: JsonObject) => num(r, "avg_r2_gpu_ms").toFixed(1)],
  ["r3", 5, (r: JsonObject) => num(r, "avg_r3_gpu_ms").toFixed(1)],
  ["r0", 5, (r: JsonObject) => num(r, "avg_r0_gpu_ms").toFixed(1)],
  ["net", 5, (r: JsonObject) => num(r, "avg_net_ms").toFixed(1)],
  ["mtp", 5, (r: JsonObject) => num(r, "avg_mtp_draft_ms").toFixed(1)],
] as const;

async function handleCases(mode: "parity" | "sweep", ctx: Ctx): Promise<void> {
  if (ctx.positionals.length > 0) throw new Misused(`${mode} takes flags only (use --prompt <text>)`);
  const maxTok =
    bound(ctx.values["max-tokens"], "--max-tokens", 1, undefined, true) ?? (mode === "parity" ? 48 : 64);
  const draftK = bound(ctx.values["draft-k"], "--draft-k", 1, 16, true) ?? 3;
  const prompt = ctx.values.prompt ?? (mode === "parity" ? PROMPTS.parity : PROMPTS.sweep);
  const b = (k: number, minCumProb?: number, enablePromptLookup?: boolean, wireInt8 = true) =>
    decodeBody({
      maxTokens: maxTok,
      draftK: k,
      wireInt8,
      ...keyIfDefined("minCumProb", minCumProb),
      ...keyIfDefined("enablePromptLookup", enablePromptLookup),
    });
  const cases: readonly (readonly [string, JsonObject])[] =
    mode === "parity"
      ? [
          ["baseline K=0 bf16", b(0, undefined, undefined, false)],
          [`fixed K=${String(draftK)} int8`, b(draftK, 0, false)],
          ["dynK(p=0.25) K<=5", b(5, 0.25, false)],
          ["dynK+lookup K<=5", b(5, 0.25, true)],
        ]
      : [
          ["K=0 bf16 (base)", b(0, undefined, undefined, false)],
          ["fixed K=3 int8", b(3, 0, false)],
          ["fixed K=5 int8", b(5, 0, false)],
          ["dynK(p=0.25) K<=5", b(5, 0.25, false)],
          ["dynK(p=0.35) K<=5", b(5, 0.35, false)],
          ["dynK+lookup K<=5", b(5, 0.25, true)],
        ];
  const rows: { readonly label: string; readonly diffAt: number | null; readonly result: JsonObject }[] = [];
  let baseTokens: readonly number[] | undefined;
  for (const [label, body] of cases) {
    const result = await reqJson(ctx.url, "/bench", ctx.timeoutMs, {
      prompt,
      use_chat_template: true,
      ...body,
    });
    const tokens = nums(result, "tokens");
    baseTokens ??= tokens;
    const limit = Math.min(baseTokens.length, tokens.length);
    let diffAt: number | null = baseTokens.length === tokens.length ? null : limit;
    for (let i = 0; i < limit; i += 1) {
      if (baseTokens[i] !== tokens[i]) {
        diffAt = i;
        break;
      }
    }
    rows.push({ label, diffAt, result });
  }
  if (mode === "sweep") {
    if (ctx.json) {
      return dumpJson(rows.map(({ label, diffAt, result }) => ({ label, same: diffAt === null, result })));
    }
    console.log(`${"Config".padEnd(20)} | ${SWEEP_COLS.map(([h, w]) => h.padStart(w)).join(" | ")}`);
    console.log("-".repeat(112));
    for (const { label, diffAt, result } of rows) {
      console.log(
        `${label.padEnd(18)} ${diffAt === null ? "=" : "~"} | ${SWEEP_COLS.map(([, w, fn]) => fn(result).padStart(w)).join(" | ")}`,
      );
    }
    return;
  }
  const [first, ...rest] = rows;
  const baseline = first?.result ?? {};
  const allMatch = rest.every((r) => r.diffAt === null);
  if (ctx.json) {
    dumpJson({
      all_match: allMatch,
      baseline: {
        tok_per_sec: num(baseline, "tok_per_sec"),
        generated_tokens: num(baseline, "generated_tokens"),
      },
      cases: rest.map(({ label, diffAt, result: r }) => ({
        label,
        match: diffAt === null,
        first_diff_index: diffAt,
        tok_per_sec: num(r, "tok_per_sec"),
        avg_draft_k: num(r, "avg_draft_k"),
        mtp_accept_rate: num(r, "mtp_accept_rate"),
        prompt_lookup_hits: num(r, "prompt_lookup_hits"),
      })),
    });
  } else {
    console.log(
      `[baseline K=0 bf16     ] ${num(baseline, "tok_per_sec").toFixed(2).padStart(6)} tok/s | ${String(num(baseline, "generated_tokens"))} tok | r2=${num(baseline, "avg_r2_gpu_ms").toFixed(1)}ms r3=${num(baseline, "avg_r3_gpu_ms").toFixed(1)}ms net=${num(baseline, "avg_net_ms").toFixed(1)}ms`,
    );
    for (const { label, diffAt, result: r } of rest) {
      console.log(
        `[${label.padEnd(22)}] ${num(r, "tok_per_sec").toFixed(2).padStart(6)} tok/s | avgK=${num(r, "avg_draft_k").toFixed(2)} acc=${(num(r, "mtp_accept_rate") * 100).toFixed(1).padStart(4)}% pl=${String(num(r, "prompt_lookup_hits"))} | ${diffAt === null ? "EXACT MATCH" : `DIFF @ ${String(diffAt)}`}`,
      );
    }
  }
  if (!allMatch) runtimeProcess.exitCode = 1;
}

async function handleControl(
  action: "status" | "health" | "start" | "stop" | "restart" | "config",
  ctx: Ctx,
): Promise<void> {
  if (ctx.positionals.length > 0) throw new Misused(`${action} takes no positional arguments`);
  if (action === "status" || action === "health") {
    if (action === "status" && !ctx.json && hasText(ctx.ctl)) {
      return await runCtl(requireCtl(ctx.ctl), ["status"]);
    }
    const data = await reqJson(ctx.url, "/health", ctx.timeoutMs);
    if (ctx.json) dumpJson(data);
    else console.log(formatHealth(data, ctx.url));
    if (str(data, "status") !== "ok") runtimeProcess.exitCode = 1;
    return;
  }
  if (action === "config") {
    const b = runtimeBounds(ctx.values, "--min-cum-prob");
    const body: JsonObject = {
      ...keyIfDefined("max_concurrency", b.maxConcurrency),
      ...keyIfDefined("max_batch_size", b.maxBatchSize),
      ...keyIfDefined("max_ring_inflight", b.maxRingInflight),
      ...keyIfDefined("default_min_cum_prob", b.minCumProb),
      ...keyIfDefined("default_prompt_lookup", lookupFlag(ctx.values)),
    };
    const empty = Object.keys(body).length === 0;
    const data = await reqJson(
      ctx.url,
      empty ? "/health" : "/config",
      ctx.timeoutMs,
      empty ? undefined : body,
    );
    const out = {
      max_concurrency: num(data, "max_concurrency"),
      max_batch_size: num(data, "max_batch_size"),
      max_ring_inflight: num(data, "max_ring_inflight"),
      default_min_cum_prob: num(data, "default_min_cum_prob"),
      default_prompt_lookup: bool(data, "default_prompt_lookup"),
    };
    if (ctx.json) return dumpJson(out);
    console.log(
      Object.entries(out)
        .map(([k, v]) => `${k}=${String(v)}`)
        .join(" "),
    );
    return;
  }
  const ctl = requireCtl(ctx.ctl);
  const b = action === "stop" ? null : runtimeBounds(ctx.values, "--default-min-cum-prob");
  const forward =
    b === null
      ? []
      : [
          ...(
            [
              ["--max-concurrency", b.maxConcurrency],
              ["--max-batch-size", b.maxBatchSize],
              ["--max-ring-inflight", b.maxRingInflight],
              ["--default-min-cum-prob", b.minCumProb],
              ["--http-port", bound(ctx.values["http-port"], "--http-port", 1, 65_535, true)],
            ] as const
          ).flatMap(([flag, val]) => (val === undefined ? [] : [flag, String(val)])),
          ...(ctx.values["no-mtp"] ? ["--no-mtp"] : []),
        ];
  const waitSec = bound(ctx.values["wait-seconds"], "--wait-seconds", 1, undefined, true) ?? 120;
  const steps: (readonly string[])[] =
    action === "restart" ? [["stop"], ["start", ...forward]] : [[action, ...forward]];
  if (!ctx.values.yes) {
    for (const step of steps) console.log(`would run: ${ctl} ${step.join(" ")}`);
    if (ctx.values.wait && action !== "stop") {
      console.log(`would wait up to ${String(waitSec)}s for ${ctx.url}/health`);
    }
    return console.log("dry run: pass --yes to execute");
  }
  for (const step of steps) await runCtl(ctl, step);
  if (ctx.values.wait && action !== "stop") {
    console.log(formatHealth(await waitHealth(ctx.url, waitSec), ctx.url));
  }
}

export async function local(args: readonly string[]): Promise<void> {
  const base = localClusterForRoot(runtimeProcess.cwd());
  if (base === undefined) {
    throw new Error("ANA_LOCAL is not configured in .env.runs (.env.runs.example)");
  }
  const [first, ...rest] = args;
  const implicit = first === undefined || first.startsWith("-");
  const action: Action | null = implicit ? "status" : (ACTIONS.find((a) => a === first) ?? null);
  if (action === null) {
    throw new Misused(`unknown local action \`${first ?? ""}\` (expected ${ACTIONS.join(", ")})`);
  }
  const { values, positionals } = parseArgs({
    args: [...(implicit ? args : rest)],
    allowPositionals: true,
    options: ALL_OPTS,
  });
  const rawUrl = values.url ?? base.url;
  if (!/^https?:\/\/\S+$/u.test(rawUrl)) throw new Misused(`--url takes an http(s) URL, not \`${rawUrl}\``);
  const fast = ["status", "health", "start", "stop", "restart", "config"].includes(action);
  const ctx: Ctx = {
    url: rawUrl.replace(/\/+$/u, ""),
    timeoutMs: Math.round((bound(values.timeout, "--timeout", 1) ?? (fast ? 15 : 300)) * 1000),
    json: values.json,
    base,
    values,
    positionals,
    ...keyIfDefined("ctl", values.ctl ?? base.ctl),
  };
  if (action === "chat" || action === "prompt") return await handleChat(ctx);
  if (action === "bench" || action === "conc") return await handleBench(ctx, action === "conc" ? 4 : 1);
  if (action === "parity" || action === "sweep") return await handleCases(action, ctx);
  await handleControl(action, ctx);
}
