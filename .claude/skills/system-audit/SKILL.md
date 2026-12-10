---
name: system-audit
description: "Audit Anabasis subsystems read-only against the v1.0 pillars (`flaws`, `rethink`, `delete`, `factors`, `fault-tolerance`) with an independent challenge pass."
---

# System audit

Read-only whole-system audit at a pinned commit against `AGENTS.md` §1. Independent sessions inspect one subsystem through one lens, a challenger tries to refute their claims, and the primary vets every claim at source/logs before any edit. Everything is open to challenge except measurement validity (sandbox wall and rules 3–8).

## Pillars & v1.0 bar

Current metrics live in `docs/plan.md` ("The v1.0 bar, now"); rationales in `docs/backlog/v1-bar.md`. Thresholds never reach any seat. Read `climb` together with `outside`.

| Pillar | v1.0 bar | Authoritative reader |
| --- | --- | --- |
| `wall` | All wall tests pass on macOS & Linux at top; `0` `sandbox-crash` in measured runs | `bun run gate` (both OSes); `close.ts` |
| `supply` | Post-setup comps score `>= 6` untied tasks (`0.02`); `>= 1` validity-won step; stronger bare solver beats weaker beyond A/A spread | `reading.ts --zone`; `table.ts --rows runs`; `runs bench` |
| `climb` | `6` confirmed promotions (`climb.ts`) in 1 fresh `jobstat` run + replicated in a cold 2nd domain (`buffer` control), with more `after` slices stepping for ref than starter | `barLines`; `starter-reads.ts`; `table.ts --rows cost` |
| `outside` | Native-`pi` confirmed `jobstat` refs beat `bareSolver` blind beyond Starter spread, non-decreasing along promotions | `runs bench --store`; `score.ts`; `trend.ts --bench` |
| `false-positives` | 95% exact bound on powered A/A false steps `<= 2x` level pooled across release (split validity vs objective-only) | `trend.ts` / `table.ts --rows runs`; `barLines` |
| `audit` | Pooled blind labels: `>= 30` rejections (`>= 8` defects), `>= 3/4` caught, `<= 1/10` `solver-fail` voided; `>= 20` sampled passes, `<= 1/10` wrong | `tools/campaign/settle.ts` (`clears`, `agreement.ts`) |
| `grounding` | One domain where Examiner discovers/installs and runs a pinned OSS reference engine (`.toolchain/` via `stageTools`) with `0` hand-rolled author-only checks (`--admit-authored` unused on stored pack, or real engine-backed checks verified in `VERIFIER TOOL PROVENANCE`, rule 10) | `close.ts` (`unadmitted`); `tools/eval/accept.ts`; `wri.ts reader grounding` |
| `economy` | Single-meter USD & active hours/promotion; reference solve cost `<=` Starter within spread | `close.ts`; `table.ts --rows cost`; `score.ts table` |
| `systems` | Cheaper `builtSolver` matches/beats dearer `bareSolver` on held-out tasks + ablation vs `programs-of:<digest>` | `runs bench`; `checkpoint.ts` |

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
2. **Brief & run:** copy [references/brief.md](references/brief.md) to `<dir>/shared-instructions.md` (listing prior confirmed findings under **Assumed repaired**); run 3–6 read-only sessions (including `rethink`) on the operator's named backend ([codex-gpt-swarm](../codex-gpt-swarm/SKILL.md) only when Codex is named). Give source and logs, never your hypothesis.
3. **Challenge & vet:** hand raw claims (reasoning stripped) to an independent read-only challenger; triage by first blocked v1.0 row; recount in `<dir>/vetting.md` (`confirmed` | `plausible` | `refuted`); report ranked findings, complexity deltas, and v1.0 status.

## When to combine or hand off

| Scenario | Combine with / hand off to |
| --- | --- |
| Taking a fast live fleet & harness-footprint baseline before pinning an audit | [campaign-checkup](../campaign-checkup/SKILL.md) (`table.ts --rows runs,harnesses`) |
| Auditing seat boundaries, Rule 3 walls, or campaign loop / scoring owners | [design-and-seats](../design-and-seats/SKILL.md) · [campaign-mechanics](../campaign-mechanics/SKILL.md) · [comparison-reading](../comparison-reading/SKILL.md) |
| Sweeping archived logs to test whether a suspected flaw recurs empirically | [promotion-tuner](../promotion-tuner/SKILL.md) + [whole-run-investigation](../whole-run-investigation/SKILL.md) |
| Turning vetted `flaws` / `rethink` / `delete` findings into minimal owners & PRs | [commit-r](../commit-r/SKILL.md) / [simplify](../simplify/SKILL.md) → [stack-pr](../stack-pr/SKILL.md) |
| Running parallel read-only audit lenses on Codex when operator names Codex | [codex-gpt-swarm](../codex-gpt-swarm/SKILL.md) |
