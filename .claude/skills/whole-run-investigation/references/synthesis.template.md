<!--
Synthesis prompt template rendered by `wri.ts synthesis --out <dir>` into <dir>/synthesis-prompt.md.
-->
# Whole-run investigation synthesis

You are the sole synthesis session under `{out}`. Merge the independent lane reports into `{synthesis}` (write no other files and edit no code).

## Brief given to the lanes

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

Read every `completed` self-debrief file listed below and cross-check its claims against the log and the source at the recorded commit before carrying any lead forward; never quote protected task, answer, hidden, or trace text.

{debriefs}

## Standing findings register

{register}

## Write the synthesis

Open with the strongest conclusion the evidence supports. Explain why it matters for the next campaign. Write in plain language. State what you tested, what you found and which alternative explanation survived. Give the relevant counts alongside each claim.

Use the following headings verbatim. The investigation index reads the first sentence of section 2 and the outcome column of section 3.

## 0. Progress and transfer

At matched active hours and conditions, how many distinct candidates reached comparison and promotion, and in older logs a starter read and confirmation on work written afterwards? Separate inherited gains. Give spend and observed external gains, losses and ties for matched arms. Distinguish an owed test from an observed loss.

## 1. What decided each round

Use one row per reported comparison. Join the reference and candidate digests, task origin, practice evidence available at freeze, exclusions, validity, code and Judge differences, the registered test, A/A and the outcome. State which evidence is trustworthy and why. Give unfinished requests and early stops their own account. They cannot count as failed comparisons.

## 2. Binding constraint

Name the best-supported constraint in one sentence, or explain why it remains unknown. Follow one consequential decision across the lanes, from public requirement through scoring and task design to Solver behaviour, feedback, revision and fresh evaluation. Compare with a case where the proposed cause was absent or the outcome differed.

When judgement mattered, explain how the Builder could have learnt the same distinction from released work. Locate the first missing link between comparable passing outputs, diagnosis, receipt, a change and independent confirmation. Give the strongest contrary example. Separate a better decision from faster preparation. Before recommending another review or model call, say what evidence the existing traces and Auditor could not provide.

Distinguish an improvement the Builder never made, one the comparison could not detect and an apparent win that failed to transfer. If the evidence cannot distinguish them, give the smallest observation that would. Estimate the number of affected opportunities and the time or spend at stake. Avoid counting concurrent work twice or turning hypothetical wins into promotions.

## 3. Merged findings

| finding | lanes | standing | campaigns | owner | evidence | outcome |
| --- | --- | --- | --- | --- | --- | --- |

Merge repeated accounts of the same event. Use the lanes' examples to verify the decisive selector and strongest contrary evidence for each `patch`, `decision`, `prediction` or `drop`. Resolve conflicts from primary evidence or retain the uncertainty. Recount each proposed repair's reversal condition.

## 4. Next move

Say what should be preserved. Prefer the smallest change at the responsible owner, including a deletion or no change. Give a prediction with a denominator, a reason to reverse it and a check for harm elsewhere. Reserve changes to authored packs and live decisions for the operator.

## 5. Operator questions

Include the `Scorecard:` tally and `id | status | answer | lanes | evidence` for Q1–Q8. Distinguish a negative result from an unmeasured one.

Never quote protected material or pass findings to campaign seats. Write only `{synthesis}`. Reply with its path and one summary line per finding.
