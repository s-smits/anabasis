---
name: anti-regression
description: "Run one strictly local, read-only anti-regression snapshot across recent campaigns (including 0-promotion runs), the last 5 WRI syntheses, family-separated written-after and JobBench transfer, whole-release A/A honesty, and release proofs. Governs the jobstat:buffer cadence, JobBench ablation discipline, and pre-tag Buffer canary checks."
---

# Anti-regression

Single strictly local, read-only regression check composing existing repository owners (`AGENTS.md` §5, §9, rule 12). Never fetches over SSH, writes files, mutates archives, runs models, or computes a composite risk score.

## 1. Run the snapshot

```sh
# Default local snapshot (last 14 days of runs + last 5 WRI syntheses + JobBench + alerts)
bun .claude/skills/anti-regression/scripts/snapshot.ts

# Ablation check before Keep-or-Revert (matched active-hour comparison via activeClockOf)
bun .claude/skills/anti-regression/scripts/snapshot.ts \
  --log <campaign> --baseline <baseline-campaign>

# Pre-tag release check (verifies release-proof.ts + per-family Buffer canary + matched delta)
bun .claude/skills/anti-regression/scripts/snapshot.ts \
  --head <full-sha> --tag v<x.y.z> --proof <claude-run> --proof <codex-run> \
  --log <buffer-canary> --baseline <locked-buffer-baseline>
```

Every metric delegates to its owning module:

- Campaign counts, retained promotions & monotonic active-hour cuts: [runs.ts](../main/runs.ts), [logs.ts](../main/logs.ts)
- Whole-release powered A/A honesty (full local archive population): [table.ts](../promotion-tuner/scripts/table.ts)
- First-seen saturation & settlement: [reports.ts](../../../src/kernel/reports.ts), [summary.ts](../../../tools/runs/summary.ts)
- Last 5 genuine `synthesis.md` WRIs & vetting rows (excluding `review*.md`/`ab-synthesis.md` stand-ins): [index.ts](../../../tools/wri/index.ts), [findings.ts](../../../tools/wri/findings.ts)
- Domain breakers & prompt drift: [wri2p2.ts](../run-improvement-campaign/scripts/wri2p2.ts)
- External JobBench strata, 8-task partitions & Student-t prediction bound (`df <= 30` exact table, Cornish-Fisher asymptotic `df > 30`): [bench.ts](../../../tools/runs/bench.ts), [regressions.ts](../../../tools/wri/regressions.ts), [outside.md](../run-improvement-campaign/references/outside.md)
- Release proof advisory & shared run-integrity check: [release-proof.ts](../../../tools/runtime/release-proof.ts)

Pass `--runs <dir>` for fully isolated offline reads (omits host WRI/JobBench stores unless `--wri`/`--bench` are explicitly supplied, and skips host process inspection). Exact campaign names always resolve ahead of unique substrings; ambiguous partial names fail closed.

## 2. Campaign cadence: `jobstat` frontier vs `buffer` canary

External transfer (`jobstat` → JobBench) is the primary optimisation target; `buffer` protects system generality against regressions.

| Regime | `jobstat` : `buffer` | Policy |
| --- | --- | --- |
| **Domain circuit breaker or prompt drift active** | **`0 : 1`** | Halt ordinary `jobstat` launches when `breaker · jobstat` or unresolved `prompt-drift · jobstat` fires (`wri2p2.ts due`). Audit frozen inputs, rubric headroom, and grounding first; reopen only after a proved structural fix passes bounded simulation or operator §3 decision. |
| **Normal steady state** | **`2 : 1`** | Two fresh `jobstat` ablation campaigns per one `buffer` control (~90% of dollars on `jobstat` + JobBench at 1 pair per promoted run, while preserving ~1 comparison-bearing `buffer` run per release tag). |
| **Shared scoring / supply / scheduler overhaul** | **`1 : 1`** | Pair `jobstat` and `buffer` evenly until matched controls confirm no generality regression. |
| **Every candidate version tag** | **Recommended fresh `buffer` canary** | Check for a fresh, settled (`ended` or `ablationPaused`), clean-receipt, measurement-valid `buffer` run at the exact release `headSha` (passing shared `release-proof.ts` integrity checks: one provider family, an exam frozen without faults, audited sound and fully admitted, `0` reverts, `>= 1` powered A/A, `0` A/A false steps), reported per solver family (`claude` and `openai-codex` recommended on shared solver/scoring changes, plus any other verified family; reuse a qualifying release proof whenever it is `buffer`). |

**Reversible falsifiers:** tighten a change class to `1:1` if a `buffer` regression survives a two-`jobstat` block and flips Keep-or-Revert; consider `3:1` only if release cadence slows, repeated `buffer` controls do not change decisions, and serial external benchmark capacity stays unqueued. If a clean settled `buffer` run already covers the exact head for a family, do not launch another solely to satisfy a quota.

## 3. Proper JobBench ablation protocol

Never treat a single eight-task pair as proof of positive transfer or as an automatic revert (`AGENTS.md` rule 6). Native `pi-durable` pairs are dominated by judge spend (~87%) and carry wide single-pair spread; repeating the 5 fair tasks alone cannot reach exact one-sided task-level `p <= 0.02` (`p_min = 2^-5 = 0.03125`).

| Stage | Design | Typical spend | Role & rules |
| --- | --- | --- | --- |
| **1. Routine screen** | 1 fresh native `pi-durable` `builtSolver` vs `bareSolver` pair on all 8 canonical tasks (`runs bench <run>`) | ~\$179 (~2.3 h) | Report **all 5 partitions** explicitly (`all 8 /518`, `fair five /296`, `common fair uncut`, `first task /116`, `outside pair /106`), cuts, and spend. Never treat historical 7-task tables as `fair five` or incomplete/legacy-runtime pairs as native 8-task screens (`score-table.ts:fair` now partitions canonical 8-task JobBench lists to the 5 fair tasks /296). Drop `> 15` pts or below pooled 10% `bareSolver` prediction bound triggers investigation or Stage 2 — never auto-revert. |
| **2. Diagnostic ablation** | 8 tasks × 3 arms (`bareSolver`, `programs-of:<digest>`, full `builtSolver`) × 2 unique-label repeats (`--as`) | ~\$536 (~6.9 h) | Separates installed-program lift from guide/config drag on one frozen digest. Aggregate repeats by task before inference; exploratory only. |
| **3. Release confirmation** | 20 genuinely unseen tasks via `studies/harness2/compare.ts` (`--confirm`, explicit `--burned` excluding all 5 burned professions, neutral labels, `--at-once 1`, `>= 2` repeats/arm) | ~\$893 (2-arm primary contrast; run separate 2-arm comparisons for additional candidates) | Pre-register one primary contrast, practical margin (`+2` raw pts/task), `p <= 0.02`, clean A/A, and frozen conditions before solve 1. To credit an Anabasis release (not one harness), compare independently built harnesses from old vs new commits against paired `bareSolver` baselines. |

Never feed external task text, rubrics, scores, or benchmark-keyed repairs into any campaign seat (`AGENTS.md` rules 2, 3, 9).

## 4. When to run it

| Moment | Action |
| --- | --- |
| **Mid-run anomaly** ([campaign-checkup](../campaign-checkup/SKILL.md)) | Run default `snapshot.ts` to place live saturation, A/A, and alerts beside the last 5 WRIs and active domain breakers. |
| **After a pause, before a change is kept or withdrawn** ([run-improvement-campaign](../run-improvement-campaign/SKILL.md) §8) | Run `snapshot.ts --log <run> --baseline <locked-baseline>`. Reconcile the matched active-hour table (with 95% Wilson CIs; incompatible or seeded pairs are marked ineligible), retained promotions, unseen `written-after` split (older logs), last 5 WRI `I0`/`I1` carry/operator items, and external pairs before applying the bars in §8. |
| **Before a fresh launch** ([run-improvement-campaign](../run-improvement-campaign/SKILL.md) §3) | Reread `snapshot.ts` alongside `wri2p2.ts due` to verify domain breakers, prompt drift, and cadence (`0:1`, `1:1`, or `2:1`), and record the regression falsifier in predictions. |
| **Before every release tag** (release pipeline) | Run `snapshot.ts --head <full-sha> --tag v<x.y.z> --proof <claude-run> --proof <codex-run> --log <buffer-canary> --baseline <locked-buffer-baseline>` immediately before `land --merge --tag` (and before tagging an already-merged commit). Any change to `headSha` invalidates earlier sign-off. |

## 5. Explicit exclusions

- **No composite risk score**, weighted index, or traffic-light grade: inspect each factor (`supply`, `climb`, `written-after` holding, powered `A/A`, `economy`, external transfer) on its own scale with denominators and intervals.
- **No silent veto or scoring change:** `snapshot.ts` is read-only advisory, and `release-proof.ts` stays advisory on `0.x` tags while blocking `major >= 1` tags unless the `4`-cell bar passes or `--waive-proof <reason>` is passed; `run-improvement-campaign` §8 owns the bars for withdrawing a change.
- **No cross-domain or cross-family pooling:** keep `buffer` and `jobstat`, and `claude` and `openai-codex` (and distinct solver settings), separate; a passing Claude `buffer` canary does not establish Codex non-regression.
- **No absent-as-pass:** unmeasured audit accuracy, missing JobBench stores, unvetted WRIs, unresolved WRI logs, skipped/unreadable runs, and missing per-family Buffer canaries are printed explicitly.
- **Public sanitisation:** never copy full campaign names, hostnames, login numbers, or local paths from local stdout into PR bodies, commits, or release notes (`AGENTS.md` §11).
