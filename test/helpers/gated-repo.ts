import { join } from "#src/meta/path.ts";
import { execTextSync } from "./bun-spawn-sync.ts";
import { lay } from "./lay.ts";

export const short = (sha: string): string => sha.slice(0, 9);
export const gitAt =
  (cwd: string) =>
  (...args: string[]): string =>
    execTextSync("git", args, { cwd }).trim();

export function gatedRepo(at: string) {
  const git = gitAt(at);
  const commit = (message: string, files: Readonly<Record<string, string>>): string => {
    lay(at, files);
    git("add", "-A");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  lay(at, { ".": null });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "fixture@localhost");
  git("config", "user.name", "fixture");
  const base = commit("base", {
    "src/b.ts": "export const b = 1;\n",
    "src/owner.ts": "export const owner = 1;\n",
    "test/owner.test.ts": 'import { owner } from "../src/owner.ts";\nexport { owner };\n',
  });
  const docs = commit("docs", { "README.md": "two\n" });
  const source = commit("source", { "src/owner.ts": "export const owner = 2;\n" });
  const second = commit("second", { "src/b.ts": "export const b = 2;\n" });
  git("update-ref", "refs/remotes/origin/main", base);
  return { base, docs, source, second };
}

let indexes = 0;
export function grown(
  cwd: string,
  from: string,
  files: Readonly<Record<string, string>>,
  onto = from,
): string {
  indexes += 1;
  const env = { ...Bun.env, GIT_INDEX_FILE: join(cwd, ".git", `index-${String(indexes)}`) };
  const git = (args: string[], stdin?: string): string =>
    execTextSync("git", args, { cwd, env, ...(stdin === undefined ? {} : { stdin }) }).trim();
  git(["read-tree", from]);
  const entries = Object.entries(files).map(
    ([path, text]) => `100644 ${git(["hash-object", "-w", "--stdin"], text)}\t${path}\n`,
  );
  git(["update-index", "--index-info"], entries.join(""));
  return git(["commit-tree", git(["write-tree"]), "-p", onto, "-m", Object.keys(files).join(" ") || "same"]);
}
