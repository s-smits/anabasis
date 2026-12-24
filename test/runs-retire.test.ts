import { claimRoot, MEMORY_FILE, releaseRoot, sessionDirs } from "../src/sandbox/policy.ts";
import { afterAll, describe, expect, it } from "bun:test";
import { prepareClones } from "../.claude/skills/test-code-alignment/scripts/local-runner.ts";
import { append } from "../src/kernel/log.ts";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { hostname, tmpdir } from "../src/meta/os.ts";
import { capturedExecPath, capturedSpawn, runtimeProcess } from "../src/meta/process.ts";
import { basename, dirname, join } from "../src/meta/path.ts";
import { runTextSyncOrThrow } from "../src/meta/subprocess.ts";
import { MUTATION_RUNS, RUNNER_SLOTS } from "../tools/runs/host-config.ts";
import { release } from "../tools/runs/manage.ts";
import { runs } from "../tools/runs/registry.ts";
import {
  archiveIdle,
  releaseScratch,
  retireUnused,
  type Sweep,
  trashIdleMutations,
  trashIdleSlots,
} from "../tools/runs/retire.ts";
import { arrayWith } from "./helpers/matchers.ts";

const DAY = 86_400_000;
const root = realpathSync(mkdtempSync(join(tmpdir(), "ana-runs-retire-test-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const git = (repo: string, ...args: string[]) => runTextSyncOrThrow(["git", "-C", repo, ...args]).trim();
const commit = (repo: string, message: string) =>
  git(repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", message);
const main = join(root, "main");
const tree = join(root, "wt");
const dirty = join(root, "dirty");
const archive = join(main, "data", "runs", "here");
const branches = () => git(main, "for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads").split("\n");

function campaign(at: string, name: string, daysAgo: number, folder = join(at, ".ana", "d2", name)): void {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "log.jsonl"), "");
  writeFileSync(join(folder, "launch-run-1.json"), "{}");
  const then = new Date(Date.now() - daysAgo * DAY);
  utimesSync(join(folder, "log.jsonl"), then, then);
}

mkdirSync(main);
git(main, "init", "-q", "-b", "trunk");
commit(main, "c");
git(main, "worktree", "add", "-q", "--detach", tree, "HEAD");
git(main, "worktree", "add", "-q", "--detach", dirty, "HEAD");
commit(dirty, "d");
writeFileSync(join(dirty, "draft.ts"), "");
campaign(main, "young", 2);
campaign(tree, "old", 2);
campaign(tree, "young", 0);

const sweep = (days: number, yes: boolean): Sweep => ({ main, days: 1, now: Date.now() + days * DAY, yes });

describe("retiring", () => {
  it("archives idle campaigns and retires unused trees only after their grace periods", async () => {
    expect((await archiveIdle(sweep(0, false), new Map())).size).toBe(2);
    retireUnused(sweep(3, false), new Set());
    expect([existsSync(join(tree, ".ana", "d2", "old")), existsSync(tree), existsSync(archive)]).toEqual([
      true,
      true,
      false,
    ]);

    await archiveIdle(sweep(0, true), new Map());
    expect(existsSync(join(archive, "old", "launch-run-1.json"))).toBe(true);
    expect(existsSync(join(tree, ".ana", "d2", "old"))).toBe(false);
    expect(existsSync(join(tree, ".ana", "d2", "young", "log.jsonl"))).toBe(true);
    retireUnused(sweep(8, true), new Set());
    expect(existsSync(tree)).toBe(true);

    retireUnused(sweep(3, true), await archiveIdle(sweep(3, true), new Map()));
    expect(existsSync(join(archive, "young.wt", "log.jsonl"))).toBe(true);
    expect(existsSync(tree)).toBe(true);

    const controller = join(main, ".git", "ana-code", "c".repeat(40));
    git(main, "worktree", "add", "-q", "--detach", controller, "HEAD");
    retireUnused(sweep(8, true), new Set());
    expect(existsSync(tree)).toBe(false);
    expect(existsSync(dirty)).toBe(true);
    expect(existsSync(controller)).toBe(true);
    expect(git(main, "worktree", "list")).not.toContain(tree);

    const head = git(dirty, "rev-parse", "HEAD");
    retireUnused(sweep(15, true), new Set());
    expect(existsSync(dirty)).toBe(false);
    expect(git(main, "rev-parse", `retired/${head.slice(0, 9)}`)).toBe(head);
  });

  it("keeps a worktree a process works in, however long idle", async () => {
    const busy = join(root, "busy");
    git(main, "worktree", "add", "-q", "--detach", busy, "HEAD");
    const sleeper = Bun.spawn(["sleep", "30"], { cwd: busy });
    try {
      retireUnused(sweep(30, true), new Set());
      expect(existsSync(busy)).toBe(true);
    } finally {
      sleeper.kill();
      await sleeper.exited;
    }
    retireUnused(sweep(30, true), new Set());
    expect(existsSync(busy)).toBe(false);
  });

  it("deletes a branch no worktree holds once nothing used it for a week, and tags only a commit nothing else holds", () => {
    const held = join(root, "held");
    git(main, "worktree", "add", "-q", "-b", "held", held, "HEAD");
    git(main, "branch", "merged", "HEAD");
    git(main, "branch", "fresh", "HEAD");
    git(main, "switch", "-q", "-c", "own");
    commit(main, "only on own");
    const own = git(main, "rev-parse", "HEAD");
    git(main, "switch", "-q", "trunk");
    const recent = new Date(Date.now() + 7 * DAY);
    utimesSync(join(main, ".git", "logs", "refs", "heads", "fresh"), recent, recent);
    writeFileSync(join(held, "note"), "");
    utimesSync(join(held, "note"), recent, recent);

    retireUnused(sweep(8, false), new Set());
    expect(branches()).toEqual(arrayWith(["fresh", "held", "merged", "own", "trunk"]));

    retireUnused(sweep(8, true), new Set());
    expect(branches().toSorted()).toEqual(["fresh", "held", "trunk"]);
    expect(git(main, "rev-parse", `retired/${own.slice(0, 9)}`)).toBe(own);
    expect(git(main, "tag", "--list", "retired/*").split("\n")).toHaveLength(2);
  });

  it("files two trees' live solve logs of one file name apart, and overwrites neither", async () => {
    const other = join(root, "wt2");
    git(main, "worktree", "add", "-q", "--detach", other, "HEAD");
    for (const at of [main, other]) {
      mkdirSync(join(at, ".ana", "live"), { recursive: true });
      writeFileSync(join(at, ".ana", "live", "s.jsonl"), at);
      const then = new Date(Date.now() - 2 * DAY);
      utimesSync(join(at, ".ana", "live", "s.jsonl"), then, then);
    }
    await archiveIdle(sweep(0, true), new Map());
    expect(readFileSync(join(archive, ".live", "s.jsonl"), "utf8")).toBe(main);
    expect(readFileSync(join(archive, ".live", "s.jsonl.wt2"), "utf8")).toBe(other);
  });

  it("deletes an idle seed, in a worktree or in the archive, and keeps a young one", async () => {
    campaign(main, "sim-old", 2);
    campaign(main, "sim-young", 0);
    campaign(main, "sim-filed", 2, join(archive, "sim-filed"));
    for (const folder of [
      ...["sim-old", "sim-young"].map((name) => join(main, ".ana", "d2", name)),
      join(archive, "sim-filed"),
    ]) {
      writeFileSync(join(folder, "seed.json"), "{}");
      rmSync(join(folder, "launch-run-1.json"));
    }
    const gone = await archiveIdle(sweep(0, true), new Map());
    expect(gone).toContain(join(main, ".ana", "d2", "sim-old", "log.jsonl"));
    expect(
      [
        join(main, ".ana", "d2", "sim-old"),
        join(archive, "sim-old"),
        join(archive, "sim-filed"),
        join(main, ".ana", "d2", "sim-young"),
        join(archive, "old"),
      ].map((path) => existsSync(path)),
    ).toEqual([false, false, false, true, true]);
  });

  it("archives a seed a launch went on from, since its log holds paid moves of its own", async () => {
    campaign(main, "sim-launched", 2);
    const folder = join(main, ".ana", "d2", "sim-launched");
    writeFileSync(join(folder, "seed.json"), "{}");
    writeFileSync(join(folder, "launch-run-1.json"), JSON.stringify({ at: "2026-11-01T00:00:00Z" }));
    await archiveIdle(sweep(0, true), new Map());
    expect([existsSync(folder), existsSync(join(archive, "sim-launched", "log.jsonl"))]).toEqual([
      false,
      true,
    ]);
  });

  it("releases what an idle run left open, its cut Builder's notes kept first, and nothing of a young run or a live claim", async () => {
    const suffix = crypto.randomUUID().slice(0, 8);
    const cut = `cut-${suffix}`;
    const held = `held-${suffix}`;
    const logOf = (name: string) => join(main, ".ana", "d2", name, "log.jsonl");
    const dirsOf = (name: string) => sessionDirs(logOf(name), "b-1");
    for (const name of [cut, held]) {
      campaign(main, name, 0);
      append(logOf(name), "build.started", { session: "b-1" });
    }
    mkdirSync(dirsOf(cut).home, { recursive: true });
    mkdirSync(dirsOf(cut).host);
    writeFileSync(join(dirsOf(cut).home, MEMORY_FILE), "Next: widen the sweep.\n");
    const releaseHeld = await claimRoot(dirsOf(held).root);
    const parent = join(root, "scratch");
    mkdirSync(join(parent, "cell-left"), { recursive: true });
    const gone = capturedSpawn(["true"]);
    await gone.exited;
    symlinkSync(
      `${String(gone.pid)} ${hostname()} Thu Jan  1 00:00:00 1970`,
      join(parent, "cell-left.owner"),
    );
    const redirect = join(root, "redirect");
    symlinkSync(parent, redirect);
    await releaseScratch(sweep(10, true), [redirect]);
    expect(existsSync(join(parent, "cell-left"))).toBe(true);
    const sweeping = async (days: number, yes: boolean) =>
      archiveIdle(sweep(days, yes), await releaseScratch(sweep(days, yes), [parent]));
    try {
      await sweeping(2, false);
      expect([dirsOf(cut).root, join(parent, "cell-left")].map((path) => existsSync(path))).toEqual([
        true,
        true,
      ]);
      await sweeping(0, true);
      expect([dirsOf(cut).root, join(parent, "cell-left")].map((path) => existsSync(path))).toEqual([
        true,
        false,
      ]);
      const live = runs(main).filter(({ name }) => name === held);
      expect(live).toHaveLength(1);
      mkdirSync(dirsOf(held).home, { recursive: true });
      writeFileSync(join(dirsOf(held).home, MEMORY_FILE), "In-flight notes.\n");
      for (const run of live) {
        await release(run, [], "release", [{ ...dirsOf(held), build: "b-1" }]);
        expect(existsSync(join(dirname(run.path), "memory"))).toBe(false);
      }
      expect(existsSync(dirsOf(held).root)).toBe(true);
      await sweeping(2, true);
      expect(
        [dirsOf(cut).root, dirsOf(cut).host, join(parent, "cell-left"), dirsOf(held).root].map((path) =>
          existsSync(path),
        ),
      ).toEqual([false, false, false, true]);
      expect(readFileSync(join(archive, cut, "memory", "b-1", MEMORY_FILE), "utf8")).toContain(
        "Next: widen the sweep.",
      );
    } finally {
      await releaseHeld();
      await releaseRoot(dirsOf(cut).root);
    }
  });
});

describe("the check runner's slots", () => {
  it.skipIf(runtimeProcess.platform !== "linux")(
    "retires a Linux worker once and keeps idle branches",
    () => {
      const home = join(root, "fixture");
      const repo = join(home, "repo");
      const worker = join(home, MUTATION_RUNS, "host-123-1234abcd");
      const bin = join(home, "bin");
      for (const dir of [repo, worker, bin]) mkdirSync(dir, { recursive: true });
      git(repo, "init", "-q", "-b", "trunk");
      const env = {
        PATH: `${bin}:${Bun.env.PATH ?? ""}`,
        HOME: home,
        ANA_HOSTS: "",
        ANA_TEST_TMPDIR: home,
        GIT_AUTHOR_DATE: "2001-01-01T00:00:00Z",
        GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z",
      };
      runTextSyncOrThrow(
        ["git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "old"],
        { cwd: repo, env },
      );
      git(repo, "switch", "-q", "--detach");
      git(worker, "init", "-q");
      commit(worker, "worker");
      git(worker, "update-ref", "refs/mutate/base", "HEAD");
      const past = new Date(Date.now() - 9 * DAY);
      utimesSync(worker, past, past);
      mkdirSync(`${worker}-side`);
      const lock = join(`${worker}-side`, "clones.ana-mutate.lock");
      symlinkSync("1111111111 gone Thu Jan  1 00:00:00 1970 mutate", lock);
      writeFileSync(
        join(bin, "gio"),
        '#!/bin/sh\nset -eu\ntest "$1" = trash\ncase "$2" in *-side) test -L "$2/clones.ana-mutate.lock" ;; esac\nmv "$2" "$HOME/"\n',
        { mode: 0o755 },
      );
      const invoke = (...flags: string[]) =>
        runTextSyncOrThrow(
          [capturedExecPath, join(import.meta.dir, "../tools/runs/cli.ts"), "retire", ...flags],
          { cwd: repo, env },
        );
      expect(invoke()).toContain(worker);
      expect(existsSync(worker)).toBe(true);
      expect(invoke("--yes")).toContain(worker);
      expect(invoke("--yes")).not.toContain(worker);
      expect(
        existsSync(join(home, basename(worker))) && existsSync(join(home, `${basename(worker)}-side`)),
      ).toBe(true);
      expect(lstatSync(lock, { throwIfNoEntry: false })).toBeUndefined();
      expect(git(repo, "rev-parse", "trunk")).toBe(git(repo, "rev-parse", "HEAD"));
    },
  );

  it("only retires a complete, clean and idle mutation worker with matching copies", async () => {
    const home = join(root, "mutation-home");
    const worker = join(home, MUTATION_RUNS, "host-12-1234abcd");
    mkdirSync(worker, { recursive: true });
    git(worker, "init", "-q");
    writeFileSync(join(worker, "source.ts"), "export {};");
    git(worker, "add", "source.ts");
    commit(worker, "worker");
    const base = git(worker, "rev-parse", "HEAD");
    const side = `${worker}-side`;
    mkdirSync(side);
    const prefix = join(side, "clones");
    const clone = `${prefix}.clone-0`;
    const baseline = join(side, "baselines.json");
    prepareClones(worker, prefix, 1, base);
    const cache = JSON.stringify({ commit: base, suites: {} });
    writeFileSync(baseline, cache);
    const preview = (days = 8) => trashIdleMutations(sweep(days, false), home).toSorted();
    expect(preview()).toEqual([]);
    git(worker, "update-ref", "refs/mutate/base", base);
    expect(preview(6)).toEqual([]);
    expect(preview()).toEqual([worker, side]);
    const holder = capturedSpawn(["sleep", "30"], { cwd: clone });
    try {
      expect(preview()).toEqual([]);
    } finally {
      holder.kill();
      await holder.exited;
    }
    writeFileSync(baseline, "{}");
    expect(preview()).toEqual([]);
    writeFileSync(baseline, cache);
    const recent = new Date(Date.now() + 3 * DAY);
    utimesSync(baseline, recent, recent);
    expect(preview()).toEqual([]);
    expect(preview(11)).toEqual([worker, side]);
    const marker = join(clone, ".ana-mutate-clone");
    writeFileSync(marker, "ana-mutate-clone:fresh");
    expect(preview(11)).toEqual([]);
    writeFileSync(marker, `ana-mutate-clone:${base}`);
    const lock = `${prefix}.ana-mutate.lock`;
    symlinkSync("busy", lock);
    expect(trashIdleMutations(sweep(11, true), home)).toEqual([]);
    rmSync(lock);
    writeFileSync(join(clone, "draft"), "keep");
    expect(preview(11)).toEqual([]);
    rmSync(join(clone, "draft"));
    const other = `${prefix}.clone-1`;
    symlinkSync(clone, other);
    expect(preview(11)).toEqual([]);
    rmSync(other);
    writeFileSync(join(clone, ".git", "info", "exclude"), ".ana-mutate-clone\nignored\n");
    writeFileSync(join(clone, "ignored"), "keep");
    expect(preview(11)).toEqual([]);
    rmSync(join(clone, "ignored"));
    expect(preview(11)).toEqual([worker, side]);
    commit(clone, "retained work");
    expect(preview(11)).toEqual([]);
    expect(readFileSync(baseline, "utf8")).toBe(cache);
    expect(existsSync(marker)).toBe(true);
  });

  it("sends to the Trash, with the files beside it, a slot no check used for a week, and keeps a younger one and one a process works in", async () => {
    const slots = join(root, "home", RUNNER_SLOTS);
    for (const slot of ["pro-slot-1", "pro-slot-10", "air-slot-2"]) {
      mkdirSync(join(slots, slot, ".git"), { recursive: true });
      writeFileSync(join(slots, `${slot}.status`), "0\n");
    }
    writeFileSync(join(slots, "pro-slot-1.run.sh"), "");
    const recent = new Date(Date.now() + 5 * DAY);
    utimesSync(join(slots, "pro-slot-10.status"), recent, recent);
    const holder = capturedSpawn(["sleep", "30"], { cwd: join(slots, "air-slot-2") });
    try {
      const doomed = trashIdleSlots(sweep(8, false), join(root, "home"));
      expect(doomed.toSorted()).toEqual(
        ["pro-slot-1", "pro-slot-1.run.sh", "pro-slot-1.status"].map((entry) => join(slots, entry)),
      );
      expect(existsSync(join(slots, "pro-slot-1"))).toBe(true);
      expect(trashIdleSlots(sweep(13, false), join(root, "home"))).toContain(join(slots, "pro-slot-10"));
      expect(trashIdleSlots(sweep(1, false), join(root, "home"))).toEqual([]);
    } finally {
      holder.kill();
      await holder.exited;
    }
  });
});
