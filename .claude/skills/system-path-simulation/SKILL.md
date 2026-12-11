---
name: system-path-simulation
description: "Simulate a PR or stack before live runs or landing: clear plumbing and hostile boundaries model-free, run blinded seat-acting subagent walkthroughs (`live-seat.ts actor`), then verify live behaviour via operator-approved seats with automatic post-simulation model debrief (`live-seat.ts start --debrief`, `debrief`, `trace`, `wall-probe.ts`)."
---

# System path simulation

Simulate a PR or stack before launching a full campaign or merging. **Plumbing and hostile edges are the `$0` floor; blinded actor simulation tests seat comprehension at `$0` spend; live seats with post-run debrief test real model behaviour.** Use [stack-contracts.md](../run-improvement-campaign/references/stack-contracts.md) to pick the contract seams each change touches.

## Three simulation tiers (run cheap before paid)

| Tier | What it runs | Cost | Best for | Reference |
| --- | --- | --- | --- | --- |
| **1. Model-free & hostile floor** | `runs replay`, `promotion-tuner/scripts/replay.ts`, `live-seat.ts prompt`, `seat-view.ts`, `wall-probe.ts`, `runs rehearse`, Linux Bubblewrap tests | `$0` (run first) | Plumbing floor, verifier/Python bridge, workspace/hook/judge walls, archive flips, prompt diffs | [before-after](cases/before-after.md), [rehearsal](cases/rehearsal.md) |
| **2. Blinded seat-acting subagent** | `live-seat.ts actor` → fresh blinded subagent inhabits seat for 3–6 turns, then unblinds to debrief against custom target (escalate to `swarm-simulation-agentic-system` for 3+ seat redesigns) | `$0` campaign spend | Prompt/schema comprehension, home-file visibility, stall/loop traps, perverse incentives before live spend | [actor-sim](cases/actor-sim.md) |
| **3. Live-model simulation + debrief** | Real models on seeded cuts, Claude mid-session forks, Codex session-boundary/custom-domain cuts via `live-seat.ts start --debrief "<target>"` + `trace` | Operator-approved spend | Paired counterfactuals, backward compatibility, cross-domain generality, concurrent host stress, first-hand model review | [live-seat](cases/live-seat.md) |

## Angle portfolio (beyond plumbing)

Clear Tier 1 (including Linux Bubblewrap whenever touching `src/sandbox/`, `check-child.ts`, or `verify.ts`) and Tier 2 (`live-seat.ts actor` on any prompt/tool/home edit) first, then allocate live angles across four behavioural lenses (**1–2** angles for a small PR, **4–8** for a large PR or stack):

1. **Paired counterfactual escape & regression control (`before` vs `after`):** Pick an archived cut where a seat stalled, looped, wrote shallow tasks, or misread feedback, *plus* a positive control where `before` already behaved well (or legacy `answer.json`/`evaluator.ts` seeds proving zero regression alongside new mechanics). Require `before` to reproduce the failure before reading an `after` escape as a lead.
2. **Adversarial, cross-domain & concurrent host stress:** State the strongest objection before running. Provoke failures strictly via source cut, hostile inputs, unseen custom-domain/`--seed-dir` prompts, or concurrent waves — never alter production prompts or hand-edit state (`AGENTS.md` §5).
3. **Artifact substance, OSS grounding & headroom:** Inspect actual produced artifacts (`evaluator.py`/`.ts`, rubric items, tasks, `BUILT_AGENTS.md`, `.toolchain/bin/`, `hooks/before_submit`, Auditor findings) blind to arm against domain reality.
4. **Trace + post-simulation model debrief:** Always run `live-seat.ts trace` (single seat or `<before> <after>` diff), `live-seat.ts calls --role <seat|all>`, and `live-seat.ts debrief` (or `--debrief "<custom target>"` on `start`) to cross-check observed tool/error friction against the model's own post-run review, and ask whether deleting a constraint beats adding one (`AGENTS.md` §2, rule 13).

## Proposing and launching bounded live angles

Size to blast radius (**at most 2 concurrent live sims** by default; **3–4** only when operator-authorised), strictly bounded (`--cap`, `--minutes`, `--tries`, `--proposals`, `--moves`). Live simulations spend budget and run only on explicit operator approval naming the backend. Write proposals to `.ana/wri/sim-<date>-<topic>/predictions.md` before launch:

1. **Behavioural hypothesis, strongest objection & custom debrief target:** Name the target failure, the overturning regression/null shift, the exact `--debrief "<custom target>"` prompt, and a cross-family Mode B prediction when one family is capped (`docs/model-families.md`).
2. **Smart cuts (`forks` first):** Run `live-seat.ts forks <run>` to inspect locked solver `model`/`effort`, drafted exam shape, Claude forkable turns (`live-seat.ts cut`), and non-Claude `--before` cuts (`runs seed --before d-1|x-<n>|b-<n>|g-<n>`).
3. **Realistic bounds & health check:** On `gpt-6.2-sol` `high`, wall time (`45–60m`), not `--cap 10`, binds. Probe auth first, launch Wave 1, inspect at +3 min (`read` + `.err` tail), and wait reactively on exit/smart hook.

## Commands and live targets

```sh
bun run runs replay [<name> ...]                                        # log schema & fold parity
bun .claude/skills/promotion-tuner/scripts/replay.ts --tree <abs>       # comparison reading parity
bun .claude/skills/system-path-simulation/scripts/live-seat.ts actor --tree <abs> --name sim-<what> -- <cmd>
bun .claude/skills/system-path-simulation/scripts/live-seat.ts forks <run>
bun .claude/skills/system-path-simulation/scripts/live-seat.ts cut --from <run> --tree <abs> --name sim-<what> --session <id> --at-turn <k>
bun .claude/skills/system-path-simulation/scripts/live-seat.ts trace (--seat <p> | <before> <after>)
bun .claude/skills/system-path-simulation/scripts/live-seat.ts debrief --seat <p> --target "<custom target>" [--dry-run]
bun run runs rehearse --name sim-<what> [--id g-sim --new latest]
```

| Agent | Seed cut | Command (`live-seat.ts start [--debrief "<target>"] [--model ...] -- <cmd>`) | Readers |
| --- | --- | --- | --- |
| Draft | `--before d-1`, fresh seed, or `cut` | `tools/eval/draft.ts --session d-1 [--tries 6] [--fork-from <id> --at-turn <k>]` | `read`, `trace`, `compare`, `debrief`, `prompt`, `actor` |
| Examiner | `--before x-<n>` or `cut` | `tools/eval/examine.ts --session x-<n> [--fork-from <id> --at-turn <k>]` | `read`, `trace`, `compare`, `debrief`, `prompt`, `actor` |
| Builder (current) | `--before b-1` or `cut` | `tools/campaign/harness-builder.ts --moves 1 [--fork-from b-1 --at-turn <k>]` | `read`, `trace`, `compare`, `debrief`, `prompt`, `actor` |
| Builder (standalone) | `--before b-<n>` | `tools/campaign/session.ts --session b-<n> [--practice-solves 4] [--minutes 45]` | `read`, `trace`, `compare`, `debrief`, `prompt`, `actor` |
| Comparison | `--before g-<n>` | `tools/campaign/checkpoint.ts --id g-<n> --new latest` | `read`, `trace`, `debrief`, comparison report |

## Verdict and reporting

Change one variable at a time (never hand-edit `log.jsonl` or `states/`), turn confirmed defects into `test/` checks, and trash throwaway seeds (`/usr/bin/trash .ana/d2/sim-<what>`). Report separately:

- **Plumbing status:** `cleared` · `blocking` · `unreached` · `accepted-risk` (per seam or hostile case, with owner).
- **Behavioural reading (`AGENTS.md` §8 rule 1, §9):** `lead: escaped <failure> (after n/m vs before n/m)` · `no observed shift` · `trap or friction observed` · `unreached` (single-pair leads never replace a held-out comparison; observed traps and friction defects are actionable immediately).
- **Trace & debrief findings, upstream levers, and next step:** Cross-checked trace/debrief friction, artifact quality, regression-control outcome, simpler upstream alternatives, and recommendation (`advance` · `simplify` · `rework` · `drop`).

## When to combine or hand off

| Scenario | Combine with / hand off to |
| --- | --- |
| Rewriting a compartment before/after paired simulation | [commit-r](../commit-r/SKILL.md) + [simplify](../simplify/SKILL.md) |
| Testing scoring/draw changes over all archived runs before live spend | [promotion-tuner](../promotion-tuner/SKILL.md) (`replay.ts`) |
| Auditing seat prompts, walls, or harness contracts touched by a PR | [design-and-seats](../design-and-seats/SKILL.md) (`seat-view.ts`, `harness-versions.ts`) |
| Selecting real failure positions from archived runs to fork/seed | [whole-run-investigation](../whole-run-investigation/SKILL.md) + [campaign-checkup](../campaign-checkup/SKILL.md) |
| Advancing a cleared PR to a fresh `--ablation` launch on the fleet | [run-improvement-campaign](../run-improvement-campaign/SKILL.md) + [run-management](../run-management/SKILL.md) |
| Escalating a recurring architectural flaw exposed during simulation | [system-audit](../system-audit/SKILL.md) |
