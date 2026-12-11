# Before and after

Run identical input at the commit without the change (`before`) and with it (`after`) so the commit is the single variable (rule 5):

| Scope | Before | After |
| --- | --- | --- |
| Single commit | `<sha>~1` | `<sha>` |
| Whole PR | parent PR's head | PR head |
| Fix for a run | run's commit (`bun run runs source <name>`) | fixing commit |

Multi-PR pairs confound individual effects—state the confound or split.

## Setup & layers

```sh
git worktree add --detach ../anabasis-before-<what> <before>   # bun install --frozen-lockfile in each
git worktree add --detach ../anabasis-after-<what> <after>
```

Cut matching seeds with distinct names `sim-<what>-before` / `sim-<what>-after` from the same run and cut event (identical names across worktrees collide in `runs view`; cut outside any open Examiner session so diverging `task.state`/`campaign.waited` counts do not confound the pair).

| Layer | Run in both arms | Read |
| --- | --- | --- |
| Test | Identical hostile test (`git show <after>:<test>`) in both | Fails before (not from missing import), passes after |
| Log & fold parity | `bun run runs replay`, `runs view`, `wri.ts read --log`, `close.ts` | Schema errors and changed reader lines across N logs |
| Reading flips | `bun .claude/skills/promotion-tuner/scripts/replay.ts --tree <abs> --logs data/runs` | Comparison reading or promotion flips across the archive |
| Prompt & schema | `scripts/live-seat.ts prompt --tree <arm> --name sim-<what>-<arm> -- tools/eval/examine.ts\|draft.ts ...` | Exact diff of system prompt, opening, tool descriptions, and parameter schemas |
| Decision | `harness-builder.ts --name <seed> --dry-run` (or `runs view` `decidedOn` when seat credentials are absent) | Decision row, move, inputs |
| Path | `bun run runs rehearse` with one script | Readings, endings, event counts |
| Wall | `scripts/wall-probe.ts <before> <after>` | Commands whose exit/output changed |
| Live seat | `scripts/live-seat.ts start` (operator approval) | Single sample = path check only; repeated rounds use [optimize](optimize.md) |

Run each reader twice per arm to filter jitter and ignore the host-code digest line (solve-path edits change `host` digest while keeping `sandbox` unchanged, `codeOf` in `tools/campaign/campaign.ts`). `runs pulse` writes `.ana/runs-pulse.json` in the target tree; clean it if testing a scratch tree. If the source run already executed at `before`, it can serve as baseline while seeding only `after` (note effort/login differences).

Pre-register intended effect, null effect, strongest objection, and side-effect checks before running (`AGENTS.md` §8 rule 4, §2.1); unmentioned shifts are findings and unchanged expected lines are `unreached`. Report commits, layer, input, and matched outcome in the PR's **Validation and limits**.

## Beyond parity: `$0` counterfactuals and prompt walkthrough

Zero flips across the archive proves compatibility, not behavioural improvement. Separate what `$0` checks can settle from what stays a hypothesis:

- **Code-owned decisions (scoring, supply floors, admission, diagnostics):** Replay the full archive (`promotion-tuner`, `wri`, `--dry-run`) and report exact trigger and flip counts with denominators (`k/N`), checking both failure cases (stalls, reverts, underpowered comparisons) and healthy positive-control runs where `before` already climbed cleanly. Note `AGENTS.md` §9 bounds (`0/N` on a small slice bounds rate only at `<= 3/N`).
- **Hostile boundaries & cross-OS walls (`$0` pre-flight):** Before spending live dollars on new verifier, workspace, hook, or sandbox code, run targeted hostile edge scripts (serialization, signal kills, path escapes, concurrent sandbox IDs, plain-workspace vs legacy `answer.json` parity) plus Linux Bubblewrap suites on the Linux runner (`cases/rubric-and-verifier.md`).
- **Model-owned behaviour (prompts, tool schemas, home files):** Walk the exact `live-seat.ts prompt` diff cold under the seat's information wall (`AGENTS.md` §1) to flag: (1) mismatches between prompt wording and code-checked interface shapes (without padding prose, `AGENTS.md` §2.1), (2) new signals likely to provoke pacing overreactions or literal gaming, and (3) guardrails that constrain frontier models (`AGENTS.md` §2). Record these as falsifiable hypotheses (agent account, lowest §9 rung) to test with a paired live seat rather than model-free proof.

## Before landing

When simulating the top-risk unproved PRs on a stack (2 by default): prioritise seat visibility/actions > scoring/refusals > readers/tooling. Run each `after` arm in a detached worktree at that PR's head (never in its working tree or a live run's tree), fix any defect in the introducing commit on operator approval and restack (`stack-pr`), and trash worktrees when done (`/usr/bin/trash ../anabasis-{before,after}-<what> && git worktree prune`).
