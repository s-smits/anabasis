---
name: system-path-simulation
description: "Simulate a PR or stack before live runs or landing: clear plumbing model-free and test whether the change improves seat reasoning, stall escape, or exam grounding via paired counterfactuals, regression controls, adversarial cuts, trace inspection, and operator-approved live seats (`live-seat.ts`, `wall-probe.ts`)."
---

# System path simulation

Simulate a PR or stack before launching a full campaign or merging. **Plumbing is the floor; system behaviour is the test.** Model-free checks prove that logs, walls, and readings hold without breaking, and should stay compact. Beyond plumbing, test whether the change actually helps seats reason better, escape stalls and loops, build harder non-gameable exams, or avoid cognitive friction — or whether it produces no behavioural shift, regresses healthy seats, or opens a second-order trap. Use [stack-contracts.md](../run-improvement-campaign/references/stack-contracts.md) to pick the contract seams each change touches.

## Three ways to simulate

| Method | What it runs | Cost | Best for | Reference |
| --- | --- | --- | --- | --- |
| **Model-free checks** | `runs replay`, `promotion-tuner/scripts/replay.ts`, `live-seat.ts prompt`, `seat-view.ts`, `wall-probe.ts`, `runs rehearse` (`faux/script`) | `$0` (use freely) | Plumbing floor, code-decision archive replays, prompt walkthroughs, wall and ending checks | [before-after](cases/before-after.md), [rehearsal](cases/rehearsal.md), [rubric-and-verifier](cases/rubric-and-verifier.md) |
| **Subagent walkthrough** | Read-only subagent tracing changed owners end-to-end (or multi-agent swarm for major redesigns) | `$0` campaign spend | Cross-seam reasoning, stall/loop escape, second-order traps, wiring gaps | `swarm-simulation-agentic-system` |
| **Live-model simulation** | Real models on seeded cuts and paired mid-session forks via `scripts/live-seat.ts` | Operator-approved spend | Paired failure/control counterfactuals, real seat reasoning, trace friction, and artifact quality | [live-seat](cases/live-seat.md), [optimize](cases/optimize.md) |

## Angle portfolio (beyond plumbing)

Keep plumbing parity compact (**1–2 `$0` angles**) and spend remaining angles on active refutation and behavioural checks (for a **1–2 angle** small PR, pair one target failure or seam check with one regression control or adversarial cut; for a **4–8 angle** large PR or stack, cover all four lenses below):
1. **Paired counterfactual escape and regression control (`before` vs `after`):** Pick an archived cut where a seat stalled, looped, wrote shallow or DOA tasks, missed a defect, or misread feedback, *plus* a matched cut where `before` already behaved well (positive control). On live pairs, require `before` to reproduce the failure before reading an `after` escape as a lead (if `before` escapes too, mark the failure `unreached`).
2. **Adversarial and second-order backfire:** State the strongest objection before running — how could a clever, lazy, or literal-minded seat game this change, overreact to a new signal, or route around it? Provoke that failure strictly by choosing the source run, cut point, or hostile input; never alter prompts, add `--nudge`, or hand-edit state (`AGENTS.md` §5, [live-seat](cases/live-seat.md#rules-of-this-case)).
3. **Artifact substance, OSS grounding, and headroom:** Inspect actual produced artifacts (rubric items, checks, tasks, harness diffs, Auditor findings) blind to arm against domain reality rather than schema or admission counts alone — check whether Examiner grounded checks/datasets in real domain OSS engines (when one exists) instead of toy approximations, and whether Builder wrapped real OSS engines/tools that solvers actually call and that transfer beyond campaign files.
4. **Trace friction and simpler-lever check:** Before writing verdicts, run `live-seat.ts trace` (single seat or paired `<before> <after>` divergence diff) and `live-seat.ts calls --role <seat|all>` to inspect summarised thinking (`claude-sessions/` for Claude Examiner/draft/Builder), error streaks, and shell sinks (`log.jsonl` for solves, Auditor, judge, or non-Claude seats). Surface unpredicted interface confusion, retries, or pacing sinks, and ask whether deleting a constraint or fixing an upstream seam beats the proposed addition for frontier models (`AGENTS.md` §2, rule 13).

## Proposing and launching bounded live angles

Size to blast radius: **1–2** angles for a small PR, **4–8** for a large PR/stack; **at most 2 concurrent live sims** on a quiet host, strictly bounded (`--cap`, `--minutes`, `--tries`, `--proposals`, `--moves`). Live simulations spend budget and run only on explicit operator approval naming the backend. Write proposals to `.ana/wri/sim-<date>-<topic>/predictions.md` before launch:
1. **Behavioural hypothesis and strongest objection:** State which failure the change should escape or which judgement it should sharpen — not merely that a branch executes — alongside the backfire, regression, or null shift that would refute it. When both Claude and Codex have headroom, pair cuts across both families; when one backend is capped, include a cross-family propagation check and falsifiable Family-B prediction per [docs/model-families.md](../../../docs/model-families.md).
2. **Tight paired cuts from real traces:** Run `live-seat.ts forks <run>` to inspect forkable turns, errors, slow calls, and compactions across Claude `d-1`, `x-*`, and `b-1` transcripts (or `--before <session>` boundaries on Codex `gpt-6.2-sol` runs). Use `live-seat.ts cut --from <run> --tree <worktree> --name sim-<what> --session <id> --at-turn <k>` for Claude mid-session forks, or `bun run runs seed --from <run> --name sim-<what> --before <session>` for session-boundary cuts and Codex runs ([live-seat](cases/live-seat.md#codex-gpt-62-sol-seats)). Pass `--model gpt-6.2-sol --effort high` (or `opus`, `gpt`, `<provider>/<id>`) directly to `live-seat.ts start` / `prompt` for any seat command; if code refuses a seat combination on the named backend, state that in one line and choose an angle running cleanly on it.
3. **Noise floor, reach, and bounds:** Name the overturning count beside the matching A/A or control figure, confirm seam reach (`live-seat.ts read --log <source> --from <cut>`), and state per-angle dollar/minute bounds and ETA.

Once approved, probe the named login first, launch Wave 1, **inspect running seats at +3 minutes** (`live-seat.ts read` / `log.jsonl` tail; stop wedged or already-settled seats via `live-seat.ts stop`), and wait via exit/smart hook (never a polling loop).

## Commands and live targets

```sh
bun run runs replay [<name> ...]                                        # log schema & fold parity
bun .claude/skills/promotion-tuner/scripts/replay.ts --tree <abs>       # comparison reading parity
bun .claude/skills/system-path-simulation/scripts/live-seat.ts forks <run>             # smart fork points & angles
bun .claude/skills/system-path-simulation/scripts/live-seat.ts cut --from <run> --tree <abs> --name sim-<what> --session <id> --at-turn <k>
bun .claude/skills/system-path-simulation/scripts/live-seat.ts trace <before> <after>  # paired divergence diff
bun run runs rehearse --name sim-<what> [--id g-sim --new latest]       # scripted rehearsal
```

| Agent | Seed cut | Command (`live-seat.ts start [--model opus\|gpt-6.2-sol --effort high] ... -- <cmd>`) | Reader |
| --- | --- | --- | --- |
| Draft | `--before d-1` or `cut` | `tools/eval/draft.ts --session d-1 [--fork-from <id> --at-turn <k>] [--nudge <text>]` | `read`, `trace`, `compare`, `prompt` |
| Examiner | `--before x-<n>` or `cut` | `tools/eval/examine.ts --session x-<n> [--fork-from <id> --at-turn <k>] [--nudge <text>]` | `read`, `trace`, `compare`, `pairs`, `prompt` |
| Builder (current) | `--before b-1` or `cut` | `tools/campaign/harness-builder.ts --moves 1 [--fork-from b-1 --at-turn <k>] [--nudge <text>]` | `read`, `trace`, `compare`, `prompt` |
| Builder (standalone) | `--before b-<n>` | `tools/campaign/session.ts --session b-<n> [--fork-from <id> --at-turn <k>] [--nudge <text>]` | `read`, `trace`, `compare`, `prompt` |
| Comparison | `--before g-<n>` | `tools/campaign/checkpoint.ts --id g-<n> --new latest` | `read`, `trace`, comparison report |

## Verdict and reporting

Change one variable at a time (never hand-edit `log.jsonl` or `states/`), turn confirmed defects into `test/` checks, and trash throwaway seeds (`/usr/bin/trash .ana/d2/sim-<what>`). Report two separate readings instead of a single pass/fail list:
- **Plumbing status:** `cleared` · `blocking` · `unreached` · `accepted-risk` (per seam or hostile case, with owner).
- **Behavioural reading (`AGENTS.md` §8 rule 1, §9):** `lead: escaped <failure> (after n/m vs before n/m)` · `no observed shift` · `trap or friction observed` · `unreached` (single-pair leads never replace an [optimize](cases/optimize.md) round or held-out comparison; observed traps and friction defects are actionable immediately).
- **Trace findings, upstream levers, and next step:** Unpredicted retries, timing sinks, regression-control outcome, simpler upstream alternatives, and recommendation (`advance` to an optimize round or measured campaign · `simplify` · `rework` · `drop`), plus untested gaps, spend/duration, and cleanup.

## When to combine or hand off

| Scenario | Combine with / hand off to |
| --- | --- |
| Rewriting a compartment before/after paired simulation | [commit-r](../commit-r/SKILL.md) + [simplify](../simplify/SKILL.md) |
| Testing scoring/draw changes over all archived runs before live-seat simulation | [promotion-tuner](../promotion-tuner/SKILL.md) (`replay.ts`) |
| Auditing seat prompts, walls, or harness contracts touched by a simulated PR | [design-and-seats](../design-and-seats/SKILL.md) (`seat-view.ts`, `harness-versions.ts`) |
| Selecting real failure positions from archived runs to fork/seed | [whole-run-investigation](../whole-run-investigation/SKILL.md) + [campaign-checkup](../campaign-checkup/SKILL.md) |
| Advancing a cleared PR to a fresh `--ablation` launch on the fleet | [run-improvement-campaign](../run-improvement-campaign/SKILL.md) + [run-management](../run-management/SKILL.md) |
| Escalating a recurring architectural flaw exposed during simulation | [system-audit](../system-audit/SKILL.md) |
