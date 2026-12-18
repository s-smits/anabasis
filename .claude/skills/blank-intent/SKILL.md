---
name: blank-intent
description: "Create a stripped blank-intent worktree at a chosen commit or PR head without `AGENTS.md`, `README.md`, `docs/`, skills, or agent configs for unanchored code audits."
---

# Blank-intent worktree

Builds a disposable sibling worktree pinned to a specific commit or PR head with all repository-level intent, documentation, skills, and agent configuration swept out. Use it when running unanchored code reviews or blind audits so the reviewer reasons from `src/`, `tools/`, `test/`, `packages/`, and `studies/` code alone rather than prose claims.

## Boundaries

1. **Never edit the source worktree or target PR branch:** leave stripped deletions uncommitted in the disposable worktree and never push its branch.
2. **Never delete permanently:** move swept files and directories to the OS trash (`/usr/bin/trash` on macOS) with explicit paths.
3. **Never modify machine-global configs:** global user instructions and skills outside the repository stay untouched; report them so the operator launches blind sessions with an isolated config or safe mode when needed.

## Procedure

### 1. Pin the exact target commit

Refresh remote refs and inspect the stack so you pin the intended PR head rather than a stale checkout or sibling fork:

```sh
git fetch origin --quiet
bun .claude/skills/stack-pr/scripts/stack.ts
```

Check both the main chain and any entries listed under `off the middle of a stack:` before picking `<target-sha>`.

### 2. Create the worktree and install dependencies

Create a sibling worktree from the raw commit SHA (no upstream tracking branch) and install frozen dependencies:

```sh
git worktree add -b blankIntent<N> ../anabasis-blankIntent<N> <target-sha>
cd ../anabasis-blankIntent<N>
bun install --frozen-lockfile
```

If created from a remote ref instead of a SHA, run `git branch --unset-upstream blankIntent<N>` immediately so nothing pushes back to the PR branch.

### 3. Sweep docs, skills, and agent configs

Move repository-level intent, documentation, and agent configs in the new worktree to trash:

- Root docs and agent dirs: `AGENTS.md`, `README.md`, `.claude/`, `.codex/` (plus any untracked local agent dir or Gemini instructions file if present in the checkout).
- Design and planning docs: `docs/`.
- Linter and UI docs: `tools/oxlint/HABITS.md`, `tools/oxlint/FIXER-DECISIONS.md`, `packages/ui/README.md`, `packages/ui/DESIGN.md`.
- Study write-ups: `studies/README.md`, `studies/harness2/README.md`, `studies/harness2/jobbench-pilot.md`, `studies/transitivity/README.md`, `studies/runs/transitivity/README.md`.

### 4. Verify the sweep

Scan for any remaining Markdown files outside `node_modules` and `.git`:

```sh
find . -name '*.md' -not -path './node_modules/*' -not -path './.git/*'
```

Confirm that only code/test/study fixtures (such as `test/fixtures/harness-min/agent/BUILT_AGENTS.md` and `studies/harness2/jobbench-prompt-original.md`) and `THIRD_PARTY_NOTICES.md` remain. Sweep any newly introduced READMEs or docs revealed by the scan.

### 5. Report state

Report the worktree path, branch name, exact `<target-sha>` (and PR number/branch it came from), swept paths, remaining `.md` files, and a reminder that machine-global instructions and skills outside the repository were left untouched.

## When to combine or hand off

| Scenario | Combine with / hand off to |
| --- | --- |
| Checking active PR heads and forks before pinning `<target-sha>` | [stack-pr](../stack-pr/SKILL.md) (`stack.ts`) |
| Running an unanchored read-only subsystem audit against the stripped worktree | [system-audit](../system-audit/SKILL.md) |
| Packaging runs, traces, or open PR diffs for an external reader instead of a local tree | [oracle-handover](../oracle-handover/SKILL.md) |
