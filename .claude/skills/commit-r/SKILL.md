---
name: commit-r
description: "Mandatory 6-step E2E-first rewrite protocol before overhauling, rebuilding, or accelerating any single compartment, consolidating suites, or adding another special case: frame and real-input oracle, `R:` removal, minimal E2E-aligned owner, 3-layer alignment funnel (`reach.ts` then `mutate.ts`), test pruning, and squash."
---

# Commit R

Isolates one compartment, keeps existing E2E/component/property suites and real inputs as a live behavioural oracle, deletes the old code (`R:`) so the replacement is designed from first principles, and verifies alignment cheapest-to-deepest ([simplify](../simplify/SKILL.md) routes structural rewrites here and owns `stack-complexity.py` / `git complexity`). Whole-stack overhauls belong to [stack-pr](../stack-pr/SKILL.md) and [consolidate-stack](../consolidate-stack/SKILL.md).

## Two modes

Declare mode, compartment importance, and complexity budget (`git complexity --per-file`) in the commit body of the `R:` commit (the **frame**: mode, compartment, importance tier, rule-13 concept map, hypothesis & falsifier, `prod + test` line/branch/export budget, and boundaries):

- **Owner Rewrite** (refold or behavioural overhaul of a production compartment): keep untouched E2E, wall, and property suites as the live behavioural oracle; delete only the replaced production files (`R: <production paths>`) plus any narrow test whose contract broke on an interface change; design and implement the minimal E2E-aligned owner; verify through the 3-layer alignment funnel (step 5).
- **Suite Consolidation** (keeps production logic unchanged or trims dead branches exposed while shrinking/accelerating suites per `AGENTS.md` §12): amputate low-importance wording/example suites outright (`R: <suite paths>`), or replace high-importance example suites with E2E, space-based, or boundary checks targeting `>= 50%` net line reduction and `<= 10s` per bounded check ([references/testing-protocol.md](references/testing-protocol.md)).

## Six-step sequence

1. **Frame & oracle:** branch in a dedicated worktree at stack top ([stack-pr](../stack-pr/SKILL.md)). Capture read-only real-input oracles (`runs replay`, `runs rehearse`, `--dry-run`, idle-runner `test/.test-timings.json`, `reach.ts` baseline, or scratch reader). For behavioural rewrites, start empirical prior triage in parallel (below). Keep existing E2E, wall, and property suites untouched as the live behavioural oracle.
2. **Burn the boats (`R:`):** `git rm` the replaced compartment (`R: <production paths>` for an Owner Rewrite; `R: <suite paths>` for a Suite Consolidation) and commit with the frame. On an interface-changing Owner Rewrite, remove only the specific tests whose contract changed while leaving the rest of the E2E layer intact.
3. **Design minimal E2E-aligned owner:** apply `simplify` shapes (`H1`–`H11`), fold Round 1 prior-triage counts, drop broken rule-13 links, and reject speculative cache shims. Separate pure decision folds behind one clean in-process entry seam (directly observable to `reach.ts` and batched-LCOV `mutate.ts`) from thin CLI or spawn shells.
4. **Implement & clean the strand:** write the minimal owner (or leaner E2E / space-based / boundary suite for Suite Consolidation). Pass `bun run typecheck`, `bun run lint -- --strict`, `bun tools/loc/source-policy.ts`, `bun run simplify -- --gate`, and existing E2E/component suites. Drop test-only exports (`tree/no-test-only-export`), delete orphaned helpers, and prune tests that only pinned deleted internals or wording. On multi-commit overhauls, simulate each commit ([try-before-launch](../try-before-launch/SKILL.md)) and send refined diffs back to the same triage subagent.
5. **3-layer alignment funnel (delete-first):** run cheapest-to-deepest ([test-code-alignment](../test-code-alignment/SKILL.md)):
   - **L0 (Real-input & E2E oracle):** diff step 1's real-input outputs (empty diff for refolds; only intended diffs for behavioural rewrites) and close all open prior-triage findings.
   - **L1 (Deterministic reachability, `reach.ts --diff <base>`):** require `0` unexpected unentered functions and `0` stale or redundant rows in `answered-reach.tsv`. Clear `0`-hit functions by deleting or inlining dead code first, repairing inert E2E fixtures second, or widening an E2E/property path third (never mocked unit tests).
   - **L2 (Mutation oracle, `mutate.ts`, high-importance decision/wall/safety lines only, after L1 = 0):** follow the loop in [test-code-alignment](../test-code-alignment/SKILL.md): `run --suites auto --stop-at-kill --timeout 120`, then `report --clusters`. Check a miss against the tests the report says were left out. Treat dense survivor clusters (`>= 5` in one function, `>= 10` or `>= 20%` in one file) as a signal to shrink the owner before widening any test; prove kills via `--only <ids>` and keep answered survivors `<= 10%`. Compare old and new tests with `report --old old` (`<= 15%` unexplained `O-`, `0` unread) only during Suite Consolidation when deleting or replacing high-importance suites; skip L2 on pure low-importance or presentation surfaces.
6. **Prune, measure & squash:** check whether the aligned E2E/property coverage renders older unit or example tests redundant and prune them in the same pass so `prod + test` complexity compounds downward. Run `git complexity <base> HEAD` (`--per-file` when inspecting file budgets), audit the full `git diff <base>` fresh, save `git branch commit-r/<compartment> HEAD`, `git reset --soft <base>`, run `bun run commit:check`, and commit one squashed commit recording frame, before/after metrics, oracle results, and L1/L2 counts. No separate `/simplify` pass is needed after Commit R.

## Empirical prior triage

For **behavioural rewrites** (prompts, verifier/acceptance gates, scoring/decision rules, redesigned high-importance invariants), pair mechanical oracles with archive triage against `data/runs/` and coupled files ([references/prior-triage.md](references/prior-triage.md)). Skip for pure refolds whose observable outputs stay identical and for low-importance suite amputations. When subagents are authorised, launch one persistent read-only subagent (`claude-opus-5-5` medium in Claude, `gemini-4-neon` medium `research` in Antigravity; no write tools, no `.env`, no `advisor`), brief initial priors for refutation via `k/N` counts, and keep the same subagent alive across iterations (`VALIDATED` | `REQUIRES CO-TUNING` | `CONFLICT / REVISED`). When subagents are off, run the checklist inline.

## When to combine or hand off

| Scenario | Combine with / hand off to |
| --- | --- |
| Deciding whether a diff needs a local cut or a full `commit-r` rewrite | [simplify](../simplify/SKILL.md) (shapes `H1`–`H11`, `git complexity`) |
| Step 5 verification after deleting/replacing high-importance tests | [test-code-alignment](../test-code-alignment/SKILL.md) (`mutate.ts --old`, `reach.ts`, `<= 10%` answered cap) |
| Proving a behavioural compartment rewrite before live spend | [try-before-launch](../try-before-launch/SKILL.md) (paired before/after + regression control) |
| Publishing the squashed rewrite commit or folding a multi-PR stack | [stack-pr](../stack-pr/SKILL.md) (`land --sanitize`) or [consolidate-stack](../consolidate-stack/SKILL.md) |
| Picking the 1–2 urgent compartments after a paused ablation | [run-improvement-campaign](../run-improvement-campaign/SKILL.md) (`plan.md`, Keep-or-Revert) |
