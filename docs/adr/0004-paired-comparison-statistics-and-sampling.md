# ADR 0004: Paired comparison scoring, Wilcoxon sign-flip test, and task sampling

## Status

Accepted

## Context

Promotion decisions rest on paired comparisons of a candidate harness against the reference harness on held-out tasks. Numerical rounding drift, solve-order bias, task-family clustering, and selection bias on confirmation reads can each inflate false-promotion rates.

## Decisions

1. **Validity-first paired scoring with exact antisymmetry (`src/kernel/compare.ts`, `pointsOf`, `orderFreeSum`, `wholePoints`)**
   - Strictly hierarchical scoring: within each task, validity differences strictly outrank objective differences (`validity !== 0` sets `objective = 0`, so objective scores only break equal-validity pairs; `POINTS_SCALE = 1000`, `TIE_TOLERANCE = 0.01`, `ZERO_FLOOR = 1e-12` preventing near-zero floating-point dust from reading as a 100% objective gain). When a contract declares a judged item (`hasJudge`), a marker reads each valid answer alone against the task's private points, and the solve scores the mean of its code score and its weighted share of points, or the share alone where nothing is computable. In older logs, valid solves were matched one-to-one and a Judge cast swapped `AB/BA` holistic votes (with the domain criterion folded as `Domain focus`, short-circuiting call 2 on call-1 `neither`): judged-only exams score unanimous votes at `±1`, while mixed exams let code decide only when every pair of solves favours the same harness, and the votes otherwise (`tieBreak: true`, `TIE_BREAK_STEP = 0.05`; legacy weighted blends used `JUDGE_STEP = 0.15`).
   - `orderFreeSum` sums positive and negative terms separately from smallest magnitude to largest, and `wholePoints` rounds halves away from zero without `-0`, guaranteeing that swapping reference and candidate arms negates every task score identically.
   - `wilcoxonP` runs an exact one-sided Wilcoxon signed-rank dynamic program over untied task scores (or `signTestP` where a marker reads the work, registered as `test: "sign"` and read back by `stepTestIn`); `signFlipP` is retained for off-policy replay (`test=flip`).
   - Cost stays out of the task score (`costOf`, `isDearer`, `isThrifty`). On new comparisons (`margin: true`), a candidate whose valid-adjusted cost ratio is at least `1.25×` (`1 / THRIFT.ratio`) with paired log-cost `wilcoxonP <= 0.05` (`THRIFT.level`) is vetoed (`dearer`), mirroring `isCheaper` (`<= 0.80×` at `p <= 0.05`) so small `1.01–1.24×` cost fluctuations never veto genuine quality wins while replaying older `priced`-only logs under their original mean comparison (`> 1`). On code-scored exams (`thrift: true`, never where a marker reads the work), a candidate over at least `MIN_POWERED_TASKS` (15) tasks with at least as many valid solves, no significant quality drop, mean quality within the remaining `THRIFT.loss` (20-point = `2pp`) budget relative to the best-quality promoted ancestor (`thriftLossBudget`), and raw cost ratio `<= 0.80` (`wilcoxonP <= 0.05`) registers as a `thrifty` step (`isStepResult`). Both rules run inside the mirrored A/A control halves so false steps remain honestly measured.

2. **Time-mirrored solve scheduling and mirrored A/A splits (`src/campaign/round.ts`, `unsolvedJobs`; `src/kernel/compare.ts`, `splitMirroredAA`)**
   - Comparison solves alternate arm order across slots and tasks so provider drift over time affects both arms symmetrically.
   - Empirical A/A controls split the reference's own solves using a 4-element mirrored pattern (`0,3` vs `1,2` mod 4). An earlier chronological split exhibited order bias across 234 controls (446–363, `p = 0.004`), which balanced to 405–404 once mirrored.

3. **Family-interleaved draw from newly written tasks (`src/campaign/round.ts`, `scoredSet`)**
   - Only tasks proposed after the pair was frozen can be drawn (`poolOf`, `src/kernel/reports.ts`). `scoredSet` takes up to `target` of them, one family after another, in an order fixed by the public contract. No task is scored in two comparisons.

4. **Archived starter confirmations stay readable (`src/campaign/climb.ts`, `againstStarter`, `starterReads`)**
   - No campaign re-tests a promotion against the starter or reverts it. One comparison on newly written tasks decides, against the latest promoted harness (or the starter before any promotion, `opponentOf`).
   - Older logs hold starter comparisons and reverts. A promotion there counts as confirmed only by the epoch's first starter comparison that tallied at least one task. Scores are negated to orient them from the reference's perspective, and `starterReads` separates tasks written after the promotion from those that selected it.
   - `benchEligibilityOf` (`tools/runs/bench-store.ts`) refuses a paid benchmark of an older promotion that no starter comparison confirmed.

5. **Economy reported without a bar (`tools/campaign/close.ts`, `MILESTONE`)**
   Each promotion reports its epoch's promotion attempts, Builder sessions and billed dollars (`tools/campaign/close.ts`). No attempt threshold is held against them: an observational bar changed no decision. `MILESTONE` (`{ promotions: 6 }`) is strictly observational and never exposed to seats or decision rules.
