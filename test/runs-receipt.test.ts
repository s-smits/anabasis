import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import type { JsonObject } from "../src/meta/json-shape.ts";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { gitText } from "../src/meta/git.ts";
import { tmpdir } from "../src/meta/os.ts";
import { capturedExecPath, runtimeProcess } from "../src/meta/process.ts";
import { dirname, join } from "../src/meta/path.ts";
import { runTextSyncOrThrow, terminateAndReapProcessGroupId } from "../src/meta/subprocess.ts";
import { append, read, TRACE_KINDS } from "../src/kernel/log.ts";
import {
  activePauseSince,
  hostPython,
  launchOf,
  launchRun,
  ranWith,
  writeReceipt,
} from "../tools/runs/receipt.ts";
import { source } from "../tools/runs/view.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "ana-runs-receipt-")));
const repo = join(root, "repo");
const mechanism = "export const MECHANISM";
afterAll(() => rmSync(root, { recursive: true, force: true }));

let before: string;
let withMechanism: string;

const receiptFor = (commit: string, at = "2026-10-26T00:00:00.000Z") => ({
  at,
  pid: 1,
  flags: [],
  envFile: null,
  commit,
  dirty: false,
  load: 0,
  cores: 1,
});

function campaign(name: string, commits: readonly string[]): void {
  const folder = join(repo, "data", "runs", "here", name);
  mkdirSync(folder, { recursive: true });
  const log = join(folder, "log.jsonl");
  writeFileSync(log, "");
  for (const [index, commit] of commits.entries())
    writeReceipt(log, `run-${String(index + 1)}`, receiptFor(commit));
}

async function selected(...args: string[]) {
  const output: string[] = [];
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const printed = spyOn(console, "log").mockImplementation((text: string) => {
    output.push(text);
  });
  try {
    await source(args);
    expect(errors).not.toHaveBeenCalled();
    return output.join("\n");
  } finally {
    printed.mockRestore();
    errors.mockRestore();
  }
}

beforeAll(() => {
  mkdirSync(join(repo, "src"), { recursive: true });
  gitText(repo, "init", "-q");
  gitText(
    repo,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@t.dev",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "before",
  );
  before = gitText(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "src", "mechanism.ts"), `${mechanism} = 1;\n`);
  gitText(repo, "add", "src");
  gitText(repo, "-c", "user.name=t", "-c", "user.email=t@t.dev", "commit", "-q", "-m", "mechanism");
  withMechanism = gitText(repo, "rev-parse", "HEAD");
  campaign("single", [withMechanism]);
  campaign("repeated", [withMechanism, withMechanism]);
  campaign("mixed", [before, withMechanism]);
  campaign("absent", [before]);
  campaign("unrecorded", []);
  campaign("unknown", ["f".repeat(40)]);
});

describe("run provenance selectors", () => {
  const cwd = process.cwd();
  const peers = Bun.env.ANA_HOSTS;
  beforeAll(() => {
    process.chdir(repo);
    Bun.env.ANA_HOSTS = "[]";
  });
  afterAll(() => {
    process.chdir(cwd);
    if (peers === undefined) delete Bun.env.ANA_HOSTS;
    else Bun.env.ANA_HOSTS = peers;
  });

  it("requires all requested texts and commits even when another selector matches", async () => {
    const log = join(repo, "data", "runs", "here", "single", "log.jsonl");
    expect(ranWith(log, repo, { holds: [before, withMechanism], has: [mechanism] })).toBe(true);
    for (const selectors of [
      ["--holds", withMechanism, "--has", "missing mechanism"],
      ["--has", mechanism, "--has", "missing mechanism"],
      ["--holds", withMechanism, "--holds", "f".repeat(40)],
    ]) {
      expect(await selected(...selectors)).toBe("");
      expect(await selected("single", ...selectors)).toBe("");
    }
  });
});

describe("a launched run", () => {
  it("records the Python its checks would find, and none where a folder holds none", () => {
    const python = Bun.which("python3") ?? "/usr/bin/python3";
    const [, version] = /Python (\S+)/u.exec(runTextSyncOrThrow([python, "--version"])) ?? [];
    expect(hostPython([root, dirname(python)])?.version).toBe(version ?? "");
    expect(hostPython([root])).toBeNull();
  });

  it("runs in a process group of its own, its output named for the log's next run", async () => {
    campaign("launched", ["c1"]);
    const log = join(repo, "data", "runs", "here", "launched", "log.jsonl");
    const { pid, err } = await launchRun([capturedExecPath, "--eval=setTimeout(()=>{},3e4)"], log, {
      cwd: root,
      env: runtimeProcess.env,
    });
    try {
      expect(err).toBe(join(repo, "data", "runs", "here", "launched", "launch-run-2.err"));
      expect(runTextSyncOrThrow(["ps", "-o", "pgid=", "-p", String(pid)]).trim()).toBe(String(pid));
    } finally {
      expect(await terminateAndReapProcessGroupId(pid)).toBe(true);
    }

    const secretDir = join(repo, "data", "runs", "here", "secret-stdin");
    mkdirSync(secretDir, { recursive: true });
    const secretLog = join(secretDir, "log.jsonl");
    const delivered = join(secretDir, "seen.json");
    const token = "fake-oauth-stdin-canary";
    const secondFake = "fake-login2-stdin-canary";
    const codexJson = '{"refresh":"fake-codex-json-canary"}';
    const script = `import { writeFileSync } from "node:fs";
import { loadSecretStdin } from ${JSON.stringify(join(import.meta.dir, "..", "src", "meta", "subprocess.ts"))};
const before = [process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null, process.env.CLAUDE_CODE_OAUTH_TOKEN2 ?? null, process.env.CODEX_AUTH_TOKEN_JSON ?? null];
loadSecretStdin();
writeFileSync(${JSON.stringify(delivered)}, JSON.stringify({ before, after: [process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null, process.env.CLAUDE_CODE_OAUTH_TOKEN2 ?? null, process.env.CODEX_AUTH_TOKEN_JSON ?? null], keep: process.env.ANA_LOGIN ?? null }));
`;
    const launched = await launchRun([capturedExecPath, "-e", script], secretLog, {
      cwd: root,
      env: {
        PATH: runtimeProcess.env.PATH,
        ANA_LOGIN: "2",
        ANA_SECRET_STDIN: "1",
        CLAUDE_CODE_OAUTH_TOKEN: token,
        CLAUDE_CODE_OAUTH_TOKEN2: secondFake,
        CODEX_AUTH_TOKEN_JSON: codexJson,
      },
      secretStdin: true,
    });
    const deadline = performance.now() + 5000;
    while (!existsSync(delivered) && performance.now() < deadline) await Bun.sleep(20);
    expect(existsSync(delivered)).toBe(true);
    expect(JSON.parse(readFileSync(delivered, "utf8"))).toEqual({
      before: [null, null, null],
      after: [token, secondFake, codexJson],
      keep: "2",
    });
    await terminateAndReapProcessGroupId(launched.pid);
    await expect(
      launchRun(["/nonexistent-anabasis-binary"], secretLog, {
        cwd: root,
        env: { PATH: runtimeProcess.env.PATH },
        secretStdin: true,
      }),
    ).rejects.toThrow();
  });

  it("aligns filtered pause indices after relaunch and names the project of a run", () => {
    const dir = join(repo, "data", "runs", "here", "pause-align");
    mkdirSync(dir, { recursive: true });
    const log = join(dir, "log.jsonl");
    const row = (sec: number, kind: string, data: JsonObject) =>
      JSON.stringify({ at: `2026-12-20T00:00:${String(sec).padStart(2, "0")}.000Z`, kind, data });
    const lines = [
      row(0, "campaign.opened", { brief: "b", checks: "c", project: "buffer" }),
      ...Array.from({ length: 6 }, (_, i) => row(i + 1, "solve.call", { solve: "s-1", tool: "bash" })),
      row(10, "campaign.word", { word: "pause", why: "before relaunch" }),
      row(15, "campaign.opened", { brief: "b", checks: "c", project: "buffer" }),
      row(25, "solve.call", { solve: "s-2", tool: "bash" }),
    ];
    writeFileSync(log, `${lines.join("\n")}\n`);
    const now = Date.parse("2026-12-20T00:00:30.000Z");
    for (const second of ["26", "20"]) {
      writeReceipt(log, "run-1", receiptFor(withMechanism, `2026-12-20T00:00:${second}.000Z`));
      for (const ev of [read(log), read(log, TRACE_KINDS)])
        expect(activePauseSince(ev, launchOf(log, ev).index, now)).toBeNull();
    }
    append(log, "campaign.word", { word: "pause", why: "after relaunch" });
    for (const ev of [read(log), read(log, TRACE_KINDS)])
      expect(activePauseSince(ev, launchOf(log, ev).index, Date.now())?.event.data.why).toBe(
        "after relaunch",
      );
  });
});
