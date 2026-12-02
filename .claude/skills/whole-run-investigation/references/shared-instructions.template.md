<!--
Shared instructions distributed to every lane. `wri.ts start` populates campaigns and questions; fill
the three AUTHOR sections before `wri.ts lanes` (blank `##` sections fail; deleting a heading omits it).
-->

## Orientation

<!-- AUTHOR: state the operator's question and paths only, never the expected answer. -->

## The moved variable and prior state

<!-- AUTHOR: describe changes since parent runs and falsifiable hypotheses to check. Write "none" if unchanged. -->

## Already read by the primary

<!-- AUTHOR: list completed primary checks with counts/locations only, or "nothing". -->

## Operator questions

<!-- Copied from `references/questions.md`. Each named lane answers `Question <id>: <yes | partial | no | unmeasured>, <evidence>`. -->

{questions}

## Campaigns under review

{campaigns}

Each log is an append-only JSONL record beside staged `exams/<digest>/checks/`, saved `states/<digest>/`, and launch receipts (`launch-run-<n>.json`). Read any file; modify none.

## Hard rules

- Never quote task text, answers, hidden values, check failure messages, prompt text (except lane 5), traces, or Auditor prose. Cite event kinds, ids, 8-char digests, check ids, counts, paths, and line numbers only.
- Never write inside a campaign directory or start a solve, seat session, round, or check run (`wri.ts grade` in lane 2 is the sole read-only exception).
- Open each lane report with `# Lane <N>: <title>` and `Verdict: pending` before reading; never open another lane's prompt, report, or synthesis.
- For `no finding`, leave `## Findings` empty and list what you verified under `## Checked` without `Observation:`/`Cause:`/`Owner:`/`Reverses if:`/`Decision:` lines.
- Run commands from the checkout listed in the campaign rows and check source at each run's host commit. Refuting orientation or triggers with primary evidence is a valid finding.
