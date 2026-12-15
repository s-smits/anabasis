---
name: system-audit
description: "Audit Anabasis subsystems read-only against the v1.0 pillars (`flaws`, `rethink`, `delete`, `factors`, `fault-tolerance`) with an independent challenge pass."
---

# System audit

Read-only whole-system audit at a pinned commit against `AGENTS.md` §1. Independent sessions inspect one subsystem through one lens, a challenger tries to refute their claims, and the primary vets every claim at source/logs before any edit. Everything is open to challenge except measurement validity (sandbox wall and rules 3–8).

## Pillars & v1.0 bar

Current metrics live in `docs/plan.md` ("The v1.0 bar, now"); rationales and the Harness² parity equation live in `docs/backlog/v1-bar.md`. Thresholds never reach any seat. Read `climb` together with `outside`.

| Pillar | v1.0 bar | Authoritative reader |
| --- | --- | --- |
| `wall` | Full gate passes on macOS and Linux Bubblewrap at top (`ci.yml`); `0` `sandbox-crash` in graduation runs | `bun run gate` (both OSes); `close.ts`; `release-proof.ts` |
| `supply` | Post-setup comparisons score `>= 6` untied tasks (`0.02`, `poweredFloor = 15`), separating on `validity` + `code` in constrained domains and continuous `code` + blinded `tieBreak` `judgePair` in analytical/open domains; stronger `bareSolver` beats weaker beyond `A/A` spread | `reading.ts --zone`; `table.ts --rows runs`; `runs bench` |
| `climb` | `>= 2` retained full-and-`post-promotion: gain` confirmed promotions (`release-proof.ts`) in `1` single-commit fresh campaign per cell across all `4` cells (`{claude, openai-codex} x {jobstat, predeclared cold 2nd domain}`, `buffer` regression control, `0` reverts; `6` confirmations retained as sustained-depth milestone, reporting steps surviving with `judgePair` silenced) | `tools/campaign/close.ts` (`barLines`); `starter-reads.ts`; `release-proof.ts` |
| `outside` | Native `pi-durable` JobBench (`#1514`, `#1528` per-sheet `.xlsx` split + embedded-chart judge): **(1)** frozen `jobstat` `builtSolver` (verified post-export hook/tool survival) beats matched contemporary `pi:base` (`bareSolver`) on a sealed `n >= 2` unburned draw (`compare.ts`, `0.02`, `minGain > 0`), backed by `3`-arm `programs-of` developmental ablation; **(2)** for the `Harness²` parity claim, a contemporary matched `4`-arm sitting beats `Harness² held-out` and clears pre-registered non-inferiority (`lower bound > -delta`) against `Harness² k=1` at `1` rollout/task | `runs bench`; `studies/harness2/score.ts`; `studies/harness2/compare.ts`; `trend.ts --bench` |
| `false-positives` | `0` `A/A` false steps in graduation proof runs (`release-proof.ts`) and `95%` exact upper bound `<= 2x` level (`4.0%` at `0.02`) pooled over all `>= 74` eligible powered `A/A`s in the predeclared protocol cohort *before* outcome-based proof exclusions (split `validity` vs `objective`/`judge`) | `table.ts --rows releases`; `trend.ts`; `tools/campaign/close.ts` (`barLines`) |
| `audit` | Pooled blind labels: `>= 30` rejections (`>= 8` `check-defect`), `>= 3/4` exact `check-defect` caught, `<= 1/10` `solver-fail` voided; `>= 20` sampled passes (covering `jobstat`), `<= 1/10` wrong; plus blinded human audit sample of decisive `judgePair` votes when `tieBreak` carries graduation steps | `tools/campaign/settle.ts` (`clears`, `agreement.ts`) |
| `grounding` | At least one verifiable domain executes a consequential staged OSS/host engine (`stageTools`, counterfactual verdict change on engine removal, `0` unadmitted instruments), and analytical/mixed exams check deliverables against per-task `hidden` targets (`unitBaselineInteriorFaults`, `[unchecked-file:*]`, `coverage-defect`) | `tools/campaign/close.ts` (`unadmitted`); `acceptance.ts`; `wri.ts reader grounding` |
| `economy` | Single-meter USD and active hours/promotion; external `builtSolver` per-task solve USD `<= bareSolver` within baseline spread, with `N`-task serving break-even reported against `Harness² k=1` | `close.ts`; `table.ts --rows cost`; `studies/harness2/score.ts` |
| `systems` | Cheaper solver or lower-effort `builtSolver` matches or beats dearer `bareSolver` on held-out tasks + `programs-of:<digest>` ablation isolating executable `.toolchain/` contribution from `BUILT_AGENTS.md` | `runs bench`; `tools/campaign/checkpoint.ts` |

## Lenses & procedure (`.ana/wri/<date>-<subject>-audit-<round>/`)

| Lens | Method |
| --- | --- |
| `flaws` | Predict log counts before searching, then count (`<= 3` findings R1, `<= 2` later) |
| `rethink` | Sketch design from `AGENTS.md` §1 *before opening code*, then compare symmetrically |
| `delete` | Audit rule-13 chains; count option values, branch events, and export readers |
| `factors` | Check each pillar's failure mode, owning fold, and restatement consistency |
| `fault-tolerance` | Probe mid-line kills, torn appends, provider errors, missing walls, concurrent writers, load/clock drift, dead hosts |

Every lens also emits uncapped **Does not make sense** items (`path:line`, anomaly, one verifiable sentence). Subsystems: `measurement`, `learning_loop`, `runtime_recovery`, `accumulated_capability`, `evaluation_grounding`, `factors`, `operator_surface`, `whole`.

1. **Pin:** `git worktree add --detach ../anabasis-audit-<round> <commit>` and snapshot recent runs via `bun run runs summary` or `bun .claude/skills/promotion-tuner/scripts/table.ts --rows runs`.
2. **Brief & run:** copy [references/brief.md](references/brief.md) to `<dir>/shared-instructions.md` (listing prior confirmed findings under **Assumed repaired**); run 3–6 read-only sessions (including `rethink`) on the operator's named backend. Give source and logs, never your hypothesis.
3. **Challenge & vet:** hand raw claims (reasoning stripped) to an independent read-only challenger; triage by first blocked v1.0 row; recount in `<dir>/vetting.md` (`confirmed` | `plausible` | `refuted`); report ranked findings, complexity deltas, and v1.0 status.

## When to combine or hand off

| Scenario | Combine with / hand off to |
| --- | --- |
| Taking a fast live fleet & harness-footprint baseline before pinning an audit | [campaign-checkup](../campaign-checkup/SKILL.md) (`table.ts --rows runs,harnesses`) |
| Auditing seat boundaries, Rule 3 walls, or campaign loop / scoring owners | [design-and-seats](../design-and-seats/SKILL.md) · [campaign-mechanics](../campaign-mechanics/SKILL.md) · [comparison-reading](../comparison-reading/SKILL.md) |
| Sweeping archived logs to test whether a suspected flaw recurs empirically | [promotion-tuner](../promotion-tuner/SKILL.md) + [whole-run-investigation](../whole-run-investigation/SKILL.md) |
| Turning vetted `flaws` / `rethink` / `delete` findings into minimal owners & PRs | [commit-r](../commit-r/SKILL.md) / [simplify](../simplify/SKILL.md) → [stack-pr](../stack-pr/SKILL.md) |
