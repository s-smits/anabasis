// Command fakes for the host boundary. They run only under a temporary fixture's PATH and never
// contact ssh, rsync, a provider or a real repository. Each call leaves its arguments as evidence.
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "../../src/meta/filesystem.ts";
import { parseJsonAs } from "../../src/meta/json-runtime.ts";
import { tmpdir } from "../../src/meta/os.ts";
import { join } from "../../src/meta/path.ts";
import { capturedExecPath, capturedSpawn, processAnswers, runtimeProcess } from "../../src/meta/process.ts";
import { decodeOutput, runSync } from "../../src/meta/subprocess.ts";

const COMMIT = "a".repeat(40);
const REPO = join(import.meta.dir, "../..");

// A file `NAME` in `FAKE_NOW`, once written, stands for the variable at later calls, since a verb's
// child sees no change to the verb's environment.
const RECORD = `import { appendFileSync, existsSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const fake = (name) => existsSync(process.env.FAKE_NOW + "/" + name) ? readFileSync(process.env.FAKE_NOW + "/" + name, "utf8") : process.env[name];
appendFileSync(process.env.FAKE_CALLS, JSON.stringify({tool: process.argv[1].split("/").at(-1), args}) + "\\n");`;

const SCRIPTS = {
  "ssh": `${RECORD}
const script = args.at(-1);
const peer = JSON.parse(process.env.FAKE_FLEET ?? "{}")[args.at(-2)] ?? {};
if (fake("FAKE_OFFLINE") === "1" || peer.offline) process.exit(255);
if (peer.timeout && script.includes("ANA_HOP")) await Bun.sleep(50000);
if (peer.freshExit && script.includes("ANA_HOP") && script.includes("fresh")) process.exit(peer.freshExit);
if (peer.controller && script.includes("ana-code") && !script.includes("ANA_HOP")) { console.log(process.env.FAKE_PREPARED); process.exit(0); }
if (peer.active !== undefined && peer.execute && script.includes("'active'")) { console.log(peer.active); process.exit(0); }
if (peer.alerts !== undefined && script.includes("'alerts'")) { console.log(peer.alerts); process.exit(0); }
if (process.env.FAKE_EXECUTE === "1" || peer.execute || script.includes("rm -rf -- ") || (process.env.FAKE_PREPARE_EXECUTE === "1" && !script.includes("ANA_HOP"))) {
  const env = {...process.env, ...(peer.env ?? {})};
  const child = Bun.spawn(["sh", "-c", script], {env, stdout:"inherit", stderr:"inherit"});
  process.exit(await child.exited);
}
if (script.includes("--health")) console.log(JSON.stringify(peer.health ?? JSON.parse(process.env.FAKE_HEALTH ?? "null")));
else if (script.includes("catalogue")) console.log(JSON.stringify((peer.catalogue ?? JSON.parse(process.env.FAKE_CATALOGUE ?? "[]")).map((run) => ({open:false,stderr:null,...run}))));
else if (script.includes("active")) console.log(script.includes("--login") ? peer.loginPresent ?? process.env.FAKE_LOGIN_PRESENT ?? "true" : JSON.stringify(peer.active ?? JSON.parse(fake("FAKE_ACTIVE") ?? "[]")));
else if (script.includes("pulse")) console.log(peer.pulse ?? "◆ reported step");
else if (script.includes("find . ") && process.env.FAKE_LISTED === "1") process.exit(await Bun.spawn(["sh", "-c", script], {stdout:"inherit", stderr:"inherit"}).exited);
else if (script.includes("find . ")) process.stdout.write((process.env.FAKE_FILES ?? "").replaceAll("\\n", "\\0"));
else if (script.includes("holds")) console.log((peer.holds ?? [process.env.FAKE_HOLDS ?? ""]).join("\\n"));
else if (script.includes("status") && script.includes("ANA_HOP")) console.log(peer.status ?? "no local runs");
else console.log(process.env.FAKE_PREPARED);`,
  "rsync": `${RECORD}
import { mkdirSync, writeFileSync } from "node:fs";
const source = args.at(-2);
const remote = source.includes(":");
const quoted = remote ? source.split(":").slice(1).join(":").slice(0,-1) : "";
const from = remote ? quoted.slice(1,-1).replaceAll("'\\\\''", "'") : source;
const target = args.at(-1);
const into = target.includes(":") ? target.split(":").slice(1).join(":").replace(/\\/$/, "").slice(1,-1) + "/" : target;
const left = args.filter((arg) => arg.startsWith("--exclude=/") && arg !== "--exclude=/*");
if (args.includes("-n")) { const real = Bun.spawnSync(["/usr/bin/rsync", "-a", "-n", "-c", "--itemize-changes", ...left, from + "/", into], {env: {...process.env, PATH: "/usr/bin:/bin"}}); process.stdout.write(real.stdout); process.exit(real.exitCode); }
if (process.env.FAKE_TRANSFER_FAIL === "1" || (process.env.FAKE_TRANSFER_FAIL_FROM !== undefined && from.includes(process.env.FAKE_TRANSFER_FAIL_FROM))) { mkdirSync(into, {recursive: true}); writeFileSync(into + "log.jsonl", "partial"); process.exit(23); }
mkdirSync(into, {recursive: true}); const copied = Bun.spawnSync(["/usr/bin/rsync", "-a", ...args.filter((arg) => arg.startsWith("--include=") || arg.startsWith("--exclude=")), from + "/", into], {env: {...process.env, PATH: "/usr/bin:/bin"}}); process.stderr.write(copied.stderr); process.exit(copied.exitCode);`,
  // A written `FAKE_FETCH_STARTS` names a log that gains a comparison's start at the next fetch alone.
  "git": `${RECORD}
import { mkdirSync, rmSync } from "node:fs";
if (args.includes("fetch")) {
  const moving = fake("FAKE_FETCH_STARTS");
  if (moving !== undefined) rmSync(process.env.FAKE_NOW + "/FAKE_FETCH_STARTS");
  if (moving !== undefined) (await import(process.env.FAKE_REPO + "/src/kernel/log.ts")).append(moving, "comparison.started", { session: "g-2" });
  process.exit(process.env.FAKE_FETCH_FAIL === "1" ? 1 : 0);
}
if (args.includes("merge-base") || args.includes("for-each-ref")) console.log(process.env.FAKE_ANCESTOR ?? process.env.FAKE_COMMIT);
else if (args.includes("rev-parse")) console.log(args.includes("--git-common-dir") ? process.env.FAKE_GIT : args.includes("--show-toplevel") ? process.env.FAKE_MAIN : args.includes("--verify") && process.env.FAKE_AT !== undefined ? process.env.FAKE_AT : args.includes("-C") ? process.env.FAKE_COMMIT : process.env.FAKE_REMOTE_COMMIT ?? process.env.FAKE_COMMIT);
else if (args.includes("status")) console.log(fake("FAKE_DIRTY") ?? "");
else if (args.includes("branch")) console.log(process.env.FAKE_UNPUBLISHED === "1" ? "" : "origin/main");
else if (args.includes("ls-remote")) console.log(process.env.FAKE_TAGGED === "1" ? process.env.FAKE_COMMIT + "\\trefs/tags/run/r/1" : "");
else if (args.includes("worktree") && args.includes("list")) console.log("worktree " + process.env.FAKE_MAIN);
else if (args.includes("worktree") && args.includes("add")) mkdirSync(args.at(-2), {recursive: true});
else if (args.includes("worktree") && args.includes("remove")) rmSync(args.at(-1), {recursive: true, force: true});`,
  "ps": `${RECORD}\nif (process.env.FAKE_PS_FAIL === "1") process.exit(1); console.log(JSON.parse(process.env.FAKE_PS_TABLE ?? "{}")[args.join(" ")] ?? fake("FAKE_PS") ?? "");`,
  "lsof": `${RECORD}\nconsole.log(process.env.FAKE_CWDS ?? "");`,
  "host-bun": `${RECORD}
import { mkdirSync } from "node:fs";
if (args.includes("install")) {
  if (process.env.FAKE_INSTALL_DELAY) await Bun.sleep(Number(process.env.FAKE_INSTALL_DELAY));
  mkdirSync("node_modules", {recursive: true});
}
else if (args.includes("-e")) {
  const child = Bun.spawn([process.execPath, ...args], {env:process.env,stdin:"ignore",stdout:"inherit",stderr:"inherit"});
  process.exit(await child.exited);
}
else if (process.env.ANA_HOP !== "1") process.exit(5);
else if (process.env.FAKE_RUN_CLI === "1") {
  const start = args.findIndex((arg) => arg.startsWith("tools/") || arg.startsWith(".claude/"));
  const child = Bun.spawn([process.execPath, process.env.FAKE_REPO + "/" + args[start], ...args.slice(start+1)], {env:process.env,stdin:"ignore",stdout:"inherit",stderr:"inherit"});
  process.exit(await child.exited);
}
process.exit(process.env.FAKE_INSTALL_FAIL === "1" && args.includes("install") ? 1 : 0);`,
};

export function fakeHosts() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ana-fake-hosts-")));
  const bin = join(root, "bin");
  const main = join(root, "main");
  const calls = join(root, "calls.jsonl");
  mkdirSync(bin);
  mkdirSync(main);
  mkdirSync(join(root, "git"));
  mkdirSync(join(root, "now"));
  const executable = (name: string, body: string) => {
    const path = join(bin, name);
    writeFileSync(path, `#!${capturedExecPath}\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  };
  for (const [name, body] of Object.entries(SCRIPTS)) executable(name, body);
  const hostBun = join(bin, "host-bun");
  const shell = join(bin, "host-shell");
  writeFileSync(shell, '#!/bin/sh\nshift\nexec /bin/sh -c "$1"\n');
  chmodSync(shell, 0o755);
  const host = { name: "runner", ssh: "fake-runner", tree: main, bun: hostBun, capacity: 2 };
  const env = {
    PATH: `${bin}:/usr/bin:/bin`,
    SHELL: shell,
    ANA_HOSTS: JSON.stringify([host]),
    FAKE_CALLS: calls,
    FAKE_REPO: REPO,
    FAKE_MAIN: main,
    FAKE_GIT: join(root, "git"),
    FAKE_COMMIT: COMMIT,
    FAKE_PREPARED: join(root, "prepared"),
    FAKE_NOW: join(root, "now"),
    // A child's own temporary root, as the suite gives each test file, so a sweep under test cannot
    // release the machine's real seat roots.
    ANA_TEST_TMPDIR: root,
  };
  let nextDriver = 0;
  const run = (code: string, extra: Record<string, string> = {}) => {
    const driver = join(root, `driver-${String(nextDriver++)}.ts`);
    writeFileSync(driver, code.replaceAll("REPOSITORY/", `${REPO}/`));
    const result = runSync([capturedExecPath, driver], { cwd: main, env: { ...env, ...extra } });
    return { code: result.exitCode, out: decodeOutput(result.stdout), err: decodeOutput(result.stderr) };
  };
  const spawnAsync = async (cmd: readonly string[], extra: Record<string, string> = {}) => {
    const child = capturedSpawn([...cmd], {
      cwd: main,
      env: { ...env, ...extra },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { code, out, err };
  };
  const runAsync = (code: string, extra: Record<string, string> = {}) => {
    const driver = join(root, `driver-${String(nextDriver++)}.ts`);
    writeFileSync(driver, code.replaceAll("REPOSITORY/", `${REPO}/`));
    return spawnAsync([capturedExecPath, driver], extra);
  };
  const runScript = (script: string, args: readonly string[], extra: Record<string, string> = {}) => {
    const result = runSync([capturedExecPath, join(REPO, script), ...args], {
      cwd: main,
      env: { ...env, ...extra },
    });
    return { code: result.exitCode, out: decodeOutput(result.stdout), err: decodeOutput(result.stderr) };
  };
  const runScriptAsync = (script: string, args: readonly string[], extra: Record<string, string> = {}) =>
    spawnAsync([capturedExecPath, join(REPO, script), ...args], extra);
  const recorded = (): { tool: string; args: string[] }[] => {
    try {
      return readFileSync(calls, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => parseJsonAs<{ tool: string; args: string[] }>(line));
    } catch {
      return [];
    }
  };
  return { root, main, host, env, run, runAsync, runScript, runScriptAsync, recorded, commit: COMMIT };
}

export function fakeNice(root: string): void {
  const nice = join(root, "bin", "nice");
  writeFileSync(
    nice,
    `#!${capturedExecPath}\n${RECORD}\nif (args[1] === "19" && process.env.FAKE_LIVES === "1") await Bun.sleep(5000);\n`,
  );
  chmodSync(nice, 0o755);
}

export const startsOf = (recorded: readonly { tool: string; args: string[] }[]): number =>
  recorded.filter(({ tool, args }) => tool === "nice" && args[1] === "19").length;

export function reapKeepers(out: string): number {
  const pids = [...out.matchAll(/kept by pid (\d+)/gu)].map(([, pid]) => Number(pid));
  for (const pid of pids) if (processAnswers(pid)) runtimeProcess.kill(pid, "SIGKILL");
  return pids.length;
}
