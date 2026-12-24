import { afterAll, describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { Type } from "typebox";
import { antigravityAuthStatus, stageAntigravityHome } from "../src/agent/backends/antigravity-auth.ts";
import type { AntigravityOptions } from "../src/agent/backends/antigravity.ts";
import { claudeExecutable } from "../src/agent/backends/claude.ts";
import { backends } from "../src/agent/backends/models.ts";
import type { AgentSpec } from "../src/agent/session.ts";
import { fromHome } from "../src/examiner/shell.ts";
import { read } from "../src/kernel/log.ts";
import { resetOf } from "../src/kernel/solve.ts";
import { traceOf } from "../src/kernel/trace.ts";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "../src/meta/filesystem.ts";
import { parseJsonAs } from "../src/meta/json-runtime.ts";
import { asRecord, type JsonObject, keyIfDefined, textOf } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { capturedExecPath, runtimeProcess } from "../src/meta/process.ts";
import { join } from "../src/meta/path.ts";
import { hasText } from "../src/meta/text.ts";
import { directCodingTools, installToolCli } from "../src/tools/answer.ts";
import { withEnv } from "./helpers/env.ts";
import { lay } from "./helpers/lay.ts";
import { leftAlive, waitFor } from "./helpers/processes.ts";
import { runSeat } from "./helpers/seat-run.ts";

const root = mkdtempSync(join(tmpdir(), "ana-agy-test-"));
const folder = () => mkdtempSync(join(root, "work-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const PRELUDE = `import { closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const usage = process.argv[2] === "usage";
if (!usage) writeFileSync(import.meta.path + ".args", JSON.stringify(process.argv.slice(2)));
const config = () => JSON.parse(readFileSync(".agents/mcp_config.json", "utf8")).mcpServers;
const post = (method, params, authorization = config().anabasis.headers.Authorization) =>
  fetch(config().anabasis.serverUrl, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
const asked = async (...sent) => (await (await post(...sent)).json()).result;
const call = (name, args = {}) => asked("tools/call", { name, arguments: args });
const tell = (event, body) => console.log(JSON.stringify({ event, [event]: body }));
const done = (response, usage) => tell("result", { status: "SUCCESS", response, usage });
const fails = (error, usage) => tell("result", { status: "ERROR", error, usage });
const record = (value) => writeFileSync(import.meta.path + ".json", JSON.stringify(value));
let input;
const heard = async () => {
  input ??= createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  const line = await input.next();
  return line.done ? "" : JSON.parse(line.value).message.content;
};
`;

let programs = 0;
function agy(body: string): string {
  const name = `agy-${String((programs += 1))}`;
  lay(root, {
    [`${name}.ts`]: PRELUDE + body,
    [name]: [`#!/bin/sh\nexec "${capturedExecPath}" "${join(root, name)}.ts" "$@"\n`, 0o755],
  });
  return join(root, name);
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

async function seat(
  body: string,
  spec: Partial<AgentSpec> = {},
  options: Omit<AntigravityOptions, "executable"> = {},
) {
  const executable = agy(body);
  const cwd = spec.cwd ?? folder();
  const turns: AssistantMessage[] = [];
  const run = await runSeat({ ...neonOf({ executable, ...options }), id: "seat", turns, ...spec, cwd });
  const args = () => parseJsonAs<string[]>(readFileSync(`${executable}.ts.args`, "utf8"));
  return {
    ...run,
    turns,
    cwd,
    args,
    settings: () => asRecord(JSON.parse(args()[args().indexOf("--settings") + 1] ?? "{}")),
    recorded: () => readFileSync(`${executable}.ts.json`, "utf8"),
    said: turns.map(({ content: [first] }) => (first?.type === "text" ? first.text : "")),
    staged: existsSync(join(cwd, ".agents")),
  };
}

const OK = { output: [{ type: "text" as const, text: "ok" }] };
const quick = (name: string, execute: ToolRegistration["execute"] = async () => OK): ToolRegistration => ({
  name,
  description: name,
  parameters: Type.Object({}),
  execute,
});
const submitting = (cwd: string, execute: ToolRegistration["execute"]) =>
  fromHome(cwd, {
    name: "submit",
    description: "Submit answer",
    parameters: Type.Object({ answer: Type.String() }),
    execute,
  });

const told = (...updates: readonly JsonObject[]) =>
  updates.map((update) => `tell("step_update", ${JSON.stringify(update)});\n`).join("");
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
const READY = `console.log(JSON.stringify({ status: "SUCCESS", command: { data: { groups: [] } } }));`;
const denied = (...names: readonly string[]) => names.map((name) => `${name}(*)`);

describe("the Antigravity CLI backend", () => {
  it("refuses raw stream/streamSimple calls so agy never acts as a raw model proxy", async () => {
    const { raw, model } = neonOf({ executable: agy(READY) });
    for (const stream of [raw.stream(model, { messages: [] }), raw.streamSimple(model, { messages: [] })]) {
      const { stopReason, errorMessage } = await stream.result();
      expect(stopReason).toBe("error");
      expect(errorMessage).toContain("never as a raw model proxy");
    }
  });

  it("classifies agy usage --json auth states, and shows the program no other login", async () => {
    const names = Object.keys(runtimeProcess.env).filter((name) =>
      name.startsWith("CLAUDE_CODE_OAUTH_TOKEN"),
    );
    const logins = Object.fromEntries(
      [
        ...names,
        ..."CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN1 ANTHROPIC_API_KEY".split(" "),
        ..."CODEX_AUTH_TOKEN_JSON TAVILY_API_KEY".split(" "),
      ].map((name) => [name, "probe-secret"]),
    );
    const ready = agy(`if (Object.values(process.env).includes("probe-secret")) process.exit(9);\n${READY}`);
    const signedOut = agy(`console.error("Authentication required: please sign in"); process.exit(1);`);
    expect(await withEnv(logins, () => antigravityAuthStatus(ready))).toBe("ready");
    expect(
      [
        signedOut,
        agy(`console.log("not-json"); process.exit(2);`),
        agy(`console.error("model not found"); process.exit(2);`),
        agy(`console.log(JSON.stringify({ status: "ERROR" }));`),
        agy(`${READY} process.exit(3);`),
        join(root, "does-not-exist"),
        null,
      ].map((executable) => antigravityAuthStatus(executable)),
    ).toEqual(["unauthenticated", "invalid", "invalid", "invalid", "invalid", "missing", "missing"]);
    expect((await neonOf({ executable: ready }).raw.getAuth("antigravity"))?.source).toBe("agy");
    expect(await neonOf({ executable: signedOut }).raw.getAuth("antigravity")).toBeUndefined();
  });

  it("lends a seat's home the login folders there are", () => {
    const real = folder();
    const kept = [".gemini/antigravity-cli", ".local/share/keyrings"];
    for (const each of kept) mkdirSync(join(real, each), { recursive: true });
    const home = stageAntigravityHome(real);
    const linked = [...kept, "Library"].map((each) => lstatSync(join(home, each), { throwIfNoEntry: false }));
    expect(linked.map((each) => each?.isSymbolicLink())).toEqual([true, true, undefined]);
    rmSync(home, { recursive: true });
  });
});

describe("the bridge between agy and a seat's tools", () => {
  const MCP = JSON.stringify({ mcpServers: { existing: { serverUrl: "http://127.0.0.1:9" } } });
  const DOT =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const probe = `const { anabasis: bridge, existing } = config();
const facts = {
  existing: existing?.serverUrl,
  eager: bridge.eager,
  stranger: (await post("tools/list", {}, "")).status,
  get: (await fetch(bridge.serverUrl, { headers: { accept: "text/event-stream", ...bridge.headers } })).status,
  listed: (await asked("tools/list", {})).tools.map(({ name }) => name),
  invalid: await call("submit"),
  valid: await call("submit", { answer: { from_file: "ans.txt" } }),
  image: await call("read", { path: "dot.png" }),
  agentMd: readFileSync(".agents/agents/anabasis-seat/agent.md", "utf8"),
  home: process.env.HOME,
  build: process.env.ANA_TOOLCHAIN_BUILD ?? null,
  path: (process.env.PATH ?? "").split(":").slice(0, 2),
  bashEnv: process.env.BASH_ENV,
  viaCli: Bun.which("ana-tool") && Bun.spawnSync(["ana-tool", "echo_args", "--n", "42"]).stdout.toString(),
};
const first = await heard();
tell("init", { model: "gemini-4-neon-xhigh" });
${told(
  uses(1, "ACTIVE", { name: "run_command", parameters: { command: "ls" } }),
  uses(1, "DONE", { name: "run_command", parameters: { command: "ls" }, output: "ok" }),
  uses(2, "DONE", { name: "mcp_anabasis_submit", parameters: { answer: "42" }, output: "dup" }),
  says(3, "ACTIVE", "Step "),
  says(3, "DONE", "one", {
    input_tokens: 1000,
    output_tokens: 200,
    cache_read_tokens: 500,
    thinking_tokens: 80,
  }),
)}
done("Step one", { input_tokens: 1200, output_tokens: 250, cache_read_tokens: 500, thinking_tokens: 100 });
const second = await heard();
done("Step two", { input_tokens: 1500, output_tokens: 300, cache_read_tokens: 700, thinking_tokens: 100 });
record({ ...facts, prompts: [first, second] });`;
  interface Facts {
    readonly home: string;
    readonly agentMd: string;
    readonly image: JsonObject;
  }

  it.each([false, true])("shares one tool tree (overlay %s)", async (overlay) => {
    const [cwd, toolTree, staging, toolBuild] = [folder(), folder(), folder(), folder()];
    lay(toolTree, {
      "env.sh": "export TOOL_ENV=1\n",
      "bin/echo_args": ['#!/bin/sh\nprintf "%s" "$1"\n', 0o755],
    });
    lay(cwd, { "ans.txt": "42", ".agents/mcp_config.json": MCP });
    const parameters = Type.Object({ n: Type.Integer() });
    const own = [{ name: "echo_args", description: "Show arguments.", parameters }];
    const cli = installToolCli(staging, own);
    const log = join(cwd, "log.jsonl");
    const submitted: unknown[] = [];
    const prompts = ["Second prompt"];
    const events: string[] = [];
    const sat = await seat(probe, {
      effort: "xhigh",
      system: "Solve the task carefully.",
      opening: "First prompt",
      cwd,
      toolTree: overlay ? { target: toolTree, lower: "frozen", upper: "private", work: "work" } : toolTree,
      toolCliStaging: staging,
      ...keyIfDefined("toolBuild", overlay ? undefined : toolBuild),
      trace: { log, of: "solve" },
      next: async () => prompts.shift() ?? null,
      onTool: (phase, _callId, name) => {
        events.push(`${phase}:${name}`);
      },
      tools: [
        ...directCodingTools(overlay ? ["read", "bash"] : ["read", "bash", "edit"], undefined, own),
        submitting(cwd, async (given, api) => {
          submitted.push(given);
          api.output("accepted:");
          api.output(new TextEncoder().encode("42"));
          api.diagnostic({ severity: "info", message: "kept" });
          expect(api.retainedOutput().truncated).toBe(false);
          return {
            output: [
              { type: "image", data: "AA==", mimeType: "image/png" },
              { type: "text", text: `${api.retainedOutput().text}\r\n` },
              { type: "text", text: "a line below" },
            ],
          };
        }),
      ],
    });
    expect([sat.cut, sat.crash, submitted]).toEqual([false, null, [{ answer: "42" }]]);
    expect(sat.turns.map(({ usage: { cost: _, ...usage } }) => Object.values(usage))).toEqual([
      [1200, 250, 500, 0, 1950, 100],
      [300, 50, 200, 0, 550, 0],
    ]);
    expect(sat.turns[0]?.responseModel).toBe("gemini-4-neon");
    expect(sat.spent.tokens).toMatchObject({ input: 1500, output: 300, cacheRead: 700 });
    expect(sat.spent.billed).toBeGreaterThan(0);

    const args = sat.args();
    for (const arg of ["--sandbox", "gemini-4-neon-xhigh"]) expect(args).toContain(arg);
    expect(args).not.toContain(staging);
    expect(["--add-dir", toolTree, cli, toolBuild].map((arg) => args.includes(arg))).toEqual(
      Array.from({ length: 4 }, () => !overlay),
    );
    expect(sat.settings()).toMatchObject({
      toolPermission: "proceed-in-sandbox",
      enableTerminalSandbox: true,
      allowNonWorkspaceAccess: false,
      disableSlashCommands: true,
      permissions: {
        allow: ["mcp(anabasis/*)"],
        deny: overlay ? denied("command", "write_file", "read_file") : [],
      },
    });
    expect(sat.settings()?.agentMode).toBe(overlay ? undefined : "accept-edits");

    const facts = parseJsonAs<Facts>(sat.recorded());
    expect(facts).toMatchObject({
      existing: "http://127.0.0.1:9",
      eager: true,
      stranger: 401,
      get: 405,
      listed: overlay ? ["read", "bash", "echo_args", "submit"] : ["echo_args", "submit"],
      invalid: { isError: true },
      valid: {
        isError: false,
        content: [
          { type: "image" },
          { text: "accepted:42\r\n\na line below" },
          { text: "<harness>\n[info] kept\n</harness>" },
        ],
      },
      prompts: ["First prompt", "Second prompt"],
      ...(overlay
        ? { build: null, viaCli: null }
        : {
            build: toolBuild,
            viaCli: '{"n": 42}',
            path: [cli, join(toolTree, "bin")],
            bashEnv: join(toolTree, "env.sh"),
          }),
    });
    expect(facts.home).toContain("ana-agy-home-");
    expect(existsSync(facts.home)).toBe(false);
    expect(facts.agentMd).not.toContain("echo_args");
    expect(facts.agentMd).toContain("Solve the task carefully.");

    expect(events.filter((event) => event === "end:submit")).toHaveLength(2);
    for (const event of ["start:run_command", "end:run_command"]) expect(events).toContain(event);
    const trace = traceOf(read(log), "solve", "seat");
    expect(trace.turns).toHaveLength(2);
    expect(trace.calls.map(({ tool }) => tool).filter((tool) => tool !== "read")).toEqual([
      "submit",
      "submit",
      "run_command",
    ]);
    expect(existsSync(join(cwd, ".agents", "agents"))).toBe(false);
    expect(readFileSync(join(cwd, ".agents", "mcp_config.json"), "utf8")).toBe(MCP);
  });

  it("closes the web to a seat without it, and shows a picture it reads", async () => {
    const cwd = folder();
    lay(cwd, { "dot.png": Buffer.from(DOT, "base64"), "ans.txt": "42" });
    const env = new NodeExecutionEnv({ cwd, shellPath: "/bin/sh" });
    const tools = [...directCodingTools(["read", "bash", "write"]), submitting(cwd, async () => OK)];
    const sat = await seat(probe, { cwd, env, tools, effort: "minimal" }, { webSearch: false });
    const { image, ...facts } = parseJsonAs<Facts>(sat.recorded());
    expect(facts).toMatchObject({ listed: ["read", "bash", "write", "submit"], viaCli: null });
    expect(image.content).toMatchObject([{ type: "image", data: DOT }, { type: "text" }]);
    expect(sat.args()).toContain("gemini-4-neon-low");
    expect(asRecord(sat.settings()?.permissions)?.deny).toEqual(
      denied("command", "write_file", "read_file", "read_url", "execute_url", "download_url"),
    );
  });

  it("shows what a command printed when it fails or prints too much, as Pi does", async () => {
    const cwd = folder();
    const sat = await seat(
      `const answers = [];
for (const command of ["echo seen; exit 3", "echo late; sleep 5", "seq 1 30000"]) {
  const { isError, content } = await call("bash", { command, timeout: 1 });
  answers.push([isError, content.map(({ text }) => text).join("|")]);
}
record(answers);
done("done");`,
      { cwd, env: new NodeExecutionEnv({ cwd }), tools: directCodingTools(["bash"]) },
    );
    expect(sat.crash).toBeNull();
    const [failed, late, long] = parseJsonAs<[boolean, string][]>(sat.recorded());
    expect(failed).toEqual([true, "seen\n|<harness>\n[error] Command exited with code 3\n</harness>"]);
    expect(late).toEqual([true, "late\n|<harness>\n[error] Command timed out after 1 seconds\n</harness>"]);
    expect(long?.[0]).toBe(false);
    expect(long?.[1]).toContain("\n30000\n|<harness>\n[info] Full output: ");
    expect(long?.[1]).toContain("[warn] Output truncated to its end: 28");
    expect(long?.[1].length).toBeLessThan(52_000);
  });

  it("answers one tool call at a time", async () => {
    let [inFlight, most, completed] = [0, 0, 0];
    const slow = quick("slow", async () => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await Bun.sleep(25);
      inFlight -= 1;
      completed += 1;
      return OK;
    });
    const sat = await seat(`await Promise.all([call("slow"), call("slow")]);\ndone("done");`, {
      tools: [slow],
    });
    expect([sat.crash, completed, most]).toEqual([null, 2, 1]);
  });
});

describe("the turns of an agy seat", () => {
  it("logs a nudge as heard while the program reads, and as refused once the seat has ended", async () => {
    const log = join(root, "nudged.jsonl");
    let send = async (_said: string) => {};
    const sending = (words: string) => async () => {
      await send(words);
      return OK;
    };
    const sat = await seat(
      `await heard();
await call("work");
const nudge = await heard();
closeSync(0);
openSync("/dev/null", "r");
await call("deaf");
done(nudge);
process.exit();`,
      {
        trace: { log, of: "build" },
        steer: (given) => {
          send = given;
        },
        tools: [quick("work", sending("Look here")), quick("deaf", sending("No reader"))],
      },
    );
    await send("Too late");
    expect([sat.crash, sat.said.at(-1)]).toEqual([null, "Look here"]);
    expect(
      read(log).flatMap(({ data }) => (data.tool === "steer" ? [[data.text, data.isError]] : [])),
    ).toEqual([
      ["Look here", false],
      ["No reader", true],
      ["Too late", true],
    ]);
  });

  it("records each native step once, and leaves its own tools to the bridge", async () => {
    const log = join(root, "steps.jsonl");
    const viaBridge = (name: string, parameters: JsonObject = {}) => uses(9, "DONE", { name, parameters });
    const events: string[] = [];
    const sat = await seat(
      `for (const name of ["note", "quiet", "refuse", "broken", "absent"])
  if ((await call(name)).isError !== !["note", "quiet"].includes(name)) process.exit(9);
${told(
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
)}done("late");`,
      {
        trace: { log, of: "solve" },
        onTool: (...event) => {
          events.push(event.join(" "));
        },
        tools: [
          quick("note", async () => ({
            output: [{ type: "text", text: "kept" }],
            diagnostics: [{ severity: "info", message: "once" }],
          })),
          quick("quiet", async (_input, api) => {
            api.output("streamed");
            api.diagnostic({ severity: "info", message: "aside" });
            return {};
          }),
          quick("refuse", async () => ({ output: [{ type: "text", text: "no" }], isError: true })),
          quick("broken", async () => {
            throw new Error("gone");
          }),
        ],
      },
    );
    expect(sat.crash).toBeNull();
    expect(sat.turns.map(({ content, usage }) => [content, usage.input])).toEqual([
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

  it("keeps the usage of the result, and starts no native tool, once a tool of ours ends the work", async () => {
    let over = false;
    const events: string[] = [];
    const spec: Partial<AgentSpec> = {
      over: () => over,
      next: async () => "Should never be sent",
      onTool: (phase, _id, name) => {
        events.push(`${phase} ${name}`);
      },
      tools: [
        quick("submit", async () => {
          over = true;
          return OK;
        }),
      ],
    };
    const sat = await seat(
      `await call("submit");
${told(says(1, "DONE", "Submitted."))}
done("Submitted.", { input_tokens: 400, output_tokens: 60, cache_read_tokens: 100, thinking_tokens: 9 });`,
      spec,
    );
    expect([sat.cut, sat.crash, sat.said, sat.staged]).toEqual([false, null, ["Submitted."], false]);
    expect(sat.spent.tokens).toMatchObject({ input: 400, output: 60, cacheRead: 100 });
    expect([sat.turns[0]?.usage.reasoning, sat.settings()?.permissions]).toEqual([
      9,
      { allow: ["mcp(anabasis/*)"], deny: denied("command", "write_file", "read_file") },
    ]);

    [over, events.length] = [false, 0];
    const late = told(uses(1, "ACTIVE", { name: "run_command" }), says(2, "DONE", "more"));
    const ended = await seat(`await call("submit");\n${late}done("late");`, spec);
    expect([ended.crash, events, ended.said]).toEqual([null, ["start submit", "end submit"], []]);
  });

  it.each([
    { most: 1, abort: false, expected: [1, 1] },
    { most: 1, abort: true, expected: [1, 0] },
    { most: 3, abort: false, expected: [2, 1] },
    { most: undefined, abort: false, expected: [2, 1] },
  ])("ends at the last turn it may take, and rests first unless it was stopped: %j", async (given) => {
    const stop = new AbortController();
    let rests = 0;
    const { turns } = await seat(`${told(says(1, "DONE", "one"), says(2, "DONE", "two"))}done("late");`, {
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

  it.each([false, true])("sends the words of a rest before it asks for more (finish %s)", async (finish) => {
    let [finished, rests, asked] = [false, 0, 0];
    const sat = await seat(
      `for (const turn of [1, 2]) {
  const said = await heard();
  if (turn === 1 && ${String(finish)}) await call("finish");
  done(turn + ":" + said);
}`,
      {
        opening: "ask-1",
        over: () => finished,
        afterTools: async () => {
          rests += 1;
          finished &&= rests > 1;
          return rests === 1 ? "ask-2" : null;
        },
        next: async () => {
          asked += 1;
          return null;
        },
        tools: [
          quick("finish", async () => {
            finished = true;
            return OK;
          }),
        ],
      },
    );
    expect([sat.cut, sat.crash, sat.staged, rests, asked]).toEqual([false, null, false, 2, 1]);
    expect(sat.said).toEqual(["1:ask-1", "2:ask-2"]);
  });
});

describe("the limits and stops of an agy seat", () => {
  it.each([
    ["Quota limit exceeded", "2026-12-17T15:04:53.000Z"],
    ["Quota limit exceeded (limit reached|1797552000)", "2026-12-18T00:00:00.000Z"],
    ["The model broke", undefined],
  ])(
    "adds the reset time from agy usage --json to %s alone, asks no more and leaves no folder",
    async (error, reset) => {
      const later = { reset_time: "2027-01-01T00:00:00Z" };
      const spent = (reset_time: string) => ({ remaining_fraction: 0, reset_time });
      const buckets = [
        null,
        later,
        { ...later, remaining_fraction: 0.5 },
        spent("2026-12-17T11:00:00Z"),
        { id: "gemini-4-neon", ...spent("2026-12-17T15:04:53Z") },
        spent("soon"),
      ];
      const groups = [
        { name: "Gemini 4", buckets },
        { name: "Claude", buckets: [spent(later.reset_time)] },
      ];
      let asked = 0;
      const sat = await seat(
        `if (usage) {
  if (process.env.SEAT_LOGIN !== "kept") process.exit(1);
  console.log(${JSON.stringify(JSON.stringify({ status: "SUCCESS", command: { data: { groups } } }))});
  process.exit(0);
}
if (existsSync(".agents/mcp_config.json")) process.exit(7);
rmSync(".agents", { recursive: true });
fails(${JSON.stringify(error)});`,
        {
          tools: [quick("read")],
          next: async () => {
            asked += 1;
            return null;
          },
        },
        { env: { SEAT_LOGIN: "kept" } },
      );
      expect([sat.cut, asked, sat.staged]).toEqual([false, 0, false]);
      expect(sat.crash).toContain(error);
      expect(resetOf(sat.crash ?? "", new Date("2026-12-17T10:00:00Z"))?.toISOString()).toBe(reset);
      expect(sat.settings()?.permissions).toEqual({ deny: denied("command", "write_file") });
    },
  );

  it.each([
    { input: 0, most: 1, reply: true, waits: 1 },
    { input: 0, most: 1, reply: false, waits: 1 },
    { input: 1, most: 1, reply: false, waits: 0 },
    { input: 1, most: 2, reply: true, waits: 1 },
    { input: 1, most: 2, reply: false, waits: 1 },
  ])("handles quota in the same CLI process with %j", async ({ input, most, reply, waits }) => {
    let waited = 0;
    const sat = await seat(
      `await heard();
fails("Quota limit exceeded (limit reached|9999999999)", { input_tokens: ${String(input)} });
const said = await heard();
if (!${String(reply)}) process.exit(0);
done("2:" + said);`,
      { most, waitForProvider: async () => ++waited === 1 },
    );
    expect(waited).toBe(waits);
    expect(sat.turns.map((turn) => turn.usage.input)).toEqual([
      ...(input > 0 ? [input] : []),
      ...(reply ? [0] : []),
    ]);
    if (reply) expect([sat.crash, sat.said.at(-1)]).toEqual([null, "2:Continue."]);
    else expect(sat.crash).toContain(input === 1 ? "Quota limit exceeded" : "before a result");
  });

  it("stops cleanly and reaps the child process when aborted", async () => {
    const pids = join(root, "child.pid");
    const stop = new AbortController();
    const pending = seat(
      `const child = Bun.spawn(["sleep", "60"]);
writeFileSync(${JSON.stringify(pids)}, [process.pid, child.pid].join(" "));
tell("init", { model: "gemini-4-neon-medium" });
setInterval(() => {}, 60_000);`,
      { stops: [stop.signal] },
    );
    await waitFor(() => existsSync(pids) && readFileSync(pids, "utf8") !== "");
    stop.abort();
    const { cut, thrown, staged } = await pending;
    expect([cut, thrown, staged]).toEqual([true, null, false]);
    expect(await leftAlive(readFileSync(pids, "utf8").split(" ").map(Number))).toEqual([]);
  });

  it("does not start agy when a stop comes before it", async () => {
    const stop = new AbortController();
    const marker = join(root, "started");
    const sat = await seat(`writeFileSync(${JSON.stringify(marker)}, "");\ndone("unexpected");`, {
      before: async () => stop.abort(),
      stops: [stop.signal],
    });
    expect([sat.cut, existsSync(marker)]).toEqual([true, false]);
  });
});
