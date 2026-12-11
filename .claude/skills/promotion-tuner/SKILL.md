---
name: promotion-tuner
description: "Replay archived comparisons off-policy before changing scoring/admission/promotion rules, tabulate runs/costs/releases, or test cohort trends (`replay`, `table`, `trend`, `simulate-scoring`)."
---

# Promotion tuner

Evaluates scoring and promotion rules off-policy against archived solves (`AGENTS.md` §7; [comparison-reading](../comparison-reading/SKILL.md)): zero model calls, zero log writes. Promotion parameters are operator-controlled experimental conditions; **off-policy replay never establishes live improvement**.

## Tunable knobs (`scripts/panel.ts`)

| Parameter | Production owner | `--try` knob |
| --- | --- | --- |
| Validity & objective weights | unweighted sum in `differenceOf` / `pointsOf`, `src/kernel/compare.ts` | `validity=`, `objective=` |
| Resource metric as gain or guard | none in production | `bill=`, `turns=`, `seconds=` (`when=`, `side=`, `lead=`, `floor=`); `mostBill=`, `mostTurns=`, `mostSeconds=` |
| Objective gap floor & gain curve | `GAP_FLOOR`, `gainOver`, `pointsOf` (code gain floored before `judgedGain`, `JUDGE_STEP`, equal-weight `holistic`) | `room=`, `gain=` |
| Test, unit & inclusion | `wilcoxonP` (exact Wilcoxon signed-rank), one-sided `isSignificant`, `pairsOf` | `test=` (`rank`\|`flip`\|`sign`), `untied=`, `level=`, `unit=` (`task`\|`family`\|`first`\|`cap2`\|`cap3`), `retained=` (`in`\|`out`) |
| Custom rule or worktree | — | `--mechanism <file>`, `--against <worktree>` |

## Commands

```sh
# 1. Multi-rule panel (--record caches exam-side data under data/derived/)
bun --env-file=.env.runs .claude/skills/promotion-tuner/scripts/replay.ts \
  [--try <knobs>|standard]... [--mechanism <file>]... [--against <worktree>]... [--tree <worktree>] \
  [--from <tag|date>] [--logs <dir>] [--name <campaign>]... [--record <file>] [--refresh] [--split <tag|date>] [--named]

# 2. Single-tree archive reconciliation
bun --env-file=.env.runs .claude/skills/promotion-tuner/scripts/replay.ts \
  [--tree <worktree>] [--logs <dir>] [--since <date>] [--name <campaign>]... [--totals]

# 3. Per-run, per-promotion, repriced-cost, per-release honesty or harness-inventory tables
bun --env-file=.env.runs .claude/skills/promotion-tuner/scripts/table.ts \
  [--rows recent|runs|promotions|cost|releases|harnesses] [--since <date>] [--name <part>]... [--last 20] \
  [--has <text>]... [--holds <commit>]... [--format md|tsv] [--runs <dir>]

# 4. Multi-week cohort trend & retention (--pack buffer --back 4 for control domain)
bun --env-file=.env.runs .claude/skills/promotion-tuner/scripts/trend.ts \
  [--window 7] [--back 2] [--until <date>] [--pack <pack>]... [--any-setting] \
  [--has <text>]... [--holds <commit>]... [--bench <store> [--bench-tasks <list>]] [--format md|tsv] [--runs <dir>]

# 5. Judged-lane null and power rates on synthetic solves through production folds
bun .claude/skills/promotion-tuner/scripts/simulate-scoring.ts \
  [--trials 5000] [--tasks 24] [--solves 2] [--level 0.02] [--bias 0.3] [--weights <c:j>] [--seed 1]
```

`--holds` / `--has` filter by commit/source across all launches; `--runs <dir>` reads offline without the registry.

## Reading panels, trends & tuning bar

- **Reconciliation:** a tree reads `read otherwise than stored = 0` on runs scored under the same rule; starter reads promote nothing and stay out of promotion pairs.
- **False-positive rate (`AGENTS.md` §1):** one-sided mirrored reference A/As over powered A/As (`steps/powered`, 95% exact `upperBound` `<= 2x` level). `table.ts --rows releases` pools whole release runs; `trend.ts` truncates cohorts to a common horizon (`FLOOR = 6h`), stratifies judged vs unjudged unless `--any-setting`, runs campaign-level permutation (`shiftOf`, `LEVEL = 0.05`), pairs speed with starter confirmations (`guardOf`), and joins external `--bench <store>` deltas via `scripts/outside.ts`.
- **Epoch spend (`scripts/time.ts`) & reverted epochs (`.claude/skills/main/runs.ts`):** attributes `referee.pair`/`brief` + comparison solves to comparisons, `draft.*`/`exam.*` to Examiner, practice to Builder; measures post-revert epochs from `built.from` and excludes `reverted` epochs from `reads`/`confirmed`.
- **Tuning protocol:** pre-register predictions in `.ana/wri/`, reconcile baseline, then judge gains strictly in order: (a) more unseen post-promotion starter confirmations (`starter-reads.ts`), (b) zero external regression vs `bareSolver` (`trend.ts --bench`), (c) promotions up or `h/promo` down with A/A exact bound within bar and zero repeat contradictions. Simplifications keep all rightful promotions and lower `simplify` complexity metrics. Validate live only in a fresh operator-approved run (`AGENTS.md` §10).

## Rules already swept (`2026-11-29`, `505` comparisons, baseline `230` steps, `7/306` powered A/As; release-pooled `7/395`, bound `3.3%`)

Re-propose only with evidence the sweep lacked:

| Rule | Steps | Powered A/A false steps | Verdict |
| --- | ---: | --- | --- |
| Sign test instead of signed ranks | `203` | `6/306` | fewer steps at same rate |
| Fixed net-win share (`>= 0.25N`, `>= 0.3N`) or win ratio `>= 0.65` | `321`, `288`, `352` | `54/388`, `31/354`, `119/522` | false steps far above bar |
| `GAP_FLOOR` `0` / `0.001` / `0.0025` / `0.005` | `243` / `240` / `239` / `234` | `8/348` .. `8/328` | loses primary-domain steps |
| `GAP_FLOOR` `0.02` / `0.05` | `217` / `199` | `5/262`, `4/192` | loses `13` and `34` steps |
| Validity only (`objective=0`) | `33` | `0/19` | objective carries most steps |
| Family unit or `2`/family cap | `145`, `174` | `7/212`, `6/232` | fewer steps |

`frontierOverlap` (`OVERLAP_LIMIT`) fired in `9/395` archived logs, each on a near-full redraw, so it stays.

## When to combine or hand off

| Scenario | Combine with / hand off to |
| --- | --- |
| Fast mid-run fleet pulse combining `table.ts --rows recent,harnesses` with live checks | [campaign-checkup](../campaign-checkup/SKILL.md) |
| Interpreting scoring math, power, or unseen `after` starter confirmations | [comparison-reading](../comparison-reading/SKILL.md) (`starter-reads.ts`, `size.ts`) |
| Diagnosing why a benchmark or arm dropped in `trend.ts --bench` | [comparison-review](../comparison-review/SKILL.md) + [whole-run-investigation](../whole-run-investigation/SKILL.md) |
| Turning a replay-proved rule simplification into a clean owner rewrite | [simplify](../simplify/SKILL.md) / [commit-r](../commit-r/SKILL.md) → [stack-pr](../stack-pr/SKILL.md) |
| Launching and judging a live ablation after off-policy replay passes | [run-improvement-campaign](../run-improvement-campaign/SKILL.md) |
