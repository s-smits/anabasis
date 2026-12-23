import { CAPTURE_MAX_BYTES, hostTool, runTextSyncOrThrow } from "./subprocess.ts";
import { parseJsonAs } from "./json-runtime.ts";
import { runtimeProcess } from "./process.ts";

export interface Worktree {
  readonly path: string;
  readonly head: string | null;
  readonly branch: string | null;
}

export function gitOutput(repo: string, ...args: readonly string[]): string {
  return runTextSyncOrThrow([hostTool("git"), "-C", repo, ...args], { maxBuffer: CAPTURE_MAX_BYTES });
}

export function gitTextInEnv(
  repo: string,
  env: Readonly<Record<string, string | undefined>>,
  ...args: readonly string[]
): string {
  return runTextSyncOrThrow([hostTool("git"), "-C", repo, ...args], {
    env,
    maxBuffer: CAPTURE_MAX_BYTES,
  }).trim();
}

export function gitText(repo: string, ...args: readonly string[]): string {
  return gitOutput(repo, ...args).trim();
}

export function gitMaybe(repo: string, ...args: readonly string[]): string | null {
  try {
    return gitText(repo, ...args);
  } catch {
    return null;
  }
}

export const repoRoot = (cwd = runtimeProcess.cwd()): string => gitText(cwd, "rev-parse", "--show-toplevel");

export const worktreeList = (repo: string): Worktree[] =>
  gitText(repo, "worktree", "list", "--porcelain")
    .split("\n\n")
    .map((block) => {
      const lines = block.split("\n");
      const field = (key: string) =>
        lines.find((line) => line.startsWith(`${key} `))?.slice(key.length + 1) ?? null;
      return {
        path: field("worktree") ?? "",
        head: field("HEAD"),
        branch: field("branch")?.slice("refs/heads/".length) ?? null,
      };
    });

export const worktrees = (repo: string): string[] => worktreeList(repo).map(({ path }) => path);

export const mainTree = (repo: string): string => worktrees(repo)[0] ?? repo;

const ADDED_LINES = "--unified=0 --no-color --no-ext-diff --src-prefix=a/ --dst-prefix=b/".split(" ");

export function addedLines(repo: string, ...args: readonly string[]): Map<string, Set<number>> {
  const changed = new Map<string, Set<number>>();
  const shown = gitOutput(repo, "-c", "core.quotePath=false", "diff", ...ADDED_LINES, ...args);
  for (const file of `\n${shown}`.split("\ndiff --git ").slice(1)) {
    const [head = "", ...hunks] = file.split("\n@@ ");
    const [, plain, quoted] = /\n\+\+\+ (?:b\/([^\n]*?)\t?|("[^\n]*"))(?:\n|$)/u.exec(head) ?? [];
    const path = quoted === undefined ? plain : parseJsonAs<string>(quoted).slice(2);
    if (path === undefined) continue;
    const added = hunks.flatMap((hunk) => {
      const [, start, count = "1"] = /^\S+ \+(\d+)(?:,(\d+))? /u.exec(hunk) ?? [];
      return Array.from({ length: Number(count) }, (_, at) => Number(start) + at);
    });
    changed.set(path, new Set(added));
  }
  return changed;
}
