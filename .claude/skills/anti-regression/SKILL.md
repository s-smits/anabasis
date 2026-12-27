---
name: anti-regression
description: "Run one strictly local, read-only anti-regression snapshot across recent campaigns (including 0-promotion runs), the last 5 WRI syntheses, family-separated written-after and JobBench transfer, whole-release A/A honesty, and release proofs. Use mid-run, after a pause, before a launch and before a tag."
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
- Prompt drift: [wri2p2.ts](../run-improvement-campaign/scripts/wri2p2.ts)
- External JobBench strata, 8-task partitions & Student-t prediction bound (`df <= 30` exact table, Cornish-Fisher asymptotic `df > 30`): [bench.ts](../../../tools/runs/bench.ts), [regressions.ts](../../../tools/wri/regressions.ts), [outside.md](../run-improvement-campaign/references/outside.md)
- Release proof advisory & shared run-integrity check: [release-proof.ts](../../../tools/runtime/release-proof.ts)

Pass `--runs <dir>` for fully isolated offline reads (omits host WRI/JobBench stores unless `--wri`/`--bench` are explicitly supplied, and skips host process inspection). Exact campaign names always resolve ahead of unique substrings; ambiguous partial names fail closed.

## 2. What the readings may decide

- **`jobstat` leads and `buffer` guards.** Outside work decides whether the system improves. A `buffer` run shows whether a change to shared scoring, supply or the scheduler broke something general. Suggest one after such a change and before a tag. A settled run at the same head already answers it.
- **An outside pair** is read by [outside.md](../run-improvement-campaign/references/outside.md). One pair of eight tasks proves no transfer and reverts nothing by itself.
- **Unexplained prompt drift** (`wri2p2.ts due`) is explained before the next launch of that domain.

## 3. When to run it

| Moment | Action |
| --- | --- |
| **Mid-run anomaly** ([campaign-checkup](../campaign-checkup/SKILL.md)) | Run default `snapshot.ts` to place live saturation, A/A, and alerts beside the last 5 WRIs. |
| **After a pause, before a change is kept or withdrawn** ([run-improvement-campaign](../run-improvement-campaign/SKILL.md) §8) | Run `snapshot.ts --log <run> --baseline <locked-baseline>`. Reconcile the matched active-hour table (with 95% Wilson CIs; incompatible or seeded pairs are marked ineligible), retained promotions, unseen `written-after` split (older logs), last 5 WRI `I0`/`I1` carry/operator items, and external pairs before applying the bars in §8. |
| **Before a fresh launch** ([run-improvement-campaign](../run-improvement-campaign/SKILL.md) §3) | Reread `snapshot.ts` alongside `wri2p2.ts due` to check for prompt drift, and record the regression falsifier in predictions. |
| **Before every release tag** (release pipeline) | Run `snapshot.ts --head <full-sha> --tag v<x.y.z> --proof <claude-run> --proof <codex-run> --log <buffer-canary> --baseline <locked-buffer-baseline>` immediately before `land --merge --tag` (and before tagging an already-merged commit). Any change to `headSha` invalidates earlier sign-off. |

## 4. Explicit exclusions

- **No composite risk score**, weighted index, or traffic-light grade: inspect each factor (`supply`, `climb`, `written-after` holding, powered `A/A`, `economy`, external transfer) on its own scale with denominators and intervals.
- **No silent veto or scoring change:** `snapshot.ts` only reports. `run-improvement-campaign` §8 owns the bars for withdrawing a change.
- **No cross-domain or cross-family pooling:** keep `buffer` and `jobstat`, and `claude` and `openai-codex` (and distinct solver settings), separate; a passing Claude `buffer` canary does not establish Codex non-regression.
- **No absent-as-pass:** unmeasured audit accuracy, missing JobBench stores, unvetted WRIs, unresolved WRI logs, skipped/unreadable runs, and missing per-family Buffer canaries are printed explicitly.
- **Public sanitisation:** never copy full campaign names, hostnames, login numbers, or local paths from local stdout into PR bodies, commits, or release notes (`AGENTS.md` §11).
