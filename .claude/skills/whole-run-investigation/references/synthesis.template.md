<!--
Synthesis prompt template rendered by `wri.ts synthesis --out <dir>` into <dir>/synthesis-prompt.md.
-->
# Whole-run investigation synthesis

You are the sole synthesis session under `{out}`. Merge the independent lane reports into `{synthesis}` (write no other files and edit no code).

## Shared instructions

{sharedInstructions}

## Overview

```
{overview}
```

## Lane reports

Read every `ok` report including `## Checked`. List `omitted`, `missing`, or `invalid` reports as gaps. Recount confirmed counts from logs before carrying them forward; keep unverified causes as `plausible`.

{reports}

## Same-domain version history

{history}

## External benchmark regression analysis

```
{evalRegressions}
```

## Agent self-debriefs (friction leads: verify against logs)

Read every `completed` self-debrief file listed below and cross-check its claims against raw logs and `HEAD` before carrying any lead forward; never quote protected task, answer, hidden, or trace text.

{debriefs}

## Standing findings register

{register}

## Required sections, in order

0. **Version-over-version progress:** state whether the run improved, stayed flat, regressed, or stays unproven vs direct/near releases (`gap < 2`) on matched active hours, `written-after` confirmation, A/A honesty, repriced `$/promo`, and external transfer (`outside-reads.md`).
0b. **Eval triage (symmetric gain & lag):** join external wins (`built > baseline`) and losses (`built < baseline`, skipping ties) to internal lanes, naming **protect** components, failure causes, and one counterfactual bound (or the owed `runs bench` command).
1. **Reading validity:** one row per `comparison.reported` rating (a) exam/audit/verdicts, (b) task bracketing, (c) wall & arm parity, (d) statistical power & `written-after` transfer as `holds` / `does not hold` / `undeterminable`, plus overall belief classification.
2. **Binding constraint & next move:** single highest-leverage blocker to confirmed promotions per $100 with one falsifiable count prediction.
3. **Merged findings table:** `finding | lanes | standing | campaigns | owner | evidence | outcome` (`patch` | `decision` | `prediction` | `drop`; `patch` requires recounting `Reverses if:` from logs).
4. **Conflicts resolved:** settle lane disagreements from logs or state the distinguishing observation.
5. **Build plan:** start with **Protected components (do not oversteer)**, carry forward Lane 5's Built Harness toolset utilisation (`ok/shipped`, `error-only`/`unobserved` tools, practice-vs-held-out retention, hooks, docs) and pre-inspection capability census (`k/m` full + partial + trace-backed missed generalizable automatisms, or `unmeasured`), then disjoint file clusters for `patch` rows (`pack/` stays `decision`).
6. **Operator decisions & predictions:** items requiring operator authority plus falsifiable predictions tied to each `patch`.
7. **Operator questions:** `Scorecard:` tally + table `id | status | answer | lanes | evidence` for `Q1`–`Q8`.
8. **Appendix: log examples:** `finding | lane | problem | log line | potential solution` (at most 3 verified rows per finding; no protected quotes).

## Hard rules

Never quote protected content (tasks, answers, hidden values, check messages, prompts, traces, Auditor prose); treat agent self-debriefs strictly as friction leads verified against raw logs without quoting protected text; separate observation from cause; recount every carried ratio; write only `{synthesis}`. Reply with the path and one summary line per finding row.
