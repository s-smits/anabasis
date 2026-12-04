import { existsSync, readFileSync } from "#src/meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { asRecord, isNumber, isString, type JsonObject, type JsonValue } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { homedir } from "#src/meta/os.ts";
import { isAbsolute, join } from "#src/meta/path.ts";
import { capturedSpawn, parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { hasText, textOr } from "#src/meta/text.ts";
import { type LocalCluster, localClusterForRoot } from "./host-config.ts";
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

const COMMON_OPTS = {
  url: { type: "string" },
  timeout: { type: "string" },
  json: { type: "boolean", default: false },
} as const;
const LOOKUP_OPTS = {
  lookup: { type: "boolean", default: false },
  "no-lookup": { type: "boolean", default: false },
} as const;
const DECODE_OPTS = {
  "max-tokens": { type: "string" },
  temperature: { type: "string" },
  "draft-k": { type: "string" },
  "min-cum-prob": { type: "string" },
  ...LOOKUP_OPTS,
  "no-int8": { type: "boolean", default: false },
  "no-int8-h": { type: "boolean", default: false },
} as const;
const RUNTIME_OPTS = {
  "max-concurrency": { type: "string" },
  "max-batch-size": { type: "string" },
  "max-ring-inflight": { type: "string" },
  "default-min-cum-prob": { type: "string" },
  "min-cum-prob": { type: "string" },
} as const;

interface CommonOptions {
  readonly url: string;
  readonly ctl?: string;
  readonly timeoutMs: number;
  readonly json: boolean;
}
interface DecodeFlags {
  readonly maxTokens: number;
  readonly temperature: number;
  readonly draftK: number;
  readonly minCumProb?: number;
  readonly enablePromptLookup?: boolean;
  readonly wireInt8: boolean;
  readonly wireInt8H: boolean;
}

const num = (r: JsonObject, k: string): number => (isNumber(r[k]) ? r[k] : 0);
const str = (r: JsonObject, k: string): string => (isString(r[k]) ? r[k] : "");
const bool = (r: JsonObject, k: string): boolean => r[k] === true;
const nums = (r: JsonObject, k: string): number[] => (Array.isArray(r[k]) ? r[k].filter(isNumber) : []);
const dumpJson = (value: JsonValue) => console.log(capturedJsonStringify(value, null, 2));

function parseBound(
  raw: string | undefined,
  name: string,
  min: number,
  max?: number,
  integer = false,
): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  const ok = integer ? Number.isSafeInteger(value) : Number.isFinite(value);
  if (!ok || value < min || (max !== undefined && value > max)) {
    const range = max === undefined ? `>= ${String(min)}` : `${String(min)}..${String(max)}`;
    throw new Misused(`${name} takes ${integer ? "an integer" : "a number"} in ${range}, not \`${raw}\``);
  }
  return value;
}

function lookupFlag(lookup: boolean, noLookup: boolean): boolean | undefined {
  if (lookup && noLookup) throw new Misused("pass either --lookup or --no-lookup, not both");
  return lookup ? true : noLookup ? false : undefined;
}

function resolveCommon(
  base: LocalCluster,
  values: { readonly url?: string; readonly ctl?: string; readonly timeout?: string; readonly json: boolean },
  defaultTimeoutSec: number,
): CommonOptions {
  const rawUrl = values.url ?? base.url;
  if (!/^https?:\/\/\S+$/u.test(rawUrl)) throw new Misused(`--url takes an http(s) URL, not \`${rawUrl}\``);
  return {
    url: rawUrl.replace(/\/+$/u, ""),
    timeoutMs: Math.round((parseBound(values.timeout, "--timeout", 1) ?? defaultTimeoutSec) * 1000),
    json: values.json,
    ...keyIfDefined("ctl", values.ctl ?? base.ctl),
  };
}

function parseRuntimeBounds(
  values: {
    readonly "max-concurrency"?: string;
    readonly "max-batch-size"?: string;
    readonly "max-ring-inflight"?: string;
    readonly "default-min-cum-prob"?: string;
    readonly "min-cum-prob"?: string;
  },
  probFlag: string,
) {
  if (values["default-min-cum-prob"] !== undefined && values["min-cum-prob"] !== undefined) {
    throw new Misused("pass either --default-min-cum-prob or --min-cum-prob, not both");
  }
  return {
    maxConcurrency: parseBound(values["max-concurrency"], "--max-concurrency", 1, 16, true),
    maxBatchSize: parseBound(values["max-batch-size"], "--max-batch-size", 1, 8, true),
    maxRingInflight: parseBound(values["max-ring-inflight"], "--max-ring-inflight", 1, 8, true),
    minCumProb: parseBound(values["default-min-cum-prob"] ?? values["min-cum-prob"], probFlag, 0, 0.99),
  };
}

function parseDecode(
  values: {
    readonly "max-tokens"?: string;
    readonly temperature?: string;
    readonly "draft-k"?: string;
    readonly "min-cum-prob"?: string;
    readonly lookup: boolean;
    readonly "no-lookup": boolean;
    readonly "no-int8": boolean;
    readonly "no-int8-h": boolean;
  },
  defaultMaxTokens: number,
): DecodeFlags {
  const wireInt8 = !values["no-int8"];
  return {
    maxTokens: parseBound(values["max-tokens"], "--max-tokens", 1, undefined, true) ?? defaultMaxTokens,
    temperature: parseBound(values.temperature, "--temperature", 0) ?? 0,
    draftK: parseBound(values["draft-k"], "--draft-k", 0, 16, true) ?? 3,
    wireInt8,
    wireInt8H: wireInt8 && !values["no-int8-h"],
    ...keyIfDefined("minCumProb", parseBound(values["min-cum-prob"], "--min-cum-prob", 0, 0.99)),
    ...keyIfDefined("enablePromptLookup", lookupFlag(values.lookup, values["no-lookup"])),
  };
}

const decodeBody = (flags: DecodeFlags): JsonObject => ({
  max_tokens: flags.maxTokens,
  temperature: flags.temperature,
  draft_k: flags.draftK,
  wire_int8: flags.wireInt8,
  wire_int8_h: flags.wireInt8H,
  ...keyIfDefined("min_cum_prob", flags.minCumProb),
  ...keyIfDefined("enable_prompt_lookup", flags.enablePromptLookup),
});

async function requestJson(
  url: string,
  path: string,
  timeoutMs: number,
  body?: JsonObject,
): Promise<JsonObject> {
  let response: Response;
  try {
    response = await fetch(`${url}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : capturedJsonStringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Error(`${url}${path} unreachable: ${errorMessage(error)}`, { cause: error });
  }
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${url}${path} returned HTTP ${String(response.status)}: ${text.slice(0, 240)}`);
  }
  let parsed: ReturnType<typeof asRecord>;
  try {
    parsed = asRecord(capturedJsonParse(text));
  } catch (error) {
    throw new Error(`${url}${path} returned invalid JSON: ${errorMessage(error)}`, { cause: error });
  }
  if (parsed === null) throw new Error(`${url}${path} returned non-object JSON`);
  return parsed;
}

function formatHealth(data: JsonObject, url: string): string {
  const pings = nums(data, "ring_ping_ms")
    .map((ms) => `${ms.toFixed(1)}ms`)
    .join(", ");
  return [
    `status:   ${textOr(str(data, "status"), "unknown")} (${url})`,
    `model:    ${textOr(str(data, "model"), "unknown")} (${textOr(str(data, "version"), "unknown")})`,
    `mtp:      ${bool(data, "mtp_loaded") ? "loaded" : "off"} · streaming: ${bool(data, "streaming") ? "on" : "off"}`,
    `runtime:  concurrency=${String(num(data, "max_concurrency"))} batch=${String(num(data, "max_batch_size"))} inflight=${String(num(data, "max_ring_inflight"))} min_cum_prob=${String(num(data, "default_min_cum_prob"))} lookup=${bool(data, "default_prompt_lookup") ? "on" : "off"}`,
    ...(hasText(pings) ? [`ring:     ${pings}`] : []),
  ].join("\n");
}

function requireCtl(ctl: string | undefined): string {
  if (!hasText(ctl)) {
    throw new Error("ANA_LOCAL has no `ctl` script configured (pass --ctl <path> or set ctl in .env.runs)");
  }
  const resolved = ctl.startsWith("~/")
    ? join(homedir(), ctl.slice(2))
    : isAbsolute(ctl)
      ? ctl
      : join(homedir(), ctl);
  if (!existsSync(resolved)) throw new Error(`control script not found: ${resolved}`);
  return resolved;
}

async function runCtl(ctl: string, args: readonly string[]): Promise<void> {
  const code = await capturedSpawn([ctl, ...args], { stdin: "inherit", stdout: "inherit", stderr: "inherit" })
    .exited;
  if (code !== 0) throw new Error(`${ctl} ${args.join(" ")} exited with code ${String(code)}`);
}

async function waitForHealth(url: string, waitSeconds: number): Promise<JsonObject> {
  const deadline = Date.now() + waitSeconds * 1000;
  let lastError = "not ready";
  while (Date.now() < deadline) {
    try {
      const data = await requestJson(url, "/health", 5000);
      if (str(data, "status") === "ok") return data;
      lastError = `status=${str(data, "status")}`;
    } catch (error) {
      lastError = errorMessage(error);
    }
    await Bun.sleep(1500);
  }
  throw new Error(`local cluster did not become healthy within ${String(waitSeconds)}s (${lastError})`);
}

async function handleStatusOrHealth(
  action: "status" | "health",
  args: readonly string[],
  base: LocalCluster,
): Promise<void> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: { ...COMMON_OPTS, ctl: { type: "string" } },
  });
  if (positionals.length > 0) throw new Misused(`${action} takes no positional arguments`);
  const common = resolveCommon(base, values, 15);
  if (action === "status" && !common.json && hasText(common.ctl)) {
    return await runCtl(requireCtl(common.ctl), ["status"]);
  }
  const data = await requestJson(common.url, "/health", common.timeoutMs);
  if (common.json) dumpJson(data);
  else console.log(formatHealth(data, common.url));
  if (str(data, "status") !== "ok") runtimeProcess.exitCode = 1;
}

async function handleLifecycle(
  action: "start" | "stop" | "restart",
  args: readonly string[],
  base: LocalCluster,
): Promise<void> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      url: { type: "string" },
      ctl: { type: "string" },
      yes: { type: "boolean", default: false },
      wait: { type: "boolean", default: false },
      "wait-seconds": { type: "string" },
      "http-port": { type: "string" },
      "no-mtp": { type: "boolean", default: false },
      ...RUNTIME_OPTS,
    },
  });
  if (positionals.length > 0) throw new Misused(`${action} takes no positional arguments`);
  const common = resolveCommon(base, { ...values, json: false }, 15);
  const ctl = requireCtl(common.ctl);
  const bounds = action === "stop" ? null : parseRuntimeBounds(values, "--default-min-cum-prob");
  const forward =
    bounds === null
      ? []
      : [
          ...(
            [
              ["--max-concurrency", bounds.maxConcurrency],
              ["--max-batch-size", bounds.maxBatchSize],
              ["--max-ring-inflight", bounds.maxRingInflight],
              ["--default-min-cum-prob", bounds.minCumProb],
              ["--http-port", parseBound(values["http-port"], "--http-port", 1, 65_535, true)],
            ] as const
          ).flatMap(([flag, val]) => (val === undefined ? [] : [flag, String(val)])),
          ...(values["no-mtp"] ? ["--no-mtp"] : []),
        ];
  const waitSeconds = parseBound(values["wait-seconds"], "--wait-seconds", 1, undefined, true) ?? 120;
  const steps: (readonly string[])[] =
    action === "restart" ? [["stop"], ["start", ...forward]] : [[action, ...forward]];
  if (!values.yes) {
    for (const step of steps) console.log(`would run: ${ctl} ${step.join(" ")}`);
    if (values.wait && action !== "stop") {
      console.log(`would wait up to ${String(waitSeconds)}s for ${common.url}/health`);
    }
    return console.log("dry run: pass --yes to execute");
  }
  for (const step of steps) await runCtl(ctl, step);
  if (values.wait && action !== "stop") {
    console.log(formatHealth(await waitForHealth(common.url, waitSeconds), common.url));
  }
}

async function handleConfig(args: readonly string[], base: LocalCluster): Promise<void> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: { ...COMMON_OPTS, ...RUNTIME_OPTS, ...LOOKUP_OPTS },
  });
  if (positionals.length > 0) throw new Misused("config takes flags only, no positional arguments");
  const common = resolveCommon(base, values, 15);
  const bounds = parseRuntimeBounds(values, "--min-cum-prob");
  const body: JsonObject = {
    ...keyIfDefined("max_concurrency", bounds.maxConcurrency),
    ...keyIfDefined("max_batch_size", bounds.maxBatchSize),
    ...keyIfDefined("max_ring_inflight", bounds.maxRingInflight),
    ...keyIfDefined("default_min_cum_prob", bounds.minCumProb),
    ...keyIfDefined("default_prompt_lookup", lookupFlag(values.lookup, values["no-lookup"])),
  };
  const data = await requestJson(
    common.url,
    Object.keys(body).length === 0 ? "/health" : "/config",
    common.timeoutMs,
    Object.keys(body).length === 0 ? undefined : body,
  );
  const out = {
    max_concurrency: num(data, "max_concurrency"),
    max_batch_size: num(data, "max_batch_size"),
    max_ring_inflight: num(data, "max_ring_inflight"),
    default_min_cum_prob: num(data, "default_min_cum_prob"),
    default_prompt_lookup: bool(data, "default_prompt_lookup"),
  };
  if (common.json) return dumpJson(out);
  console.log(
    Object.entries(out)
      .map(([k, v]) => `${k}=${String(v)}`)
      .join(" "),
  );
}

const formatChatMetrics = (m: JsonObject, wallSec: number, ttftSec?: number): string =>
  `[${[
    `${num(m, "tok_per_sec").toFixed(2)} tok/s`,
    `${String(num(m, "generated_tokens"))} tok`,
    `avgK=${num(m, "avg_draft_k").toFixed(2)}`,
    `acc=${(num(m, "mtp_accept_rate") * 100).toFixed(1)}%`,
    `pl=${String(num(m, "prompt_lookup_hits"))}`,
    ...(ttftSec === undefined ? [] : [`ttft=${ttftSec.toFixed(2)}s`]),
    `wall=${wallSec.toFixed(2)}s`,
  ].join(" | ")}]`;

async function streamChat(common: CommonOptions, body: JsonObject, showMetrics: boolean): Promise<void> {
  const started = performance.now();
  let response: Response;
  try {
    response = await fetch(`${common.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
      body: capturedJsonStringify(body),
      signal: AbortSignal.timeout(common.timeoutMs),
    });
  } catch (error) {
    throw new Error(`${common.url}/v1/chat/completions unreachable: ${errorMessage(error)}`, {
      cause: error,
    });
  }
  if (!response.ok || response.body === null) {
    throw new Error(`HTTP ${String(response.status)}: ${(await response.text()).slice(0, 240)}`);
  }
  const decoder = new TextDecoder();
  let [buffer, done] = ["", false];
  let ttftSec: number | undefined;
  let metrics: JsonObject | undefined;
  const consume = (rawLine: string): void => {
    const line = rawLine.trim();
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
    const m = asRecord(event.metrics);
    if (m !== null) metrics = m;
    const delta = asRecord(asRecord(Array.isArray(event.choices) ? event.choices[0] : null)?.delta);
    if (isString(delta?.content) && delta.content !== "") {
      ttftSec ??= (performance.now() - started) / 1000;
      runtimeProcess.stdout.write(delta.content);
    }
  };
  for await (const chunk of response.body) {
    if (chunk instanceof Uint8Array) buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const rawLine of lines) {
      consume(rawLine);
      if (done) break;
    }
    if (done) break;
  }
  if (!done) {
    buffer += decoder.decode();
    if (buffer.trim() !== "") consume(buffer);
  }
  runtimeProcess.stdout.write("\n");
  if (showMetrics && metrics !== undefined) {
    console.log(formatChatMetrics(metrics, (performance.now() - started) / 1000, ttftSec));
  }
}

async function handleChat(args: readonly string[], base: LocalCluster): Promise<void> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      ...COMMON_OPTS,
      ...DECODE_OPTS,
      system: { type: "string" },
      model: { type: "string" },
      "no-stream": { type: "boolean", default: false },
      "no-metrics": { type: "boolean", default: false },
    },
  });
  const common = resolveCommon(base, values, 300);
  const joined = positionals.join(" ").trim();
  const prompt =
    joined !== "" && joined !== "-"
      ? joined
      : runtimeProcess.stdin.isTTY
        ? (() => {
            throw new Misused("chat requires a prompt argument or piped stdin");
          })()
        : readFileSync(0, "utf8").trim();
  if (prompt === "") throw new Misused("chat prompt is empty");
  const messages: JsonValue[] = [
    ...(hasText(values.system) ? [{ role: "system", content: values.system }] : []),
    { role: "user", content: prompt },
  ];
  const stream = !common.json && !values["no-stream"];
  const body: JsonObject = {
    model: values.model ?? base.model ?? "inkling-2-mini",
    messages,
    stream,
    ...decodeBody(parseDecode(values, 128)),
  };
  if (stream) return await streamChat(common, body, !values["no-metrics"]);
  const started = performance.now();
  const data = await requestJson(common.url, "/v1/chat/completions", common.timeoutMs, body);
  if (common.json) return dumpJson(data);
  const message = asRecord(asRecord(Array.isArray(data.choices) ? data.choices[0] : null)?.message);
  console.log(isString(message?.content) ? message.content : "");
  const metrics = asRecord(data.metrics);
  if (!values["no-metrics"] && metrics !== null) {
    console.log(formatChatMetrics(metrics, (performance.now() - started) / 1000));
  }
}

async function handleBench(
  args: readonly string[],
  base: LocalCluster,
  defaultConcurrency: number,
): Promise<void> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      ...COMMON_OPTS,
      ...DECODE_OPTS,
      concurrency: { type: "string", short: "n" },
      "no-chat-template": { type: "boolean", default: false },
    },
  });
  const common = resolveCommon(base, values, 300);
  const decode = parseDecode(values, 64);
  const concurrency = parseBound(values.concurrency, "--concurrency", 1, 16, true) ?? defaultConcurrency;
  const custom = positionals.join(" ").trim();
  const prompts = Array.from({ length: concurrency }, (_, i) =>
    custom === "" ? (PROMPTS.default[i % PROMPTS.default.length] ?? PROMPTS.parity) : custom,
  );
  const started = performance.now();
  const results = await Promise.all(
    prompts.map((prompt) =>
      requestJson(common.url, "/bench", common.timeoutMs, {
        prompt,
        use_chat_template: !values["no-chat-template"],
        ...decodeBody(decode),
      }),
    ),
  );
  const wallSec = Math.max(1e-6, (performance.now() - started) / 1000);
  const totalTokens = results.reduce((s, r) => s + num(r, "generated_tokens"), 0);
  const decAgg = results.reduce((s, r) => s + num(r, "tok_per_sec"), 0);
  const avg = (k: string) => results.reduce((s, r) => s + num(r, k), 0) / results.length;
  if (common.json) {
    return dumpJson({
      concurrency,
      wall_s: Number(wallSec.toFixed(2)),
      total_tokens: totalTokens,
      wall_agg_tps: Number((totalTokens / wallSec).toFixed(2)),
      decode_agg_tps: Number(decAgg.toFixed(2)),
      mean_user_tps: Number((decAgg / results.length).toFixed(2)),
      results,
    });
  }
  console.log(
    `conc=${String(concurrency)} wall=${wallSec.toFixed(2)}s | wall_agg=${(totalTokens / wallSec).toFixed(2)} tok/s | decode_agg=${decAgg.toFixed(2)} tok/s (${(decAgg / results.length).toFixed(2)}/user)`,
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

const benchFlags = (
  maxTokens: number,
  draftK: number,
  minCumProb?: number,
  enablePromptLookup?: boolean,
  wireInt8 = true,
): DecodeFlags => ({
  maxTokens,
  temperature: 0,
  draftK,
  wireInt8,
  wireInt8H: wireInt8,
  ...keyIfDefined("minCumProb", minCumProb),
  ...keyIfDefined("enablePromptLookup", enablePromptLookup),
});

function firstTokenDiff(left: readonly number[], right: readonly number[]): number | null {
  const limit = Math.min(left.length, right.length);
  for (let i = 0; i < limit; i += 1) if (left[i] !== right[i]) return i;
  return left.length === right.length ? null : limit;
}

async function handleCases(
  mode: "parity" | "sweep",
  args: readonly string[],
  base: LocalCluster,
): Promise<void> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      ...COMMON_OPTS,
      prompt: { type: "string" },
      "max-tokens": { type: "string" },
      "draft-k": { type: "string" },
    },
  });
  if (positionals.length > 0) throw new Misused(`${mode} takes flags only (use --prompt <text>)`);
  const common = resolveCommon(base, values, 300);
  const maxTokens =
    parseBound(values["max-tokens"], "--max-tokens", 1, undefined, true) ?? (mode === "parity" ? 48 : 64);
  const draftK = parseBound(values["draft-k"], "--draft-k", 1, 16, true) ?? 3;
  const prompt = values.prompt ?? (mode === "parity" ? PROMPTS.parity : PROMPTS.sweep);
  const cases: readonly (readonly [string, DecodeFlags])[] =
    mode === "parity"
      ? [
          ["baseline K=0 bf16", benchFlags(maxTokens, 0, undefined, undefined, false)],
          [`fixed K=${String(draftK)} int8`, benchFlags(maxTokens, draftK, 0, false)],
          ["dynK(p=0.25) K<=5", benchFlags(maxTokens, 5, 0.25, false)],
          ["dynK+lookup K<=5", benchFlags(maxTokens, 5, 0.25, true)],
        ]
      : [
          ["K=0 bf16 (base)", benchFlags(maxTokens, 0, undefined, undefined, false)],
          ["fixed K=3 int8", benchFlags(maxTokens, 3, 0, false)],
          ["fixed K=5 int8", benchFlags(maxTokens, 5, 0, false)],
          ["dynK(p=0.25) K<=5", benchFlags(maxTokens, 5, 0.25, false)],
          ["dynK(p=0.35) K<=5", benchFlags(maxTokens, 5, 0.35, false)],
          ["dynK+lookup K<=5", benchFlags(maxTokens, 5, 0.25, true)],
        ];
  const rows: { readonly label: string; readonly diffAt: number | null; readonly result: JsonObject }[] = [];
  let baseTokens: readonly number[] | undefined;
  for (const [label, flags] of cases) {
    const result = await requestJson(common.url, "/bench", common.timeoutMs, {
      prompt,
      use_chat_template: true,
      ...decodeBody(flags),
    });
    const tokens = nums(result, "tokens");
    baseTokens ??= tokens;
    rows.push({ label, diffAt: firstTokenDiff(baseTokens, tokens), result });
  }
  if (mode === "sweep") {
    if (common.json) {
      return dumpJson(rows.map(({ label, diffAt, result }) => ({ label, same: diffAt === null, result })));
    }
    console.log(
      `${"Config".padEnd(20)} | ${"tok/s".padStart(6)} | ${"avgK".padStart(4)} | ${"tok/r".padStart(5)} | ${"acc%".padStart(5)} | ${"pl".padStart(2)} | ${"step".padStart(6)} | ${"r1".padStart(5)} | ${"r2".padStart(5)} | ${"r3".padStart(5)} | ${"r0".padStart(5)} | ${"net".padStart(5)} | ${"mtp".padStart(5)}`,
    );
    console.log("-".repeat(112));
    for (const { label, diffAt, result: r } of rows) {
      console.log(
        `${label.padEnd(18)} ${diffAt === null ? "=" : "~"} | ${num(r, "tok_per_sec").toFixed(2).padStart(6)} | ${num(r, "avg_draft_k").toFixed(2).padStart(4)} | ${num(r, "tokens_per_round").toFixed(2).padStart(5)} | ${(num(r, "mtp_accept_rate") * 100).toFixed(1).padStart(4)}% | ${String(num(r, "prompt_lookup_hits")).padStart(2)} | ${num(r, "avg_step_total_ms").toFixed(1).padStart(6)} | ${num(r, "avg_r1_gpu_ms").toFixed(1).padStart(5)} | ${num(r, "avg_r2_gpu_ms").toFixed(1).padStart(5)} | ${num(r, "avg_r3_gpu_ms").toFixed(1).padStart(5)} | ${num(r, "avg_r0_gpu_ms").toFixed(1).padStart(5)} | ${num(r, "avg_net_ms").toFixed(1).padStart(5)} | ${num(r, "avg_mtp_draft_ms").toFixed(1).padStart(5)}`,
      );
    }
    return;
  }
  const [first, ...rest] = rows;
  const baseline = first?.result ?? {};
  const allMatch = rest.every((r) => r.diffAt === null);
  if (common.json) {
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

export async function local(args: readonly string[]): Promise<void> {
  const configured = localClusterForRoot(runtimeProcess.cwd());
  if (configured === undefined) {
    throw new Error("ANA_LOCAL is not configured in .env.runs (.env.runs.example)");
  }
  const [first, ...rest] = args;
  const implicit = first === undefined || first.startsWith("-");
  const action = implicit ? "status" : (ACTIONS.find((a) => a === first) ?? null);
  if (action === null) {
    throw new Misused(`unknown local action \`${first ?? ""}\` (expected ${ACTIONS.join(", ")})`);
  }
  const actionArgs = implicit ? args : rest;
  const handlers: Record<Action, () => Promise<void>> = {
    status: () => handleStatusOrHealth("status", actionArgs, configured),
    health: () => handleStatusOrHealth("health", actionArgs, configured),
    start: () => handleLifecycle("start", actionArgs, configured),
    stop: () => handleLifecycle("stop", actionArgs, configured),
    restart: () => handleLifecycle("restart", actionArgs, configured),
    config: () => handleConfig(actionArgs, configured),
    chat: () => handleChat(actionArgs, configured),
    prompt: () => handleChat(actionArgs, configured),
    bench: () => handleBench(actionArgs, configured, 1),
    conc: () => handleBench(actionArgs, configured, 4),
    parity: () => handleCases("parity", actionArgs, configured),
    sweep: () => handleCases("sweep", actionArgs, configured),
  };
  await handlers[action]();
}
