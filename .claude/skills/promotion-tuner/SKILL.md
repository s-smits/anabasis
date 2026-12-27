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
| Objective gap floor & gain curve | `TIE_TOLERANCE`, `objectiveScoreDelta`, `pointsOf` (`unit` scale on `[0, 1]` or relative ratio) | `room=`, `gain=` (`share`\|`sign`\|`log`) |
| Judged work | marks against points (`marks: true`, `src/campaign/comparison.ts`). `judge=` reaches only the votes in older logs (`judgedGain`, `TIE_BREAK_STEP`, `JUDGE_STEP`) | `judge=` (`tree`\|`off`\|`tiebreak`\|`weighted`) |
| Test, screening, unit & inclusion | `wilcoxonP` / `signTestP` (`stepTestIn`), one-sided `isSignificant`, `splitMirroredAA`, the sign test and `hasMaterialRegression` on marked exams, Stage-1 screen (`SCREEN_TASKS = 10`, `SCREEN_MIN_TASKS = 12` in `src/kernel/compare.ts`) | `test=` (`rank`\|`flip`\|`sign`), `screen=`, `untied=`, `level=`, `unit=` (`task`\|`family`\|`first`\|`cap2`\|`cap3`), `retained=` (`in`\|`out`) |
| Resource metric as gain or guard | cost as a guard only: `costsMore`, `src/campaign/comparison.ts` | `bill=`, `turns=`, `seconds=` (`when=`, `side=`, `lead=`, `floor=`); `mostBill=`, `mostTurns=`, `mostSeconds=` |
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
  [--trials 5000] [--tasks 24] [--solves 2] [--level 0.15] [--bias 0.3] \
  [--mode tiebreak|weighted] [--test wilcoxon|sign] [--weights <c:j>] [--seed 1]
```

`--holds` / `--has` filter by commit/source across all launches; `--runs <dir>` reads offline without the registry.

## Reading panels, trends & tuning bar

- **Reconciliation:** a tree reads `read otherwise than stored = 0` on runs scored under the same rule (`StepTest` read per comparison via `stepTestIn`); starter reads promote nothing and stay out of promotion pairs.
- **False-positive rate (`AGENTS.md` §1):** one-sided mirrored reference A/As over powered A/As (`steps/powered`, 95% exact `upperBound` `<= 2x` level). `table.ts --rows releases` pools whole release runs; `trend.ts` truncates cohorts to a common horizon (`FLOOR = 6h`), stratifies judged vs unjudged unless `--any-setting`, runs campaign-level permutation (`shiftOf`, `LEVEL = 0.05`), pairs speed with starter confirmations (`guardOf`), and joins external `--bench <store>` deltas.
- **Epoch spend (`src/kernel/meter.ts`) & reverted epochs (`.claude/skills/main/runs.ts`):** attributes `referee.pair`/`brief` + comparison solves to comparisons, `draft.*`/`exam.*` to Examiner, practice to Builder; measures post-revert epochs from `built.from` and excludes `reverted` epochs from `reads`/`confirmed`.
- **Tuning protocol:** pre-register predictions in `.ana/wri/`, reconcile baseline, then judge gains strictly in order: (a) in campaigns opened before 19 December 2026, more unseen post-promotion starter confirmations (`starter-reads.ts`), (b) zero external regression vs `bareSolver` (`trend.ts --bench`), (c) promotions up or `h/promo` down with A/A exact bound within bar and zero repeat contradictions. Simplifications keep all rightful promotions and lower `simplify` complexity metrics. Validate live only in a fresh operator-approved run (`AGENTS.md` §10).

## Rules already swept (`2026-12-11`, `--from v0.8.0`: `495` comparisons / `385` candidates, `16,652` tasks, baseline `160` steps, `7/297` powered A/As, bound `4.4%`)

The sweep ran at level `0.02` on code objectives and side-by-side votes. It says nothing against the sign test at `0.15` on marked exams, which the operator set on 24 December. Propose a swept rule again only with evidence the sweep lacked:

| Rule | Steps | Powered A/A (95% bound) | Verdict |
| --- | ---: | --- | --- |
| `screen=8` (production now screens at `10`) | `160` (`-0`) | `7/297` (`4.4%`) | screens `38/385`, saves `7.7%` spend (`$537.4`, `64.4 h`), `0` steps lost |
| `screen=6` / `screen=10` | `160` / `159` | `7/297` (`4.4%`) | `screen=6` saves `9.2%` (`0` lost); `screen=10` saves `6.7%` and drops `1` step |
| `test=sign` instead of signed ranks | `132` (`+3/-31`) | `5/297` (`3.5%`) | drops `28` net steps on continuous objectives (simulation: `-24.6 pp` power) |
| `test=flip` (legacy raw sign-flip) | `157` (`+3/-6`) | `7/297` (`4.4%`) | slightly fewer steps at same A/A bound |
| `judge=tiebreak` / `judge=off` | `150` / `146` | `5/269` (`3.9%`) / `5/268` (`3.9%`) | archive predates single-holistic votes; simulation (`2000` trials): `tiebreak` gives `0.00%` scale-attack false steps vs `11.55%` for legacy `weighted` (`step 0.15`), and `100.00%` detection on code-saturated wins (`0.20%` A/A) |
| `TIE_TOLERANCE` `0` / `0.05` (`room=`) | `169` / `134` | `8/337` (`4.2%`) / `4/174` (`5.2%`) | `room=0` lowers repeat agreement (`0.80 -> 0.77`); `0.05` loses `26` net steps |
| `level=0.01` / `untied=8` | `135` / `134` | `5/251` (`4.1%`) / `6/211` (`5.5%`) | loses `25`–`26` steps |
| `unit=family` / `unit=cap2` | `90` / `107` | `7/211` (`6.1%`) / `6/228` (`5.1%`) | sharp power loss (`-70` / `-53` net steps) |
| Fixed net-win share (`>= 0.25N`, `>= 0.3N`) or win ratio `>= 0.65` (`2026-11-29` sweep) | `321`, `288`, `352` | `54/388`, `31/354`, `119/522` | false steps far above bar |
| Validity only (`objective=0`, `2026-11-29` sweep) | `33` | `0/19` | objective carries most steps |

## When to combine or hand off

| Scenario | Combine with / hand off to |
| --- | --- |
| Fast mid-run fleet pulse combining `table.ts --rows recent,harnesses` with live checks | [campaign-checkup](../campaign-checkup/SKILL.md) |
| Interpreting scoring math, power, or unseen `after` starter confirmations | [comparison-reading](../comparison-reading/SKILL.md) (`starter-reads.ts`, `size.ts`) |
| Diagnosing why a benchmark or arm dropped in `trend.ts --bench` | [comparison-review](../comparison-review/SKILL.md) + [whole-run-investigation](../whole-run-investigation/SKILL.md) |
| Turning a replay-proved rule simplification into a clean owner rewrite | [simplify](../simplify/SKILL.md) / [commit-r](../commit-r/SKILL.md) → [stack-pr](../stack-pr/SKILL.md) |
| Launching and judging a live ablation after off-policy replay passes | [run-improvement-campaign](../run-improvement-campaign/SKILL.md) |
