---
name: system-path-simulation
description: "Simulate a PR or stack before live runs or landing: model-free replays/rehearsals/prompt diffs, read-only subagent walkthroughs, and operator-approved bounded seeded live seats (`live-seat.ts`, `wall-probe.ts`)."
---

# System path simulation

Simulate a PR or stack before launching a full campaign or merging. Use model-free checks and read-only walkthroughs freely; add operator-approved bounded live-model angles whenever a change touches prompts, schemas, agent decisions, or scoring. Use [stack-contracts.md](../run-improvement-campaign/references/stack-contracts.md) to pick the contract seams each change touches.

## Three ways to simulate

| Method | What it runs | Cost | Best for | Reference |
| --- | --- | --- | --- | --- |
| **Model-free checks** | `runs replay`, `promotion-tuner/scripts/replay.ts`, `live-seat.ts prompt`, `seat-view.ts`, `wall-probe.ts`, `runs rehearse` (`faux/script`) | `$0` (use freely) | Log parity, score parity, prompt/schema diffs, sandbox boundaries, endings | [before-after](cases/before-after.md), [rehearsal](cases/rehearsal.md), [rubric-and-verifier](cases/rubric-and-verifier.md) |
| **Subagent walkthrough** | Read-only subagent tracing changed owners end-to-end (or multi-agent swarm for major redesigns) | `$0` campaign spend | State transitions, resume/recovery, schema-to-consumer wiring gaps | `swarm-simulation-agentic-system` |
| **Live-model simulation** | Real models on seeded campaign cuts via `scripts/live-seat.ts` | Operator-approved spend | Real model behaviour under updated prompts, schemas, tools, or scoring | [live-seat](cases/live-seat.md), [optimize](cases/optimize.md) |

## Proposing & launching bounded live angles

Size to blast radius: **1–2** angles for a small PR, **4–8** for a large PR/stack; **at most 2 concurrent live sims** on a quiet host, strictly bounded (`--cap`, `--minutes`, `--tries`, `--proposals`, `--moves`). Live simulations spend budget and run only on explicit operator approval naming the backend. Write proposals to `.ana/wri/sim-<date>-<topic>/predictions.md` before launch:
1. **Angles from real traces:** `runs seed --from <run> --before <id>` in a fresh worktree at the tested commit (plus `--fork-from <session> --at-turn <k>` for mid-session cuts; [live-seat](cases/live-seat.md#mid-session-forking-seed-only)). If code refuses a seat combination on the named backend, state that in one line and choose an angle running cleanly on it.
2. **Falsifiers against the noise floor:** name the overturning count beside the matching A/A or control figure.
3. **Reach & bounds:** confirm the seam fired after the cut (`live-seat.ts read --log <source> --from <cut>`) and state per-angle dollar/minute bounds and ETA.

Once approved, probe the named login first, launch Wave 1, **inspect running seats at +3 minutes** (`live-seat.ts read` / `log.jsonl` tail; stop wedged or already-settled seats via `live-seat.ts stop`), and wait via exit/smart hook (never a polling loop).

## Commands & live targets

```sh
bun run runs replay [<name> ...]                                        # log schema & fold parity
bun .claude/skills/promotion-tuner/scripts/replay.ts --tree <abs>       # comparison reading parity
bun run runs seed --from <campaign> --points                            # list cut points
bun run runs seed --from <campaign> --name sim-<what> --before <id>     # cut seed from real log
bun run runs rehearse --name sim-<what> [--id g-sim --new latest]       # scripted rehearsal
```

| Agent | Seed cut | Command (`live-seat.ts start ... -- <cmd>`) | Reader |
| --- | --- | --- | --- |
| Draft | `--before d-1` | `tools/eval/draft.ts --session d-1 --examiner <m> [--reviewer <r>] [--fork-from <id> --at-turn <k>] [--nudge <text>]` | `live-seat.ts read`, `compare`, `prompt` |
| Examiner | `--before x-<n>` | `tools/eval/examine.ts --session x-<n> --examiner <m> --examiner-effort <e> [--fork-from <id> --at-turn <k>] [--nudge <text>]` | `live-seat.ts read`, `compare`, `pairs`, `prompt` |
| Builder | `--before b-<n>` | `tools/campaign/session.ts --session b-<n> --builder <m> [--fork-from <id> --at-turn <k>] [--nudge <text>]` | `live-seat.ts read`, `compare` |
| Comparison | `--before g-<n>` | `tools/campaign/checkpoint.ts --id g-<n> --new latest ...` | `live-seat.ts read`, comparison report |
| Full loop | `--before b-<n>` | `tools/campaign/harness-builder.ts` (models via `live-seat.ts start --model`) | `live-seat.ts read`, log readers |

Change one variable at a time (never hand-edit `log.jsonl` or `states/`), turn confirmed defects into `test/` checks, trash throwaway seeds (`/usr/bin/trash .ana/d2/sim-<what>`), and report method, cut, expected vs observed, untested gaps, cost/duration, and cleanup.

## Related skills

- [commit-r](../commit-r/SKILL.md) · [simplify](../simplify/SKILL.md) · [promotion-tuner](../promotion-tuner/SKILL.md) · [design-and-seats](../design-and-seats/SKILL.md) · [whole-run-investigation](../whole-run-investigation/SKILL.md) · [run-improvement-campaign](../run-improvement-campaign/SKILL.md) · [run-management](../run-management/SKILL.md) · [system-audit](../system-audit/SKILL.md)
