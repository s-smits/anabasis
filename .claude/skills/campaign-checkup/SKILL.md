---
name: campaign-checkup
description: "Fast, read-only mid-run and fleet health checkup: live pulse, harness expansiveness (`table.ts --rows harnesses`, `runs view`, `harness-versions.ts`), climb/honesty snapshot, and escalation routing."
---

# Campaign checkup

Read-only mid-run and cross-fleet checkup sitting between [run-management](../run-management/SKILL.md) (operating runs) and [whole-run-investigation](../whole-run-investigation/SKILL.md) (full 6-lane post-mortem). Spends `$0`, starts no solves, writes no logs, and uses existing owning readers exclusively (`AGENTS.md` §5, §9, rule 12).

## Checkup sequence

Run only the tiers needed for the question:

| Tier | Question | Commands |
| --- | --- | --- |
| **1. Live pulse** | Are runs alive, progressing, stalling, or hitting alerts/dues? | `bun run runs pulse` · `bun run runs alerts` · `bun .claude/skills/run-improvement-campaign/scripts/wri2p2.ts due` |
| **2. Harness footprint** | How expansive are built harnesses (`bin` CLIs, authored `lib` lines, `docs` KB, `BUILT_AGENTS.md` lines)? | `bun --env-file=.env.runs .claude/skills/promotion-tuner/scripts/table.ts --rows harnesses --since <date>` · `bun run runs view <name>` · `bun .claude/skills/design-and-seats/scripts/harness-versions.ts <name> --chain` |
| **3. Climb & honesty** | Are promotions holding on unseen `after` tasks, is supply open, and is A/A clean? | `table.ts --rows recent\|runs\|releases --since <date>` · `bun .claude/skills/comparison-reading/scripts/starter-reads.ts <name> --tasks` · `bun .claude/skills/comparison-reading/scripts/reading.ts <name>` · `bun run wri read --log <name>` |
| **4. Cohort trend** | Did a release or stack shift climb, economy, or external transfer over recent runs? | `bun --env-file=.env.runs .claude/skills/promotion-tuner/scripts/trend.ts [--pack <name>] [--bench <store>]` |

`table.ts --rows harnesses` reads `src/harness/programs.ts:harnessInventory` on local worktrees and `--whole` archives (excluding installed `site-packages`/`.venv`/`__pycache__` from authored `lib` counts) and falls back cleanly to the latest `check_harness` log call on log-only remote snapshots.

## Reading the checkup

- **State exact denominators and commit provenance (`AGENTS.md` §9):** quote `n/N` counts, `bun run runs source <name>` commit SHAs, active hours, and armed pauses/hooks before any conclusion.
- **Separate instrument health from product outcome:** check `0` powered A/A false steps, low non-results (`< 5%`), and clean draft/exam flow before interpreting climb or harness diffs.
- **Judge harness size against actual solver use:** a compact `2–4`-CLI `.toolchain/` with `>= 85%` solver adoption and wide `lib/` reuse beats a bloated guide or uncalled scripts; confirm usage via `wri read --log <name>` or `harness-versions.ts --diff`.

## When to combine or hand off

| Finding from checkup | Combine with / hand off to |
| --- | --- |
| Live run needs pause, continue, login rotation, move, or `runs bench` | [run-management](../run-management/SKILL.md) (stop/new spend waits on `AGENTS.md` §3) |
| Need one-shot regression view against baseline, last 5 WRIs, JobBench, or release proofs | [anti-regression](../anti-regression/SKILL.md) (`snapshot.ts`) |
| Harness is guide-bloated, exam-coupled, or unused by solvers | [design-and-seats](../design-and-seats/SKILL.md) (`harness-versions.ts --diff`, `seat-view.ts`) |
| Promotion reported or unseen `after` split looks weak | [comparison-reading](../comparison-reading/SKILL.md) (`starter-reads.ts --tasks`, `size.ts --draw`) |
| External `runs bench` or cross-arm contrast needs unbiased diagnosis | [comparison-review](../comparison-review/SKILL.md) (sealed half-split + blind reading) |
| Run paused/ended, aborted on `check-defects`, or stalled with `0` promos | [whole-run-investigation](../whole-run-investigation/SKILL.md) (6-lane audit) → [run-improvement-campaign](../run-improvement-campaign/SKILL.md) (Keep-or-Revert + 1–2 `commit-r` overhauls) |
| Scoring, draw, or A/A honesty bar drifts across archived runs | [promotion-tuner](../promotion-tuner/SKILL.md) (`replay.ts` off-policy sweep before editing rules) |
| Mid-run anomaly points to a specific seat/code bug | [system-path-simulation](../system-path-simulation/SKILL.md) (`live-seat.ts` paired counterfactual before live spend) |
| Operator asks for an external second opinion or trace bundle | [oracle-handover](../oracle-handover/SKILL.md) (`document.ts`, `grab-traces.ts`, `runs zip`) |
