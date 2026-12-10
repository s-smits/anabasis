---
name: commit-r
description: "Mandatory 9-step rewrite protocol before overhauling, rebuilding, or accelerating any single compartment, amputating/consolidating tests, or adding another special case: frame, oracle, `R:` removals, minimal owner, mutation verification, and squash."
---

# Commit R

Isolates one compartment, retains existing code and real inputs as a behavioural oracle, and replaces it with the minimal owner satisfying the required outcomes ([simplify](../simplify/SKILL.md) routes structural rewrites here and owns `stack-complexity.py` / `git complexity`). Whole-stack overhauls belong to [stack-pr](../stack-pr/SKILL.md) and [consolidate-stack](../consolidate-stack/SKILL.md).

## Three kinds of pass

Declare pass type, compartment importance, and complexity budget (`git complexity --per-file`) in the commit body of the first `R:` commit (the **frame**: compartment, importance tier, rule-13 concept map, hypothesis & falsifier, prod + test line/branch/export budget, and boundaries):

- **Rewrite** (changes observable outcome or interface): remove replaced tests (`R: <test paths>`); for **high-importance** owners commit concise property/boundary checks before deleting production code (classifying failures against old code), or for **low-importance** surfaces rely on the real-input oracle; remove old production files (`R: <production paths>`), implement the minimal owner, and verify against the oracle (step 8).
- **Refold** (preserves every observable output): keep boundary/property checks untouched (pruning only wording pins blocking the refold), and prove byte-identical output against the oracle on real inputs.
- **Test pass** (keeps production logic unchanged or minimally tuned while shrinking/accelerating suites per `AGENTS.md` §12): amputate low-importance wording/example suites outright, or replace high-importance example suites with space-based checks targeting `>= 50%` net line reduction and `<= 10s` per bounded check ([references/testing-protocol.md](references/testing-protocol.md)).

## Nine-step sequence

1. **Clean base:** branch in a dedicated worktree at stack top ([stack-pr](../stack-pr/SKILL.md)).
2. **Capture the oracle:** run existing checks and save read-only real-input outputs (`runs replay`, `runs rehearse`, `--dry-run`, idle-runner `test/.test-timings.json`, or scratch reader). For behavioural rewrites, start empirical prior triage in parallel (below).
3. **`R: <test paths>`** *(Rewrite / Test pass)*: `git rm` replaced suites and commit with the frame.
4. **Triage and write boundaries — or skip** *(Rewrite / Test pass)*: split mixed compartments by importance ([references/testing-protocol.md](references/testing-protocol.md)). Write zero new unit checks on low-importance/presentation surfaces; on high-importance owners commit minimal space-based or boundary checks, run against old production code, and classify failures.
5. **Design minimal owner** *(Rewrite / Refold)*: apply `simplify`'s shapes (`H1`–`H11`) and ladder, dropping broken rule-13 links, rejecting speculative cache shims, and incorporating prior-triage counts before editing.
6. **`R: <production paths>`** *(Rewrite)*: `git rm` replaced production files and commit.
7. **Implement & clean the strand** *(all passes)*: implement the minimal owner, verify `bun run typecheck`, `bun run lint -- --strict`, `bun tools/loc/source-policy.ts`, `bun run simplify -- --gate`, and owning tests. Drop test-only exports (`tree/no-test-only-export`), delete orphaned helpers, and tighten `comment-ratchet.tsv` (`bun .claude/skills/simplify/scripts/ratchet.ts --write`). On multi-commit overhauls, simulate each commit ([system-path-simulation](../system-path-simulation/SKILL.md)) and send refined diffs back to the same triage subagent.
8. **Verify against the oracle:**
   - Diff outputs on step 2's real inputs (empty diff for refolds; only intended diffs for rewrites) and close all open triage findings.
   - When deleting/replacing high-importance suites, run [test-code-alignment](../test-code-alignment/SKILL.md) (`reach.ts` for function reachability, then `mutate.ts`: `list` → `run --stop-at-kill --timeout 120` → `report [--old old] --survivors`): delete or narrow unused production branches first, close genuine invariant gaps with cluster-killing checks, prove kills via `--only <ids>`, and record retired wording survivors (`> 15%` unexplained halts the pass). Skip `mutate.ts` on pure low-importance amputations.
9. **Measure and squash:** run `git complexity <base> HEAD` (`--per-file` when inspecting file budgets), audit the full `git diff <base>` fresh, save `git branch commit-r/<compartment> HEAD`, `git reset --soft <base>`, run `bun run commit:check`, and commit one squashed commit recording frame, before/after metrics, oracle results, and mutation counts. No separate `/simplify` pass is needed after Commit R.

## Empirical prior triage

For **behavioural rewrites** (prompts, verifier/acceptance gates, scoring/decision rules, redesigned high-importance invariants), pair mechanical oracles with archive triage against `data/runs/` and coupled files ([references/prior-triage.md](references/prior-triage.md)). Skip for byte-identical refolds and low-importance amputations. When subagents are authorised, launch one persistent read-only subagent (`claude-opus-5-5` medium in Claude, `gemini-4-neon` medium `research` in Antigravity; no write tools, no `.env`, no `advisor`), brief initial priors for refutation via `k/N` counts, and keep the same subagent alive across iterations (`VALIDATED` | `REQUIRES CO-TUNING` | `CONFLICT / REVISED`). When subagents are off, run the checklist inline.

## When to combine or hand off

| Scenario | Combine with / hand off to |
| --- | --- |
| Deciding whether a diff needs a local cut or a full `commit-r` rewrite | [simplify](../simplify/SKILL.md) (shapes `H1`–`H11`, `git complexity`) |
| Step 8 verification after deleting/replacing high-importance tests | [test-code-alignment](../test-code-alignment/SKILL.md) (`mutate.ts --old`, `reach.ts`, `<= 10%` answered cap) |
| Proving a behavioural compartment rewrite before live spend | [system-path-simulation](../system-path-simulation/SKILL.md) (paired before/after + regression control) |
| Publishing the squashed rewrite commit or folding a multi-PR stack | [stack-pr](../stack-pr/SKILL.md) (`land --sanitize`) or [consolidate-stack](../consolidate-stack/SKILL.md) |
| Picking the 1–2 urgent compartments after a paused ablation | [run-improvement-campaign](../run-improvement-campaign/SKILL.md) (`plan.md`, Keep-or-Revert) |
