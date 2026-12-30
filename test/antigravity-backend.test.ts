import { afterAll, describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { antigravityAuthStatus, stageAntigravityHome } from "../src/agent/backends/antigravity-auth.ts";
import type { AntigravityOptions } from "../src/agent/backends/antigravity.ts";
import { claudeExecutable } from "../src/agent/backends/claude.ts";
import { resetOf } from "../src/kernel/solve.ts";
import { backends } from "../src/agent/backends/models.ts";
import { runAgent } from "../src/agent/session.ts";
import { directCodingTools } from "../src/tools/answer.ts";
import { fromHome } from "../src/examiner/shell.ts";
import { read } from "../src/kernel/log.ts";
import { traceOf } from "../src/kernel/trace.ts";
import {
  asRecord,
  asString,
  isString,
  type JsonObject,
  keyIfDefined,
  textOf,
} from "../src/meta/json-shape.ts";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { parseJsonAs } from "../src/meta/json-runtime.ts";
import { tmpdir } from "../src/meta/os.ts";
import { capturedExecPath, runtimeProcess } from "../src/meta/process.ts";
import { join } from "../src/meta/path.ts";
import { hasText } from "../src/meta/text.ts";
import { leftAlive, waitFor } from "./helpers/processes.ts";
import { lay } from "./helpers/lay.ts";

const root = mkdtempSync(join(tmpdir(), "ana-agy-test-"));
const CLAUDE_TOKENS = [
  ...new Set([
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN1",
    ...Object.keys(runtimeProcess.env).filter((name) => /^CLAUDE_CODE_OAUTH_TOKEN\d+$/u.test(name)),
  ]),
];
const LOGINS = [
  ...CLAUDE_TOKENS,
  "ANTHROPIC_API_KEY",
  "CODEX_AUTH_TOKEN_JSON",
  "TAVILY_API_KEY",
  "HF_TOKEN",
  "GH_TOKEN",
  "EXTRA_PASSWORD",
  "EXTRA_SECRET",
  "GOOGLE_APPLICATION_CREDENTIALS",
];

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function makeFakeAgy(name: string, body: string): string {
  const script = join(root, `${name}.ts`);
  const wrapper = join(root, `${name}.sh`);
  writeFileSync(script, body);
  writeFileSync(
    wrapper,
    `#!/bin/sh\n[ "$1" = usage ] || printf '%s\\n' "$@" > "${script}.args"\nexec "${capturedExecPath}" "${script}" "$@"\n`,
  );
  chmodSync(wrapper, 0o755);
  return wrapper;
}

function permissionsOf(name: string) {
  const args = readFileSync(join(root, `${name}.ts.args`), "utf8").split("\n");
  return asRecord(JSON.parse(args[args.indexOf("--settings") + 1] ?? "{}"))?.permissions;
}

function neonOf(antigravity: AntigravityOptions) {
  const models = backends({
    claude: { executable: claudeExecutable(), compaction: "off", home: root },
    antigravity,
  });
  const model = models.getModel("antigravity", "gemini-4-neon");
  if (model === undefined) throw new Error("missing antigravity/gemini-4-neon");
  return { models: () => models, model, raw: models };
}

const DOT =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const MCP_HELPER = `import { readFileSync } from "node:fs";
import { join } from "node:path";
const mcpCfg = JSON.parse(readFileSync(join(process.cwd(), ".agents", "mcp_config.json"), "utf8"));
const bridge = mcpCfg.mcpServers.anabasis;
const mcpCall = (id, name, args = {}) => fetch(bridge.serverUrl, {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: bridge.headers.Authorization },
  body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
});`;

describe("the Antigravity CLI backend", () => {
  it("refuses raw stream/streamSimple calls so agy never acts as a raw model proxy", async () => {
    const readyCli = makeFakeAgy(
      "proxy-ready",
      `console.log(JSON.stringify({ status: "SUCCESS", command: { data: { groups: [] } } }));`,
    );
    const { raw, model } = neonOf({ executable: readyCli });
    for (const res of [
      await raw.stream(model, { messages: [] }).result(),
      await raw.streamSimple(model, { messages: [] }).result(),
    ]) {
      expect(res.stopReason).toBe("error");
      expect(res.errorMessage).toContain("never as a raw model proxy");
    }
  });

  it("classifies agy usage --json auth states across ready, unauthenticated, invalid, and missing", async () => {
    const readyCli = makeFakeAgy(
      "auth-ready",
      `if (Object.keys(process.env).some((name) => ${JSON.stringify(LOGINS)}.includes(name))) process.exit(9); console.log(JSON.stringify({ status: "SUCCESS", command: { data: { groups: [] } } }));`,
    );
    const unauthCli = makeFakeAgy(
      "auth-unauth",
      `console.error("Authentication required: please sign in"); process.exit(1);`,
    );
    const invalidCli = makeFakeAgy("auth-invalid", `console.log("not-json"); process.exit(2);`);
    const before = LOGINS.map((name) => [name, runtimeProcess.env[name]] as const);
    for (const name of LOGINS) runtimeProcess.env[name] = "probe-secret";
    try {
      expect(antigravityAuthStatus(readyCli)).toBe("ready");
    } finally {
      for (const [name, value] of before) {
        if (value === undefined) Reflect.deleteProperty(runtimeProcess.env, name);
        else runtimeProcess.env[name] = value;
      }
    }
    expect(antigravityAuthStatus(unauthCli)).toBe("unauthenticated");
    expect(antigravityAuthStatus(invalidCli)).toBe("invalid");
    expect(antigravityAuthStatus(join(root, "does-not-exist"))).toBe("missing");
    expect(antigravityAuthStatus(null)).toBe("missing");
    for (const [name, body] of [
      ["auth-odd", `console.error("model not found"); process.exit(2);`],
      ["auth-failed", `console.log(JSON.stringify({ status: "ERROR" }));`],
      ["auth-late", `console.log(JSON.stringify({ status: "SUCCESS" })); process.exit(3);`],
    ] as const)
      expect(antigravityAuthStatus(makeFakeAgy(name, body))).toBe("invalid");

    expect((await neonOf({ executable: readyCli }).raw.getAuth("antigravity"))?.source).toBe("agy");
    expect(await neonOf({ executable: unauthCli }).raw.getAuth("antigravity")).toBeUndefined();
  });

  it("lends a seat's home the login folders there are", () => {
    const real = mkdtempSync(join(root, "home-"));
    const kept = [".gemini/antigravity-cli", ".local/share/keyrings"];
    for (const each of kept) mkdirSync(join(real, each), { recursive: true });
    const home = stageAntigravityHome(real);
    const linked = [...kept, "Library"].map((each) => lstatSync(join(home, each), { throwIfNoEntry: false }));
    expect(linked.map((each) => each?.isSymbolicLink())).toEqual([true, true, undefined]);
    rmSync(home, { recursive: true });
  });

  it.each([false, true])("shares one tool tree (overlay %s)", async (overlay) => {
    const workDir = mkdtempSync(join(root, "work-"));
    const toolTree = mkdtempSync(join(root, "tools-"));
    lay(toolTree, { "bin": null, "env.sh": "export TOOL_ENV=1\n" });
    writeFileSync(join(toolTree, "bin", "echo_args"), '#!/bin/sh\nprintf "%s" "$1"\n', { mode: 0o755 });
    const logPath = join(workDir, "log.jsonl");
    const recordPath = join(root, "captured-run.json");
    lay(workDir, { ".agents": null, "ans.txt": "42" });
    const existingMcp = JSON.stringify({ mcpServers: { existing: { serverUrl: "http://127.0.0.1:9" } } });
    writeFileSync(join(workDir, ".agents", "mcp_config.json"), existingMcp);
    const toolBuild = mkdtempSync(join(root, "build-"));

    const fakeAgy = makeFakeAgy(
      "seat-full",
      `
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const cwd = process.cwd();
const agentMd = readFileSync(join(cwd, ".agents", "agents", "anabasis-seat", "agent.md"), "utf8");
const mcpCfg = JSON.parse(readFileSync(join(cwd, ".agents", "mcp_config.json"), "utf8"));
const bridge = mcpCfg.mcpServers.anabasis;

async function mcpPost(body: unknown, auth?: string) {
  return await fetch(bridge.serverUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(auth === undefined ? {} : { authorization: auth }),
    },
    body: JSON.stringify(body),
  });
}

const unauthStatus = (await mcpPost({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })).status;
const getStatus = (
  await fetch(bridge.serverUrl, {
    method: "GET",
    headers: { accept: "text/event-stream", authorization: bridge.headers.Authorization },
  })
).status;
const listed = await (
  await mcpPost({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, bridge.headers.Authorization)
).json();
const invalidCall = await (
  await mcpPost(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "submit", arguments: {} } },
    bridge.headers.Authorization,
  )
).json();
const validCall = await (
  await mcpPost(
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "submit", arguments: { answer: { from_file: "ans.txt" } } },
    },
    bridge.headers.Authorization,
  )
).json();
const imageCall = await (
  await mcpPost(
    { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "read", arguments: { path: "dot.png" } } },
    bridge.headers.Authorization,
  )
).json();

const lines: string[] = [];
const reader = Bun.stdin.stream().getReader();
const decoder = new TextDecoder();
let buf = "";
async function readLine() {
  for (;;) {
    const nl = buf.indexOf("\\n");
    if (nl !== -1) {
      const out = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      return out;
    }
    const { done, value } = await reader.read();
    if (done) return null;
    buf += decoder.decode(value, { stream: true });
  }
}

const first = JSON.parse((await readLine()) ?? "{}");
lines.push(first.message?.content ?? "");
console.log(JSON.stringify({ event: "init", init: { model: "gemini-4-neon-xhigh" } }));
console.log(
  JSON.stringify({
    event: "step_update",
    step_update: {
      step_index: 1,
      step_type: "tool",
      state: "ACTIVE",
      tool_info: { name: "run_command", parameters: { command: "ls" } },
    },
  }),
);
console.log(
  JSON.stringify({
    event: "step_update",
    step_update: {
      step_index: 1,
      step_type: "tool",
      state: "DONE",
      tool_info: { name: "run_command", parameters: { command: "ls" }, output: "ok" },
    },
  }),
);
console.log(
  JSON.stringify({
    event: "step_update",
    step_update: {
      step_index: 2,
      step_type: "tool",
      state: "DONE",
      tool_info: { name: "mcp_anabasis_submit", parameters: { answer: "42" }, output: "dup" },
    },
  }),
);
console.log(
  JSON.stringify({
    event: "step_update",
    step_update: { step_index: 3, step_type: "agent_response", state: "ACTIVE", text_delta: "Step " },
  }),
);
console.log(
  JSON.stringify({
    event: "step_update",
    step_update: {
      step_index: 3,
      step_type: "agent_response",
      state: "DONE",
      text_delta: "one",
      usage: { input_tokens: 1000, output_tokens: 200, cache_read_tokens: 500, thinking_tokens: 80 },
    },
  }),
);
console.log(
  JSON.stringify({
    event: "result",
    result: {
      status: "SUCCESS",
      response: "Step one",
      usage: { input_tokens: 1200, output_tokens: 250, cache_read_tokens: 500, thinking_tokens: 100 },
    },
  }),
);

const second = JSON.parse((await readLine()) ?? "{}");
lines.push(second.message?.content ?? "");
console.log(
  JSON.stringify({
    event: "result",
    result: {
      status: "SUCCESS",
      response: "Step two",
      usage: { input_tokens: 1500, output_tokens: 300, cache_read_tokens: 700, thinking_tokens: 100 },
    },
  }),
);

writeFileSync(
  ${JSON.stringify(recordPath)},
  JSON.stringify({
    args,
    home: process.env.HOME ?? "",
    build: process.env.ANA_TOOLCHAIN_BUILD ?? null,
    eager: bridge.eager,
    path: process.env.PATH ?? "",
    byName: args.includes(${JSON.stringify(toolTree)}) ? Bun.spawnSync(["echo_args", '{"n": 42}']).stdout.toString() : null,
    bashEnv: process.env.BASH_ENV ?? "",
    agentMd,
    existingKept: mcpCfg.mcpServers.existing?.serverUrl ?? null,
    unauthStatus,
    getStatus,
    listed: listed.result?.tools?.map((t: { name: string }) => t.name) ?? [],
    invalidError: invalidCall.result?.isError ?? false,
    validResult: validCall.result ?? null,
    image: imageCall.result ?? null,
    prompts: lines,
  }),
);
`,
    );

    let submitted: string | null = null;
    let continued = false;
    const turns: AssistantMessage[] = [];
    const toolEvents: string[] = [];
    const run = await runAgent({
      ...neonOf({ executable: fakeAgy }),
      id: "seat-1",
      effort: "xhigh",
      system: "Solve the task carefully.",
      opening: "First prompt",
      cwd: workDir,
      toolTree: overlay ? { target: toolTree, lower: "frozen", upper: "private", work: "work" } : toolTree,
      ...keyIfDefined("toolBuild", overlay ? undefined : toolBuild),
      trace: { log: logPath, of: "solve" },
      turns,
      next: async () => {
        if (continued) return null;
        continued = true;
        return "Second prompt";
      },
      onTool: (phase, _callId, tool) => {
        toolEvents.push(`${phase}:${tool}`);
      },
      tools: [
        ...directCodingTools(overlay ? ["read", "bash"] : ["read", "bash", "edit"]),
        fromHome(workDir, {
          name: "echo_args",
          description: "Show arguments.",
          parameters: Type.Object({ n: Type.Integer() }),
          execute: async () => ({ output: [{ type: "text", text: "ok" }] }),
        }),
        fromHome(workDir, {
          name: "submit",
          description: "Submit answer",
          parameters: Type.Object({ answer: Type.String() }),
          execute: async (input, api) => {
            submitted = asString(asRecord(input)?.answer) ?? "";
            api.output("accepted:");
            api.output(new TextEncoder().encode(submitted));
            api.diagnostic({ severity: "info", message: "kept" });
            return {
              output: [
                { type: "image", data: "AA==", mimeType: "image/png" },
                { type: "text", text: `${api.retainedOutput().text}\r\n` },
              ],
            };
          },
        }),
      ],
      stops: [],
    });

    expect(run.cut).toBe(false);
    expect(run.crash).toBeNull();
    expect(submitted === "42").toBe(true);
    expect(turns).toHaveLength(2);
    expect(turns[0]?.responseModel).toBe("gemini-4-neon");
    expect(turns.map(({ usage: { cost: _, ...usage } }) => Object.values(usage))).toEqual([
      [1200, 250, 500, 0, 1950, 100],
      [300, 50, 200, 0, 550, 0],
    ]);
    expect(run.spent.tokens).toMatchObject({ input: 1500, output: 300, cacheRead: 700 });
    expect(run.spent.billed).toBeGreaterThan(0);

    const captured = asRecord(JSON.parse(readFileSync(recordPath, "utf8")));
    const args = Array.isArray(captured?.args) ? captured.args.filter(isString) : [];
    expect(args).toContain("--sandbox");
    expect(args).toContain("gemini-4-neon-xhigh");
    expect(args.includes("--add-dir")).toBe(!overlay);
    expect(args.includes(toolTree)).toBe(!overlay);
    const settingsIdx = args.indexOf("--settings");
    const settings = asRecord(JSON.parse(args[settingsIdx + 1] ?? "{}"));
    expect(settings).toMatchObject({
      toolPermission: "proceed-in-sandbox",
      enableTerminalSandbox: true,
      allowNonWorkspaceAccess: false,
      disableSlashCommands: true,
    });
    expect(settings?.agentMode).toBe(overlay ? undefined : "accept-edits");
    expect(settings?.permissions).toEqual({
      allow: ["mcp(anabasis/*)"],
      deny: overlay ? ["command(*)", "write_file(*)", "read_file(*)"] : [],
    });
    expect(captured?.eager).toBe(true);
    const isolatedHome = asString(captured?.home) ?? "";
    expect(isolatedHome).toContain("ana-agy-home-");
    expect(existsSync(isolatedHome)).toBe(false);
    expect([captured?.build, args.includes(toolBuild)]).toEqual(overlay ? [null, false] : [toolBuild, true]);
    if (overlay) expect(captured?.byName).toBeNull();
    else {
      expect((asString(captured?.path) ?? "").split(":")[0]).toBe(join(toolTree, "bin"));
      expect(captured?.byName).toBe('{"n": 42}');
      expect(captured?.bashEnv).toBe(join(toolTree, "env.sh"));
    }
    expect(captured?.agentMd).not.toContain("echo_args");
    expect(captured?.agentMd).toContain("Solve the task carefully.");
    expect(captured?.existingKept).toBe("http://127.0.0.1:9");
    expect(captured?.unauthStatus).toBe(401);
    expect(captured?.getStatus).toBe(405);
    expect(captured?.listed).toEqual(
      overlay ? ["read", "bash", "echo_args", "submit"] : ["echo_args", "submit"],
    );
    expect(captured?.invalidError).toBe(true);
    const validResult = asRecord(captured?.validResult);
    expect(validResult?.isError).toBe(false);
    expect(validResult?.content).toMatchObject([
      { type: "image" },
      { text: "accepted:42\r\n" },
      { text: "<harness>\n[info] kept\n</harness>" },
    ]);
    expect(captured?.prompts).toEqual(["First prompt", "Second prompt"]);

    expect(toolEvents.filter((event) => event === "end:submit")).toHaveLength(2);
    expect(toolEvents).toContain("start:run_command");
    expect(toolEvents).toContain("end:run_command");
    const trace = traceOf(read(logPath), "solve", "seat-1");
    expect(trace.turns).toHaveLength(2);
    expect(trace.calls.map(({ tool }) => tool).filter((tool) => tool !== "read")).toEqual([
      "submit",
      "submit",
      "run_command",
    ]);

    expect(existsSync(join(workDir, ".agents", "agents"))).toBe(false);
    expect(readFileSync(join(workDir, ".agents", "mcp_config.json"), "utf8")).toBe(existingMcp);

    writeFileSync(join(workDir, "dot.png"), Buffer.from(DOT, "base64"));
    await runAgent({
      ...neonOf({ executable: fakeAgy, webSearch: false }),
      id: "seat-no-web",
      effort: "minimal",
      system: "Audit.",
      opening: "First prompt",
      cwd: workDir,
      env: new NodeExecutionEnv({ cwd: workDir, shellPath: "/bin/sh" }),
      turns: [],
      tools: [
        ...directCodingTools(["read", "bash", "write"]),
        fromHome(workDir, {
          name: "submit",
          description: "Submit answer",
          parameters: Type.Object({ answer: Type.String() }),
          execute: async () => ({ output: [{ type: "text", text: "ok" }] }),
        }),
      ],
      stops: [],
    });
    const audit = asRecord(JSON.parse(readFileSync(recordPath, "utf8")));
    expect(audit?.listed).toEqual(["read", "bash", "write", "submit"]);
    expect(asRecord(audit?.image)?.content).toMatchObject([{ type: "image", data: DOT }, { type: "text" }]);
    const noWebArgs = audit?.args;
    const noWebList = Array.isArray(noWebArgs) ? noWebArgs.filter(isString) : [];
    expect(noWebList).toContain("gemini-4-neon-low");
    expect(asRecord(permissionsOf("seat-full"))?.deny).toEqual(
      ["command", "write_file", "read_file", "read_url", "execute_url", "download_url"].map((n) => `${n}(*)`),
    );
  });

  it("preserves result.usage when a terminating domain tool flips over() before the result frame", async () => {
    const workDir = mkdtempSync(join(root, "work-over-"));
    const fakeAgy = makeFakeAgy(
      "seat-over",
      `${MCP_HELPER}
await mcpCall(1, "submit", { answer: "done" });
console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 1, step_type: "agent_response", state: "DONE", text_delta: "Submitted." } }));
console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "Submitted.", usage: { input_tokens: 400, output_tokens: 60, cache_read_tokens: 100, thinking_tokens: 9 } } }));`,
    );
    let done = false;
    const turns: AssistantMessage[] = [];
    const run = await runAgent({
      ...neonOf({ executable: fakeAgy }),
      id: "seat-over",
      effort: "medium",
      system: "Submit once.",
      opening: "Go",
      cwd: workDir,
      turns,
      over: () => done,
      next: async () => "Should never be sent",
      tools: [
        {
          name: "submit",
          description: "Submit answer",
          parameters: Type.Object({ answer: Type.String() }),
          execute: async () => {
            done = true;
            return { output: [{ type: "text", text: "ok" }] };
          },
        },
      ],
      stops: [],
    });
    expect([run.cut, run.crash, turns.length, existsSync(join(workDir, ".agents"))]).toEqual([
      false,
      null,
      1,
      false,
    ]);
    expect(run.spent.tokens).toMatchObject({ input: 400, output: 60, cacheRead: 100 });
    expect([turns[0]?.usage.reasoning, permissionsOf("seat-over")]).toEqual([
      9,
      { allow: ["mcp(anabasis/*)"], deny: ["command(*)", "write_file(*)", "read_file(*)"] },
    ]);
  });

  const quick = (name: string, act: () => Promise<void>) => ({
    name,
    description: name,
    parameters: Type.Object({}),
    execute: async () => {
      await act();
      return { output: [{ type: "text" as const, text: "ok" }] };
    },
  });

  it("logs a nudge as heard while the program reads, and as refused once the seat has ended", async () => {
    const log = join(root, "nudged.jsonl");
    const executable = makeFakeAgy(
      "seat-nudged",
      `${MCP_HELPER}
import { closeSync, openSync } from "node:fs";
import { createInterface } from "node:readline";
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
await lines.next();
await mcpCall(1, "work");
const { message } = JSON.parse((await lines.next()).value);
closeSync(0);
openSync("/dev/null", "r");
await mcpCall(2, "deaf");
console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: message.content } }));
process.exit();`,
    );
    let send = async (_said: string) => {};
    const turns: AssistantMessage[] = [];
    const run = await runAgent({
      ...neonOf({ executable }),
      id: "seat-nudged",
      effort: "medium",
      system: "Work.",
      opening: "Go",
      cwd: mkdtempSync(join(root, "work-nudged-")),
      turns,
      trace: { log, of: "build" },
      steer: (given) => {
        send = given;
      },
      tools: [quick("work", async () => send("Look here")), quick("deaf", async () => send("No reader"))],
      stops: [],
    });
    await send("Too late");
    expect([run.crash, turns.at(-1)?.content]).toEqual([null, [{ type: "text", text: "Look here" }]]);
    expect(
      read(log).flatMap(({ data }) => (data.tool === "steer" ? [[data.text, data.isError]] : [])),
    ).toEqual([
      ["Look here", false],
      ["No reader", true],
      ["Too late", true],
    ]);
  });

  const told = (update: JsonObject) => JSON.stringify({ event: "step_update", step_update: update });
  const steps = (name: string, updates: readonly JsonObject[], first = "") =>
    makeFakeAgy(
      name,
      `${first}
process.stdout.write(${JSON.stringify([...updates.map(told), JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "late" } })].join("\n"))});`,
    );
  const says = (step_index: number, state: string, text_delta: string, usage?: JsonObject) => ({
    step_index,
    step_type: "agent_response",
    state,
    text_delta,
    ...keyIfDefined("usage", usage),
  });
  const uses = (step_index: number, state: string, tool_info: JsonObject) => ({
    step_index,
    step_type: "tool",
    state,
    tool_info,
  });

  it("records each native step once, and leaves its own tools to the bridge", async () => {
    const cwd = mkdtempSync(join(root, "work-steps-"));
    const log = join(cwd, "log.jsonl");
    const viaBridge = (name: string, parameters: JsonObject = {}) => uses(9, "DONE", { name, parameters });
    const executable = steps(
      "seat-steps",
      [
        uses(1, "ACTIVE", { name: "run_command" }),
        uses(1, "ACTIVE", { name: "run_command" }),
        uses(2, "DONE", { name: "view_file", error: { code: 5 } }),
        uses(1, "DONE", { name: "run_command", parameters: { command: "ls" }, error: { message: "denied" } }),
        viaBridge("mcp_anabasis_note"),
        viaBridge("mcp__anabasis__note"),
        viaBridge("call_mcp_tool", { ServerName: "anabasis" }),
        viaBridge("call_mcp_tool", { ServerName: "other" }),
        viaBridge("anabasis", { ServerName: "anabasis" }),
        { step_index: 3, step_type: "tool", state: "DONE", tool_name: "older" },
        { step_index: 4, step_type: "thinking", state: "DONE", text_delta: "hidden" },
        says(5, "ACTIVE", "one "),
        says(5, "DONE", "answer"),
        says(6, "DONE", "", { input_tokens: 7 }),
      ],
      `${MCP_HELPER}
for (const [id, name] of ["note", "quiet", "refuse", "broken", "absent"].entries()) {
  const { result } = await (await mcpCall(id, name)).json();
  if (result.isError !== id > 1) process.exit(id + 10);
}`,
    );
    const noting = (name: string, execute: ToolRegistration["execute"]) => ({
      name,
      description: name,
      parameters: Type.Object({}),
      execute,
    });
    const turns: AssistantMessage[] = [];
    const events: string[] = [];
    const run = await runAgent({
      ...neonOf({ executable }),
      id: "seat-steps",
      effort: "medium",
      system: "Work.",
      opening: "Go",
      cwd,
      turns,
      trace: { log, of: "solve" },
      onTool: (...event) => {
        events.push(event.join(" "));
      },
      tools: [
        noting("note", async () => ({
          output: [{ type: "text", text: "kept" }],
          diagnostics: [{ severity: "info", message: "once" }],
        })),
        noting("quiet", async (_input, api) => {
          api.output("streamed");
          api.diagnostic({ severity: "info", message: "aside" });
          return {};
        }),
        noting("refuse", async () => ({ output: [{ type: "text", text: "no" }], isError: true })),
        noting("broken", async () => {
          throw new Error("gone");
        }),
      ],
      stops: [],
    });
    expect(run.crash).toBeNull();
    expect(turns.map(({ content, usage }) => [content, usage.input])).toEqual([
      [[{ type: "text", text: "one answer" }], 0],
      [[], 7],
    ]);
    const calls = read(log).flatMap(({ kind, data }) => (kind === "solve.call" ? [data] : []));
    expect(calls.map(({ tool, args, isError, text }) => [tool, args, isError, text])).toEqual([
      ["note", {}, false, "kept\nonce"],
      ["quiet", {}, false, "streamed\naside"],
      ["refuse", {}, true, "no"],
      ["broken", {}, true, "gone"],
      ["view_file", {}, true, '{"code":5}'],
      ["run_command", { command: "ls" }, true, "denied"],
      ["call_mcp_tool", { ServerName: "other" }, false, ""],
      ["anabasis", { ServerName: "anabasis" }, false, ""],
      ["older", {}, false, ""],
    ]);
    const paired = calls.flatMap(({ toolCallId, tool }) =>
      ["start", "end"].map((phase) => [phase, textOf(toolCallId), textOf(tool)].join(" ")),
    );
    const began = paired.indexOf("start agy-step-1 run_command");
    expect(events).toEqual(
      paired
        .with(began, "")
        .toSpliced(began - 2, 0, paired[began] ?? "")
        .filter(hasText),
    );
  });

  it.each([
    { most: 1, abort: false, expected: [1, 1] },
    { most: 1, abort: true, expected: [1, 0] },
    { most: 3, abort: false, expected: [2, 1] },
    { most: undefined, abort: false, expected: [2, 1] },
  ])("ends at the last turn it may take, and rests first unless it was stopped: %j", async (given) => {
    const stop = new AbortController();
    const turns: AssistantMessage[] = [];
    let rests = 0;
    await runAgent({
      ...neonOf({ executable: steps("seat-most", [says(1, "DONE", "one"), says(2, "DONE", "two")]) }),
      id: "seat-most",
      effort: "medium",
      system: "Work.",
      opening: "Go",
      cwd: mkdtempSync(join(root, "work-most-")),
      turns,
      tools: [],
      ...keyIfDefined("most", given.most),
      onTurn: () => {
        if (given.abort) stop.abort();
      },
      afterTools: async () => {
        rests += 1;
        return null;
      },
      stops: [stop.signal],
    });
    expect([turns.length, rests]).toEqual([...given.expected]);
  });

  it("starts no native tool once its work is over", async () => {
    const events: string[] = [];
    let over = false;
    const turns: AssistantMessage[] = [];
    const run = await runAgent({
      ...neonOf({
        executable: steps(
          "seat-ended",
          [uses(1, "ACTIVE", { name: "run_command" }), says(2, "DONE", "more")],
          `${MCP_HELPER}\nawait mcpCall(1, "submit");`,
        ),
      }),
      id: "seat-ended",
      effort: "medium",
      system: "Work.",
      opening: "Go",
      cwd: mkdtempSync(join(root, "work-ended-")),
      turns,
      over: () => over,
      onTool: (phase, _id, name) => {
        events.push(`${phase} ${name}`);
      },
      tools: [
        {
          name: "submit",
          description: "Submit",
          parameters: Type.Object({}),
          execute: async () => {
            over = true;
            return { output: [{ type: "text", text: "ok" }] };
          },
        },
      ],
      stops: [],
    });
    expect([run.crash, events, turns.length]).toEqual([null, ["start submit", "end submit"], 0]);
  });

  it.each([
    ["Quota limit exceeded", "2026-12-17T15:04:53.000Z"],
    ["Quota limit exceeded (limit reached|1797552000)", "2026-12-18T00:00:00.000Z"],
    ["The model broke", undefined],
  ])(
    "adds the reset time from agy usage --json to %s alone, asks no more and leaves no folder",
    async (error, reset) => {
      const workDir = mkdtempSync(join(root, "work-limit-"));
      const resetIso = "2026-12-17T15:04:53Z";
      const fakeAgy = makeFakeAgy(
        "seat-limit",
        `if (process.argv[2] === "usage") {
  if (process.env.SEAT_LOGIN !== "kept") process.exit(1);
  console.log(JSON.stringify({ status: "SUCCESS", command: { data: { groups: [{ name: "Gemini 4", buckets: [null, { reset_time: "2027-01-01T00:00:00Z" }, { remaining_fraction: 0.5, reset_time: "2027-01-01T00:00:00Z" }, { remaining_fraction: 0, reset_time: "2026-12-17T11:00:00Z" }, { id: "gemini-4-neon", remaining_fraction: 0, reset_time: "${resetIso}" }, { remaining_fraction: 0, reset_time: "soon" }] }, { name: "Claude", buckets: [{ remaining_fraction: 0, reset_time: "2027-01-01T00:00:00Z" }] }] } } }));
  process.exit(0);
}
const { existsSync, rmSync } = require("node:fs");
if (existsSync(${JSON.stringify(join(workDir, ".agents", "mcp_config.json"))})) process.exit(7);
rmSync(${JSON.stringify(join(workDir, ".agents"))}, { recursive: true });
console.log(JSON.stringify({ event: "result", result: { status: "ERROR", error: ${JSON.stringify(error)} } }));`,
      );
      let asked = 0;
      const run = await runAgent({
        ...neonOf({ executable: fakeAgy, env: { SEAT_LOGIN: "kept" } }),
        id: "seat-limit",
        effort: "medium",
        system: "Audit.",
        opening: "Go",
        cwd: workDir,
        turns: [],
        tools: [quick("read", async () => {})],
        next: async () => {
          asked += 1;
          return null;
        },
        stops: [],
      });
      expect([run.cut, asked, existsSync(join(workDir, ".agents"))]).toEqual([false, 0, false]);
      expect(run.crash).toContain(error);
      expect(resetOf(run.crash ?? "", new Date("2026-12-17T10:00:00Z"))?.toISOString()).toBe(reset);
      expect(permissionsOf("seat-limit")).toEqual({ deny: ["command(*)", "write_file(*)"] });
    },
  );

  it.each([
    { input: 0, most: 1, reply: true, waits: 1 },
    { input: 0, most: 1, reply: false, waits: 1 },
    { input: 1, most: 1, reply: false, waits: 0 },
    { input: 1, most: 2, reply: true, waits: 1 },
    { input: 1, most: 2, reply: false, waits: 1 },
  ])("handles quota in the same CLI process with %j", async ({ input, most, reply, waits }) => {
    const executable = makeFakeAgy(
      "seat-wait",
      `import { createInterface } from "node:readline";
let seen = 0;
for await (const line of createInterface({ input: process.stdin })) {
  seen += 1;
  if (seen === 2 && !${String(reply)}) process.exit(0);
  const result = seen === 1
    ? { status: "ERROR", error: "Quota limit exceeded (limit reached|9999999999)", usage: { input_tokens: ${String(input)} } }
    : { status: "SUCCESS", response: String(seen) + ":" + JSON.parse(line).message.content };
  console.log(JSON.stringify({ event: "result", result }));
  if (seen === 2) break;
}`,
    );
    const turns: AssistantMessage[] = [];
    let waited = 0;
    const run = await runAgent({
      ...neonOf({ executable }),
      id: "seat-wait",
      effort: "medium",
      system: "Build.",
      opening: "Begin.",
      cwd: mkdtempSync(join(root, "work-wait-")),
      turns,
      tools: [],
      stops: [],
      most,
      waitForProvider: async () => ++waited === 1,
    });
    expect(waited).toBe(waits);
    expect(turns.map((turn) => turn.usage.input)).toEqual([
      ...(input > 0 ? [input] : []),
      ...(reply ? [0] : []),
    ]);
    if (reply) {
      expect(run.crash).toBeNull();
      expect(turns.at(-1)?.content).toEqual([{ type: "text", text: "2:Continue." }]);
    } else expect(run.crash).toContain(input === 1 ? "Quota limit exceeded" : "before a result");
  });

  it("shows what a command printed when it fails or prints too much, as Pi does", async () => {
    const workDir = mkdtempSync(join(root, "work-"));
    const recordPath = join(workDir, "answers.json");
    const commands = ["echo seen; exit 3", "echo late; sleep 5", "seq 1 30000"];
    const fakeAgy = makeFakeAgy(
      "seat-output",
      `${MCP_HELPER}
import { writeFileSync } from "node:fs";
const answers = [];
for (const [id, command] of ${JSON.stringify(commands)}.entries())
{
  const { result } = await (await mcpCall(id, "bash", { command, timeout: 1 })).json();
  answers.push({ isError: result.isError, text: result.content.map(({ text }) => text).join("|") });
}
writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify(answers));
console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "done" } }));`,
    );
    const run = await runAgent({
      ...neonOf({ executable: fakeAgy }),
      id: "seat-output",
      effort: "high",
      system: "s",
      opening: "go",
      cwd: workDir,
      env: new NodeExecutionEnv({ cwd: workDir }),
      turns: [],
      tools: directCodingTools(["bash"]),
      stops: [],
    });
    expect(run.crash).toBeNull();
    const answers = parseJsonAs<{ isError: boolean; text: string }[]>(readFileSync(recordPath, "utf8"));
    expect(answers.map(({ isError }) => isError)).toEqual([true, true, false]);
    const [failed = "", late = "", long = ""] = answers.map(({ text }) => text);
    expect(failed).toBe("seen\n|<harness>\n[error] Command exited with code 3\n</harness>");
    expect(late).toBe("late\n|<harness>\n[error] Command timed out after 1 seconds\n</harness>");
    expect(long).toContain("\n30000\n|<harness>\n[info] Full output: ");
    expect(long).toContain("[warn] Output truncated to its end: 28");
    expect(long.length).toBeLessThan(52_000);
  });

  it("stops cleanly and reaps the child process when aborted", async () => {
    const workDir = mkdtempSync(join(root, "work-abort-"));
    const pidFile = join(root, "child.pid");
    const fakeAgy = makeFakeAgy(
      "seat-hang",
      `import { writeFileSync } from "node:fs";
const child = Bun.spawn(["sleep", "60"]);
writeFileSync(${JSON.stringify(pidFile)}, [process.pid, child.pid].join(" "));
console.log(JSON.stringify({ event: "init", init: { model: "gemini-4-neon-medium" } }));
setInterval(() => {}, 60_000);
`,
    );
    const stop = new AbortController();
    const pending = runAgent({
      ...neonOf({ executable: fakeAgy }),
      id: "seat-abort",
      effort: "medium",
      system: "Wait.",
      opening: "Go",
      cwd: workDir,
      turns: [],
      tools: [],
      stops: [stop.signal],
    });
    await waitFor(() => existsSync(pidFile));
    stop.abort();
    const run = await pending;
    expect([run.cut, run.thrown, existsSync(join(workDir, ".agents"))]).toEqual([true, null, false]);
    expect(await leftAlive(readFileSync(pidFile, "utf8").split(" ").map(Number))).toEqual([]);
  });

  it("delivers an afterTools wake prompt before falling back to next", async () => {
    const workDir = mkdtempSync(join(root, "work-after-tools-"));
    const fakeAgy = makeFakeAgy(
      "seat-after-tools",
      `import { createInterface } from "node:readline";
console.log(JSON.stringify({ event: "init", init: { model: "gemini-4-neon-medium" } }));
let seen = 0;
for await (const line of createInterface({ input: process.stdin })) {
  seen += 1;
  console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "seen:" + String(seen) + ":" + JSON.parse(line).message.content } }));
  if (seen >= 2) break;
}`,
    );
    const turns: AssistantMessage[] = [];
    let [woken, nextCalls] = [false, 0];
    const run = await runAgent({
      ...neonOf({ executable: fakeAgy }),
      id: "seat-after-tools",
      effort: "medium",
      system: "Rest and wake.",
      opening: "ask-1",
      cwd: workDir,
      turns,
      tools: [],
      stops: [],
      afterTools: async () => {
        if (woken) return null;
        woken = true;
        return "ask-2";
      },
      next: async () => {
        nextCalls += 1;
        return null;
      },
    });
    expect([run.cut, run.crash, nextCalls, existsSync(join(workDir, ".agents"))]).toEqual([
      false,
      null,
      1,
      false,
    ]);
    expect(turns.map((turn) => (turn.content[0]?.type === "text" ? turn.content[0].text : ""))).toEqual([
      "seen:1:ask-1",
      "seen:2:ask-2",
    ]);
  });

  it("runs afterTools before stopped() when a finish tool sets over() before the result frame", async () => {
    const workDir = mkdtempSync(join(root, "work-finish-after-tools-"));
    const fakeAgy = makeFakeAgy(
      "seat-finish-after",
      `import { createInterface } from "node:readline";
${MCP_HELPER}
console.log(JSON.stringify({ event: "init", init: { model: "gemini-4-neon-medium" } }));
let turn = 0;
for await (const line of createInterface({ input: process.stdin })) {
  turn += 1;
  if (turn === 1) await mcpCall(1, "finish");
  console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "turn-" + String(turn) + ":" + JSON.parse(line).message.content } }));
  if (turn >= 2) break;
}`,
    );
    let [finished, afterToolsRuns] = [false, 0];
    const turns: AssistantMessage[] = [];
    const run = await runAgent({
      ...neonOf({ executable: fakeAgy }),
      id: "seat-finish-after",
      effort: "medium",
      system: "Rest after finish.",
      opening: "round-1",
      cwd: workDir,
      turns,
      over: () => finished,
      afterTools: async () => {
        afterToolsRuns += 1;
        finished = afterToolsRuns > 1;
        return afterToolsRuns === 1 ? "round-2" : null;
      },
      tools: [
        {
          name: "finish",
          description: "Finish the pass",
          parameters: Type.Object({}),
          execute: async () => {
            finished = true;
            return { output: [{ type: "text", text: "finished" }] };
          },
        },
      ],
      stops: [],
    });
    expect([run.cut, run.crash, afterToolsRuns]).toEqual([false, null, 2]);
    expect(turns.map((turn) => (turn.content[0]?.type === "text" ? turn.content[0].text : ""))).toEqual([
      "turn-1:round-1",
      "turn-2:round-2",
    ]);
  });

  it("does not spawn agy if shutdown aborts during before(), and serializes concurrent MCP tool calls", async () => {
    const workDir = join(root, "abort-before-work");
    const spawnedMarker = join(root, "abort-before-spawned.txt");
    mkdirSync(workDir, { recursive: true });
    const fakeAbortAgy = makeFakeAgy(
      "abort-before",
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(spawnedMarker)}, "spawned");
console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "unexpected" } }));`,
    );
    const stop = new AbortController();
    const abortedRun = await runAgent({
      ...neonOf({ executable: fakeAbortAgy }),
      id: "seat-abort-before",
      effort: "medium",
      system: "Stop cleanly.",
      opening: "hi",
      cwd: workDir,
      turns: [],
      tools: [],
      before: async () => stop.abort(),
      stops: [stop.signal],
    });
    expect([abortedRun.cut, existsSync(spawnedMarker)]).toEqual([true, false]);

    const parallelWork = join(root, "serial-mcp-work");
    mkdirSync(parallelWork, { recursive: true });
    const fakeParallelAgy = makeFakeAgy(
      "serial-mcp",
      `${MCP_HELPER}
await Promise.all([mcpCall(1, "slow"), mcpCall(2, "slow")]);
console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "done" } }));`,
    );
    let [inFlight, maxInFlight, completed] = [0, 0, 0];
    const serialRun = await runAgent({
      ...neonOf({ executable: fakeParallelAgy }),
      id: "seat-serial-mcp",
      effort: "medium",
      system: "Run slow tool.",
      opening: "go",
      cwd: parallelWork,
      turns: [],
      tools: [
        {
          name: "slow",
          description: "Slow tool",
          parameters: Type.Object({}),
          execute: async () => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await Bun.sleep(25);
            inFlight -= 1;
            completed += 1;
            return { output: [{ type: "text", text: "ok" }] };
          },
        },
      ],
      stops: [],
    });
    expect([serialRun.crash, completed, maxInFlight]).toEqual([null, 2, 1]);

    const lingerWork = join(root, "linger-work");
    mkdirSync(lingerWork, { recursive: true });
    const fakeLingerAgy = makeFakeAgy(
      "linger-after-result",
      `console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "done" } }));
await Bun.sleep(60_000);`,
    );
    const lingerTurns: AssistantMessage[] = [];
    const wall = AbortSignal.timeout(5000);
    const lingerRun = await runAgent({
      ...neonOf({ executable: fakeLingerAgy, quiet: 1000 }),
      id: "seat-linger",
      effort: "medium",
      system: "Finish cleanly.",
      opening: "go",
      cwd: lingerWork,
      turns: lingerTurns,
      tools: [],
      stops: [wall],
    });
    expect([lingerRun.cut, lingerRun.crash, lingerTurns.length]).toEqual([false, null, 1]);
  });
});
