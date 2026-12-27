Expands `AGENTS.md` §1 (unique proposition, evaluation question, four reported factors, trade-offs). Information wall lives in `wall.md`.

## Unique proposition

Starting from a domain prompt alone—never seeing external benchmark tasks or grades—Anabasis aims to build a frozen Built Harness that approaches task-adapted systems like Harness² on unseen real tasks. Examiner discovers and installs real OSS domain engines into `.toolchain/` (where one exists) and generates realistic multi-file datasets, checks and rubrics grounded in them; Builder discovers, installs and wraps real OSS engines and reusable tools in `harness/.toolchain/` beside a lean portable `BUILT_AGENTS.md` so the Solver solves queries *through* those engines rather than ad-hoc scripts.

## The four reported factors (`docs/plan.md`, "The factors and the v1.0 bar")

- **Supply** (admission precondition, not an outcome factor): a task gives gradient only when one harness wins validity or achieves a better objective (`informative`, `src/kernel/compare.ts`). Because informativeness is observable only post-solve, admission tracks frontier tasks (`comparisonFloor`).
- **1. Climb**: promotions within one campaign (`src/campaign/climb.ts`). Unsolved feasible drafts (`task.feasible`, `measured` in `src/examiner/write.ts`) enter the held-out pool to supply future headroom (a passing author solve does not guarantee public prompt clarity). Legacy `ladder` tasks read as held-out with zero decision weight (`lastReports`, `src/kernel/reports.ts`). Non-patience endings (`budget`, `environment`, `finished`) report `"reached N promotions; further improvement unresolved"`.
- **2. False-positive rate**: significance applies per comparison (no cumulative multiplicity refusal). Each reading reports its nominal false-positive rate (`falseRate`, `src/campaign/comparison.ts`; opening prints `sizeLines`, `src/kernel/compare.ts`). Paired A/A controls measure empirical false positives; climb reports sum nominal rates and tally powered A/A steps (`falsePromotion`, `incapable`).
- **3. Audit accuracy**: Auditor filters check-defect false negatives (`src/audit/auditor.ts`; rulings missing evidence are refused and logged). Calibrated against blind human labels (`tools/campaign/settle.ts`, `src/audit/agreement.ts`) reporting both error rates, per-category agreement, PABAK, kappa and counterfactual human-label rereading (`swapped`).
- **4. Economy**: frozen list-price USD/promotion (`billOf`, `src/kernel/meter.ts`) printed beside backend totals (`costLine`).

Excluded from factors: the wall (binary test invariant), practice results (training, rule 1) and raw spend divorced from climb.

## Further trade-offs

Beyond `AGENTS.md` §1:
- **Grounding (OSS engines & realistic datasets)**: hand-rolled approximations saturate validity or select for exam-specific conventions that fail outside. Where a domain has real open-source engines (compilers, simulators, physics/chem/structural/statistical software), Examiner installs and pins them in drafting `.toolchain/` (`stageTools`) to ground checks and datasets, and Builder wraps real OSS engines/libraries in `harness/.toolchain/` so Solver solves tasks through them on ordinary workspace files.
- **Domain validity gradient**: hard-constraint domains (physical feasibility, compilers, simulators) separate harnesses on binary validity, whereas open-ended analytical domains saturate binary validity as a feasibility floor so the higher-variance objective governs. Report which factor decided a step (`decidedBy`) and inspect the reference A/A control and replicate variance; raising `TIE_TOLERANCE` trims small-delta variance while starving supply.
- **Difficulty vs statistical power**: ties drop out; steps detect best at 30–50% reference pass rate. Watch reference validity share and untied task count.
- **Stricter threshold vs climb speed**: the default pairs two solves per arm at 0.15. Compare the rate of A/A steps with the nominal level across powered controls.
- **Cost vs value**: compare USD/promotion on one meter (`promotion-tuner`); rising solve cost without validity gain is bloat.
- **Supply vs latency**: harder Examiner drafts take longer and admit fewer tasks; read hours-to-comparison beside admitted count.
- **Patience vs premature stop**: 6 eligible moves without gain stop a run; extra attempts add false-positive draws (treat steps after a raised `--patience` cautiously).
- **Incremental promotion vs starter**: a single-family sweep from one session is weaker than multi-epoch wins; `starterReads` partitions by task provenance so overfitting to earlier draws shows up on fresh tasks.
- **Objective vs unmeasured habits**: harnesses optimise only checked properties and declared objectives.
- **Tuned query vs original prompt**: bound adapted queries in word count against the original prompt, not the prior revision.

## Older vocabulary

`v1` = codebase before v2 (`git show 5bc9988:<path>`, `git show c999c9fe4:docs/transfer.md`). "AGENTS.md rule N" comments in v1-inherited modules (`src/meta`, `src/sandbox`, `tools/loc`, `tools/oxlint`) cite v1 numbering. **Epoch** = span under one reference harness; **cycle**, **sweep**, **bundle** = archived v1 pack origins.
