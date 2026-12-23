import { osIsolationSupport } from "./helpers/wall.ts";
import { claimRoot, solveDirs } from "../src/sandbox/policy.ts";
import { describe, expect, it } from "bun:test";
import { fauxProvider } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { ToolDiagnostic, ToolExecutionApi } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { CODING_TOOLS } from "../src/meta/bundle-layout.ts";
import { codingTools, prepareImage } from "../src/tools/answer.ts";
import { type CommandSandbox, sandboxBase } from "../src/tools/command.ts";
import { sandboxedEnv } from "../src/tools/env.ts";
import { waitFor } from "./helpers/processes.ts";

function caller(wall: CommandSandbox, env: ExecutionEnv) {
  const tools = new Map(codingTools(wall, CODING_TOOLS).map((each) => [each.name, each]));
  return async (name: string, args: JsonObject, signal?: AbortSignal) => {
    const each = tools.get(name);
    if (each === undefined) throw new Error(`Missing tool ${name}`);
    let streamed = "";
    const diagnostics: ToolDiagnostic[] = [];
    const api: Pick<
      ToolExecutionApi,
      "env" | "callId" | "output" | "retainedOutput" | "diagnostic" | "agent"
    > = {
      env,
      callId: "call",
      output: (chunk: string | Uint8Array) => {
        streamed += chunk instanceof Uint8Array ? new TextDecoder().decode(chunk) : chunk;
      },
      retainedOutput: () => ({ text: streamed, truncated: false }),
      diagnostic: (note) => {
        diagnostics.push(note);
      },
      agent: async () => ({
        thinkingLevel: "off",
        extensions: [],
        tools: [],
        callable: [],
        deferred: [],
        sections: [],
      }),
    };
    const context = signal === undefined ? BACKGROUND_CONTEXT : withAbortSignal(signal, BACKGROUND_CONTEXT);
    // SAFETY: these tools use only the API subset above; the image lookup returns no model.
    const result = await each.execute(args, api as ToolExecutionApi, context);
    const output =
      result.output?.map((part) => (part.type === "text" ? part.text : `<${part.type}>`)).join("") ??
      streamed;
    return { ...result, text: output, diagnostics: [...diagnostics, ...(result.diagnostics ?? [])] };
  };
}

async function withSeat(
  run: (wall: CommandSandbox, call: ReturnType<typeof caller>, repo: string) => Promise<void>,
) {
  const repo = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-coding-repo-")));
  const dirs = solveDirs(`coding-${crypto.randomUUID()}`);
  const release = await claimRoot(dirs.root);
  let env: ExecutionEnv | undefined;
  try {
    const base = await sandboxBase(dirs, { repoRoot: repo }, "the coding tool test");
    const wall: CommandSandbox = {
      base,
      dirs,
      toolTree: null,
      limits: { shellDefaultSeconds: 1, shellMaxSeconds: 2 },
    };
    env = sandboxedEnv(wall);
    await run(wall, caller(wall, env), repo);
  } finally {
    await env?.cleanup(BACKGROUND_CONTEXT);
    await release();
    rmSync(dirs.host, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
}

async function stopped(path: string) {
  const before = readFileSync(path, "utf8");
  const deadline = performance.now() + 200;
  while (performance.now() < deadline) {
    expect(readFileSync(path, "utf8")).toBe(before);
    await Bun.sleep(10);
  }
}

describe.skipIf(!osIsolationSupport().ok)("the coding tools on the OS wall", () => {
  it("runs Bash and literal file operations in one home while refusing forbidden paths", async () => {
    await withSeat(async (wall, call, repo) => {
      const command = 'a=(x y); [[ $(cat <(echo "${a[1]}")) == y ]] && echo bash-ok';
      const result = await call("bash", { command });
      expect(result.isError === true).toBe(false);
      expect(result.text).toBe("bash-ok\n");

      const secret = join(repo, "canary");
      writeFileSync(secret, "hidden-canary");
      await expect(call("read", { path: secret })).rejects.toThrow();
      const shell = await call("bash", { command: `cat '${secret}'` });
      expect(shell.isError).toBe(true);
      expect(shell.text).not.toContain("hidden-canary");
      await expect(call("write", { path: join(repo, "escape"), content: "bad" })).rejects.toThrow();
      expect(existsSync(join(repo, "escape"))).toBe(false);

      const content = "$(touch escaped)\n`id`\n'; echo injected";
      await call("write", { path: "odd name's.txt", content });
      expect((await call("read", { path: "odd name's.txt" })).text).toBe(content);
      expect(existsSync(join(wall.dirs.home, "escaped"))).toBe(false);
      await expect(call("read", { path: "absent" })).rejects.toMatchObject({ code: "not_found" });
      await expect(call("edit", { path: "absent", edits: [{ oldText: "a", newText: "b" }] })).rejects.toThrow(
        "not_found",
      );
      writeFileSync(join(wall.dirs.home, "large"), Buffer.alloc(16 * 1024 * 1024 + 1));
      await expect(call("read", { path: "large" })).rejects.toThrow("16 MiB");

      writeFileSync(join(wall.dirs.home, "crlf.txt"), "\uFEFFalpha\r\nbeta\r\ngamma\r\n");
      await Promise.all([
        call("edit", { path: "crlf.txt", edits: [{ oldText: "alpha", newText: "ALPHA" }] }),
        call("edit", { path: "crlf.txt", edits: [{ oldText: "gamma", newText: "GAMMA" }] }),
      ]);
      expect(readFileSync(join(wall.dirs.home, "crlf.txt"), "utf8")).toBe("\uFEFFALPHA\r\nbeta\r\nGAMMA\r\n");
    });
  });

  it("ends commands and their children on timeout and abort", async () => {
    await withSeat(async (wall, call) => {
      const command = 'i=0; while :; do i=$((i+1)); echo $i > "$HOME/beat"; echo ready; sleep 0.01; done';
      await expect(call("bash", { command })).rejects.toThrow("timed out");
      await stopped(join(wall.dirs.home, "beat"));
      const cut = [
        [1, "more time to ask for"],
        [2, "the whole 2 s"],
        [3, "3 s is above the 2 s"],
      ] as const;
      await Promise.all(
        cut.map(([timeout, told]) =>
          expect(call("bash", { command: "sleep 9", timeout })).rejects.toThrow(told),
        ),
      );
      const abort = new AbortController();
      const running = call("bash", { command: command.replaceAll("beat", "abort-beat") }, abort.signal);
      const marker = join(wall.dirs.home, "abort-beat");
      await waitFor(() => existsSync(marker));
      abort.abort();
      await expect(running).rejects.toMatchObject({ code: "aborted" });
      await stopped(marker);
    });
  });
});

describe("prepareImage capability and MIME gates", () => {
  it("gates on vision capability, image MIME type, and valid image bytes", async () => {
    const png1x1 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const vision = fauxProvider({ models: [{ id: "vision", input: ["text", "image"] }] }).getModel();
    const textOnly = fauxProvider({ models: [{ id: "text", input: ["text"] }] }).getModel();
    expect(await prepareImage(png1x1, "chart.png", textOnly)).toBeNull();
    expect(await prepareImage(png1x1, "notes.txt", vision)).toBeNull();
    expect(await prepareImage(Buffer.from([0x89, 0x50, 0x4e, 0x47]), "broken.png", vision)).toBeNull();
    expect(await prepareImage(png1x1.subarray(0, 40), "truncated.png", vision)).toBeNull();
    const ok = await prepareImage(png1x1, "chart.png", vision);
    expect(ok).toMatchObject({ type: "image", mimeType: "image/png" });
    expect(ok?.data.length).toBeGreaterThan(0);
    const bigPng = await new Bun.Image(png1x1).resize(2400, 1200).png().bytes();
    const fitted = await prepareImage(bigPng, "big.png", vision);
    expect(fitted).toMatchObject({ type: "image", mimeType: "image/png" });
    const fittedMeta = await new Bun.Image(Buffer.from(fitted?.data ?? "", "base64")).metadata();
    expect([fittedMeta.width, fittedMeta.height]).toEqual([2000, 1000]);
  });
});
