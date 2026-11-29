---
name: system-path-simulation
description: "Use before live runs or landing to simulate how a PR or stack behaves: run model-free replays, rehearsals, and prompt/schema diffs, run read-only subagent walkthroughs of the changed system, or run bounded live-model simulations on seeded campaigns (`cases/live-seat.md`, `cases/optimize.md`). Not for post-hoc analysis of finished campaigns (`whole-run-investigation`) or launching full campaigns (`run-management`)."
---

# System path simulation

Simulate a PR or stack before launching a full campaign or merging. Use model-free checks and subagent simulations freely, and add bounded live-model angles whenever a change affects prompts, schemas, agent decisions, or scoring.

## Three ways to simulate

| Method | What it runs | Cost | Best for | Reference |
| --- | --- | --- | --- | --- |
| **Model-free checks** | Archive replays (`runs replay`, `promotion-tuner/scripts/replay.ts`), `live-seat.ts prompt`, `seat-view.ts`, `wall-probe.ts`, and scripted rehearsals (`runs rehearse` on `faux/script`) | \$0 (use freely) | Log compatibility, score parity, prompt/schema diffs, sandbox boundaries, command joins, endings | [before-after](cases/before-after.md), [rehearsal](cases/rehearsal.md), [rubric-and-verifier](cases/rubric-and-verifier.md) |
| **Subagent simulation** | Read-only subagent given the PR diff and owning modules to step through the changed system end to end (or a multi-agent simulation for major redesigns) | No campaign spend (use freely) | Tracing state transitions, resume and recovery paths, subtle interactions, and schema-to-consumer gaps | `swarm-simulation-agentic-system` |
| **Live-model simulation** | Real model runs on seeded campaign cuts via `scripts/live-seat.ts` | Operator-approved spend | Checking how real models behave under updated prompts, schemas, tools, or scoring | [live-seat](cases/live-seat.md), [optimize](cases/optimize.md) |

Use [stack-contracts.md](../run-improvement-campaign/references/stack-contracts.md) to pick the contract seams each change touches.

## Sizing and launching live angles

When a PR changes model-facing prompts, schemas, agent flows, or scoring, do not stop at mocked runs alone:

- **Small PR:** run **1 to 2** live angles targeting the changed path and a control.
- **Large PR or multi-PR stack:** run **4 to 8** live angles covering distinct seams, domains, or controls.
- **Concurrency:** run **at most 2** live simulations concurrently on a quiet host.
- **Bounds:** keep each live angle short and bounded (`--cap`, `--minutes`, `--tries`, `--proposals`, `--moves`). Use [optimize](cases/optimize.md) only for deliberate paired prompt/parameter sweeps.

### Proposing live angles

Live-model simulation spends budget, so it runs only on the operator's word naming it, on the backend the operator names. Simulating a PR that changes model-facing prompts, schemas, agent flows, tool wiring, or scoring ends with a proposal, written to `.ana/wri/sim-<date>-<topic>/predictions.md` before any launch:

1. **Angles from real traces:** the 1–2 (small PR) or 4–8 (large PR / stack) highest-signal angles covering every changed seam plus a control. Each angle forks a recorded state: `runs seed --from <run> --before <id>` in a fresh worktree at the commit under test, plus `--fork-from <session> --at-turn <k>` when the question sits mid-session ([live-seat](cases/live-seat.md#mid-session-forking-seed-only)), cut where the changed seam fired in the source log. Where code refuses a seat combination on the operator's backend (for example, same-family judged pairs), state that in one line and substitute an angle that runs cleanly on that backend alone.
2. **Falsifiers against the noise floor:** for each angle, the count or event that would show the change failed, with its denominator beside the matching A/A or control figure in the same units; a prediction the A/A would also meet (for example "70% untied" when the A/A is untied 8/8) separates nothing and is rewritten.
3. **Reach:** the seam fired after the cut in the source log (count its events; an easy domain with no rejections never reaches a rejection path), and the source billed less than the proposed cap between the cut and the seam (`live-seat.ts read --log <source> --from <cut>`).
4. **Bounds:** a per-angle dollar and minute bound read from that billed path and from prior `.ana/wri/sim-*` sittings of the same seat kind, with an ETA (an Examiner session can take two hours), for the operator to confirm; the operator picks the backend, model, effort and login.

Once the operator approves, check the named login answers a one-turn probe (a disabled or capped login yields a \$0 angle that proves nothing), then launch Wave 1 within those bounds. **3 minutes after launching each live wave**, inspect the running seats (`live-seat.ts read` / task log / `log.jsonl` tail) to check they are advancing cleanly on the intended seam, not stalled, error-looping, or burning budget off-target. Stop a seat you launched early via `live-seat.ts stop` if it is wedged or has already answered the question. Then wait on the seat's exit or a smart hook, not a polling loop.

## Practical rules

1. **State the question first:** before spending on live models, write down the question and what outcomes would confirm, leave unchanged, or refute the change in `.ana/wri/`.
2. **Seed from real logs:** cut a seed from a quiescent run instead of constructing logs by hand (`bun run runs seed --from <run> --name sim-<what> --before <id>`). Note how the seed differs from a full run. Cuts on runs with per-session `examiner-homes/` restore the exact Examiner home from before the cut and copy `claude-sessions/` transcripts for mid-session forking.
3. **Change one variable at a time:** build all state through real campaign commands (never edit `log.jsonl` or `states/` directly), and keep production prompts verbatim unless testing a prompt change.
4. **Verify and codify:** verify subagent findings in source code, turn confirmed edge cases or bugs into tests under `test/`, and remove throwaway seeds afterward (`/usr/bin/trash .ana/d2/sim-<what>`).

## Commands

```sh
bun run runs replay [<name> ...]                                        # log schema and fold parity
bun .claude/skills/promotion-tuner/scripts/replay.ts --tree <abs>       # comparison reading parity
bun run runs seed --from <campaign> --points                            # list cut points
bun run runs seed --from <campaign> --name sim-<what> --before <id>     # seed before a session or comparison
bun run runs rehearse --name sim-<what> [--id g-sim --new latest]       # scripted rehearsal
```

## Live targets (`scripts/live-seat.ts`)

| Agent | Seed cut | Command | Reader |
| --- | --- | --- | --- |
| Draft | `--before d-1` | `tools/eval/draft.ts --session d-1 --examiner <m> [--reviewer <r>] [--fork-from <id> --at-turn <k>] [--nudge <text>]` | `live-seat.ts read`, `compare`, `prompt` |
| Examiner | `--before x-<n>` | `tools/eval/examine.ts --session x-<n> --examiner <m> --examiner-effort <e> [--fork-from <id> --at-turn <k>] [--nudge <text>]` | `live-seat.ts read`, `compare`, `pairs`, `prompt` |
| Builder | `--before b-<n>` | `tools/campaign/session.ts --session b-<n> --builder <m> [--fork-from <id> --at-turn <k>] [--nudge <text>]` | `live-seat.ts read`, `compare` |
| Comparison | `--before g-<n>` | `tools/campaign/checkpoint.ts --id g-<n> --new latest ...` | `live-seat.ts read`, comparison report |
| Full loop | `--before b-<n>` / rest | `tools/campaign/harness-builder.ts`, with models named via `live-seat.ts start --model` | `live-seat.ts read`, log readers |

Summarize results with: the question and method used; seed source and cut; expected vs observed outcomes; what was not tested; bugs found and tests added; cost and duration (for live runs); and cleanup confirmation.

## Related skills

- Fixing findings: [simplify](../simplify/SKILL.md), [commit-r](../commit-r/SKILL.md), [system-audit](../system-audit/SKILL.md)
- Score and rule replay: [promotion-tuner](../promotion-tuner/SKILL.md)
- Campaign analysis and launches: [whole-run-investigation](../whole-run-investigation/SKILL.md), [run-management](../run-management/SKILL.md)
