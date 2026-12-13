---
name: comparison-review
description: "Diagnose why a harness or external benchmark scored higher/lower (sealed splits, blind reading, shape cards)."
---

# Comparison review & cross-solver evaluation

Investigates *why* harnesses or systems differed without overfitting to the evaluation set (read-only analysis). For cross-solver or external harness comparisons outside campaign readings, use `bun run runs bench` or `tools/campaign/checkpoint.ts`.

## Part A: Diagnosing a comparison (strictly read-only)

### Four methodological disciplines ([references/forking-paths.md](references/forking-paths.md))

1. **Describe before explaining:** inspect both arms symmetrically across all levels before hypothesising.
2. **Ask what is false, broken, or unmeasured** rather than what would raise the score.
3. **Keep discovery and confirmation disjoint:** seal half the tasks via SHA-256 salt before exploratory reading, mark closely inspected tasks as burned, and validate changes only on fresh runs.
4. **Propagate only domain-general shape cards** stripped of benchmark names, scores, and win/loss direction ([references/backtrack.md](references/backtrack.md)). No review output ever reaches a seat (rules 2, 3, 9).

### Twelve-step external/cross-system review (`.ana/wri/<date>-<subject>-review/`)

For internal campaign comparisons, conditions match by construction: lead with post-promotion tasks (`starter-reads.ts`) and external transfer vs `bareSolver` (`runs bench --store <dir>`), using [comparison-reading](../comparison-reading/SKILL.md), [promotion-tuner](../promotion-tuner/SKILL.md), and [whole-run-investigation](../whole-run-investigation/SKILL.md). For external benchmarks (`studies/harness2/`) or cross-system reads, run all twelve steps:

1. **Freeze ledger** ([references/report.md](references/report.md)): record question, prior reads, measure, arms, and file SHA-256 (`--salt`).
2. **Seal half the tasks:** `bun studies/harness2/compare.ts levels --dataset <dir> --of <arm> --of <arm> --salt <sha256>` (exclude previously inspected tasks).
3. **Audit instrument (levels 0–6 of [references/levels.md](references/levels.md)):** check identities, conditions, export fidelity, truncation (`CUT <n>`), and grader behaviour before reading scores; on cross-OS reads, separate OS port (`foreign-python.ts`, `place.ts`), runtime parity (`pi-durable`), and workspace coupling symmetrically across arms.
4. **Inspect open half (levels 7–11):** per-task splits, tool use, and rollout variance across wins and losses.
5. **Blind second reading:** run fresh read-only sessions (or an external handover via [oracle-handover](../oracle-handover/SKILL.md)) with neutral arm labels, source, logs, and open questions only — never your hypothesis — on the operator's named backend.
6. **Commit `>= 3` rival explanations** (including noise and instrument-defect hypotheses) with count predictions and falsifiers on the sealed half.
7. **Unseal once** (`--unseal`) and resolve each explanation (`confirmed` | `refuted` | `not-observed`) without rewording.
8. **Distil shape cards** ([references/backtrack.md](references/backtrack.md)) from winning and losing rows, stripped of arm/direction.
9. **Backtrack blind:** give only the shape cards to a fresh session to locate owning modules and count recurrence in `data/runs/`.
10. **Apply the eight-question gate** ([references/backtrack.md](references/backtrack.md)), recording disposition and failed question for dropped cards.
11. **Test forward once:** add surviving leads as count predictions in `.ana/wri/predictions/<run>.md`; evaluate external benchmarks last on unburned tasks.
12. **Report** via [references/report.md](references/report.md) and [comparison-reading/references/attribution-and-proof.md](../comparison-reading/references/attribution-and-proof.md); log deferred items in `docs/backlog/<subject>.md`.

For comparisons **across whole campaigns**, replace the sealed split with a changed-variables table, `runs source --has <text>`, mechanism event counts, `promotion-tuner` replays, `reading.ts --zone`, unseen starter reads, and a cross-solver evaluation (Part B) when authorised.

---

## Part B: Cross-solver evaluation (when authorised)

External transfer uses native `runs bench` (`bareSolver` vs `builtSolver`). When an operator explicitly authorises a cross-solver test on a campaign's own held-out tasks (e.g. a cheaper solver inside a built harness vs a stronger bare solver), seed the campaign (`bun run runs seed`), import harnesses (`tools/campaign/import.ts`), interleave solves symmetrically across systems under identical task draws and limits, adjudicate all rejections with the operator-named Referee, and score via `scored` / `isSignificant` (excluding cost) with an A/A half-split whenever `--solves >= 2`. Trash throwaway trial dirs afterward.

## When to combine or hand off

| Scenario | Combine with / hand off to |
| --- | --- |
| Fast mid-run pulse or harness-size comparison before launching a sealed review | [campaign-checkup](../campaign-checkup/SKILL.md) (`table.ts --rows harnesses,recent`) |
| Computing exact power, A/A noise, or unseen post-promotion `after` splits | [comparison-reading](../comparison-reading/SKILL.md) (`starter-reads.ts`, `reading.ts --zone`) |
| Checking whether an external/cross-arm pattern recurs across archived campaigns | [promotion-tuner](../promotion-tuner/SKILL.md) (`replay.ts`, `trend.ts --bench`) |
| Running a full 6-lane internal log audit alongside an external review | [whole-run-investigation](../whole-run-investigation/SKILL.md) (`wri regressions`) |
| Inspecting saved harness diffs or seat-side walls behind a shape card | [design-and-seats](../design-and-seats/SKILL.md) (`harness-versions.ts --blind --diff`) |
| Packaging a blinded second-opinion brief for an external analyst | [oracle-handover](../oracle-handover/SKILL.md) (`document.ts`, `grab-traces.ts`) |
| Turning surviving shape cards into an ablation prediction & overhaul | [run-improvement-campaign](../run-improvement-campaign/SKILL.md) |
