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

## Scripts

Each script resolves a campaign name via `logAcross` (local, archive, or remote hosts) or accepts a campaign dir/log path (`--host <name>` runs remotely). Output remains exam-side data and stays out of tracked files.

```sh
bun .claude/skills/campaign-mechanics/scripts/ending.ts <name | /abs/path/to/log.jsonl>
bun .claude/skills/campaign-mechanics/scripts/conditions.ts <name | /abs/path/to/log.jsonl>
bun .claude/skills/campaign-mechanics/scripts/bills.ts <name | /abs/path/to/log.jsonl>... | --runs <dir>
```

- `ending.ts`: lists every `campaign.ended` event, current counts against stopping thresholds (budget, `stopRule`, `supplyRun`, `crashedRun`, `idleOf`), admission refusals, pending signals, and `decide` (`planOn`).
- `conditions.ts`: lists distinct settings in order of use (`conditionsOf`) and reports whether each comparison differs solely in harness, tool tree, and task (`comparable`).
- `bills.ts`: prints seat bills, dollars/turn, turn-bill rank correlation, `10x` outlier turns, and solves exceeding campaign reserve.

## Related skills

- [comparison-reading](../comparison-reading/SKILL.md) · [design-and-seats](../design-and-seats/SKILL.md) · [run-management](../run-management/SKILL.md) · [run-improvement-campaign](../run-improvement-campaign/SKILL.md) · [system-path-simulation](../system-path-simulation/SKILL.md) · [whole-run-investigation](../whole-run-investigation/SKILL.md)
