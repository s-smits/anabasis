#!/usr/bin/env bun
import { lstatSync } from "#src/meta/filesystem.ts";
import { gitMaybe, gitText, repoRoot } from "#src/meta/git.ts";
import { join } from "#src/meta/path.ts";
import { parseArgs, runtimeProcess } from "#src/meta/process.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { decodeOutput, runSync } from "#src/meta/subprocess.ts";
import { firstStack, openPulls, trunkOf } from "./pulls.ts";
import type { Pull } from "./pulls.ts";

interface Target {
  readonly trunk: string;
  readonly name: string;
  readonly upstream: string;
  readonly said: string;
  readonly pulls: readonly number[];
}

const STACK_BRANCH = /^stack-pr\d+$/u;
const UNDER_WAY = [
  "index.lock",
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_LOG",
  "rebase-merge",
  "rebase-apply",
];
const WORKING =
  /^\S*git\b|\b(?:land|gate|test|typecheck|lint|install|preflight|simplify)\b|tools\/runtime\//u;
const QUIET_MS = 10 * 60_000;

export function targetOf(line: readonly Pull[], trunk: string): Target {
  const top = line.at(-1);
  return top === undefined
    ? { trunk, name: trunk, upstream: `origin/${trunk}`, said: `origin/${trunk}`, pulls: [] }
    : {
        trunk,
        name: `stack-pr${String(top.number)}`,
        upstream: `origin/${top.headRefName}`,
        said: `#${String(top.number)} ${top.headRefName}`,
        pulls: line.map((pull) => pull.number),
      };
}

function workingIn(root: string): string[] {
  const listed = runSync(["lsof", "-a", "-d", "cwd", "-c", "bun", "-c", "git", "-Fpn"]);
  if (listed.exitCode === null) return [];
  const pids: string[] = [];
  let pid = "";
  for (const line of decodeOutput(listed.stdout).split("\n")) {
    if (line.startsWith("p")) pid = line.slice(1);
    else if (line === `n${root}` && pid !== String(runtimeProcess.pid)) pids.push(pid);
  }
  if (pids.length === 0) return [];
  return decodeOutput(runSync(["ps", "-o", "command=", "-p", pids.join(",")]).stdout)
    .split("\n")
    .filter((command) => WORKING.test(command));
}

const changedAt = (at: string): number | null => {
  try {
    return lstatSync(at).mtimeMs;
  } catch {
    return null;
  }
};

export function hazards(root: string, target: Target, now = Date.now()): string[] {
  const { name, upstream } = target;
  const gitDir = gitText(root, "rev-parse", "--absolute-git-dir");
  const under = UNDER_WAY.filter((marker) => changedAt(join(gitDir, marker)) !== null);
  if (under.length > 0) return [`a git operation is under way here (${under.join(", ")})`];
  const found: string[] = [];
  const was = gitMaybe(root, "symbolic-ref", "--short", "-q", "HEAD");
  if (was !== null && was !== name && was !== target.trunk && !STACK_BRANCH.test(was)) {
    found.push(`the checkout is on ${was}, which follow does not own`);
  }
  const listed = (...args: string[]) =>
    gitText(root, ...args, "-z")
      .split("\0")
      .filter(Boolean);
  const touched = [
    ...new Set([
      ...listed("ls-files", "-m"),
      ...listed("ls-files", "-o", "--exclude-standard"),
      ...listed("diff", "--cached", "--name-only"),
    ]),
  ].filter((path) => now - (changedAt(join(root, path)) ?? -Infinity) < QUIET_MS);
  if (touched.length > 0) {
    found.push(`edited in the last ${String(QUIET_MS / 60_000)} minutes: ${touched.slice(0, 5).join(", ")}`);
  }
  const theirs = gitText(root, "diff", "--name-status", "--no-renames", "-z", "HEAD", upstream).split("\0");
  const changedByTop = theirs.filter((_, index) => index % 2 === 1);
  const inWay = changedByTop.filter(
    (path, index) => theirs[index * 2] === "A" && changedAt(join(root, path)) !== null,
  );
  if (inWay.length > 0) found.push(`files the top adds are here already: ${inWay.slice(0, 5).join(", ")}`);
  const changes = gitText(root, "stash", "create");
  if (
    changes !== "" &&
    gitMaybe(root, "merge-tree", "--write-tree", "--no-messages", "--merge-base=HEAD", upstream, changes) ===
      null
  ) {
    const both = listed("diff", "--name-only", "--no-renames", "HEAD", changes).filter((p) =>
      changedByTop.includes(p),
    );
    found.push(`uncommitted changes would conflict with the top: ${both.slice(0, 5).join(", ")}`);
  }
  const working = workingIn(root);
  if (working.length > 0) {
    found.push(`work is running here: ${working.map((c) => c.slice(0, 80)).join("; ")}`);
  }
  return found;
}

export function follow(root: string, target: Target): string[] {
  const { name, upstream } = target;
  const was = gitMaybe(root, "symbolic-ref", "--short", "-q", "HEAD");
  const from = gitText(root, "rev-parse", "HEAD");
  const to = gitText(root, "rev-parse", upstream);
  const held = gitText(root, "worktree", "list", "--porcelain")
    .split("\n\n")
    .map((entry) => entry.split("\n"))
    .find((lines) => lines.includes(`branch refs/heads/${name}`) && lines[0] !== `worktree ${root}`);
  if (held !== undefined) {
    throw new Error(`${name} is checked out in ${held[0]?.slice(9) ?? "another worktree"}`);
  }
  const stashes = (): string[] => gitText(root, "stash", "list", "--format=%H").split("\n");
  const before = stashes();
  gitText(root, "stash", "push", "-q", "-m", `follow: ${was ?? from.slice(0, 7)} to ${name}`);
  const saved = stashes()[0] ?? "";
  const stashed = saved !== "" && !before.includes(saved);
  const at = (): string => `stash@{${String(stashes().indexOf(saved))}}`;
  try {
    gitText(root, "switch", "-q", "--no-overwrite-ignore", "--track", "-C", name, upstream);
  } catch (error) {
    if (stashed) gitText(root, "stash", "pop", "-q", at());
    throw error;
  }
  const said = [
    from === to && was === name
      ? `${name} is already at ${target.said} (${to.slice(0, 7)})`
      : `${name} at ${target.said} (${to.slice(0, 7)}), was ${was ?? "detached"} at ${from.slice(0, 7)}`,
    target.pulls.length === 0 ? "no pull request is open" : `holds #${target.pulls.join(", #")}`,
  ];
  if (was !== null && was !== name && STACK_BRANCH.test(was)) {
    gitText(root, "branch", "-D", was);
    said.push(`deleted ${was}`);
  }
  if (stashed) {
    if (gitMaybe(root, "stash", "pop", "-q", at()) === null) {
      throw new Error(`your changes conflict with ${name}: resolve them, then drop ${at()}`);
    }
    said.push("your uncommitted changes are back");
  }
  if (gitMaybe(root, "diff", "--quiet", from, to, "--", "bun.lock") === null) {
    runSync(["bun", "install", "--frozen-lockfile"], { cwd: root });
    said.push("bun.lock moved: ran bun install --frozen-lockfile");
  }
  return said;
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ args: Bun.argv.slice(2), options: { "if-safe": { type: "boolean" } } });
    const root = repoRoot();
    gitText(root, "fetch", "-q", "--prune", "origin");
    const target = targetOf(firstStack(openPulls(root)), trunkOf(root));
    const moves =
      gitMaybe(root, "symbolic-ref", "--short", "-q", "HEAD") !== target.name ||
      gitText(root, "rev-parse", "HEAD") !== gitText(root, "rev-parse", target.upstream);
    const unsafe = values["if-safe"] === true && moves ? hazards(root, target) : [];
    console.log(
      (unsafe.length > 0
        ? [
            `skip: not moving to ${target.name} at ${target.upstream} this time`,
            ...unsafe.map((w) => `  ${w}`),
          ]
        : follow(root, target)
      ).join("\n"),
    );
  } catch (error) {
    console.error(`follow: ${errorMessage(error).replaceAll("\n", " ")}`);
    runtimeProcess.exit(1);
  }
}
