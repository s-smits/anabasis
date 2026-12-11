---
name: consolidate-stack
description: "Regroup, fold, or shrink an open PR stack via Mode A zero-rewrite adjacent folds or Mode B Pareto compartment simplification, trial on a detached worktree, and publish via `republish.ts`."
---

# Consolidate the stack

Rewrites an incrementally grown PR stack so each surviving PR solves a coherent problem set with minimal machinery. Requires operator approval before rewriting/absorbing other sessions' branches (`AGENTS.md` §11) and never merges ([stack-pr](../stack-pr/SKILL.md)).

## 1. Pre-pass: read every body, catalogue & measure overlap

Inspect bottom-to-top without hitting GitHub's 500k GraphQL node limit (`gh pr list --json commits` fails on deep stacks):
- Run `bun .claude/skills/consolidate-stack/scripts/analyze.ts` for chain topology, side/loose PRs, per-PR spans, file-overlap matrix, gross/net churn ratios, and cache/ordering warnings (include or explicitly exclude every off-chain PR).
- **Read every PR body (`gh pr view <n> --json body`):** record per PR: **Problem** (1 sentence; `"none stated"` is a finding), **Evidence** (rule 13), **Owner & tier** (`I0`/`I1` bottom, `I2` middle, `I3` top), **Session boundary**, **`ana/commit` status**, and **`"Not done"`**. Report `N of N bodies read`.
- **Check prior consolidation:** `git log --oneline origin/main -- <hot files>` and `git blame` show surfaces already shrunk or deliberately kept.
- Measure complexity via `stack-complexity.py --per-file` (`git complexity`), recording net prod lines vs `origin/main`.
- **Check launch hooks** before rewriting so no detached waiter launches a run against a moving stack top.

## 2. Route Mode A (Adjacent Fold) vs Mode B (Deep Simplification)

Respect `tools/runtime/gate.ts:contentKey`: adjacent folds preserve commit trees (`0` invalidated `ana/commit` passes), whereas rewriting/reordering commit `k` invalidates `k` and everything above it (editing `gate.ts` or its imports changes `checkerDigest`, invalidating all passes).

- **Mode A — Zero-Rewrite Adjacent Fold** for other sessions' green PRs, clean low-churn groups, or release slicing: point one survivor at the group-top SHA unchanged (`0` rewrites, `0` re-proofs); carry Mode B cuts as compartment PRs at the top (§4).
- **Mode B — Deep 90%-Outcome Simplification** when our slice has `>= 1.3x` gross/net churn, `>= 3` PRs patching one owner, defensive escalation, duplicate readers, or sharp complexity jumps. Rewrite only from the lowest changed own PR upward.

## 3. Rethink combined surfaces (Pareto: 90%+ outcome, ~3x smaller)

Treat each Mode B group as one surface via [simplify](../simplify/SKILL.md) (`H1`–`H11`, Revert-to-Minimal Probe, Ladder Rung 6), targeting net-zero or negative prod lines across the stack:
1. **Rank cuts best-first:** dead code, add-then-remove pairs, duplicate readers, unreachable guards, speculative edge branches already caught higher (`openVerifier`, JSON Schema, Auditor probes, operator gates). List skipped cuts with size.
2. **3x rule boundary:** applies to tooling, diagnostics, reports, and helpers — never to the wall, scoring, comparison terms, verdicts, admission/stop/promotion rules, sandbox, or `EVENT_KINDS` readability. State every traded edge case, higher backstop, and falsifier in `"Not done"`.
3. **Collapse add-retune-revert sequences (`H2`, `H4`)** and replace custom glue with native/upstream primitives and single folds (`H3`, `H6`).
4. **Preserve load-bearing invariants:** wall byte-identity (`seat-view.ts`), historical `EVENT_KINDS`, and behavioural tests (`I0`/`I1` via [commit-r](../commit-r/SKILL.md) + `mutate.ts`).

Mark each PR `keep` | `simplify` | `merge` | `rewrite` | `drop`; report before/after `git complexity` (`"regroup only"` if flat).

## 4. Order dependencies & trial on a detached worktree

Target 5–10 groups (`I0`/`I1` -> `I2` -> `I3`), enforcing four hard ordering edges:
- **1–2 disjoint compartment overhauls per ablation:** keep unexercised compartment overhauls as separate stacked PRs on disjoint prod files (`run-improvement-campaign` §5).
- **Gates above judged sites:** violation fixes beneath the lint rule promoting them.
- **Ledger rows (`not-slop.tsv`) above their rule:** rebuild via `formatLedger` or `bun run not-slop -- prune` (`.gitattributes` `merge=union` silently creates stale rows).
- **Exports with first external reader:** `simplify -- --gate` (`tree/no-unused-export`) fails intermediate commits exporting symbols before an external caller exists.

**Partition deep work by compartment, not PR range:** fold originals by Mode A (keeping passes cached) and build each deep rewrite as a top PR on disjoint files so lanes never conflict. Trial on `git worktree add --detach ../anabasis-regroup-trial origin/main` + `bun install --frozen-lockfile`, checking `typecheck`, `lint -- --strict`, `source-policy.ts`, and `simplify -- --gate` at every group head (and `git diff --quiet <new top> <published top>` for pure Mode A).

## 5. Review, assemble & republish

1. Run read-only per-group reviews on the operator's named backend (2 for `I0`–`I2`, 1 for `I3`; [codex-gpt-swarm](../codex-gpt-swarm/SKILL.md) only when Codex is named), verifying every finding at source.
2. Rebase/autosquash (`git branch consolidate/pre HEAD`; confirm `git diff consolidate/pre HEAD` empty) and run `git rebase --exec 'bun run typecheck && bun tools/loc/source-policy.ts' origin/main`.
3. Pick the central survivor per group (prefer group-top PR in Mode A so `push.length === 0`), update title/labels/absorbed links/`"Not done"`, and replay higher sibling branches.
4. Dry-run then publish atomically:
   ```sh
   bun .claude/skills/stack-pr/scripts/republish.ts --head <bottom>=<sha> ... --absorb <src>=<dst> [--yes]
   ```
   List `--head` bottom-to-top through the highest moved PR, rebase mid-stack side PRs separately (`stackHolding` walks one chain), resume interrupted runs via `.git/ana-republish.json` (`--resume`), and verify `gh api repos/{owner}/{repo}/stacks` shows one clean native stack (`gh stack link <bottom> ... <top>` if needed). Fold fixes into an earlier PR only when no live run is pinned to its head.
5. Re-prove with `bun run land -- <top> --sanitize` (dispatch `ci.yml` `linux` job if `src/sandbox/linux-bwrap.ts` changed), optionally run the fluid pre-proof alignment pass at the settled top ([test-code-alignment](../test-code-alignment/SKILL.md)) before starting proof runs so any fix PR lands before proof receipts pin `headSha`, and report PR reduction, net prod lines vs `origin/main` and pre-consolidation top, per-group complexity, bodies read, invalidated passes, and open operator decisions.

## When to combine or hand off

| Scenario | Combine with / hand off to |
| --- | --- |
| Branching, pushing, restacking, or landing the consolidated stack | [stack-pr](../stack-pr/SKILL.md) (`republish.ts`, `land --sanitize`, release notes) |
| Applying `H1`–`H11` cuts and complexity measurements inside Mode B groups | [simplify](../simplify/SKILL.md) (`stack-complexity.py`, `not-slop`, `ratchet.ts`) |
| Rewriting a high-churn or multi-patch compartment cleanly from scratch | [commit-r](../commit-r/SKILL.md) → [test-code-alignment](../test-code-alignment/SKILL.md) (step 5) |
| Keeping open stacks `<= 12` PRs with `1–2` disjoint overhauls per ablation | [run-improvement-campaign](../run-improvement-campaign/SKILL.md) |
| Running parallel Codex per-group reviews when operator names Codex | [codex-gpt-swarm](../codex-gpt-swarm/SKILL.md) |
