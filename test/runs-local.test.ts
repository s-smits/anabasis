import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { antigravityOptionsOf } from "../src/agent/backends/antigravity.ts";
import { backends, retryPolicy } from "../src/agent/backends/models.ts";
import { freezePrices } from "../src/kernel/meter.ts";
import { sweepOptions } from "../tools/campaign/campaign.ts";
import { modelOf } from "../tools/runs/fresh.ts";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { capturedJsonParse, capturedJsonStringify } from "../src/meta/json-runtime.ts";
import { asRecord, isBoolean, isNumber, isString, type JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { capturedExecPath, capturedSpawn, runtimeProcess } from "../src/meta/process.ts";
import { join } from "../src/meta/path.ts";
import { tavilySearchTools } from "../src/tools/answer.ts";

const REPO = join(import.meta.dir, "..");
const CLI = join(REPO, "tools/runs/cli.ts");

interface RecordedCall {
  readonly method: string;
  readonly path: string;
  readonly body: JsonObject | null;
}

const root = mkdtempSync(join(tmpdir(), "ana-runs-local-"));
const ctlLog = join(root, "ctl.log");
const ctlScript = join(root, "ctl.sh");
mkdirSync(root, { recursive: true });
writeFileSync(
  ctlScript,
  `#!/bin/sh\necho "$*" >> "${ctlLog}"\nif [ "$1" = "status" ]; then echo "ctl-status-ok"; fi\n`,
);
chmodSync(ctlScript, 0o755);

const calls: RecordedCall[] = [];
let healthStatus = "ok";
let parityMismatch = false;
const liveConfig = {
  max_concurrency: 8,
  max_batch_size: 1,
  max_ring_inflight: 8,
  default_min_cum_prob: 0,
  default_prompt_lookup: true,
};

let server: Bun.Server<undefined>;
let baseUrl = "";

function benchPayload(body: JsonObject): JsonObject {
  const draftK = isNumber(body.draft_k) ? body.draft_k : 3;
  const tokens = parityMismatch && draftK > 0 ? [10, 20, 99, 40] : [10, 20, 30, 40];
  return {
    tokens,
    text: "ok",
    prompt_tokens: 12,
    generated_tokens: tokens.length,
    prefill_ms: 42.5,
    decode_ms: 200,
    tok_per_sec: 15,
    rounds: 2,
    tokens_per_round: 2,
    avg_draft_k: draftK,
    mtp_accept_rate: draftK > 0 ? 0.5 : 0,
    prompt_lookup_hits: body.enable_prompt_lookup === true ? 3 : 0,
    avg_step_total_ms: 120,
    avg_r1_gpu_ms: 25,
    avg_r2_gpu_ms: 60,
    avg_r3_gpu_ms: 60,
    avg_r0_gpu_ms: 30,
    avg_net_ms: 15,
    avg_mtp_draft_ms: 20,
  };
}

function streamResponse(): Response {
  const lines = [
    `data: ${capturedJsonStringify({ choices: [{ delta: { role: "assistant" } }] })}\n\n`,
    `data: ${capturedJsonStringify({ choices: [{ delta: { content: "Hel" } }] })}\n\n`,
    `data: ${capturedJsonStringify({ choices: [{ delta: { content: "lo" } }] })}\n\n`,
    `data: ${capturedJsonStringify({
      choices: [{ delta: {}, finish_reason: "stop" }],
      metrics: {
        generated_tokens: 2,
        tok_per_sec: 12.5,
        avg_draft_k: 3,
        mtp_accept_rate: 0.6,
        prompt_lookup_hits: 1,
      },
    })}\n\n`,
    "data: [DONE]\n\n",
  ];
  return new Response(lines.join(""), { headers: { "Content-Type": "text/event-stream" } });
}

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      const raw = request.method === "POST" ? await request.text() : "";
      const body = raw === "" ? null : asRecord(capturedJsonParse(raw));
      calls.push({ method: request.method, path: url.pathname, body });

      if (url.pathname === "/health") {
        return Response.json({
          status: healthStatus,
          version: "v3-split-c",
          model: "test-model",
          mtp_loaded: true,
          streaming: true,
          ring_ping_ms: [12.3, 18.4, 15.1],
          ...liveConfig,
        });
      }
      if (url.pathname === "/config" && body !== null) {
        if (isNumber(body.max_concurrency)) liveConfig.max_concurrency = body.max_concurrency;
        if (isNumber(body.max_batch_size)) liveConfig.max_batch_size = body.max_batch_size;
        if (isNumber(body.max_ring_inflight)) liveConfig.max_ring_inflight = body.max_ring_inflight;
        if (isNumber(body.default_min_cum_prob)) liveConfig.default_min_cum_prob = body.default_min_cum_prob;
        if (isBoolean(body.default_prompt_lookup)) {
          liveConfig.default_prompt_lookup = body.default_prompt_lookup;
        }
        return Response.json(liveConfig);
      }
      if (url.pathname === "/v1/chat/completions" && body !== null) {
        if (body.stream === true) return streamResponse();
        return Response.json({
          id: "chatcmpl-test",
          choices: [{ index: 0, message: { role: "assistant", content: "non-streamed reply" } }],
          metrics: {
            generated_tokens: 4,
            tok_per_sec: 10,
            avg_draft_k: 3,
            mtp_accept_rate: 0.5,
            prompt_lookup_hits: 0,
          },
        });
      }
      if (url.pathname === "/bench" && body !== null) {
        return Response.json(benchPayload(body));
      }
      if (url.pathname === "/tavily" && body !== null) {
        if (body.query === "malformed") return new Response("{");
        if (body.query === "missing") return Response.json({});
        if (body.query === "scalar") return Response.json({ results: "" });
        if (body.query === "invalid") return Response.json({ results: [null, {}, { title: " " }] });
        if (body.query === "partial") {
          return Response.json({ results: [{ title: "One" }, { url: "Two" }, { content: "Three" }] });
        }
        if (body.query === "empty") return Response.json({ results: [] });
        const auth = request.headers.get("authorization");
        if (auth !== "Bearer test-tavily-token") {
          return new Response("unauthorized", { status: 401 });
        }
        return Response.json({
          results: [
            {
              title: "Lock-Free Ring Buffer",
              url: "https://example.org/ring-buffer",
              content: "Single-producer single-consumer circular buffer design.",
            },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  baseUrl = `http://127.0.0.1:${String(server.port)}`;
});

afterAll(async () => {
  await server.stop(true);
  rmSync(root, { recursive: true, force: true });
});

async function runCli(args: readonly string[], anaLocal: string | undefined) {
  const env: Record<string, string | undefined> = {
    ...runtimeProcess.env,
    ANA_HOSTS: "",
    ANA_LOCAL: anaLocal ?? "",
  };
  const child = capturedSpawn([capturedExecPath, CLI, ...args], {
    cwd: REPO,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, out, err };
}

describe("runs local CLI exposure and behaviour", () => {
  test("hides local completely when ANA_LOCAL is unset", async () => {
    const bare = await runCli([], undefined);
    expect(bare.code).toBe(0);
    expect(bare.out).not.toContain("local");

    const allHelp = await runCli(["help", "all"], undefined);
    expect(allHelp.code).toBe(0);
    expect(allHelp.out).not.toContain("local:");

    const direct = await runCli(["local", "health"], undefined);
    expect(direct.code).toBe(1);
    expect(direct.err).toContain("no verb `local`");
  });

  test("rejects malformed ANA_LOCAL configuration", async () => {
    const badJson = await runCli(["local", "health"], "{not-json");
    expect(badJson.code).toBe(1);
    expect(badJson.err).toContain("ANA_LOCAL is not JSON");

    const badUrl = await runCli(["local", "health"], capturedJsonStringify({ url: "ftp://bad" }));
    expect(badUrl.code).toBe(1);
    expect(badUrl.err).toContain("http(s) url");
  });

  test("exposes local in help, health, status and config when ANA_LOCAL is set", async () => {
    const cfg = capturedJsonStringify({ url: baseUrl, ctl: ctlScript });

    const bare = await runCli([], cfg);
    expect(bare.code).toBe(0);
    expect(bare.out).toContain("local");

    const help = await runCli(["local", "--help"], cfg);
    expect(help.code).toBe(0);
    expect(help.out).toContain("--max-ring-inflight");
    expect(help.out).toContain("--no-int8-h");

    const health = await runCli(["local", "health"], cfg);
    expect(health.code).toBe(0);
    expect(health.out).toContain("status:   ok");
    expect(health.out).toContain("test-model");

    const status = await runCli(["local", "status"], cfg);
    expect(status.code).toBe(0);
    expect(status.out).toContain("ctl-status-ok");

    const updated = await runCli(
      [
        "local",
        "config",
        "--max-concurrency",
        "6",
        "--max-batch-size",
        "2",
        "--max-ring-inflight",
        "6",
        "--min-cum-prob",
        "0.25",
        "--no-lookup",
        "--json",
      ],
      cfg,
    );
    expect(updated.code).toBe(0);
    const parsed = asRecord(capturedJsonParse(updated.out));
    expect(parsed).toEqual({
      max_concurrency: 6,
      max_batch_size: 2,
      max_ring_inflight: 6,
      default_min_cum_prob: 0.25,
      default_prompt_lookup: false,
    });

    const conflict = await runCli(["local", "config", "--lookup", "--no-lookup"], cfg);
    expect(conflict.code).toBe(1);
    expect(conflict.err).toContain("either --lookup or --no-lookup");
  });

  test("dry-runs start/stop/restart without --yes and forwards all startup flags with --yes", async () => {
    const cfg = capturedJsonStringify({ url: baseUrl, ctl: ctlScript });
    writeFileSync(ctlLog, "");

    const dry = await runCli(
      ["local", "start", "--max-concurrency", "6", "--max-ring-inflight", "6", "--no-mtp", "--wait"],
      cfg,
    );
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("dry run: pass --yes");
    expect(dry.out).toContain("--max-concurrency 6 --max-ring-inflight 6 --no-mtp");
    expect(readFileSync(ctlLog, "utf8")).toBe("");

    const exec = await runCli(
      [
        "local",
        "restart",
        "--max-concurrency",
        "8",
        "--max-batch-size",
        "1",
        "--max-ring-inflight",
        "8",
        "--default-min-cum-prob",
        "0",
        "--http-port",
        "8126",
        "--wait",
        "--yes",
      ],
      cfg,
    );
    expect(exec.code).toBe(0);
    const lines = readFileSync(ctlLog, "utf8").trim().split("\n");
    expect(lines).toEqual([
      "stop",
      "start --max-concurrency 8 --max-batch-size 1 --max-ring-inflight 8 --default-min-cum-prob 0 --http-port 8126",
    ]);
  });

  test("handles chat (streamed and non-streamed), bench/conc, parity and sweep flags", async () => {
    const cfg = capturedJsonStringify({ url: baseUrl });
    calls.length = 0;

    const streamed = await runCli(
      [
        "local",
        "chat",
        "Say hello",
        "--system",
        "Be brief",
        "--model",
        "custom-id",
        "--max-tokens",
        "32",
        "--temperature",
        "0.2",
        "--draft-k",
        "4",
        "--min-cum-prob",
        "0.1",
        "--no-lookup",
        "--no-int8-h",
      ],
      cfg,
    );
    expect(streamed.code).toBe(0);
    expect(streamed.out).toContain("Hello");
    expect(streamed.out).toContain("12.50 tok/s");
    const chatReq = calls.at(-1)?.body;
    expect(chatReq?.stream).toBe(true);
    expect(chatReq?.model).toBe("custom-id");
    expect(chatReq?.max_tokens).toBe(32);
    expect(chatReq?.temperature).toBe(0.2);
    expect(chatReq?.draft_k).toBe(4);
    expect(chatReq?.min_cum_prob).toBe(0.1);
    expect(chatReq?.enable_prompt_lookup).toBe(false);
    expect(chatReq?.wire_int8).toBe(true);
    expect(chatReq?.wire_int8_h).toBe(false);

    const nonStream = await runCli(
      ["local", "prompt", "Hi", "--no-stream", "--no-int8", "--no-metrics"],
      cfg,
    );
    expect(nonStream.code).toBe(0);
    expect(nonStream.out.trim()).toBe("non-streamed reply");
    expect(calls.at(-1)?.body?.wire_int8).toBe(false);
    expect(calls.at(-1)?.body?.wire_int8_h).toBe(false);

    const conc = await runCli(
      ["local", "conc", "-n", "3", "--max-tokens", "16", "--no-chat-template", "--json"],
      cfg,
    );
    expect(conc.code).toBe(0);
    const concJson = asRecord(capturedJsonParse(conc.out));
    expect(concJson?.concurrency).toBe(3);
    expect(calls.at(-1)?.body?.use_chat_template).toBe(false);

    const spoken = await runCli(["local", "bench", "Hi", "--max-tokens", "16"], cfg);
    expect(spoken.out).toContain("r1=25.0ms r2=60.0ms");

    parityMismatch = false;
    const parityOk = await runCli(["local", "parity", "--max-tokens", "16"], cfg);
    expect(parityOk.code).toBe(0);
    expect(parityOk.out).toContain("EXACT MATCH");

    parityMismatch = true;
    const parityBad = await runCli(["local", "parity", "--max-tokens", "16"], cfg);
    expect(parityBad.code).toBe(1);
    expect(parityBad.out).toContain("DIFF @ 2");
    parityMismatch = false;

    const sweep = await runCli(["local", "sweep", "--max-tokens", "16"], cfg);
    expect(sweep.code).toBe(0);
    expect(sweep.out).toContain("K=0 bf16 (base)");
    expect(sweep.out).toContain("dynK+lookup K<=5");

    healthStatus = "degraded";
    const badHealth = await runCli(["local", "health"], cfg);
    expect(badHealth.code).toBe(1);
    expect(isString(badHealth.out)).toBe(true);
    healthStatus = "ok";
  });

  test("registers local backend only when ANA_LOCAL is configured and executes Tavily web_search", async () => {
    const previous = runtimeProcess.env.ANA_LOCAL;
    const claude = {
      executable: "claude",
      compaction: { window: 200_000 },
      home: root,
      shutdown: AbortSignal.timeout(5000),
    };
    try {
      runtimeProcess.env.ANA_LOCAL = "";
      const withoutLocal = backends({ claude });
      expect(withoutLocal.getModel("local", "inkling-2-mini")).toBeUndefined();

      runtimeProcess.env.ANA_LOCAL = capturedJsonStringify({ url: baseUrl, model: "custom-local-7b" });
      const withCustom = backends({ claude });
      expect(withCustom.getModel("local", "custom-local-7b")?.baseUrl).toBe(`${baseUrl}/v1`);
      expect(await withCustom.getAuth("local")).toMatchObject({ source: "ANA_LOCAL" });
      expect(modelOf("local")).toMatchObject({ id: "local/custom-local-7b", label: "local" });

      runtimeProcess.env.ANA_LOCAL = capturedJsonStringify({ url: baseUrl });
      const withLocal = backends({ claude });
      const model = withLocal.getModel("local", "inkling-2-mini");
      expect(model?.baseUrl).toBe(`${baseUrl}/v1`);
      expect(model?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
      if (model !== undefined) expect(freezePrices([model])["local/inkling-2-mini"]?.input).toBe(0);
      expect(retryPolicy("local").enabled).toBe(true);
    } finally {
      if (previous === undefined) delete runtimeProcess.env.ANA_LOCAL;
      else runtimeProcess.env.ANA_LOCAL = previous;
    }

    const endpoint = `${baseUrl}/tavily`;
    const stubApi = { retainedOutput: () => ({ text: "", truncated: false }) };
    // SAFETY: webSearchTool reads no ToolExecutionApi fields beyond tool()'s retainedOutput fallback.
    const api = stubApi as unknown as ToolExecutionApi;
    const prevTavily = runtimeProcess.env.TAVILY_API_KEY;
    try {
      const search = (query: string, domains: readonly string[] = [], token = "test-tavily-token") => {
        runtimeProcess.env.TAVILY_API_KEY = token;
        const [searchTool] = tavilySearchTools("openai-codex", true, domains, endpoint);
        if (searchTool === undefined) throw new Error("expected web_search tool");
        return searchTool.execute({ query }, api, BACKGROUND_CONTEXT);
      };
      const before = calls.length;
      expect((await search("  ")).isError).toBe(true);
      expect(calls).toHaveLength(before);
      for (const domains of [[], ["hf.co"], ["huggingface.co", "hf.co"]]) {
        const result = await search(" ring buffer ", domains);
        expect(result.isError).toBeUndefined();
        expect(calls.at(-1)?.body).toMatchObject({
          query: "ring buffer",
          max_results: 5,
          include_answer: false,
        });
        expect(calls.at(-1)?.body?.exclude_domains).toEqual(domains.length === 0 ? undefined : domains);
        const out = result.output?.map((part) => (part.type === "text" ? part.text : "")).join("") ?? "";
        expect(out).toContain("Lock-Free Ring Buffer");
        expect(out).toContain("https://example.org/ring-buffer");
      }
      const refused = await search("ring buffer", [], "wrong-token");
      expect(refused.isError).toBe(true);
      expect(capturedJsonStringify(refused.output)).toContain("401");
      expect((await search("empty")).isError).toBeUndefined();
      const partial = (await search("partial")).output
        ?.map((part) => (part.type === "text" ? part.text : ""))
        .join("");
      for (const value of ["One", "Two", "Three"]) expect(partial).toContain(value);
      for (const query of ["malformed", "invalid", "missing", "scalar"])
        expect((await search(query)).isError).toBe(true);
      expect(sweepOptions().antigravity?.webSearch).toBeUndefined();
      expect(antigravityOptionsOf(backends(sweepOptions())).webSearch).toBeUndefined();
      expect(
        antigravityOptionsOf(backends({ claude: sweepOptions().claude, antigravity: { webSearch: false } }))
          .webSearch,
      ).toBe(false);

      runtimeProcess.env.TAVILY_API_KEY = "test-tavily-token";
      expect(tavilySearchTools("openai-codex")).toEqual([]);
      expect(tavilySearchTools("openrouter")).toEqual([]);
      expect(tavilySearchTools("openai-codex", true).map((t) => t.name)).toEqual(["web_search"]);
      expect(tavilySearchTools("openrouter", true).map((t) => t.name)).toEqual(["web_search"]);
      expect(tavilySearchTools("google", true).map((t) => t.name)).toEqual(["web_search"]);
      expect(tavilySearchTools("claude", true)).toEqual([]);
      expect(tavilySearchTools("antigravity", true)).toEqual([]);
      runtimeProcess.env.TAVILY_API_KEY = "   ";
      expect(() => tavilySearchTools("openai-codex", true)).toThrow(/TAVILY_API_KEY/u);
      delete runtimeProcess.env.TAVILY_API_KEY;
      expect(tavilySearchTools("openai-codex")).toEqual([]);
      expect(tavilySearchTools("claude", true)).toEqual([]);
      expect(tavilySearchTools("antigravity", true)).toEqual([]);
      expect(() => tavilySearchTools("openai-codex", true)).toThrow(/TAVILY_API_KEY/u);
    } finally {
      if (prevTavily === undefined) delete runtimeProcess.env.TAVILY_API_KEY;
      else runtimeProcess.env.TAVILY_API_KEY = prevTavily;
    }
  });
});
