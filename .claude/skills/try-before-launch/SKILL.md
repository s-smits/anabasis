---
name: try-before-launch
description: "Try a change to Anabasis before a campaign or a merge depends on it: recompute archived runs, rehearse with scripted seats, give one seat to a blinded subagent, or run one live model in one seat within an approved budget, resumed right before the decision under test when useful (`live-seat.ts cut`, `start`, `read`, `trace`, `compare`, `debrief`)."
---

# Try before launch

Find out what a change does before a full campaign or a merge depends on it. Start with the cheapest method that could prove you wrong. Move to the next one only for a question the cheaper one cannot answer.

| Method | Answers | Cannot answer | Cost | Guide |
| --- | --- | --- | --- | --- |
| **1. Recompute and rehearse** | Whether archived runs read the same, prompts differ as intended, walls hold and a scripted campaign ends as it should | How a model will act | Free | [before-after](references/before-after.md), [rehearsal](references/rehearsal.md) |
| **2. Acted seat** | How a fresh reader understands one seat's prompt, files and tools when it knows nothing about the change | How the real seat's model will act over a long session | No campaign spend | [acted-seat](references/acted-seat.md) |
| **3. Live seat** | What a real model does in one seat, from a recorded or fresh start | Whether harnesses improve. Only held-out comparisons decide that | Approved spend | [live-seat](references/live-seat.md) |

To test one decision, resume a real Examiner conversation [right before it](references/live-seat.md#start-right-before-the-moment-you-want-to-test), with an optional steering prompt, instead of paying for its research again.

Use [stack-contracts](../run-improvement-campaign/references/stack-contracts.md) to list what the change touches. Any prompt, tool or home-file change deserves method 2 before method 3. A change to `src/sandbox/`, `check-child.ts` or `verify.ts` needs its wall tests on macOS and Linux.

## Write the prediction first

Before spending, write `.ana/wri/sim-<date>-<topic>/predictions.md` with these four lines.

1. What the seat will do differently, and the observation that would prove this wrong.
2. The strongest objection to the change, and what it would look like in the log.
3. What the same seat did before. Use the archived session at the same cut, or run the old version as well.
4. What this trial cannot show.

Pick one or two situations for a small change and four to eight for a stack. Include one where the old version failed and one where it worked. If the old version does not fail again, an improvement in the new one means little. Hostile cases come from the choice of cut, inputs or domain. Never edit a production prompt, `log.jsonl` or `states/` to provoke one.

## Read what the seat chose

A seat that finishes cleanly can still have done the wrong thing. Open what it made and compare it with the prediction: the scoring it chose, its checks, tasks, guide and tools. A prompt can pass every test and review and still push each model towards a choice nobody wanted.

- When a check rejects an answer, rebuild the relevant data and find out which side is right. The reference may be correct and the key wrong.
- Read `live-seat.ts trace` before the model's own account. A debrief is a lead to check, never evidence.
- Prefer removing the cause of a problem to adding a rule against it.
- After changing the wording, run it again. The first result says nothing about the new text.

## Commands

```sh
bun run runs replay [<name> ...]                                      # archived logs still read
bun .claude/skills/promotion-tuner/scripts/replay.ts --tree <abs>     # archived comparisons read the same
bun run runs rehearse --name sim-<what> [--id g-sim --new latest]     # scripted seats

SEAT=.claude/skills/try-before-launch/scripts/live-seat.ts
bun $SEAT forks <run>                                                 # sessions that can be resumed
bun $SEAT cut --from <run> --tree <abs> --name sim-<what> --before <tool or session> [--nudge "<our task is now ...>"]
bun $SEAT prompt|actor --tree <abs> --name sim-<what> -- <command>    # what the seat would see
bun $SEAT start --tree <abs> --name sim-<what> --out <prefix> --cap <dollars> --minutes <n> -- <command>
bun $SEAT read|trace|debrief --seat <prefix>
bun $SEAT compare <prefix> <prefix>
bun $SEAT stop <prefix>
```

| Seat | Cut the seed | Command after `--` |
| --- | --- | --- |
| First exam draft | `--before d-1`, a fresh seed or `cut` | `tools/eval/draft.ts --session d-1 [--tries 6]` |
| Examiner writing tasks | `--before x-<n>` or `cut` | `tools/eval/examine.ts --session x-<n>` |
| Builder in its campaign | `--before b-1` | `tools/campaign/harness-builder.ts --moves 1` |
| Builder alone | `--before b-1` | `tools/campaign/session.ts --session b-1 [--practice-solves 4]` |
| One comparison | `--before g-<n>` | `tools/campaign/checkpoint.ts --id g-<n> --new latest` |

`prompt` and `actor` take the first four commands.

## Report

Keep three things apart.

- **Paths:** `cleared`, `blocking`, `unreached` or `accepted-risk`, each with its owner. A path the trial never entered is `unreached`.
- **Behaviour:** what the seat did against each prediction, with counts for both versions. One pair of seats gives a lead. It never replaces a held-out comparison (`AGENTS.md` §8–9).
- **Next step:** `advance`, `simplify`, `rework` or `drop`, with the simplest cause you found.

Turn a confirmed defect into a test. Move finished seeds to Trash (`/usr/bin/trash .ana/d2/sim-<what>`).

## When to combine or hand off

| Scenario | Combine with / hand off to |
| --- | --- |
| Changing scoring or task draws | [promotion-tuner](../promotion-tuner/SKILL.md) (`replay.ts` over the archive) |
| Changing what a seat can see | [design-and-seats](../design-and-seats/SKILL.md) (`seat-view.ts`) |
| Rewriting a whole compartment | [commit-r](../commit-r/SKILL.md) |
| Finding where archived runs failed | [whole-run-investigation](../whole-run-investigation/SKILL.md) + [campaign-checkup](../campaign-checkup/SKILL.md) |
| Moving a cleared change to a fresh campaign | [run-improvement-campaign](../run-improvement-campaign/SKILL.md) + [run-management](../run-management/SKILL.md) |
| Finding a flaw in the design itself | [system-audit](../system-audit/SKILL.md) |
