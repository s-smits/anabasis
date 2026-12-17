import { afterAll, describe, expect, it } from "bun:test";
import { fakeHosts } from "./helpers/fake-hosts.ts";
import { keepCutNotes, sessionDirs } from "../src/builder/session.ts";
import { builderMemoryBlock, MEMORY_FILE } from "../src/builder/memory.ts";
import { append, read } from "../src/kernel/log.ts";
import { endedOf } from "../src/kernel/reports.ts";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { basename, dirname, join } from "../src/meta/path.ts";
import { capturedExecPath, capturedSpawn } from "../src/meta/process.ts";
import { processGroupExists, runTextSyncOrThrow } from "../src/meta/subprocess.ts";
import type { Run } from "../tools/runs/registry.ts";
import {
  family,
  recordStop,
  seedCampaign,
  stopProcessTree,
  unreleasedSandboxes,
} from "../tools/runs/manage.ts";
import { stateOf } from "../tools/runs/receipt.ts";

const root = mkdtempSync(join(tmpdir(), "ana-runs-stop-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("a stop", () => {
  it("names what a run's unfinished solves and sessions left, and nothing of a seed's source", () => {
    const path = join(root, "r1", "log.jsonl");
    mkdirSync(dirname(path));
    for (const [kind, key, id] of [
      ["solve.started", "solve", "s-1"],
      ["solve.finished", "solve", "s-1"],
      ["solve.started", "solve", "s-2"],
      ["build.started", "session", "b-1"],
      ["build.finished", "session", "b-1"],
      ["build.started", "session", "b-2"],
      ["exam.started", "session", "x-1"],
      ["exam.finished", "session", "x-1"],
      ["exam.started", "session", "x-2"],
      ["draft.started", "session", "d-1"],
    ] as const) {
      append(path, kind, { [key]: id });
    }
    const left = (run: Parameters<typeof unreleasedSandboxes>[0]) =>
      unreleasedSandboxes(run)
        .map((dirs) => basename(dirs.root))
        .toSorted();
    expect(left({ path })).toEqual([
      "solve-build-r1-b-2",
      "solve-exam-r1-d-1",
      "solve-exam-r1-x-1",
      "solve-exam-r1-x-2",
      "solve-s-2",
    ]);
    const rested = join(root, "r2", "log.jsonl");
    mkdirSync(dirname(rested));
    append(rested, "exam.started", { session: "x-1" });
    append(rested, "exam.finished", { session: "x-1" });
    append(rested, "exam.started", { session: "x-2", conversation: "x-1" });
    append(rested, "exam.finished", { session: "x-2" });
    expect(left({ path: rested })).toEqual(["solve-exam-r2-x-1", "solve-exam-r2-x-2"]);
    const copy = join(root, "sim-r1", "log.jsonl");
    seedCampaign(dirname(path), dirname(copy), {});
    expect(left({ path: copy, seed: true })).toEqual([]);
    append(copy, "solve.started", { solve: "s-3" });
    append(copy, "build.started", { session: "b-2" });
    expect(left({ path: copy, seed: true })).toEqual(["solve-build-sim-r1-b-2", "solve-s-3"]);
  });

  it("stop previews both live writers and saves both cut notes before releasing their roots", async () => {
    const made = fakeHosts();
    const runs = ["one", "two"].map((suffix) => {
      const name = `cut-${crypto.randomUUID()}-${suffix}`;
      const path = join(made.main, ".ana", "d2", name, "log.jsonl");
      const cut = sessionDirs(path, "b-1");
      return { name, path, cut };
    });
    const children: Bun.Subprocess[] = [];
    try {
      const active = runs.map(({ name, path, cut }) => {
        mkdirSync(dirname(path), { recursive: true });
        append(path, "campaign.opened", {});
        append(path, "harness.promoted", { from: "starter", harness: "h1" });
        append(path, "build.checkpoint", { session: "b-2", harness: "h2" });
        append(path, "build.started", { session: "b-1" });
        mkdirSync(cut.home, { recursive: true });
        writeFileSync(join(cut.home, MEMORY_FILE), name);
        const child = capturedSpawn(["sleep", "60"], { cwd: made.main, detached: true });
        children.push(child);
        return { name, path, cut, child, pid: String(child.pid), before: read(path) };
      });
      const table = active.map(({ pid, name }) => [pid, name]);
      writeFileSync(
        join(made.root, "bin", "ps"),
        `#!${capturedExecPath}
        for (const [pid, name] of ${JSON.stringify(table)}) {
          try { process.kill(Number(pid), 0); } catch { continue; }
          console.log(pid, process.argv.at(-1) === "pid=,ppid=" ? "1" : "bun tools/campaign/harness-builder.ts --name " + name);
        }`,
      );
      const stop = (...flags: string[]) =>
        made.runScriptAsync("tools/runs/cli.ts", ["stop", ...runs.map(({ name }) => name), ...flags], {
          ANA_TEST_TMPDIR: tmpdir(),
          FAKE_CWDS: active.map(({ pid }) => `p${pid}\nn${made.main}`).join("\n"),
        });
      const preview = await stop();
      expect(preview.code).toBe(0);
      for (const { path, cut, pid, before, child } of active) {
        expect(preview.out).toContain(`pid ${pid}`);
        expect(child.exitCode).toBeNull();
        expect(read(path)).toEqual(before);
        expect(existsSync(join(cut.home, MEMORY_FILE))).toBe(true);
        expect(existsSync(join(dirname(path), "memory"))).toBe(false);
      }
      const stopped = await stop("--yes");
      expect({ code: stopped.code, err: stopped.err }).toEqual({ code: 0, err: "" });
      for (const { name, path, cut } of runs) {
        const events = read(path);
        expect(endedOf(events)).toEqual({ ending: "stop", why: "runs stop" });
        expect(events.at(-1)?.data).toMatchObject({ reference: "h1", latest: "h2" });
        expect(stateOf(events, { writing: false, kept: false }, Date.now())).toEqual({
          kind: "ended",
          ending: "stop",
        });
        expect(existsSync(cut.root)).toBe(false);
        keepCutNotes(path, "b-1");
        expect(builderMemoryBlock(join(dirname(path), "memory"), ["b-1"])).toContain(name);
      }
    } finally {
      for (const child of children) child.kill();
      await Promise.all(children.map((child) => child.exited));
      for (const { cut } of runs) rmSync(cut.root, { recursive: true, force: true });
      rmSync(made.root, { recursive: true, force: true });
    }
  });

  it("ends a process started in a group of its own and its children, through the group", async () => {
    const child = capturedSpawn({
      cmd: ["sh", "-c", "echo up; sleep 60 & sleep 60"],
      stdin: "ignore",
      stdout: Bun.file(join(root, "launch-run-1.out")),
      stderr: Bun.file(join(root, "launch-run-1.err")),
      detached: true,
    });
    const ps = (...columns: string[]) => runTextSyncOrThrow(["ps", "-axo", columns.join(",")]);
    const out = Bun.file(join(root, "launch-run-1.out"));
    const up = async () => family(ps("pid=", "ppid="), child.pid).length > 1 && (await out.text()) === "up\n";
    const settled = Date.now() + 10_000;
    while (!(await up()) && Date.now() < settled) await Bun.sleep(20);
    const pids = family(ps("pid=", "ppid="), child.pid);
    expect(pids.length).toBeGreaterThan(1);
    expect(
      ps("pid=", "pgid=")
        .split("\n")
        .map((row) => row.trim().split(/\s+/u).map(Number)),
    ).toContainEqual([child.pid, child.pid]);
    expect(await out.text()).toBe("up\n");
    expect(existsSync(join(root, "launch-run-1.err"))).toBe(true);
    expect(await stopProcessTree(child.pid)).toBe(0);
    expect(pids.some((pid) => processGroupExists(pid))).toBe(false);
  });

  it("preserves pauses, existing endings, and empty logs", () => {
    const mk = (name: string): Run => {
      const path = join(root, name, "log.jsonl");
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "");
      return { name, tree: root, path, end: "comparison.reported" };
    };
    const closed = { writing: false, kept: false };
    const now = Date.now();

    const empty = mk("stop-empty");
    expect(recordStop(empty)).toBe(false);
    expect(read(empty.path)).toEqual([]);

    const paused = mk("stop-paused");
    append(paused.path, "campaign.opened", { project: "p" });
    append(paused.path, "campaign.word", { word: "pause", why: "runs pause --after next" });
    append(paused.path, "build.started", { session: "b-1" });
    expect(recordStop(paused)).toBe(false);
    const pausedState = stateOf(read(paused.path), closed, now);
    expect(pausedState.kind).toBe("stopped");
    if (pausedState.kind === "stopped") expect(pausedState.pause?.why).toBe("runs pause --after next");

    const ended = mk("stop-ended");
    append(ended.path, "campaign.ended", { ending: "budget", why: "spent" });
    expect(recordStop(ended)).toBe(false);
    expect(endedOf(read(ended.path))).toEqual({ ending: "budget", why: "spent" });
  });
});
