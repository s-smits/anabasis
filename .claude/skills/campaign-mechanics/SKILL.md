---
name: campaign-mechanics
description: "Edit or inspect `tools/campaign/`, `src/campaign/opening.ts`, `src/kernel/{log,condition,task}.ts`, practice release, admissions, and campaign endings (`ending`, `conditions`, `bills`)."
---

# Campaign mechanics

Expands `AGENTS.md` §4–6: Builder-led loop, append-only log, experimental conditions, practice release, admission refusals, and campaign endings. Source code is authoritative; update diverging references in the same change.

| Section | Reference | What it explains |
| --- | --- | --- |
| 4. The Harness Builder | [references/builder-conversation.md](references/builder-conversation.md) | Single Builder conversation, campaign tools, recorded moves (`led`), host promotions/releases, clock |
| 5. The log | [references/the-log.md](references/the-log.md) | Log events, experimental conditions, pure state folds, add/read rules |
| 6. Campaign commands | [references/campaign-command.md](references/campaign-command.md) | Manual commands, opening from a prompt, endings (`idleOf`, `crashedRun`), operator signals |
| 6. Terms & refusals | [references/terms-and-refusals.md](references/terms-and-refusals.md) | Opening terms and settings, practice release, admission refusals, code defaults |

## Diagnostics & ideas

Use existing production readers rather than duplicate dump scripts (output stays exam-side and untracked):
- **Endings & stop counters:** `bun run runs view <name>` and `bun run wri read --log <name>` report recorded `campaign.ended` events, budget, patience, supply run, crashes, idle count, refusals, signals, and `nextAction`.
- **Solve settings & parity:** `bun run runs source <name>` and `bun run wri reader wall-audit --log <name>` report commits, host/verifier digests, and network parity.
- **Cost & reserve outliers:** `table.ts --rows cost` and `bun run wri reader epoch-spend --log <name>` break down spend by role and epoch; when debugging turn-vs-bill spikes, check per-seat `billed/turns`, `10x`-median outlier turns, and solves exceeding `--reserve`.

## Related skills

- [comparison-reading](../comparison-reading/SKILL.md) · [design-and-seats](../design-and-seats/SKILL.md) · [run-management](../run-management/SKILL.md) · [run-improvement-campaign](../run-improvement-campaign/SKILL.md) · [system-path-simulation](../system-path-simulation/SKILL.md) · [whole-run-investigation](../whole-run-investigation/SKILL.md)
