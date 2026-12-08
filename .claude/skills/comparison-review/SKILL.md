---
name: comparison-review
description: "Diagnose why a harness or external benchmark scored higher/lower (sealed splits, blind reading, shape cards) or run cross-solver evaluations (`systems.ts`) on held-out tasks."
---

# Comparison review & cross-solver evaluation

Investigates *why* harnesses or systems differed without overfitting to the evaluation set (read-only analysis), and owns `scripts/systems.ts` for running paired cross-solver evaluations outside campaign readings.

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

## Part B: Cross-solver evaluation (`scripts/systems.ts`)

Tests whether a cheaper solver inside a built harness matches a stronger bare solver on one campaign's held-out tasks (`1` solve/task/system default; outside campaign readings, never exposed to seats):

```text
bare  = <stronger solver>:<effort> @ A (starter)
built = <cheaper solver>:<effort>  @ <built harness digest>
```

The operator names every solver, reviewer, and backend; never substitute or add one (if code refuses a named reviewer, report the refusal in one line). `scripts/systems.ts` composes production folds (`openCampaign`, `solved`, `gated`, `scored`, `isSignificant` excluding cost, `detectable`, `carriedBy`, `rejectionAside`).

1. **Seed:** `bun run runs seed --from <campaign> --name cmp-<what> [--events N]` (cut before first practice release or at `comparison.started`; requires `seed.json`). Import harness via `bun tools/campaign/import.ts --name cmp-<what> --harness <path>` (`starter` or `A` for starter; imported harnesses must match the contract's answer format and host Python class).
2. **Predict:** write predicted winner and settling count in `.ana/compare/cmp-<what>/prediction.md`.
3. **Dry-run (`$0`):**
   ```sh
   bun .claude/skills/comparison-review/scripts/systems.ts --seed cmp-truss \
     --baseline bare=<model>:<effort>@A \
     --candidate built=<model>:<effort>@<digest> --read
   ```
4. **Solve (operator approval required):** estimate cost beforehand from prior `solve.finished.billed` events; drop `--read`, pass `--cap <usd>`, `--reviewer <model>`, and `--login N` (account for the login concurrency cap manually) under `bun --env-file=<file>` on a quiet host matching the harness's host class. `--solves 2` adds an A/A control at `2x` cost and needs explicit approval. Re-running fills missing solves and retries unruled Auditor calls; run only one process per seed.
5. **Report & clean up:** report evaluation set, authoring solver, per-system standalone validity, cost (incl. Auditor, no cost-per-valid-answer), wall-clock (split model turns vs tool `ms`), A/A if `--solves >= 2`, wins/losses/ties, carrying measure, two-sided p-values, and verdict (`no step either way` never proves equivalence; single solve/arm is weak evidence, rule 6; Auditor rulings remain model outputs until human-labelled; keep `.ana/compare/` trial logs exam-side). Trash throwaway dirs afterward (`/usr/bin/trash .ana/d2/cmp-<what> .ana/compare/cmp-<what>`).

## Related skills

- [comparison-reading](../comparison-reading/SKILL.md) · [whole-run-investigation](../whole-run-investigation/SKILL.md) · [promotion-tuner](../promotion-tuner/SKILL.md) · [design-and-seats](../design-and-seats/SKILL.md) · [oracle-handover](../oracle-handover/SKILL.md) · [run-improvement-campaign](../run-improvement-campaign/SKILL.md)
