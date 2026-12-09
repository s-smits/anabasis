#!/usr/bin/env python3
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from collections import Counter
from dataclasses import dataclass

EXCLUDE = re.compile(
    r"(^|/)generated/|\.jsonl$"
    r"|\.(md|mdx|txt)$"
    r"|(^|/)(test|tests|__tests__)/|\.(test|spec)\.[cm]?tsx?$"
    r"|(^|/)(vendor|vendored|third_party)/|\.venv/|\.uv-cache/"
    r"|(^|/)node_modules/"
)
SOURCE_ROOTS = ("src/", "tools/", "packages/", ".claude/skills/")
SOURCE_SUFFIX = (".ts", ".tsx", ".mts", ".js", ".mjs", ".py", ".sh")
PROMPT_FILES = (
    "src/builder/prompt.ts", "src/builder/tools.ts", "src/builder/memory.ts",
    "src/builder/past.ts", "src/builder/session.ts", "src/examiner/prompt.ts",
    "src/examiner/draft.ts", "src/examiner/session.ts", "src/examiner/write.ts",
    "src/examiner/shell.ts", "src/examiner/record.ts", "src/solver/prompt.ts",
    "src/harness/starter.ts", "src/tools/coding.ts", "src/tools/answer.ts",
    "src/solver/run.ts", "src/audit/auditor.ts", "src/audit/draft-audit.ts",
    "src/audit/probe.ts", "tools/campaign/campaign-actions.ts", "tools/campaign/campaign-terms.ts",
)
WAIVER_FILE = "tools/oxlint/not-slop.tsv"
POLICY_FILE = "tools/loc/source-policy.json"

DECISION = re.compile(r"\bif\s*\(|\bfor\s*\(|\bwhile\s*\(|\bcase\s+|\bcatch\s*\(|&&|\|\||\?\?|\?\.|\s\?\s")
SHELL_DECISION = re.compile(r"^\s*(?:if|elif|for|while|until|case)\b|&&|\|\|", re.M)
SHEBANG = re.compile(r"#!.*\b(?:sh|bash|zsh)\b")
PY_DECISION = re.compile(r"^\s*(?:if|elif|for|while|except)\b|\band\b|\bor\b", re.M)
PY_PROSE = re.compile(r'""".*?"""|#[^\n]*', re.S)
EXPORT = re.compile(r"^\s*export\s+(?:const|function|class|interface|type|enum|async)\b", re.M)
OPTIONAL = re.compile(r"[A-Za-z_$][\w$]*\?:")
LITERAL = re.compile(r'"(?:[^"\\\n]|\\.)*"' r"|'(?:[^'\\\n]|\\.)*'" r"|`(?:[^`\\]|\\.)*`", re.S)
IMPORT = re.compile(r"""\bfrom\s+["']([.#][^"']*)["']|\bimport\s*\(\s*["']([.#][^"']*)["']""")
CODE = re.compile(r"""\b(?:code|kind|check)\s*:\s*["']([a-z][a-z0-9]*(?:-[a-z0-9]+){1,6})["']""")
ENV = re.compile(r"""(?:Bun\.env|process\.env)(?:\.([A-Z][A-Z0-9_]*)|\[["']([A-Z][A-Z0-9_]*)["']\])""")
SIGNATURE = re.compile(r"(?:function\s+[\w$]*\s*|\b[\w$]+\s*)\(([^()]*)\)\s*(?::[^{=;]+)?(?:=>|\{)")


@dataclass
class Measure:
    files: int = 0
    nonblank: int = 0
    test_nonblank: int = 0
    decisions: int = 0
    decision_density: float = 0.0
    import_edges: int = 0
    mean_fanout: float = 0.0
    hub_files: int = 0
    max_fanin: int = 0
    exports: int = 0
    optional_fields: int = 0
    wide_signatures: int = 0
    refusal_codes: int = 0
    env_knobs: int = 0
    waived_findings: int = 0
    copied_ceilings: int = 0
    prompt_bytes: int = 0


LABEL = {
    "files": "source files", "nonblank": "nonblank source lines", "test_nonblank": "nonblank test lines",
    "decisions": "decision points (proxy)", "decision_density": "decisions per 100 lines",
    "import_edges": "internal import edges", "mean_fanout": "mean fan-out",
    "hub_files": "hub files (fan-out >= p90)", "max_fanin": "max fan-in",
    "exports": "exported symbols", "optional_fields": "optional fields",
    "wide_signatures": "signatures with 5+ params", "refusal_codes": "distinct refusal codes",
    "env_knobs": "environment knobs", "waived_findings": "waived findings",
    "copied_ceilings": "copied-file ceilings", "prompt_bytes": "prompt literal bytes",
}
GROUPS = (
    ("how much is there", ("files", "nonblank", "test_nonblank")),
    ("how much branching", ("decisions", "decision_density")),
    ("how tangled", ("import_edges", "mean_fanout", "hub_files", "max_fanin")),
    ("how wide the interface", ("exports", "optional_fields", "wide_signatures")),
    ("how many rules", ("refusal_codes", "env_knobs")),
    ("how much is excused", ("waived_findings", "copied_ceilings")),
    ("how much a model reads", ("prompt_bytes",)),
)


def git(repo: str, *args: str) -> str:
    done = subprocess.run(["git", "-C", repo, *args], capture_output=True, text=True, check=False)
    if done.returncode != 0:
        sys.exit(f"git {' '.join(args)}: {done.stderr.strip()}")
    return done.stdout


def blob(repo: str, rev: str, path: str) -> str:
    done = subprocess.run(["git", "-C", repo, "show", f"{rev}:{path}"], capture_output=True, text=True, check=False)
    return done.stdout if done.returncode == 0 else ""


def origin(repo: str) -> str:
    url = git(repo, "remote", "get-url", "origin").strip()
    return re.sub(r"^.*[:/]([^/:]+/[^/]+?)(?:\.git)?$", r"\1", url)


def resolve_rev(repo: str, rev: str) -> str:
    number = re.fullmatch(r"#(\d+)|pr/(\d+)", rev)
    if number is None:
        return rev
    pr = number.group(1) or number.group(2)
    named = subprocess.run(
        ["gh", "pr", "view", pr, "--repo", origin(repo), "--json", "headRefName", "-q", ".headRefName"],
        capture_output=True, text=True, check=False, cwd=repo,
    )
    if named.returncode != 0:
        sys.exit(f"gh pr view {pr}: {named.stderr.strip()}")
    branch = named.stdout.strip()
    for candidate in (f"origin/{branch}", branch):
        if subprocess.run(["git", "-C", repo, "rev-parse", "--verify", "-q", candidate], capture_output=True, check=False).returncode == 0:
            return candidate
    git(repo, "fetch", "origin", f"pull/{pr}/head:refs/remotes/origin/pr/{pr}")
    return f"origin/pr/{pr}"


def is_source(path: str, suffixes: tuple[str, ...] = SOURCE_SUFFIX) -> bool:
    return path.startswith(SOURCE_ROOTS) and path.endswith(suffixes) and EXCLUDE.search(path) is None


def decisions(path: str, text: str) -> int:
    if path.endswith(".py"):
        return len(PY_DECISION.findall(PY_PROSE.sub("", text)))
    shell = path.endswith(".sh") or SHEBANG.match(text) is not None
    return len((SHELL_DECISION if shell else DECISION).findall(text))


def is_test(path: str) -> bool:
    return bool(re.search(r"(^|/)(test|tests)/|\.(test|spec)\.[cm]?tsx?$", path)) and "node_modules" not in path


def literal_bytes(text: str) -> int:
    return sum(len(m.group(0).encode()) - 2 for m in LITERAL.finditer(text))


def wide_signatures(text: str) -> int:
    return sum(1 for m in SIGNATURE.finditer(text) if m.group(1).strip() and m.group(1).count(",") >= 4)


def excused(repo: str, rev: str) -> tuple[int, int]:
    rows = [line for line in blob(repo, rev, WAIVER_FILE).splitlines() if line.strip()]
    try:
        policy = json.loads(blob(repo, rev, POLICY_FILE) or "{}")
    except json.JSONDecodeError:
        policy = {}
    return max(0, len(rows) - 1), len(policy.get("copiedFileLimits", {}))


def subpath_aliases(repo: str, rev: str) -> dict[str, str]:
    try:
        imports = json.loads(blob(repo, rev, "package.json") or "{}").get("imports", {})
    except json.JSONDecodeError:
        return {}
    return {name.rstrip("*"): target.removeprefix("./").rstrip("*") for name, target in imports.items() if isinstance(target, str)}


def resolve(importer: str, target: str, aliases: dict[str, str]) -> str | None:
    if target.startswith("#"):
        prefix = next((name for name in aliases if target.startswith(name)), None)
        return None if prefix is None else aliases[prefix] + target[len(prefix):]
    parts = importer.rsplit("/", 1)[0].split("/")
    for piece in target.split("/"):
        if piece == ".":
            continue
        if piece == "..":
            if parts:
                parts.pop()
        else:
            parts.append(piece)
    return "/".join(parts)


def measure(repo: str, rev: str, per_file: bool) -> tuple[Measure, dict[str, int]]:
    total, lines_by_file = Measure(), {}
    codes, knobs, fanout, fanin = set(), set(), Counter(), Counter()
    paths = set(p for p in git(repo, "ls-tree", "-r", "--name-only", rev).splitlines() if p)
    aliases = subpath_aliases(repo, rev)
    for path in sorted(paths):
        if is_test(path) and path.endswith(SOURCE_SUFFIX):
            total.test_nonblank += sum(1 for line in blob(repo, rev, path).split("\n") if line.strip())
            continue
        bare = "." not in path.rsplit("/", 1)[-1] and is_source(path, ("",))
        if not (bare or is_source(path)):
            continue
        text = blob(repo, rev, path)
        if bare and SHEBANG.match(text) is None:
            continue
        nonblank = sum(1 for line in text.split("\n") if line.strip())
        total.files += 1
        total.nonblank += nonblank
        total.decisions += decisions(path, text)
        total.exports += len(EXPORT.findall(text))
        total.optional_fields += len(OPTIONAL.findall(text))
        total.wide_signatures += wide_signatures(text)
        codes.update(m.group(1) for m in CODE.finditer(text))
        knobs.update(m.group(1) or m.group(2) for m in ENV.finditer(text))
        for match in IMPORT.finditer(text):
            target = resolve(path, match.group(1) or match.group(2) or "", aliases)
            if target is not None:
                fanout[path] += 1
                fanin[target] += 1
        if per_file:
            lines_by_file[path] = nonblank
    total.refusal_codes = len(codes)
    total.env_knobs = len(knobs)
    total.import_edges = sum(fanout.values())
    total.mean_fanout = round(total.import_edges / max(1, len(fanout)), 2)
    if fanout:
        ranked = sorted(fanout.values())
        p90 = ranked[min(len(ranked) - 1, int(len(ranked) * 0.9))]
        total.hub_files = sum(1 for count in fanout.values() if count >= p90)
    total.max_fanin = max(fanin.values(), default=0)
    total.decision_density = round(total.decisions / max(1, total.nonblank) * 100, 2)
    total.waived_findings, total.copied_ceilings = excused(repo, rev)
    for path in PROMPT_FILES:
        if path in paths:
            total.prompt_bytes += literal_bytes(blob(repo, rev, path))
    return total, lines_by_file


def cell(value: float) -> str:
    return f"{value:,.2f}" if isinstance(value, float) else f"{value:,}"


def delta(base: float, head: float) -> str:
    moved = head - base
    return (f"{moved:+,.2f}" if isinstance(moved, float) else f"{moved:+,}") if moved else "0"


def pct(base: float, head: float) -> str:
    return "n/a" if base == 0 else f"{(head - base) / base * 100:+.1f}%"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("revs", nargs="*", default=["HEAD"])
    ap.add_argument("--repo", default=".")
    ap.add_argument("--per-file", action="store_true")
    ap.add_argument("--literal-base", action="store_true")
    args = ap.parse_args()
    revs = [resolve_rev(args.repo, rev) for rev in args.revs]
    if len(revs) == 1:
        args.revs.insert(0, f"{args.revs[0]}^")
        revs.insert(0, f"{revs[0]}^")
    if not args.literal_base:
        merged = git(args.repo, "merge-base", revs[0], revs[-1]).strip()
        if merged and merged != git(args.repo, "rev-parse", revs[0]).strip():
            print(f"note: {args.revs[0]} has moved on since {args.revs[-1]} was cut; measuring from their merge base {merged[:9]}.\n")
            revs[0] = merged
    taken = [measure(args.repo, rev, args.per_file) for rev in revs]
    values = [m for m, _ in taken]
    width = max(len(v) for v in LABEL.values())
    heads = [rev.rsplit("/", 1)[-1][-10:] for rev in args.revs]
    print(" -> ".join(args.revs) + "\n")
    print(f"{'measure'.ljust(width)}  " + "  ".join(h.rjust(10) for h in heads) + f"  {'net':>10}  {'':>7}")
    for title, keys in GROUPS:
        print(("- " + title + " ").ljust(width + 14 + 12 * len(heads), "-"))
        for key in keys:
            row = [getattr(m, key) for m in values]
            print(f"{LABEL[key].ljust(width)}  " + "  ".join(cell(v).rjust(10) for v in row) + f"  {delta(row[0], row[-1]):>10}  {pct(row[0], row[-1]):>7}")
    print("\nmodel-visible text, per composer")
    for path in PROMPT_FILES:
        sizes = [literal_bytes(blob(args.repo, rev, path)) for rev in revs]
        if any(sizes):
            print(f"  {sizes[-1] - sizes[0]:>+7,}  {' -> '.join(f'{s:,}' for s in sizes)}  {path}")
    if args.per_file:
        base_files, head_files = taken[0][1], taken[-1][1]
        moved = {p: head_files.get(p, 0) - base_files.get(p, 0) for p in set(base_files) | set(head_files)}
        rows = sorted((d for d in moved.items() if d[1]), key=lambda kv: -abs(kv[1]))[:15]
        if rows:
            print("\nlargest per-file line moves")
            for path, count in rows:
                print(f"  {count:>+6}  {path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
