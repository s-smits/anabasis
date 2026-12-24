import { afterAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { parseJsonAs } from "../src/meta/json-runtime.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { capturedExecPath } from "../src/meta/process.ts";
import { dirname, join } from "../src/meta/path.ts";
import { decodeOutput, runSync, runTextSyncOrThrow } from "../src/meta/subprocess.ts";
import { writeReceipt } from "../tools/runs/receipt.ts";
import { logged } from "./helpers/logged.ts";

const REPO = join(import.meta.dir, "..");
const CLI = join(REPO, "tools/runs/cli.ts");
const root = realpathSync(mkdtempSync(join(tmpdir(), "ana-one-host-")));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const home = join(root, "home");
const bin = join(root, "bin");
const clone = join(root, "clone");
const calls = join(root, "ssh-calls");
for (const dir of [home, bin, clone]) mkdirSync(dir, { recursive: true });
writeFileSync(join(bin, "ssh"), `#!/bin/sh\necho "$*" >> "${calls}"\nexit 255\n`);
chmodSync(join(bin, "ssh"), 0o755);
const scrubbed = {
  HOME: home,
  ANA_TEST_TMPDIR: root,
  PATH: `${bin}:${dirname(capturedExecPath)}:/usr/bin:/bin`,
};
for (const args of [
  ["init", "-q", "-b", "main"],
  ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "first"],
]) {
  runTextSyncOrThrow(["git", ...args], { cwd: clone, env: scrubbed });
}

function runs(args: readonly string[], extra: Record<string, string> = {}, before: readonly string[] = []) {
  const { exitCode, stdout, stderr } = runSync([capturedExecPath, ...before, CLI, ...args], {
    cwd: clone,
    env: { ...scrubbed, ...extra },
  });
  return { code: exitCode, out: decodeOutput(stdout), err: decodeOutput(stderr) };
}

const sshAttempts = (): boolean => runSync(["test", "-e", calls]).exitCode === 0;

describe("a clone with no hosts", () => {
  test("every verb a first day reaches stays here and tries no ssh", () => {
    for (const verb of [
      [],
      ["status"],
      ["hosts"],
      ["active"],
      ["catalogue"],
      ["fetch"],
      ["sync"],
      ["sync", "--check"],
      ["alerts"],
    ]) {
      const result = runs(verb);
      expect([verb, result.code, result.err]).toEqual([verb, 0, ""]);
    }
    expect(runs(["active"]).out).toContain("codex");
    expect(runs(["sync", "--yes"]).out).toContain("nothing to do");
    expect(sshAttempts()).toBe(false);
  });

  test("a named fetch that can ask no host refuses, though a copy of that campaign is held", () => {
    const copy = join(clone, "data/runs/peer/held");
    mkdirSync(copy, { recursive: true });
    const opened = logged("2026-11-15T00:00:00.000Z", "campaign.opened", { project: "held" });
    writeFileSync(join(copy, "log.jsonl"), `${JSON.stringify(opened)}\n`);
    try {
      const result = runs(["fetch", "held"]);
      expect([result.code, result.out]).toEqual([1, ""]);
      expect(result.err).toContain("ANA_HOSTS lists no host");
      expect(runs(["fetch"]).code).toBe(0);
    } finally {
      rmSync(join(clone, "data"), { recursive: true, force: true });
    }
    expect(sshAttempts()).toBe(false);
  });

  test("the verbs that read, keep and copy a campaign held here say each thing once", () => {
    const [name, other] = ["held-fresh-1", join(root, "other")];
    const log = join(clone, ".ana/d2", name, "log.jsonl");
    mkdirSync(dirname(log), { recursive: true });
    const said = (kind: string, data: JsonObject) =>
      appendFileSync(log, `${JSON.stringify({ at: new Date().toISOString(), kind, data })}\n`);
    writeReceipt(log, "run-1", {
      at: new Date().toISOString(),
      pid: 1,
      flags: ["--project", "held", "--builder", "claude/claude-opus-5-5"],
      login: "1",
      envFile: null,
      commit: "a".repeat(40),
      dirty: false,
      load: 0,
      cores: 2,
    });
    said("campaign.opened", { project: "held" });
    const answer = (verb: readonly string[]) => {
      const { code, out, err } = runs(verb, { CLAUDE_CODE_OAUTH_TOKEN: "none" });
      expect([verb, code, err]).toEqual([verb, 0, ""]);
      return out;
    };
    expect(JSON.parse(answer(["catalogue"]))).toMatchObject([{ name, path: log, project: "held" }]);
    const alerts = ["alerts", "--state", "held-alerts.json"];
    const pulse = ["pulse", name, "--here", "--ack"];
    expect(answer(alerts)).toContain("first look: recorded 1 run on 1 host");
    const first = answer([...pulse, "none"]);
    expect(first).toContain(name);
    expect(answer([...pulse, "0000"])).toContain(name);
    const [, token = ""] = /^ack ([0-9a-f]+)$/mu.exec(answer([...pulse, "none"])) ?? [];
    expect(answer([...pulse, token])).toBe("");
    said("campaign.ended", { ending: "environment", why: "disabled Claude subscription access" });
    expect(answer(["keep", name, "--here", "--logins", "1"])).toContain("on every login: kept no longer");
    said("campaign.ended", { ending: "cap" });
    writeFileSync(join(dirname(log), "keep.out"), `a look\n${name}: continue on login 2\n`);
    const alerted = answer(alerts);
    expect(alerted).toContain(`${name} (here): ended cap`);
    expect(alerted).toContain("continue on login 2");
    expect(alerted).not.toContain("a look");
    expect(answer(alerts)).toBe("");
    expect(answer([...pulse, "none"])).toContain("cap");
    expect(answer(["replay"])).toContain("1 of 1 logs read");
    expect(answer(["holds", "nowhere", name])).toBe(`${name}\n`);
    expect(answer(["keep", name, "--here"])).toContain("kept no longer");
    runTextSyncOrThrow(["git", "worktree", "add", "-q", "--detach", other], { cwd: clone, env: scrubbed });
    expect(runs(["copy", name, "--to", root, "--yes"]).code).toBe(1);
    answer(["copy", name, "--to", other, "--yes"]);
    expect([existsSync(log), existsSync(join(other, ".ana/d2", name, "log.jsonl"))]).toEqual([false, true]);
    expect(sshAttempts()).toBe(false);
  });

  test("usage reads each login's windows, and its limit headers where the usage page refuses", () => {
    const answers = join(root, "answers.ts");
    writeFileSync(
      answers,
      `const day = new Date(Date.now() + 86_400_000);
globalThis.fetch = async (url, { headers }) => {
  const [login, usage] = [headers.authorization.at(-1), url.endsWith("/usage")];
  if (usage && login === "1") return Response.json({
    five_hour: { utilization: 40, resets_at: new Date(Date.now() + 3_600_000).toISOString() },
    seven_day: { utilization: 60, resets_at: day.toISOString() },
    seven_day_opus: { utilization: 12.4 },
    limits: [{ scope: { model: { display_name: "Large" } }, percent: 7, group: "week" }],
    extra_usage: { is_enabled: true, used_credits: 3, monthly_limit: 50, currency: "EUR" },
  });
  if (usage) return new Response('{"error_code":"busy"}', { status: login === "2" ? 429 : 500 });
  return new Response("", { status: 200, headers: login === "3" ? {} : {
    "anthropic-ratelimit-unified-5h-utilization": "0.2",
    "anthropic-ratelimit-unified-7d-utilization": "1",
    "anthropic-ratelimit-unified-7d-reset": String(Math.round(day.getTime() / 1000)),
    "anthropic-ratelimit-unified-7d-status": "rejected",
  } });
};
`,
    );
    const tokens = Object.fromEntries(["1", "2", "3"].map((n) => [`CLAUDE_CODE_OAUTH_TOKEN${n}`, `t-${n}`]));
    const usage = (...args: string[]) => runs(["usage", ...args], tokens, ["--preload", answers]);
    const read = usage();
    expect([read.code, read.err]).toEqual([0, ""]);
    const [one, two, three] = read.out.split(/^(?=login )/mu);
    for (const fact of ["open", "40%", "60%", "opus week 12%", "Large week 7%", "extra usage 3/50 EUR"]) {
      expect(one).toContain(fact);
    }
    expect(two).toContain("closed until");
    expect(two).toContain("spent");
    expect(three).toContain("HTTP 500 – busy; messages HTTP 200, no rate-limit headers");
    const closed = parseJsonAs<{ login: string }[]>(usage("--json", "--closed").out);
    expect(closed.map(({ login }) => login)).toEqual(["2"]);
    expect(runs(["usage"]).err).toContain("CLAUDE_CODE_OAUTH_TOKEN");
  });
});
