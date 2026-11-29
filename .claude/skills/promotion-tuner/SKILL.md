---
name: promotion-tuner
description: "Use before changing any scoring, admission, or promotion rule, or when replaying recorded comparisons off-policy, tabulating runs and repriced costs, or checking cohort trends. `scripts/replay.ts` checks whether a tree's scoring rule reproduces recorded promotions and compares alternative rules (`--try`, `--mechanism`, `--against`); `scripts/table.ts` tabulates runs and costs (`--rows cost`); `scripts/trend.ts` tests recent weeks against prior windows with optional `--bench` scores. Off-policy replay never establishes a live improvement."
---

# Promotion tuner

Evaluates alternative scoring and promotion rules off-policy against archived solves (`AGENTS.md` §7; [comparison-reading](../comparison-reading/SKILL.md)): zero model calls, zero log writes. Promotion parameters are operator-controlled experimental conditions; sweeps yield evidence and a recommendation, and **off-policy replay never establishes live improvement**.

## Tunable knobs (`scripts/mechanisms.ts`)

| Parameter | Production owner | `--try` knob |
| --- | --- | --- |
| Validity & objective weights | unweighted sum in `differenceOf` / `pointsOf`, `src/kernel/compare.ts` | `validity=`, `objective=` |
| Resource metric as gain or guard | none in production | `bill=`, `turns=`, `seconds=` (`when=`, `side=`, `lead=`, `floor=`); `mostBill=`, `mostTurns=`, `mostSeconds=` |
| Objective gap floor & gain curve | `GAP_FLOOR`, `gainOver`, `pointsOf` (judged tasks floor code gain before `judgedGain`, `JUDGE_STEP`, equal-weight `holistic`, and keep production's objective under `room`/`gain`) | `room=`, `gain=` |
| Test, unit & inclusion | `flipP` (exact Wilcoxon signed-rank), one-sided `isSignificant`, `pairsOf` | `test=` (`rank`\|`flip`\|`sign`; `STANDARD` tests `sign` and `flip` against `rank`), `untied=`, `level=`, `unit=` (`task`\|`family`\|`first`\|`cap2`\|`cap3`), `retained=` (`in`\|`out`) |
| Custom rule or worktree | | `--mechanism <file>`, `--against <worktree>` (loads `isSignificant`, pre-`a6567557a` `readsStep`, and `stepOf`) |

## Commands

```sh
# 1. Multi-rule panel (--record caches exam-side data under data/derived/)
bun --env-file=.env.runs .claude/skills/promotion-tuner/scripts/replay.ts \
  [--try <knobs>|standard]... [--mechanism <file>]... [--against <worktree>]... [--tree <worktree>] \
  [--from <tag|date>] [--logs <dir>] [--name <campaign>]... [--record <file>] [--refresh] [--split <tag|date>] [--named]

# 2. Single-tree archive reconciliation
bun --env-file=.env.runs .claude/skills/promotion-tuner/scripts/replay.ts \
  [--tree <worktree>] [--logs <dir>] [--since <date>] [--name <campaign>]... [--totals]

# 3. Per-run, per-promotion, repriced-cost or per-release false-positive tables
bun --env-file=.env.runs .claude/skills/promotion-tuner/scripts/table.ts \
  [--rows recent|runs|promotions|cost|releases] [--since <date>] [--name <part>]... [--last 20] \
  [--has <text>]... [--holds <commit>]... [--format md|tsv] [--runs <dir>]

# 4. Multi-week cohort trend & retention (--pack buffer --back 4 for control domain)
bun --env-file=.env.runs .claude/skills/promotion-tuner/scripts/trend.ts \
  [--window 7] [--back 2] [--until <date>] [--pack <pack>]... [--any-setting] \
  [--has <text>]... [--holds <commit>]... [--bench <store> [--bench-tasks <list>]] [--format md|tsv] [--runs <dir>]

# 5. Judged-lane null and power rates on synthetic solves, through the production folds
bun .claude/skills/promotion-tuner/scripts/simulate-scoring.ts \
  [--trials 5000] [--tasks 24] [--solves 2] [--level 0.02] [--bias 0.3] [--weights <c:j>] [--seed 1]
```

`--holds` takes a commit and `--has` a text; both keep only runs whose every launch holds it. `--runs <dir>` reads an offline folder without the registry.

## Reading panels & trends

- **Reconciliation**: a tree reads `read otherwise than stored = 0` on the weighted reports of runs whose commit already scored as it does; older runs move wherever scoring changed after their commit. Readings read otherwise than recorded split into those the tree's test alone flips on the stored scores and those its scores move. Starter reads promote nothing and stay out of the promotion pairs.
- **False-positive rate**: an A/A false step is the reference's mirrored halves read a step one-sided at the comparison's level, counted over the powered A/As (those that could read one), as production's `falsePromotion` (`src/campaign/climb.ts`) counts them. Every reader prints it as `steps/powered` with the 95% exact bound (`upperBound`) and the bar at twice the least level (`AGENTS.md` §1, item 2). The bar reads releases: `table.ts --rows releases` pools each release's whole runs; `trend.ts` counts its windows' runs to a common horizon.
- **Panel columns**: total steps (`+`/`-`), baseline tallies on added steps (`ahead`, `lvl`, `0-0`, `bhd`), `starter` confirmation rate, `A/A (powered)` one-sided false steps of powered A/As by the mechanism's own test and level, of all A/As, with the exact bound, `repeat` sign agreement, median new/reference ratios (`bill`, `turns`, `secs`) and per-step averages (`$/step`, `h/step`), `by pack`.
- **Trends (`trend.ts`)**: truncates cohorts to a common elapsed-hour horizon (`FLOOR` = 6h), separates judged runs from unjudged runs by `setting` unless `--any-setting` is passed, and runs campaign-level permutation (`shiftOf`, `LEVEL` = 0.05: `moved, better` | `moved, worse` | `within inter-run variance` | `too few runs`). `guardOf` pairs promotion speed (`promotions per 100 active hours`) with starter confirmations and post-promotion win rate (`together` | `apart` | `no single direction` | `not read`). `--bench <store>` joins digests to external scores vs same-runtime delivered baselines (`bareSolver` or `baseStarter`, via `scripts/outside.ts`).
- **Epoch spend (`scripts/time.ts`)**: attributes `referee.pair`, `referee.brief`, and comparison solve spend to comparisons; `draft.*`, `referee.draft`, and `exam.*` to Examiner; `referee.finding` to its solve's owner (comparisons, Builder for practice, or Examiner for exam solves); and practice solves to Builder. Unfinished `referee.*` turns follow their reader prefix (`draft-` to Examiner, `judge-` to comparisons, otherwise unattributed rather than Builder).
- **Reverted epochs (`.claude/skills/main/runs.ts`)**: matches each promotion to its own pre-promotion and post-promotion epochs by log index (`epochsOf`), measuring post-revert promotions from the revert boundary (`built.from`, matching `climb.ts`; `time.ts` spans promotion-to-promotion in `replay.ts`) and excluding `reverted` epochs from `reads` and `confirmed` counts.

## Tuning protocol

1. Pre-register predictions in `.ana/wri/<date>-<what>/`.
2. Verify baseline reconciliation, then sweep via `--try`, `--mechanism` or `--against`.
3. Judge against an explicit bar:
   - *Gain*, in this order: (a) more starter confirmations on post-promotion tasks alone (`starter-reads.ts`, comparison-reading), since promotions won on the tasks they were chosen on are selection; (b) no loss on the outside benchmark against `bareSolver` for the digests the rule adds (`trend.ts --bench <store>`); only then (c) promotions up or hours/promotion down. A/A false steps no more than the tree's, their exact bound within the false-positive bar, and no added step contradicted on repeat. A rule that adds promotions only on judged runs, where each difference is one `JUDGE_STEP`, needs (b) before it counts.
   - *Simplification*: keeps all rightful promotions, no added A/A false step, maintains hours/promotion, lowers `reduce-complexity` metrics.
4. Report aggregate counts, digests and campaign names only (no exam-side task measures); validate live only in a fresh run on operator approval (`AGENTS.md` §10).

## Rules already swept

Swept on 2026-11-29 over 505 candidate comparisons and their A/As since 2026-09-01 (`--since 2026-09-01 --from 2026-09-01`). Today's rule reads 230 steps with 7 of 306 powered A/As stepping in that window, and 7 of 310 over all 608 archived A/As (`replay.ts` with no window, bound 4.2%). Pooled over every release the A/A bar is met (7/395, bound 3.3%, `table.ts --rows releases`): that fold counts each A/A as powered when it was recorded, and the 85 it adds are A/As today's test no longer finds powered or cannot re-read, none stepping. Re-propose one of these only with evidence the sweep lacked:

| Rule | Steps | A/A false steps | Verdict |
| --- | --- | --- | --- |
| Sign test in place of signed ranks | 203 | 6/306 | fewer steps at the same rate |
| Fixed net-win share (wins − losses ≥ 0.25N, ≥ 0.3N) or win ratio ≥ 0.65 (or any monotonic sigmoid on them) | 321, 288, 352 | 54/388, 31/354, 119/522 | false steps far above the bar |
| `GAP_FLOOR` 0 (`--against`, code and judged paths) | 243 | 8/348 | +16 −3, all gains in the control domain; loses both steps on the primary domain, one starter-confirmed |
| `GAP_FLOOR` 0.001, 0.0025, 0.005 | 240, 239, 234 | 8/347, 8/338, 8/328 | lose the same two primary-domain steps |
| `GAP_FLOOR` 0.02, 0.05 | 217, 199 | 5/262, 4/192 | lose 13 and 34 steps (0.05 adds 3) |
| Validity only (`objective=0`) | 33 | 0/19 | the objective carries most steps |
| Family as the unit, or 2 tasks per family | 145, 174 | 7/212, 6/232 | fewer steps |

The overlap refusal (`frontierOverlap`, `OVERLAP_LIMIT`) fired in 9 of 395 archived logs, each on a near-full redraw (8 of 8 up to 24 of 24 tasks), so it stays.

## Related skills

- Scoring semantics & comparison scripts: [comparison-reading](../comparison-reading/SKILL.md)
- Framing claims & evidence rungs: [attribution-and-proof](../attribution-and-proof/SKILL.md)
- Per-run or comparison root-cause diagnosis: [whole-run-investigation](../whole-run-investigation/SKILL.md), [comparison-review](../comparison-review/SKILL.md)
- Landing approved rule changes & validating live: [stack-pr](../stack-pr/SKILL.md), [run-improvement-campaign](../run-improvement-campaign/SKILL.md)
