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
import { Misused } from "./registry.ts";

const ACTION_LIST = [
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
type Action = (typeof ACTION_LIST)[number];
const ACTIONS: ReadonlySet<string> = new Set(ACTION_LIST);

const DEFAULT_PROMPTS = [
  "Write a Python function to check if a string is a palindrome, with type hints.",
  "Explain how a B-tree works in databases in 4 concise bullet points.",
  "Write a Python binary search function with docstring and edge cases.",
  "Explain the difference between TCP and UDP in 4 short bullet points.",
  "Implement a stack with O(1) get_min() in Python.",
  "Explain how memory-bandwidth limits LLM decoding speed in 3 sentences.",
  "Write a Python merge sort implementation with clean typing.",
  "Summarize the CAP theorem in distributed systems in 4 bullet points.",
] as const;

const PARITY_PROMPT =
  "Implement a clean Python LRU cache class using collections.OrderedDict with get and put.";
const SWEEP_PROMPT =
  "Implement a clean, well-typed Python LRU cache class using collections.OrderedDict with get(key), put(key, value), and O(1) complexity, followed by a brief explanation.";

const COMMON_OPTS = {
  url: { type: "string" },
  timeout: { type: "string" },
  json: { type: "boolean", default: false },
} as const;

const DECODE_OPTS = {
  "max-tokens": { type: "string" },
  temperature: { type: "string" },
  "draft-k": { type: "string" },
  "min-cum-prob": { type: "string" },
  lookup: { type: "boolean", default: false },
  "no-lookup": { type: "boolean", default: false },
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

interface RequestOptions {
  readonly url: string;
  readonly path: string;
  readonly timeoutMs: number;
  readonly body?: JsonObject;
}

interface BoundSpec {
  readonly min: number;
  readonly max?: number;
  readonly integer?: boolean;
}

const isAction = (value: string): value is Action => ACTIONS.has(value);
const numOf = (record: JsonObject, key: string): number => (isNumber(record[key]) ? record[key] : 0);
const strOf = (record: JsonObject, key: string): string => (isString(record[key]) ? record[key] : "");
const boolOf = (record: JsonObject, key: string): boolean => record[key] === true;
const numsOf = (record: JsonObject, key: string): number[] =>
  Array.isArray(record[key]) ? record[key].filter(isNumber) : [];

function parseBound(raw: string | undefined, name: string, spec: BoundSpec): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  const validKind = spec.integer === true ? Number.isSafeInteger(value) : Number.isFinite(value);
  if (!validKind || value < spec.min || (spec.max !== undefined && value > spec.max)) {
    const kind = spec.integer === true ? "an integer" : "a number";
    const range =
      spec.max === undefined ? `>= ${String(spec.min)}` : `${String(spec.min)}..${String(spec.max)}`;
    throw new Misused(`${name} takes ${kind} in ${range}, not \`${raw}\``);
  }
  return value;
}

function resolveLookupFlag(lookup: boolean, noLookup: boolean): boolean | undefined {
  if (lookup && noLookup) throw new Misused("pass either --lookup or --no-lookup, not both");
  if (lookup) return true;
  return noLookup ? false : undefined;
}

function resolveCtlPath(raw: string): string {
  if (raw.startsWith("~/")) return join(homedir(), raw.slice(2));
  return isAbsolute(raw) ? raw : join(homedir(), raw);
}

function resolveCommon(
  base: LocalCluster,
  values: { readonly url?: string; readonly ctl?: string; readonly timeout?: string; readonly json: boolean },
  defaultTimeoutSec: number,
): CommonOptions {
  const rawUrl = values.url ?? base.url;
  if (!/^https?:\/\/\S+$/u.test(rawUrl)) throw new Misused(`--url takes an http(s) URL, not \`${rawUrl}\``);
  const timeoutSec = parseBound(values.timeout, "--timeout", { min: 1 }) ?? defaultTimeoutSec;
  return {
    url: rawUrl.replace(/\/+$/u, ""),
    timeoutMs: Math.round(timeoutSec * 1000),
    json: values.json,
    ...keyIfDefined("ctl", values.ctl ?? base.ctl),
  };
}

function parseDecodeFlags(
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
    maxTokens:
      parseBound(values["max-tokens"], "--max-tokens", { min: 1, integer: true }) ?? defaultMaxTokens,
    temperature: parseBound(values.temperature, "--temperature", { min: 0 }) ?? 0,
    draftK: parseBound(values["draft-k"], "--draft-k", { min: 0, max: 16, integer: true }) ?? 3,
    wireInt8,
    wireInt8H: wireInt8 && !values["no-int8-h"],
    ...keyIfDefined(
      "minCumProb",
      parseBound(values["min-cum-prob"], "--min-cum-prob", { min: 0, max: 0.99 }),
    ),
    ...keyIfDefined("enablePromptLookup", resolveLookupFlag(values.lookup, values["no-lookup"])),
  };
}

function decodePayload(flags: DecodeFlags): JsonObject {
  return {
    max_tokens: flags.maxTokens,
    temperature: flags.temperature,
    draft_k: flags.draftK,
    wire_int8: flags.wireInt8,
    wire_int8_h: flags.wireInt8H,
    ...keyIfDefined("min_cum_prob", flags.minCumProb),
    ...keyIfDefined("enable_prompt_lookup", flags.enablePromptLookup),
  };
}

async function requestJson({ url, path, timeoutMs, body }: RequestOptions): Promise<JsonObject> {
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
  const pings = numsOf(data, "ring_ping_ms")
    .map((ms) => `${ms.toFixed(1)}ms`)
    .join(", ");
  const lines = [
    `status:   ${textOr(strOf(data, "status"), "unknown")} (${url})`,
    `model:    ${textOr(strOf(data, "model"), "unknown")} (${textOr(strOf(data, "version"), "unknown")})`,
    `mtp:      ${boolOf(data, "mtp_loaded") ? "loaded" : "off"} · streaming: ${boolOf(data, "streaming") ? "on" : "off"}`,
    `runtime:  concurrency=${String(numOf(data, "max_concurrency"))} batch=${String(numOf(data, "max_batch_size"))} inflight=${String(numOf(data, "max_ring_inflight"))} min_cum_prob=${String(numOf(data, "default_min_cum_prob"))} lookup=${boolOf(data, "default_prompt_lookup") ? "on" : "off"}`,
  ];
  if (hasText(pings)) lines.push(`ring:     ${pings}`);
  return lines.join("\n");
}

function requireCtl(ctl: string | undefined): string {
  if (!hasText(ctl)) {
    throw new Error("ANA_LOCAL has no `ctl` script configured (pass --ctl <path> or set ctl in .env.runs)");
  }
  const resolved = resolveCtlPath(ctl);
  if (!existsSync(resolved)) throw new Error(`control script not found: ${resolved}`);
  return resolved;
}

async function runCtl(ctl: string, args: readonly string[]): Promise<void> {
  const code = await capturedSpawn([ctl, ...args], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  }).exited;
  if (code !== 0) throw new Error(`${ctl} ${args.join(" ")} exited with code ${String(code)}`);
}

async function waitForHealth(url: string, waitSeconds: number): Promise<JsonObject> {
  const deadline = Date.now() + waitSeconds * 1000;
  let lastError = "not ready";
  while (Date.now() < deadline) {
    try {
      const data = await requestJson({ url, path: "/health", timeoutMs: 5000 });
      if (strOf(data, "status") === "ok") return data;
      lastError = `status=${strOf(data, "status")}`;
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
    await runCtl(requireCtl(common.ctl), ["status"]);
    return;
  }
  const data = await requestJson({ url: common.url, path: "/health", timeoutMs: common.timeoutMs });
  console.log(common.json ? capturedJsonStringify(data, null, 2) : formatHealth(data, common.url));
  if (strOf(data, "status") !== "ok") runtimeProcess.exitCode = 1;
}

function startupForwardArgs(values: {
  readonly "max-concurrency"?: string;
  readonly "max-batch-size"?: string;
  readonly "max-ring-inflight"?: string;
  readonly "default-min-cum-prob"?: string;
  readonly "min-cum-prob"?: string;
  readonly "http-port"?: string;
  readonly "no-mtp": boolean;
}): string[] {
  if (values["default-min-cum-prob"] !== undefined && values["min-cum-prob"] !== undefined) {
    throw new Misused("pass either --default-min-cum-prob or --min-cum-prob, not both");
  }
  const pairs: readonly (readonly [string, number | undefined])[] = [
    [
      "--max-concurrency",
      parseBound(values["max-concurrency"], "--max-concurrency", { min: 1, max: 16, integer: true }),
    ],
    [
      "--max-batch-size",
      parseBound(values["max-batch-size"], "--max-batch-size", { min: 1, max: 8, integer: true }),
    ],
    [
      "--max-ring-inflight",
      parseBound(values["max-ring-inflight"], "--max-ring-inflight", { min: 1, max: 8, integer: true }),
    ],
    [
      "--default-min-cum-prob",
      parseBound(values["default-min-cum-prob"] ?? values["min-cum-prob"], "--default-min-cum-prob", {
        min: 0,
        max: 0.99,
      }),
    ],
    ["--http-port", parseBound(values["http-port"], "--http-port", { min: 1, max: 65_535, integer: true })],
  ];
  const forwarded = pairs.flatMap(([flag, val]) => (val === undefined ? [] : [flag, String(val)]));
  if (values["no-mtp"]) forwarded.push("--no-mtp");
  return forwarded;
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
  const forward = action === "stop" ? [] : startupForwardArgs(values);
  const waitSeconds = parseBound(values["wait-seconds"], "--wait-seconds", { min: 1, integer: true }) ?? 120;
  const steps: (readonly string[])[] =
    action === "restart" ? [["stop"], ["start", ...forward]] : [[action, ...forward]];
  if (!values.yes) {
    for (const step of steps) console.log(`would run: ${ctl} ${step.join(" ")}`);
    if (values.wait && action !== "stop") {
      console.log(`would wait up to ${String(waitSeconds)}s for ${common.url}/health`);
    }
    console.log("dry run: pass --yes to execute");
    return;
  }
  for (const step of steps) await runCtl(ctl, step);
  if (values.wait && action !== "stop") {
    const health = await waitForHealth(common.url, waitSeconds);
    console.log(formatHealth(health, common.url));
  }
}

async function handleConfig(args: readonly string[], base: LocalCluster): Promise<void> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      ...COMMON_OPTS,
      ...RUNTIME_OPTS,
      lookup: { type: "boolean", default: false },
      "no-lookup": { type: "boolean", default: false },
    },
  });
  if (positionals.length > 0) throw new Misused("config takes flags only, no positional arguments");
  const common = resolveCommon(base, values, 15);
  if (values["default-min-cum-prob"] !== undefined && values["min-cum-prob"] !== undefined) {
    throw new Misused("pass either --default-min-cum-prob or --min-cum-prob, not both");
  }
  const body: JsonObject = {
    ...keyIfDefined(
      "max_concurrency",
      parseBound(values["max-concurrency"], "--max-concurrency", { min: 1, max: 16, integer: true }),
    ),
    ...keyIfDefined(
      "max_batch_size",
      parseBound(values["max-batch-size"], "--max-batch-size", { min: 1, max: 8, integer: true }),
    ),
    ...keyIfDefined(
      "max_ring_inflight",
      parseBound(values["max-ring-inflight"], "--max-ring-inflight", { min: 1, max: 8, integer: true }),
    ),
    ...keyIfDefined(
      "default_min_cum_prob",
      parseBound(values["default-min-cum-prob"] ?? values["min-cum-prob"], "--min-cum-prob", {
        min: 0,
        max: 0.99,
      }),
    ),
    ...keyIfDefined("default_prompt_lookup", resolveLookupFlag(values.lookup, values["no-lookup"])),
  };
  const data =
    Object.keys(body).length === 0
      ? await requestJson({ url: common.url, path: "/health", timeoutMs: common.timeoutMs })
      : await requestJson({ url: common.url, path: "/config", timeoutMs: common.timeoutMs, body });
  const maxConc = numOf(data, "max_concurrency");
  const maxBatch = numOf(data, "max_batch_size");
  const maxInflight = numOf(data, "max_ring_inflight");
  const minProb = numOf(data, "default_min_cum_prob");
  const lookup = boolOf(data, "default_prompt_lookup");
  if (common.json) {
    console.log(
      capturedJsonStringify(
        {
          max_concurrency: maxConc,
          max_batch_size: maxBatch,
          max_ring_inflight: maxInflight,
          default_min_cum_prob: minProb,
          default_prompt_lookup: lookup,
        },
        null,
        2,
      ),
    );
    return;
  }
  console.log(
    `max_concurrency=${String(maxConc)} max_batch_size=${String(maxBatch)} max_ring_inflight=${String(maxInflight)} default_min_cum_prob=${String(minProb)} default_prompt_lookup=${lookup ? "true" : "false"}`,
  );
}

function readPromptArg(positionals: readonly string[]): string {
  const joined = positionals.join(" ").trim();
  if (joined !== "" && joined !== "-") return joined;
  if (runtimeProcess.stdin.isTTY) throw new Misused("chat requires a prompt argument or piped stdin");
  const piped = readFileSync(0, "utf8").trim();
  if (piped === "") throw new Misused("chat prompt is empty");
  return piped;
}

function formatChatMetrics(metrics: JsonObject, wallSec: number, ttftSec?: number): string {
  const parts = [
    `${numOf(metrics, "tok_per_sec").toFixed(2)} tok/s`,
    `${String(numOf(metrics, "generated_tokens"))} tok`,
    `avgK=${numOf(metrics, "avg_draft_k").toFixed(2)}`,
    `acc=${(numOf(metrics, "mtp_accept_rate") * 100).toFixed(1)}%`,
    `pl=${String(numOf(metrics, "prompt_lookup_hits"))}`,
    ...(ttftSec === undefined ? [] : [`ttft=${ttftSec.toFixed(2)}s`]),
    `wall=${wallSec.toFixed(2)}s`,
  ];
  return `[${parts.join(" | ")}]`;
}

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
    const text = await response.text();
    throw new Error(`HTTP ${String(response.status)}: ${text.slice(0, 240)}`);
  }
  const decoder = new TextDecoder();
  let buffer = "";
  let ttftSec: number | undefined;
  let metrics: JsonObject | undefined;
  let done = false;
  const consumeLine = (rawLine: string): void => {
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
    const eventMetrics = asRecord(event.metrics);
    if (eventMetrics !== null) metrics = eventMetrics;
    const choices = Array.isArray(event.choices) ? event.choices : [];
    const delta = asRecord(asRecord(choices[0])?.delta);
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
      consumeLine(rawLine);
      if (done) break;
    }
    if (done) break;
  }
  if (!done) {
    buffer += decoder.decode();
    if (buffer.trim() !== "") consumeLine(buffer);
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
  const decode = parseDecodeFlags(values, 128);
  const messages: JsonValue[] = [
    ...(hasText(values.system) ? [{ role: "system", content: values.system }] : []),
    { role: "user", content: readPromptArg(positionals) },
  ];
  const stream = !common.json && !values["no-stream"];
  const body: JsonObject = {
    model: values.model ?? base.model ?? "inkling-2-mini",
    messages,
    stream,
    ...decodePayload(decode),
  };
  if (stream) {
    await streamChat(common, body, !values["no-metrics"]);
    return;
  }
  const started = performance.now();
  const data = await requestJson({
    url: common.url,
    path: "/v1/chat/completions",
    timeoutMs: common.timeoutMs,
    body,
  });
  if (common.json) {
    console.log(capturedJsonStringify(data, null, 2));
    return;
  }
  const choices = Array.isArray(data.choices) ? data.choices : [];
  const message = asRecord(asRecord(choices[0])?.message);
  console.log(isString(message?.content) ? message.content : "");
  const metrics = asRecord(data.metrics);
  if (!values["no-metrics"] && metrics !== null) {
    console.log(formatChatMetrics(metrics, (performance.now() - started) / 1000));
  }
}

async function runBenchOne(
  common: CommonOptions,
  prompt: string,
  decode: DecodeFlags,
  useChatTemplate: boolean,
): Promise<JsonObject> {
  return await requestJson({
    url: common.url,
    path: "/bench",
    timeoutMs: common.timeoutMs,
    body: { prompt, use_chat_template: useChatTemplate, ...decodePayload(decode) },
  });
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
  const decode = parseDecodeFlags(values, 64);
  const concurrency =
    parseBound(values.concurrency, "--concurrency", { min: 1, max: 16, integer: true }) ?? defaultConcurrency;
  const customPrompt = positionals.join(" ").trim();
  const prompts = Array.from({ length: concurrency }, (_, index) =>
    customPrompt === "" ? (DEFAULT_PROMPTS[index % DEFAULT_PROMPTS.length] ?? PARITY_PROMPT) : customPrompt,
  );
  const started = performance.now();
  const results = await Promise.all(
    prompts.map((prompt) => runBenchOne(common, prompt, decode, !values["no-chat-template"])),
  );
  const wallSec = Math.max(1e-6, (performance.now() - started) / 1000);
  const totalTokens = results.reduce((sum, item) => sum + numOf(item, "generated_tokens"), 0);
  const decAgg = results.reduce((sum, item) => sum + numOf(item, "tok_per_sec"), 0);
  const avgKey = (key: string) => results.reduce((sum, item) => sum + numOf(item, key), 0) / results.length;
  if (common.json) {
    console.log(
      capturedJsonStringify(
        {
          concurrency,
          wall_s: Number(wallSec.toFixed(2)),
          total_tokens: totalTokens,
          wall_agg_tps: Number((totalTokens / wallSec).toFixed(2)),
          decode_agg_tps: Number(decAgg.toFixed(2)),
          mean_user_tps: Number((decAgg / results.length).toFixed(2)),
          results,
        },
        null,
        2,
      ),
    );
    return;
  }
  console.log(
    `conc=${String(concurrency)} wall=${wallSec.toFixed(2)}s | wall_agg=${(totalTokens / wallSec).toFixed(2)} tok/s | decode_agg=${decAgg.toFixed(2)} tok/s (${(decAgg / results.length).toFixed(2)}/user)`,
  );
  console.log(
    `stages: r1=${avgKey("avg_r1_gpu_ms").toFixed(1)}ms r2=${avgKey("avg_r2_gpu_ms").toFixed(1)}ms r3=${avgKey("avg_r3_gpu_ms").toFixed(1)}ms r0=${avgKey("avg_r0_gpu_ms").toFixed(1)}ms mtp=${avgKey("avg_mtp_draft_ms").toFixed(1)}ms net=${avgKey("avg_net_ms").toFixed(1)}ms`,
  );
  for (const [index, item] of results.entries()) {
    console.log(
      `  req[${String(index)}]: ${String(numOf(item, "generated_tokens")).padStart(3)} tok | ${numOf(item, "tok_per_sec").toFixed(2).padStart(5)} tok/s | avgK=${numOf(item, "avg_draft_k").toFixed(2)} acc=${(numOf(item, "mtp_accept_rate") * 100).toFixed(1).padStart(4)}% pl=${String(numOf(item, "prompt_lookup_hits"))} | prefill=${numOf(item, "prefill_ms").toFixed(0)}ms`,
    );
  }
}

function firstTokenDiff(left: readonly number[], right: readonly number[]): number | null {
  const limit = Math.min(left.length, right.length);
  for (let index = 0; index < limit; index += 1) {
    if (left[index] !== right[index]) return index;
  }
  return left.length === right.length ? null : limit;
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

async function handleParity(args: readonly string[], base: LocalCluster): Promise<void> {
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
  if (positionals.length > 0) throw new Misused("parity takes flags only (use --prompt <text>)");
  const common = resolveCommon(base, values, 300);
  const maxTokens = parseBound(values["max-tokens"], "--max-tokens", { min: 1, integer: true }) ?? 48;
  const draftK = parseBound(values["draft-k"], "--draft-k", { min: 1, max: 16, integer: true }) ?? 3;
  const prompt = values.prompt ?? PARITY_PROMPT;
  const baseline = await runBenchOne(
    common,
    prompt,
    benchFlags(maxTokens, 0, undefined, undefined, false),
    true,
  );
  const baseTokens = numsOf(baseline, "tokens");
  const cases = [
    [`fixed K=${String(draftK)} int8`, benchFlags(maxTokens, draftK, 0, false)],
    ["dynK(p=0.25) K<=5", benchFlags(maxTokens, 5, 0.25, false)],
    ["dynK+lookup K<=5", benchFlags(maxTokens, 5, 0.25, true)],
  ] as const;
  const rows: { readonly label: string; readonly diffAt: number | null; readonly result: JsonObject }[] = [];
  for (const [label, flags] of cases) {
    const result = await runBenchOne(common, prompt, flags, true);
    rows.push({ label, diffAt: firstTokenDiff(baseTokens, numsOf(result, "tokens")), result });
  }
  const allMatch = rows.every((row) => row.diffAt === null);
  if (common.json) {
    console.log(
      capturedJsonStringify(
        {
          all_match: allMatch,
          baseline: {
            tok_per_sec: numOf(baseline, "tok_per_sec"),
            generated_tokens: numOf(baseline, "generated_tokens"),
          },
          cases: rows.map(({ label, diffAt, result }) => ({
            label,
            match: diffAt === null,
            first_diff_index: diffAt,
            tok_per_sec: numOf(result, "tok_per_sec"),
            avg_draft_k: numOf(result, "avg_draft_k"),
            mtp_accept_rate: numOf(result, "mtp_accept_rate"),
            prompt_lookup_hits: numOf(result, "prompt_lookup_hits"),
          })),
        },
        null,
        2,
      ),
    );
  } else {
    console.log(
      `[baseline K=0 bf16     ] ${numOf(baseline, "tok_per_sec").toFixed(2).padStart(6)} tok/s | ${String(numOf(baseline, "generated_tokens"))} tok | r2=${numOf(baseline, "avg_r2_gpu_ms").toFixed(1)}ms r3=${numOf(baseline, "avg_r3_gpu_ms").toFixed(1)}ms net=${numOf(baseline, "avg_net_ms").toFixed(1)}ms`,
    );
    for (const { label, diffAt, result } of rows) {
      const status = diffAt === null ? "EXACT MATCH" : `DIFF @ ${String(diffAt)}`;
      console.log(
        `[${label.padEnd(22)}] ${numOf(result, "tok_per_sec").toFixed(2).padStart(6)} tok/s | avgK=${numOf(result, "avg_draft_k").toFixed(2)} acc=${(numOf(result, "mtp_accept_rate") * 100).toFixed(1).padStart(4)}% pl=${String(numOf(result, "prompt_lookup_hits"))} | ${status}`,
      );
    }
  }
  if (!allMatch) runtimeProcess.exitCode = 1;
}

async function handleSweep(args: readonly string[], base: LocalCluster): Promise<void> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: { ...COMMON_OPTS, prompt: { type: "string" }, "max-tokens": { type: "string" } },
  });
  if (positionals.length > 0) throw new Misused("sweep takes flags only (use --prompt <text>)");
  const common = resolveCommon(base, values, 300);
  const maxTokens = parseBound(values["max-tokens"], "--max-tokens", { min: 1, integer: true }) ?? 64;
  const prompt = values.prompt ?? SWEEP_PROMPT;
  const configs = [
    ["K=0 bf16 (base)", benchFlags(maxTokens, 0, undefined, undefined, false)],
    ["fixed K=3 int8", benchFlags(maxTokens, 3, 0, false)],
    ["fixed K=5 int8", benchFlags(maxTokens, 5, 0, false)],
    ["dynK(p=0.25) K<=5", benchFlags(maxTokens, 5, 0.25, false)],
    ["dynK(p=0.35) K<=5", benchFlags(maxTokens, 5, 0.35, false)],
    ["dynK+lookup K<=5", benchFlags(maxTokens, 5, 0.25, true)],
  ] as const;
  const rows: { readonly label: string; readonly same: boolean; readonly result: JsonObject }[] = [];
  let baselineTokens: readonly number[] | undefined;
  for (const [label, flags] of configs) {
    const result = await runBenchOne(common, prompt, flags, true);
    const tokens = numsOf(result, "tokens");
    baselineTokens ??= tokens;
    rows.push({ label, same: firstTokenDiff(baselineTokens, tokens) === null, result });
  }
  if (common.json) {
    console.log(capturedJsonStringify(rows, null, 2));
    return;
  }
  console.log(
    `${"Config".padEnd(20)} | ${"tok/s".padStart(6)} | ${"avgK".padStart(4)} | ${"tok/r".padStart(5)} | ${"acc%".padStart(5)} | ${"pl".padStart(2)} | ${"step".padStart(6)} | ${"r1".padStart(5)} | ${"r2".padStart(5)} | ${"r3".padStart(5)} | ${"r0".padStart(5)} | ${"net".padStart(5)} | ${"mtp".padStart(5)}`,
  );
  console.log("-".repeat(112));
  for (const { label, same, result } of rows) {
    console.log(
      `${label.padEnd(18)} ${same ? "=" : "~"} | ${numOf(result, "tok_per_sec").toFixed(2).padStart(6)} | ${numOf(result, "avg_draft_k").toFixed(2).padStart(4)} | ${numOf(result, "tokens_per_round").toFixed(2).padStart(5)} | ${(numOf(result, "mtp_accept_rate") * 100).toFixed(1).padStart(4)}% | ${String(numOf(result, "prompt_lookup_hits")).padStart(2)} | ${numOf(result, "avg_step_total_ms").toFixed(1).padStart(6)} | ${numOf(result, "avg_r1_gpu_ms").toFixed(1).padStart(5)} | ${numOf(result, "avg_r2_gpu_ms").toFixed(1).padStart(5)} | ${numOf(result, "avg_r3_gpu_ms").toFixed(1).padStart(5)} | ${numOf(result, "avg_r0_gpu_ms").toFixed(1).padStart(5)} | ${numOf(result, "avg_net_ms").toFixed(1).padStart(5)} | ${numOf(result, "avg_mtp_draft_ms").toFixed(1).padStart(5)}`,
    );
  }
}

export async function local(args: readonly string[]): Promise<void> {
  const configured = localClusterForRoot(runtimeProcess.cwd());
  if (configured === undefined) {
    throw new Error("ANA_LOCAL is not configured in .env.runs (.env.runs.example)");
  }
  const [first, ...rest] = args;
  const action: Action =
    first === undefined || first.startsWith("-")
      ? "status"
      : isAction(first)
        ? first
        : (() => {
            throw new Misused(`unknown local action \`${first}\` (expected ${[...ACTIONS].join(", ")})`);
          })();
  const actionArgs = first === undefined || first.startsWith("-") ? args : rest;
  switch (action) {
    case "status":
    case "health": {
      await handleStatusOrHealth(action, actionArgs, configured);
      return;
    }
    case "start":
    case "stop":
    case "restart": {
      await handleLifecycle(action, actionArgs, configured);
      return;
    }
    case "config": {
      await handleConfig(actionArgs, configured);
      return;
    }
    case "chat":
    case "prompt": {
      await handleChat(actionArgs, configured);
      return;
    }
    case "bench": {
      await handleBench(actionArgs, configured, 1);
      return;
    }
    case "conc": {
      await handleBench(actionArgs, configured, 4);
      return;
    }
    case "parity": {
      await handleParity(actionArgs, configured);
      return;
    }
    case "sweep": {
      await handleSweep(actionArgs, configured);
    }
  }
}
