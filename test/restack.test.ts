import { afterAll, describe, expect, it } from "bun:test";
import { gitText } from "#src/meta/git.ts";
import { mkdtempSync, rmSync, writeFileSync } from "#src/meta/filesystem.ts";
import { tmpdir } from "#src/meta/os.ts";
import { join } from "#src/meta/path.ts";
import { nativePrefix, nativeStacks, stackNotes } from "#skills/stack-pr/scripts/stack.ts";
import { keptRepublish, planLine, republish } from "#skills/stack-pr/scripts/republish.ts";
import { capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { type FormerHead, type Pull, restacked, Unreplayable } from "#tools/runtime/pulls.ts";

const co = mkdtempSync(join(tmpdir(), "ana-restack-"));
afterAll(() => rmSync(co, { recursive: true, force: true }));
const git = (...args: string[]): string => gitText(co, ...args);
function step(file: string, text: string): string {
  writeFileSync(join(co, file), text);
  git("add", file);
  git("commit", "-q", "-m", `write ${file}: ${text.trim()}`);
  return git("rev-parse", "HEAD");
}
const pull = (number: number, headRefOid: string): Pull => ({
  number,
  headRefName: `p${String(number)}`,
  baseRefName: number === 1 ? "main" : `p${String(number - 1)}`,
  headRefOid,
  isDraft: true,
  labels: [],
});
const tree = (commit: string): string => git("rev-parse", `${commit}^{tree}`);
const show = (commit: string, file: string): string => git("show", `${commit}:${file}`);

git("init", "-q", "-b", "main");
git("config", "user.name", "t");
git("config", "user.email", "t@t.dev");
const trunk = step("base.txt", "base\n");
step("a.txt", "a\n");
const a = step("a2.txt", "a2\n");
const b = step("b.txt", "b\n");
const c = step("c.txt", "c\n");
git("switch", "-q", "--detach", a);
writeFileSync(join(co, "a2.txt"), "a2, fixed\n");
git("commit", "-q", "-a", "--amend", "--no-edit");
const fixed = git("rev-parse", "HEAD");
const former =
  (heads: Record<number, string>): FormerHead =>
  (parent) =>
    heads[parent.number] ?? null;

describe("restacking a chain whose parent moved", () => {
  it("keeps a chain that holds what is beneath it", () => {
    const line = [pull(1, a), pull(2, b), pull(3, c)];
    expect(restacked(co, line, trunk, former({}))).toStrictEqual(
      new Map([
        [1, a],
        [2, b],
        [3, c],
      ]),
    );
  });

  it("moves each child's own commits onto the rewritten parent, and none of the parent's old ones", () => {
    const heads = restacked(co, [pull(1, fixed), pull(2, b), pull(3, c)], trunk, former({ 1: a }));
    const [b1 = "", c1 = ""] = [heads.get(2), heads.get(3)];
    expect(heads.get(1)).toBe(fixed);
    expect(git("rev-parse", `${b1}^`)).toBe(fixed);
    expect(git("rev-parse", `${c1}^`)).toBe(b1);
    expect(git("rev-list", "--count", `${fixed}..${c1}`)).toBe("2");
    expect(show(c1, "a2.txt")).toBe("a2, fixed");
    expect(show(c1, "c.txt")).toBe("c");
    expect(git("merge-base", fixed, b)).not.toBe(a);
  });

  it("moves a child onto a parent that only gained a commit", () => {
    git("switch", "-q", "--detach", a);
    const grown = step("a3.txt", "a3\n");
    const heads = restacked(co, [pull(1, grown), pull(2, b)], trunk, former({ 1: a }));
    expect(git("rev-parse", `${heads.get(2) ?? ""}^`)).toBe(grown);
    expect(tree(heads.get(2) ?? "")).not.toBe(tree(b));
  });

  it("refuses a child that holds none of its parent's earlier heads, and one that conflicts", () => {
    const line = [pull(1, fixed), pull(2, b)];
    expect(() => restacked(co, line, trunk, former({}))).toThrow(Unreplayable);
    git("switch", "-q", "--detach", a);
    writeFileSync(join(co, "b.txt"), "b, written beneath\n");
    git("add", "b.txt");
    git("commit", "-q", "-m", "write b.txt beneath");
    const clash = git("rev-parse", "HEAD");
    expect(() => restacked(co, [pull(1, clash), pull(2, b)], trunk, former({ 1: a }))).toThrow(
      "does not replay cleanly",
    );
  });
});

const native = (line: readonly Pull[], number = 80) => ({
  number,
  open: true,
  pull_requests: line.map((item) => ({
    number: item.number,
    head: { ref: item.headRefName, sha: item.headRefOid },
    state: "open",
  })),
});

describe("GitHub stack membership", () => {
  const line = Array.from({ length: 32 }, (_, i) => pull(i + 1, String(i)));
  it("adds only the missing suffix for all 33 prefixes of 32 pull requests", () => {
    for (let n = 0; n <= line.length; n += 1) {
      const stacks = nativeStacks((args) => {
        expect(args).toContain("--paginate");
        return capturedJsonStringify([
          [{ ...native(line), open: false }],
          n === 0 ? [] : [native(line.slice(0, n))],
        ]);
      });
      const { link, members } = nativePrefix(line, stacks);
      expect(members).toHaveLength(n);
      expect(link).toStrictEqual(
        n === 32
          ? []
          : [
              "stack",
              "link",
              ...(n === 0 ? [] : ["80"]),
              ...line.slice(n).map((item) => String(item.number)),
            ],
      );
    }
    expect(nativePrefix(line.slice(0, 1), []).link).toStrictEqual([]);
  });

  it("refuses a matching PR number with a stale native head", () => {
    expect(() => nativePrefix(line, [native([pull(1, "stale")])])).toThrow("heads disagree");
    expect(() => nativePrefix(line, [native(line.slice(0, 2)), native([pull(3, "stale")], 81)])).toThrow(
      "heads disagree",
    );
  });

  it("preserves all 31 splits even when GitHub returns the upper stack first", () => {
    for (let split = 1; split < line.length; split += 1) {
      const stacks = [native(line.slice(split), 70), native(line.slice(0, split))];
      expect(nativePrefix(line, stacks).link).toStrictEqual([]);
      expect(nativePrefix([...line, pull(33, c)], stacks).link).toStrictEqual(["stack", "link", "70", "33"]);
    }
  });

  it("refuses gaps, overlaps, reordering and extra open members", () => {
    for (const stacks of [
      [native(line.slice(17))],
      [native([pull(33, c), ...line])],
      [native(line.slice(0, 17)), native(line.slice(18), 81)],
      [native(line.slice(0, 17)), native(line.slice(16), 81)],
      [native(line.slice(0, 17)), native(line.slice(17).toReversed(), 81)],
      [native(line.toReversed())],
      [native([...line, pull(33, c)])],
    ])
      expect(() => nativePrefix(line, stacks)).toThrow("one prefix");
  });
});

describe("publishing an ordered line", () => {
  const up = join(co, "up.git");
  git("init", "-q", "--bare", "-b", "main", up);
  git("remote", "add", "origin", up);
  git("switch", "-q", "--detach", trunk);
  const extra = step("other.txt", "another branch\n");
  const line = [pull(1, a), pull(2, b), pull(3, c)];
  const other = { ...pull(4, extra), baseRefName: "main" };
  const all = [...line, other];
  git(
    "push",
    "-q",
    "origin",
    `${trunk}:refs/heads/main`,
    ...all.map((item) => `${item.headRefOid}:refs/heads/${item.headRefName}`),
  );
  git("fetch", "-q", "origin");

  it("offers one repair for stale trunk, child and native membership", () => {
    const stale = [pull(1, fixed), pull(2, b)];
    expect(stackNotes(co, line, "main", extra, []).at(-1)).toContain("--onto-main 3");
    expect(stackNotes(co, stale, "main", trunk, [])).toContain("#2 misses #1");
    expect(stackNotes(co, line, "main", trunk, []).at(-1)).toContain("--link 3");
    expect(stackNotes(co, line, "main", trunk, [native(line)])).toHaveLength(1);
    const split = [native(line.slice(1), 81), native(line.slice(0, 1))];
    expect(stackNotes(co, line, "main", trunk, split)).toStrictEqual([
      "native stacks 80, 81: 3/3 through #3",
    ]);
  });

  it("refuses to replay the same old parent through an overlapping chain after main advances", () => {
    const second = { ...pull(2, b), baseRefName: "main" };
    git("update-ref", "refs/remotes/origin/advanced", extra);
    const split = [pull(1, a), second].map((item) => ({ ...item, baseRefName: "advanced" }));
    expect(() => planLine(co, split, "advanced", [1, 2], "replay")).toThrow("overlaps rewritten history");
  });

  it("rejects a stale child, partial chain, fork and repeated stack before publishing", () => {
    expect(() => planLine(co, [pull(1, fixed), pull(2, b)], "main", [2], "link")).toThrow("must extend");
    expect(() => planLine(co, all, "main", [2], "replay")).toThrow("must top");
    expect(() => planLine(co, all, "main", [3, 3], "replay")).toThrow("once");
    expect(() => planLine(co, [...line, { ...other, baseRefName: "p1" }], "main", [3], "link")).toThrow(
      "fork",
    );
  });

  it("extends only the upper stack and confirms the split before clearing recovery", () => {
    const plan = planLine(co, all, "main", [3], "link");
    const writes: string[] = [];
    let combined = false;
    const gh = (args: readonly string[]) => {
      if (args[1] === "list") return capturedJsonStringify(all);
      if (args[0] === "api") {
        if (combined) return capturedJsonStringify([[native(line)]]);
        return capturedJsonStringify([
          [native(line.slice(1, writes.length === 0 ? 2 : 3), 81)],
          [native(line.slice(0, 1))],
        ]);
      }
      writes.push(args.join(" "));
      combined = true;
      return "";
    };
    expect(republish(co, plan, "verify", gh, "dry-run")).toContain("gh 'stack' 'link' '81' '3'");
    expect(writes).toStrictEqual([]);
    expect(() => republish(co, plan, "verify", gh)).toThrow("not confirmed");
    expect(keptRepublish(co)?.plan).toStrictEqual(plan);
    combined = false;
    republish(co, plan, "verify", gh);
    expect(writes).toStrictEqual(["stack link 81 3"]);
    expect(keptRepublish(co)).toBeNull();
  });

  it("keeps the recovery plan if main moves during linking", () => {
    const plan = planLine(co, all, "main", [3], "link");
    let linked = false;
    const gh = (args: readonly string[]) => {
      if (args[0] === "api") return capturedJsonStringify([[native(linked ? line : line.slice(0, 2))]]);
      if (args[1] === "list") return capturedJsonStringify(all);
      gitText(up, "update-ref", "refs/heads/main", extra);
      linked = true;
      return "";
    };
    expect(() => republish(co, plan, "verify", gh)).toThrow("origin/main moved");
    expect(keptRepublish(co)?.plan).toStrictEqual(plan);
    gitText(up, "update-ref", "refs/heads/main", trunk);
    republish(co, plan, "verify", gh);
    expect(keptRepublish(co)).toBeNull();
  });

  it("replays an explicit second line, resumes after a failed link and refuses a stale lease", () => {
    const plan = planLine(co, all, "main", [3, 4], "replay");
    const to = plan.moves.at(-1)?.to ?? "";
    expect(git("rev-parse", `${to}^`)).toBe(c);
    expect(show(to, "other.txt")).toBe("another branch");
    const writes: string[] = [];
    const current = () => [
      ...line,
      {
        ...other,
        headRefOid: git("rev-parse", "origin/p4"),
        baseRefName: writes.length === 0 ? "main" : "p3",
      },
    ];
    const gh = (args: readonly string[]) => {
      if (args[0] === "api") return capturedJsonStringify([[native(writes.length < 3 ? line : current())]]);
      if (args[1] === "list") return capturedJsonStringify(current());
      writes.push(args.join(" "));
      return "";
    };
    const preview = republish(co, plan, "verify", gh, "dry-run");
    expect(preview.join(" ")).toContain("--atomic");
    expect(writes).toStrictEqual([]);
    expect(() =>
      republish(co, plan, "verify", (args) => {
        const result = gh(args);
        if (args[1] === "edit") throw new Error("interrupted after base edit");
        return result;
      }),
    ).toThrow("after base edit");
    expect(git("rev-parse", "origin/p4")).toBe(extra);
    expect(keptRepublish(co)?.plan).toStrictEqual(plan);
    expect(() => republish(co, plan, "verify", gh)).toThrow("--resume");
    expect(git("rev-parse", "origin/p4")).toBe(to);
    const kept = keptRepublish(co);
    expect(kept?.plan).toStrictEqual(plan);
    expect(() => republish(co, plan, "verify", () => capturedJsonStringify(all))).toThrow("head and base");
    expect(keptRepublish(co)).toStrictEqual(kept);
    const resumed = republish(co, kept?.plan ?? plan, "verify", gh);
    expect(resumed.join(" ")).not.toContain("push");
    expect(writes).toStrictEqual(["pr edit 4 --base p3", "stack link 80 4", "stack link 80 4"]);
    expect(keptRepublish(co)).toBeNull();
    git("push", "-q", "origin", `${fixed}:refs/heads/p1`, "--force-with-lease");
    expect(() => republish(co, plan, "verify", gh)).toThrow("moved or disappeared");
    expect(keptRepublish(co)).toBeNull();
  });
});
