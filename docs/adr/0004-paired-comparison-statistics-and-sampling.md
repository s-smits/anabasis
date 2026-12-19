# ADR 0004: Paired comparison scoring, Wilcoxon sign-flip test, and task sampling

## Status

Accepted

## Context

Promotion decisions rest on paired comparisons of a candidate harness against the reference harness on held-out tasks. Numerical rounding drift, solve-order bias, task-family clustering, and selection bias on confirmation reads can each inflate false-promotion rates.

## Decisions

1. **Validity-first paired scoring with exact antisymmetry (`src/kernel/compare.ts`, `pointsOf`, `orderFreeSum`, `wholePoints`)**
   - Strictly hierarchical scoring: within each task, validity differences strictly outrank objective differences (`validity !== 0` sets `objective = 0`, so objective scores only break equal-validity pairs; `POINTS_SCALE = 1000`, `TIE_TOLERANCE = 0.01`, `ZERO_FLOOR = 1e-12` preventing near-zero floating-point dust from reading as a 100% objective gain). When a contract declares a judged item (`hasJudge`), valid solves are matched one-to-one and `judgePair` casts swapped `AB/BA` holistic votes (with the domain criterion folded as `Domain focus`, short-circuiting call 2 on call-1 `neither`): judged-only exams score unanimous votes at `±1`, while mixed exams break rounded aggregate code ties hierarchically (`tieBreak: true`, `TIE_BREAK_STEP = 0.05`, with step-less historical logs replaying at `0.002`; legacy weighted blends used `JUDGE_STEP = 0.15`).
   - `orderFreeSum` sums positive and negative terms separately from smallest magnitude to largest, and `wholePoints` rounds halves away from zero without `-0`, guaranteeing that swapping reference and candidate arms negates every task score identically.
   - `wilcoxonP` runs an exact one-sided Wilcoxon signed-rank dynamic program over untied task scores (or `signTestP` when `--test sign` is set via `stepTestIn`); `signFlipP` is retained for off-policy replay (`test=flip`).

2. **Time-mirrored solve scheduling and mirrored A/A splits (`src/campaign/round.ts`, `unsolvedJobs`; `src/kernel/compare.ts`, `splitMirroredAA`)**
   - Comparison solves alternate arm order across slots and tasks so provider drift over time affects both arms symmetrically.
   - Empirical A/A controls split the reference's own solves using a 4-element mirrored pattern (`0,3` vs `1,2` mod 4). An earlier chronological split exhibited order bias across 234 controls (446–363, `p = 0.004`), which balanced to 405–404 once mirrored.

3. **Epoch-tiered, family-interleaved frontier sampling (`src/campaign/round.ts`, `scoredSet`, `frontierOverlap`)**
   - `scoredSet` draws up to `target` tasks from `poolOf(events).frontier`, ordered from the newest epoch backwards (and within each epoch, tasks written since the last non-ladder comparison first, then by ascending prior draw count), interleaving task families round-robin and capping any single family at `FAMILY_SHARE = 0.4` when three or more families exist unless other families cannot fill the target.
   - `frontierOverlap` caps projected overlap at `OVERLAP_LIMIT = 0.8` between consecutive `no-step` candidate comparisons on the same reference, reading reported readings and executed tasks so candidate outcomes never cross the wall.

4. **First-starter-comparison confirmation on fresh post-promotion tasks, and revert (`src/campaign/climb.ts`, `againstStarter`; `src/campaign/scheduler.ts`, `postPromotionSupply`, `unconfirmedRevert`)**
   - A promotion is confirmed only by the epoch's first starter comparison that tallies at least one task, preventing later draws from overwriting a failed confirmation. Scores are negated to orient them from the reference's perspective, and `starterReads` separates `written after` and `unchosen` tasks from winner's-curse-selected tasks.
   - After a promotion, `postPromotionSupply` wakes the Examiner to write fresh post-promotion tasks (`>= poweredFloor`) before the owed starter confirmation runs, so confirmation measures unseen tasks from the newest epoch rather than re-scoring only the selection's tasks. `unconfirmedRevert` reverts every reference that fails its first scored starter read, underpowered or not: a read too small to confirm is no confirmation.

5. **Economy reported without a bar (`tools/campaign/close.ts`, `MILESTONE`)**
   Each promotion reports its epoch's promotion attempts, Builder sessions and billed dollars (`tools/campaign/close.ts`). No attempt threshold is held against them: an observational bar changed no decision. `MILESTONE` (`{ promotions: 6 }`) is strictly observational and never exposed to seats or decision rules.
