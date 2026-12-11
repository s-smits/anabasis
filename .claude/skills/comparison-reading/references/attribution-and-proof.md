# Attribution, proof & structured evidence reports

Frame every empirical claim strictly from the campaign log: owning mechanism first, observed count with denominator second, and what that count does not establish third (`AGENTS.md` §7, §9).

## 1. What a `step` does not establish

A `step` (`isSignificant`, `wilcoxonP`/`signTestP` in `src/kernel/compare.ts`) is one statistical draw under one fixed condition. It does not establish:
- generalisation to a different deadline, budget, solver, reasoning effort, or host codebase;
- which harness component drove the gain (only an ablation against `programs-of:<digest>`, via `resolveCheckpoint` in `tools/campaign/campaign.ts`, separates installed programs from guide and tools);
- improved solver reasoning (pre-installed engines save setup time under a wall-clock cap);
- replication on fresh draws.

## 2. Transfer-first bar

Before claiming gain in any PR, report, or message, state these three reads in order (naming any that are missing):
1. **Post-promotion tasks (`starter-reads.ts <run> --tasks`):** tally on tasks written after the promotion alone. Across 49 starter reads, confirmations dropped from 23 to 10 once selection tasks (`chosen`) were removed.
2. **External transfer against `bareSolver`:** native `pi` outside benchmark (`bun run runs bench --store <dir>` scores finished reads at `$0`; rolling a new read via `runs bench <run>` is paid and needs the operator's word).
3. **Deciding factor (`decidedBy`, `src/kernel/compare.ts`):** validity, code objective, or judge (`TIE_BREAK_STEP` / `JUDGE_STEP` count and failed judge reads). A step decided by judge steps alone proves judge preference until external transfer moves.

Also state the **worst-case tally** counting every quarantined or unruled task against the candidate, and whether the step survives.

## 3. Verification checklist

- **Identical conditions:** check `condition.recorded` across both arms in a single paired comparison; solves from separate rounds and multi-week `promotion-tuner/scripts/trend.ts` rows are descriptive, not causal steps.
- **Outcome separation:** report valid answers, rejections by Auditor ruling, non-answer endings by kind, non-results, and quarantined tasks with denominators. Keep Auditor rulings (model outputs) separate from log-proven causal ownership.
- **Replication & embedded A/A control:** report fresh repeat confirmations and `noise` (time-mirrored reference A/A control, counted where powered) beside any candidate step.
- **Power, margin & host load:** at level `0.02`, `6-0` is the smallest unanimous clearing tally (`p = 0.015625`; `8-1`, `10-2`, `12-3` at equal margins). Report retained-task tally (`unmeasured` when empty), `scored.detectable`, `scored.falseRate`, `riskLines`, and `HOST LOADED` / `LOAD MOVED`. Evaluating a different turn or time limit requires a new setting (`settingAsked`, `tools/campaign/campaign.ts`) and fresh solves.
- **Validity vs exploitation:** classify measurement validity (`demonstrated gap` | `no gap found in the named checks` | `unassessed` across `accept.ts`, Auditor rulings, and `settle.ts`; note `--admit` / `--admit-authored` in `planOf`, `src/campaign/opening.ts`) separately from solver exploitation (`observed` | `not observed in the traces read` | `unobservable`, distinguishing an efficient valid solution, a checker gap, a harness bypass, and an exercised bypass). Never abbreviate a scoped check as "no reward hacking".
- **Was the mechanism live?** Run `bun run runs source <name> --holds <fix>` and verify in order, stopping at the first miss: (1) launch receipt commit, (2) ancestry via `--holds` (citing the replayed SHA after a restack), (3) emitted event/field/refusal in log or `.out`, (4) whether the trigger condition actually occurred.

## 4. Structured evidence report

Classify attribution as `proven` | `likely` | `mixed` | `unproven`. Cite only identifiers, digests, counts, and paths (never task text, answers, hidden values, check outputs, or trace excerpts):

```text
Claim:
Condition and identities:
Reference harness / New harness:
Tally (wins, losses, ties, p, unsolved, quarantined), and worst case:
Post-promotion tally / outside benchmark vs bareSolver / decided by:
Each harness by itself (valid solves), at the setting's budget:
Repeat, embedded A/A control, and host load:
Non-results and exclusions:
Changed owner and attribution (proven | likely | mixed | unproven):
Proved without a model:
Validity and exploitation, with coverage:
Unrun or provisional:
Evidence (log, event ids, commit):
```
