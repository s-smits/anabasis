<!--
Shared instructions distributed to every lane. `wri.ts start` populates campaigns and questions; fill
the three AUTHOR sections before `wri.ts lanes` (blank `##` sections fail; deleting a heading omits it).
-->

## Orientation

<!-- AUTHOR: state the operator's question and paths only, never the expected answer. -->

## The moved variable and prior state

<!-- AUTHOR: name the changed variable, the comparison it permits and what would disprove the proposed effect. Note confounders or write "none". -->

## Already read by the primary

<!-- AUTHOR: list completed primary checks with counts/locations only, or "nothing". -->

## Operator questions

<!-- Copied from `references/questions.md`. Each named lane answers `Question <id>: <yes | partial | no | unmeasured>, <evidence>`. -->

{questions}

## Campaigns under review

{campaigns}

Each log is an append-only JSONL record beside staged `exams/<digest>/checks/`, saved `states/<digest>/`, and launch receipts (`launch-run-<n>.json`). Read only the evidence needed. Leave campaign files untouched.

## Hard rules

These instructions govern lane authors. The synthesis session reads their completed reports separately.

- Never quote task text, answers, hidden values, check failure messages, prompts, traces or Auditor prose. Cite event kinds, ids, 8-char digests, check ids, counts, paths, and line numbers only.
- Never write inside a campaign directory or start a solve, seat session, round, or check run (`wri.ts grade` in lane 2 is the sole read-only exception).
- Open each lane report with `# Lane <N>: <title>` and `Verdict: pending` before reading; never open another lane's prompt, report, or synthesis.
- For `no finding`, leave `## Findings` empty and list what you verified under `## Checked` without `Observation:`/`Cause:`/`Owner:`/`Reverses if:`/`Decision:` lines.
- Use the checkout in the campaign table. Establish behaviour at the recorded commit before asking whether the same cause survives at HEAD. State which cases you sampled and what evidence was missing.
