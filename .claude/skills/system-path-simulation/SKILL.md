---
name: system-path-simulation
description: "Simulate a PR or stack before live runs or landing: clear plumbing and hostile edge cases model-free, then test seat reasoning, stall escape, exam grounding, and cross-mechanics behaviour via paired Claude forks, Codex session-boundary/custom-domain cuts, concurrent stress, trace inspection, and operator-approved live seats (`live-seat.ts`, `wall-probe.ts`)."
---

# System path simulation

Simulate a PR or stack before launching a full campaign or merging. **Plumbing and hostile edges are the `$0` floor; live system behaviour is the test.** Model-free checks prove that logs, walls, bridges, and readings hold without breaking. Beyond plumbing, test whether the change actually helps seats reason better, escape stalls and loops, build harder non-gameable exams, or avoid cognitive friction — or whether it produces no behavioural shift, regresses healthy or older-mechanics seats, or opens a second-order trap. Use [stack-contracts.md](../run-improvement-campaign/references/stack-contracts.md) to pick the contract seams each change touches.

## Three ways to simulate (run `$0` before paid)

| Method | What it runs | Cost | Best for | Reference |
| --- | --- | --- | --- | --- |
| **Model-free & hostile floor** | `runs replay`, `promotion-tuner/scripts/replay.ts`, `live-seat.ts prompt`, `seat-view.ts`, `wall-probe.ts`, `runs rehearse`, Linux Bubblewrap tests, targeted hostile edge probes | `$0` (run first) | Plumbing floor, verifier/Python bridge edges, workspace/hook boundaries, archive flips, prompt walkthroughs | [before-after](cases/before-after.md), [rehearsal](cases/rehearsal.md), [rubric-and-verifier](cases/rubric-and-verifier.md) |
| **Subagent walkthrough** | Read-only subagent tracing changed owners end-to-end (or multi-agent swarm for major redesigns) | `$0` campaign spend | Cross-seam reasoning, stall/loop escape, second-order traps, wiring gaps | `swarm-simulation-agentic-system` |
| **Live-model simulation** | Real models on seeded cuts, Claude mid-session forks, Codex session-boundary/custom-domain cuts via `scripts/live-seat.ts` | Operator-approved spend | Paired counterfactuals, backward compatibility, cross-domain generality, concurrent host stress, artifact quality | [live-seat](cases/live-seat.md), [optimize](cases/optimize.md) |

## Angle portfolio (beyond plumbing)

Clear plumbing and hostile edge cases at `$0` first (including Linux Bubblewrap whenever touching `src/sandbox/`, `check-child.ts`, or `verify.ts`), then allocate live angles across four behavioural lenses (for a **1–2 angle** small PR, pair one target failure or seam check with one regression control or adversarial cut; for a **4–8 angle** large PR or stack, cover all four):

1. **Paired counterfactual escape and regression control (`before` vs `after`):** Pick an archived cut where a seat stalled, looped, wrote shallow or DOA tasks, missed a defect, or misread feedback, *plus* a matched cut where `before` already behaved well (positive control) — or pair latest-run older-mechanics seeds (`answer.json` / `evaluator.ts`) on the new worktree to prove zero legacy regression while testing adoption of new mechanics (`plain-workspace`, `evaluator.py`, `before_submit`). On live pairs, require `before` to reproduce the failure before reading an `after` escape as a lead.
2. **Adversarial, cross-domain, and concurrent host stress:** State the strongest objection before running — how could a clever, lazy, or hyper-literal seat game this change, overreact to a new signal, or trip an edge case? Provoke failures strictly via source run, cut point, hostile inputs, unseen custom-domain/`--seed-dir` prompts (testing domain generality beyond the core benchmarks), or concurrent multi-arm waves (exposing shared-host sandbox, directory, or lock collisions invisible to sequential tests); never alter production prompts or hand-edit state (`AGENTS.md` §5, [live-seat](cases/live-seat.md#rules-of-this-case)).
3. **Artifact substance, OSS grounding, and headroom:** Inspect actual produced artifacts (contract mode, `evaluator.py`/`.ts`, rubric items, tasks, `BUILT_AGENTS.md`, `.toolchain/bin/` & `hooks/before_submit`, Auditor findings) blind to arm against domain reality rather than schema or admission counts alone — verify real OSS engines/datasets over toy approximations and confirm solvers genuinely call built tools and hooks without polluting deliverables.
4. **Trace friction and simpler-lever check:** Before writing verdicts, run `live-seat.ts trace` (single seat with Codex tool-result/artifact summaries, or paired `<before> <after>` divergence diff) and `live-seat.ts calls --role <seat|all>` to inspect reasoning, error streaks, `verify_dir` stability, and shell sinks. Surface unpredicted interface confusion, retries, or pacing sinks, and ask whether deleting a constraint or fixing an upstream seam beats the proposed addition (`AGENTS.md` §2, rule 13).

## Proposing and launching bounded live angles

Size to blast radius: **1–2** angles for a small PR, **4–8** for a large PR/stack; **at most 2 concurrent live sims** by default (**3–4** concurrent waves when the operator explicitly authorises higher concurrency to stress-test or finish faster), strictly bounded (`--cap`, `--minutes`, `--tries`, `--proposals`, `--moves`). Live simulations spend budget and run only on explicit operator approval naming the backend. Write proposals to `.ana/wri/sim-<date>-<topic>/predictions.md` before launch:

1. **Behavioural hypothesis and strongest objection:** State which failure the change should escape or which judgement it should sharpen alongside the backfire, regression, or null shift that would refute it. When both Claude and Codex have headroom, pair cuts across both families; when one backend is capped, include a cross-family propagation block and falsifiable Family-B prediction per [docs/model-families.md](../../../docs/model-families.md).
2. **Smart cuts by family (`forks` first):** Always run `live-seat.ts forks <run>` first — it prints the source campaign's locked `solver` (`model`/`effort`), drafted exam shape (`plain-workspace` vs `answer_format`, `python` vs `ts`), Claude forkable turns, and non-Claude `--before` session/comparison cuts (`d-*`, `x-*`, `b-*`, `g-*`).
   - **Claude:** Mid-session forks via `live-seat.ts cut --from <run> --tree <worktree> --name sim-<what> --session <id> --at-turn <k>`.
   - **Codex (`gpt-6.2-sol`):** Session-boundary cuts (`bun run runs seed --from <run> --name sim-<what> --before d-1|x-<n>|b-<n>|g-<n>`) from recent runs (checking locked solver effort before cutting `b-*`/`g-*`) plus fresh custom-domain/`--seed-dir` seeds for unseen generality ([live-seat](cases/live-seat.md#codex-gpt-62-sol-seats)).
   Pass `--model gpt-6.2-sol --effort high` (or `opus`, `gpt`, `<provider>/<id>`, 4-letter `B,E,R,S` effort) directly to `live-seat.ts start` / `prompt`; `start` fails closed on Codex auth, locked solver mismatches, and auto-forwards `--cap` to `session.ts`/`checkpoint.ts`.
3. **Noise floor, reach, and realistic bounds:** Name the overturning count beside the matching control figure, confirm seam reach (`live-seat.ts read --log <source> --from <cut>`), and size bounds realistically — on `gpt-6.2-sol` `high`, spend is typically `$1–$3` per `d-1`/`b-1` arm, so **wall-clock minutes (`45–60m`), not `--cap 10`, is the binding limit**, especially on loaded hosts.

Once approved, probe auth first, launch Wave 1, **inspect running seats at +3 minutes** (`live-seat.ts read` + `.err` tail; stop wedged or broken seats via `live-seat.ts stop`), and wait reactively on exit/smart hook (never a polling loop).

## Commands and live targets

```sh
bun run runs replay [<name> ...]                                        # log schema & fold parity
bun .claude/skills/promotion-tuner/scripts/replay.ts --tree <abs>       # comparison reading parity
bun .claude/skills/system-path-simulation/scripts/live-seat.ts forks <run>             # locked solver, exam shape, cuts
bun .claude/skills/system-path-simulation/scripts/live-seat.ts cut --from <run> --tree <abs> --name sim-<what> --session <id> --at-turn <k>
bun .claude/skills/system-path-simulation/scripts/live-seat.ts trace (--seat <p> | <before> <after>)  # trace + artifact summary / diff
bun run runs rehearse --name sim-<what> [--id g-sim --new latest]       # scripted rehearsal
```

| Agent | Seed cut | Command (`live-seat.ts start [--model opus\|gpt-6.2-sol --effort high] ... -- <cmd>`) | Reader |
| --- | --- | --- | --- |
| Draft | `--before d-1`, fresh seed, or `cut` | `tools/eval/draft.ts --session d-1 [--tries 6] [--fork-from <id> --at-turn <k>]` | `read`, `trace`, `compare`, `prompt` |
| Examiner | `--before x-<n>` or `cut` | `tools/eval/examine.ts --session x-<n> [--fork-from <id> --at-turn <k>]` | `read`, `trace`, `compare`, `pairs`, `prompt` |
| Builder (current) | `--before b-1` or `cut` | `tools/campaign/harness-builder.ts --moves 1 [--fork-from b-1 --at-turn <k>]` | `read`, `trace`, `compare`, `prompt` |
| Builder (standalone) | `--before b-<n>` | `tools/campaign/session.ts --session b-<n> [--practice-solves 4] [--minutes 45]` | `read`, `trace`, `compare`, `prompt` |
| Comparison | `--before g-<n>` | `tools/campaign/checkpoint.ts --id g-<n> --new latest` | `read`, `trace`, comparison report |

## Verdict and reporting

Change one variable at a time (never hand-edit `log.jsonl` or `states/`), turn confirmed defects into `test/` checks, and trash throwaway seeds (`/usr/bin/trash .ana/d2/sim-<what>`). Report two separate readings instead of a single pass/fail list:
- **Plumbing status:** `cleared` · `blocking` · `unreached` · `accepted-risk` (per seam or hostile case, with owner).
- **Behavioural reading (`AGENTS.md` §8 rule 1, §9):** `lead: escaped <failure> (after n/m vs before n/m)` · `no observed shift` · `trap or friction observed` · `unreached` (single-pair leads never replace an [optimize](cases/optimize.md) round or held-out comparison; observed traps and friction defects are actionable immediately).
- **Trace findings, upstream levers, and next step:** Unpredicted retries, timing sinks, artifact quality, regression-control outcome, simpler upstream alternatives, and recommendation (`advance` to an optimize round or measured campaign · `simplify` · `rework` · `drop`), plus untested gaps, spend/duration, and cleanup.

## When to combine or hand off

| Scenario | Combine with / hand off to |
| --- | --- |
| Rewriting a compartment before/after paired simulation | [commit-r](../commit-r/SKILL.md) + [simplify](../simplify/SKILL.md) |
| Testing scoring/draw changes over all archived runs before live-seat simulation | [promotion-tuner](../promotion-tuner/SKILL.md) (`replay.ts`) |
| Auditing seat prompts, walls, or harness contracts touched by a simulated PR | [design-and-seats](../design-and-seats/SKILL.md) (`seat-view.ts`, `harness-versions.ts`) |
| Selecting real failure positions from archived runs to fork/seed | [whole-run-investigation](../whole-run-investigation/SKILL.md) + [campaign-checkup](../campaign-checkup/SKILL.md) |
| Advancing a cleared PR to a fresh `--ablation` launch on the fleet | [run-improvement-campaign](../run-improvement-campaign/SKILL.md) + [run-management](../run-management/SKILL.md) |
| Escalating a recurring architectural flaw exposed during simulation | [system-audit](../system-audit/SKILL.md) |
