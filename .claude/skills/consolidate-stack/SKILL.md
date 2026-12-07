---
name: consolidate-stack
description: "Use when asked to consolidate, regroup, fold, shrink, or overhaul an open PR stack into fewer, simpler pull requests—either via zero-rewrite adjacent folds or deep 90%-outcome simplification. Reads every PR body and the history of earlier consolidation, computes file-overlap and churn ratios, ranks cuts Pareto-first toward net-negative production lines, routes Mode A vs Mode B using ana/commit cache and session ownership, delegates group surface cuts to simplify/commit-r, enforces export/lint/ledger ordering edges, builds deep rewrites as compartment PRs at the top, trials on a scratch worktree, and publishes via republish.ts. Single-PR placement belongs to stack-pr; one-compartment rewrites belong to commit-r."
---

# Consolidate the stack

Rewrites an incrementally grown PR stack so each surviving PR resolves a coherent problem set with minimal machinery. Requires operator authorisation when rewriting or absorbing other sessions' branches (`AGENTS.md` §11) and never merges ([stack-pr](../stack-pr/SKILL.md) §5).

## 1. Pre-pass: read every body, catalogue & measure overlap

Inspect bottom-to-top without overflowing GitHub's 500k GraphQL node limit (`gh pr list --json commits` fails on deep stacks):
- Run `bun .claude/skills/consolidate-stack/scripts/analyze.ts` (one lightweight `gh pr list` + local `git diff --numstat`) for the chain topology, side PRs, per-PR spans, file-overlap matrix, gross/net churn ratios, and cache/ordering warnings. Include every open PR off the chain (side and loose PRs) in scope, or name each one left out and why.
- **Read every PR body before grouping** (`gh pr view <n> --json body`); titles, sizes and branch order hide add-then-remove pairs (one PR adds what a later one deletes) and PRs that conflict with standing operator rules. Record per PR: **Problem** (one sentence; `"none stated"` is a finding), **Evidence** (event/test/refusal/review, rule 13), **Owner & tier** (`I0`/`I1` bottom, `I2` middle, `I3` top), **Session boundary**, **`ana/commit` status**, and **`"Not done"`**. Every listed problem must be resolved or listed under `"Not done"` in a survivor. Report the count read (`26 of 26 bodies read`).
- **Check earlier consolidation**: `git log --oneline origin/main -- <hot files>`, `git blame` on the hotspots, and the previous releases' consolidation PRs show which surfaces were already shrunk and which code a past pass deliberately kept.
- Measure complexity hotspots on target groups via `python3 .claude/skills/reduce-complexity/scripts/measure.py --base <group-base>` or `stack-complexity.py --per-file` (nonblank lines, decisions, exports, prompt bytes), and record net production lines of the stack against `origin/main` before any rewrite.
- **Disarm or check launch hooks** before rewriting: a detached waiter that launches a run at "the stack top" launches on a moving target. Pin each to a commit or name it to the operator.

## 2. Route Mode A (Adjacent Fold) vs Mode B (Deep Simplification)

Respect `tools/runtime/gate.ts:contentKey`: adjacent folds preserve commit trees (`0` invalidated `ana/commit` passes), whereas rewriting or reordering commit `k` invalidates `k` and every commit above it (editing `tools/runtime/gate.ts` or its transitive imports changes `checkerDigest`, invalidating every cached pass in that landing).

- **Mode A — Zero-Rewrite Adjacent Fold** for other sessions' proved green PRs, low-churn clean groups, active landings, or release slicing: fold contiguous PRs by pointing one survivor at the group-top SHA unchanged (`0` rewrites, `0` re-proofs). A release is not limited to Mode A: fold the originals this way, then carry the Mode B cuts as compartment PRs at the top (§4) rather than deferring them to `"Not done"`.
- **Mode B — Deep 90%-Outcome Simplification** when our slice shows `>= 1.3x` gross/net churn, `>= 3` PRs patching one owner, defensive escalation, duplicate readers, or sharp complexity jumps. Rewrite only from the lowest changed own PR upward so lower proved prefixes stay cached.

## 3. Rethink combined surfaces (Pareto: 90%+ outcome, about 3x smaller)

Treat each Mode B group as **one surface** via [simplify](../simplify/SKILL.md) (`H1`–`H11`, Revert-to-Minimal Probe, Ladder Rung 6), optimising net simplicity over lossless history. The target is net-zero or negative production lines across the stack; a slightly weaker tool at about a third of the code is the better trade.

1. **Rank cuts by lines and concepts removed against their cost** (risk, re-proof, rebase) and take them best first: dead code, add-then-remove pairs, duplicate readers, unreachable guards, then speculative edge branches and layered checks a higher layer already catches (`openVerifier` OS sandbox, `answerFormat` JSON Schema, Auditor probes, operator gates). Stop when the next cut costs more than it saves; list skipped cuts with their size. Never skip a cut only to keep cached passes when it is large.
2. **The 3x rule has a boundary**: it applies to tooling, diagnostics, reports and helpers, never to the wall, scoring, comparison terms, verdicts, admission, stop or promotion decisions, the sandbox, or log readability (`EVENT_KINDS`). State every sacrificed edge case, its higher-layer backstop, and its falsifier in `"Not done"`; never delete blindly without problem-table grounding.
3. **Collapse add-retune-revert sequences (`H2`, `H4`)**: when PR `k` adds a workaround and `k+m` reverts or moves it upstream, write the final upstream shape once and drop transitional code and synthetic puzzle tests (`H10`).
4. **Replace glue with native primitives & single folds (`H3`, `H6`)**: use `Bun.Transpiler`, runtime/OS flags, and shared production folds in place of parallel scanners.
5. **Preserve load-bearing invariants**: wall byte-identity (`seat-view.ts`), historical `EVENT_KINDS`, and behavioral outcome tests (rewrite `I0`/`I1` through [commit-r](../commit-r/SKILL.md) with original PRs as oracle + `mutate.ts`). For a rewritten tool, run the old version twice on a fixed target to show it is noise-free, then require the rewrite to give the same verdicts.

Mark each member `keep` | `simplify` | `merge` | `rewrite` | `drop`; verify `measure.py --base <group-base>` and `git complexity` before/after (report `"regroup only"` if flat).

## 4. Order dependencies & trial on a detached worktree

Target 5–10 groups (`I0`/`I1` -> `I2` -> `I3`), enforcing four hard edges (overriding tier defaults when needed):
- **At most 1–2 disjoint compartment overhauls per measured ablation**: keep each unexercised compartment overhaul as its own stacked PR on disjoint production files (with at most 1 speculative seat-prompt experiment per ablation), so a failing overhaul reverts cleanly without disturbing its neighbour (`run-improvement-campaign` §4–§5).
- **Gates above judged sites**: violation fixes stay beneath the lint rule promoting them.
- **Ledger rows (`tools/oxlint/not-slop.tsv`) above their rule**: rebuild reordered deltas via `formatLedger` (`tools/oxlint/not-slop-ledger.ts`) or `bun run not-slop -- prune`, holding rows until their rule arrives (`.gitattributes` `merge=union` silently creates stale rows without git conflicts).
- **Exports with first external reader**: `bun run simplify -- --gate` (`tree/no-unused-export`) fails intermediate commits exporting symbols across `AUTHORED_ROOTS` before an external caller exists.

**Partition deep work by compartment, not by PR range.** Range groups rebuilt on their original bases conflict at the next restack. Instead fold the original PRs by Mode A (every pass stays cached) and build each rewrite as a new PR at the stack top on its own disjoint file set; lanes on disjoint files never conflict, and each can run as its own session. A file-level regroup of a deep stack rarely settles; stop it after one failed attempt. Groups already rebuilt on their original bases restack serially: the lowest group's new top becomes the next group's base, and each group's own agent resolves its conflicts.

Trial on `git worktree add --detach ../anabasis-regroup-trial origin/main`, then `bun install --frozen-lockfile` there (without `node_modules` the pre-push hook fails):
- Cherry-pick groups in order; run `bun run typecheck && bun run lint -- --strict && bun tools/loc/source-policy.ts && bun run simplify -- --gate` at every group head.
- Require `git diff --quiet <new top> <published top>` for Mode A regroups.

## 5. Review, assemble & republish

1. Run read-only per-group reviews on the backend the operator named (2 for `I0`/`I1` and `I2`, 1 for `I3`; [codex-gpt-swarm](../codex-gpt-swarm/SKILL.md) only when Codex is named), checking every finding at source (`AGENTS.md` §11).
2. Rebase/rewrite in per-group lanes from one common base, autosquash (`git branch consolidate/pre HEAD`; confirm `git diff consolidate/pre HEAD` is empty), then verify every commit:
   ```sh
   git rebase --exec 'bun run typecheck && bun tools/loc/source-policy.ts' origin/main
   ```
3. Pick the most central survivor per group (highest importance, then widest scope; in pure Mode A folds, prefer the group-top PR as survivor when importance and scope allow so `push.length === 0` and no closed PR's base branch moves), rewrite title, labels, absorbed PR links and `"Not done"`, and replay higher sibling branches onto the new tip.
4. Dry-run first, then publish atomically with `republish.ts`:
   ```sh
   bun .claude/skills/stack-pr/scripts/republish.ts --head <bottom>=<sha> ... --absorb <src>=<dst> [--yes]
   ```
   `republish.ts` closes absorbed PRs before `git push` without retargeting them to `main`, so closed PRs keep their original narrow incremental diffs rather than cumulative diffs against `main`.
   **Avoid operational traps**:
   - **List `--head` bottom-to-top through the highest moved PR**: `republish.ts` appends unnamed survivors *after* `--head` entries, breaking parent ordering and aborting (`holds`).
   - **Rebase mid-stack side PRs separately**: `pulls.ts:stackHolding` walks one `longest` chain only and aborts on forks.
   - **Check recovery & native stack health**: `.git/ana-republish.json` blocks retries after interruption until `--resume`; after publishing, verify `gh api repos/{owner}/{repo}/stacks` shows one open native stack holding every surviving PR bottom-to-top with zero closed PRs (relink with `gh stack link <bottom> ... <top>` if needed).
   - **Operator-waived sweeps** commit `--no-verify` and prove once at the end (`land -- <top> --sanitize`, then `bun run gate` at the top); the release notes name what still ran and its duration. Fold a fix into the PR whose live run exposed it only when no live run is pinned to that PR's head; otherwise stack it and name the run's commit in the body.
   - **Re-prove cleanly**: run `bun run land -- <top> --sanitize` (reuses unchanged `contentKey` trees; reserve `--from` for operator request since it withholds `mergeable`), and dispatch `.github/workflows/ci.yml` (`linux` job) whenever `src/sandbox/linux-bwrap.ts` changed. Report PR reduction, net production lines across the stack against `origin/main` and against the pre-consolidation top, before/after complexity per group, bodies read, invalidated passes, and open operator decisions.
