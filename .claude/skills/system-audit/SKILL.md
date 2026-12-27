---
name: system-audit
description: "Audit Anabasis subsystems read-only against the v1.0 pillars (`flaws`, `rethink`, `delete`, `factors`, `fault-tolerance`) with an independent challenge pass."
---

# System audit

Read-only whole-system audit at a pinned commit against `AGENTS.md` §1. Independent sessions inspect one subsystem through one lens, a challenger tries to refute their claims, and the primary vets every claim at source/logs before any edit. Everything is open to challenge except measurement validity (sandbox wall and rules 3–8).

## Pillars & v1.0 bar

`docs/plan.md` holds the figures of today and `docs/backlog/v1-bar.md` the reasons. Every row must be met on its reader before `v1.0.0`, unless the operator waives it. Thresholds never reach any seat. Read `climb` together with `outside`.

| Pillar | v1.0 bar | Reader |
| --- | --- | --- |
| `wall` | The full gate passes on macOS and Linux Bubblewrap at the top. No `sandbox-crash` in the proof runs | `bun run gate` on both; `ci.yml`; `close.ts` |
| `supply` | Comparisons after the opening clear `comparisonFloor` in tasks that are not level, by validity in constrained domains and by code and points in open work. A stronger plain solver beats a weaker one beyond the A/A spread | `reading.ts --zone`; `table.ts --rows runs`; `runs bench` |
| `climb` | At least `2` promotions in one fresh campaign at one commit, for each of `{claude, openai-codex} x {jobstat, a cold domain}`, each won on tasks written after the harness was frozen. `buffer` stays the control for regressions | `release-proof.ts`; `close.ts` (`barLines`); `starter-reads.ts` for older logs |
| `outside` | A frozen `jobstat` harness beats the plain agent of the same sitting on tasks nobody read, with at least `2` attempts a side and terms fixed beforehand. Parity with Harness² is a claim of its own: beat its held-out arm and stay within a margin fixed beforehand of its arm for one task, in one sitting | `runs bench`; `studies/harness2/score.ts`; `studies/harness2/compare.ts` |
| `false-positives` | The exact `95%` upper bound on A/A steps is at most twice the level, by level, over every powered control of the release. No campaign is left out for its outcome | `table.ts --rows releases`; `close.ts` (`barLines`) |
| `audit` | Blind labels on at least `30` rejections with `8` check defects (`3/4` caught, at most `1/10` of real failures voided) and `20` passes (at most `1/10` wrong). Where points carry the decision, a blind sample of marks too | `tools/campaign/settle.ts` |
| `grounding` | In one domain a staged engine changes a verdict when it is removed, with no unadmitted instrument. In open work every requested file is checked against hidden values or points | `close.ts` (`unadmitted`); `acceptance.ts`; `wri reader grounding` |
| `economy` | Dollars and active hours per promotion, and outside the cost per task beside the plain agent's, all on one meter | `close.ts`; `table.ts --rows cost`; `studies/harness2/score.ts` |
| `systems` | Tools without the guide are read outside (`programs-of:<digest>`). A claim that a cheaper solver with a harness replaces a dearer one needs its own comparison | `runs bench`; `tools/campaign/checkpoint.ts` |

## Lenses & procedure (`.ana/wri/<date>-<subject>-audit-<round>/`)

| Lens | Method |
| --- | --- |
| `flaws` | Predict log counts before searching, then count (`<= 3` findings R1, `<= 2` later) |
| `rethink` | Sketch design from `AGENTS.md` §1 *before opening code*, then compare symmetrically |
| `delete` | Audit rule-13 chains; count option values, branch events, and export readers |
| `factors` | Check each pillar's failure mode, owning fold, and restatement consistency |
| `fault-tolerance` | Probe mid-line kills, torn appends, provider errors, missing walls, concurrent writers, load/clock drift, dead hosts |

Every lens also emits uncapped **Does not make sense** items (`path:line`, anomaly, one verifiable sentence). Subsystems: `measurement`, `learning_loop`, `runtime_recovery`, `accumulated_capability`, `evaluation_grounding`, `factors`, `operator_surface`, `whole`.

1. **Pin:** `git worktree add --detach ../anabasis-audit-<round> <commit>` and snapshot recent runs via `bun run runs status` or `bun .claude/skills/promotion-tuner/scripts/table.ts --rows runs`.
2. **Brief & run:** copy [references/brief.md](references/brief.md) to `<dir>/shared-instructions.md` (listing prior confirmed findings under **Assumed repaired**); run 3–6 read-only sessions (including `rethink`) on the operator's named backend. Give source and logs, never your hypothesis.
3. **Challenge & vet:** hand raw claims (reasoning stripped) to an independent read-only challenger; triage by first blocked v1.0 row; recount in `<dir>/vetting.md` (`confirmed` | `plausible` | `refuted`); report ranked findings, complexity deltas, and v1.0 status.

## When to combine or hand off

| Scenario | Combine with / hand off to |
| --- | --- |
| Taking a fast live fleet & harness-footprint baseline before pinning an audit | [campaign-checkup](../campaign-checkup/SKILL.md) (`table.ts --rows runs,harnesses`) |
| Auditing seat boundaries, Rule 3 walls, or campaign loop / scoring owners | [design-and-seats](../design-and-seats/SKILL.md) · [campaign-mechanics](../campaign-mechanics/SKILL.md) · [comparison-reading](../comparison-reading/SKILL.md) |
| Sweeping archived logs to test whether a suspected flaw recurs empirically | [promotion-tuner](../promotion-tuner/SKILL.md) + [whole-run-investigation](../whole-run-investigation/SKILL.md) |
| Turning vetted `flaws` / `rethink` / `delete` findings into minimal owners & PRs | [commit-r](../commit-r/SKILL.md) / [simplify](../simplify/SKILL.md) → [stack-pr](../stack-pr/SKILL.md) |
