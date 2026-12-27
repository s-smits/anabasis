# Before and after

Run the same input on the old and the new code, so the change is the only difference. Compare `<sha>~1` with `<sha>` for one commit, the parent head with the PR head for a PR, or `runs source <name>` with the fix. Two versions several PRs apart cannot show which PR caused a difference.

## 1. Set up the pair

```sh
git worktree add --detach ../anabasis-before-<what> <before>   # then bun install --frozen-lockfile in each
git worktree add --detach ../anabasis-after-<what> <after>
```

Cut two seeds, `sim-<what>-before` and `sim-<what>-after`, from the same run at the same event. Cut outside an open Examiner session, because its counts would differ for other reasons.

| Question | Run in both | Look for |
| --- | --- | --- |
| Does the test catch the fault? | The same test (`git show <after>:<test>`) | It fails before for the right reason and passes after |
| Do archived logs still read? | `bun run runs replay`, `runs view`, `wri.ts read --log`, `close.ts` | Schema errors and changed lines across `N` logs |
| Do past decisions change? | `bun .claude/skills/promotion-tuner/scripts/replay.ts --tree <abs> --logs data/runs` | Changed readings or promotions (`k/N`) |
| What does the seat see? | `live-seat.ts prompt --tree <arm> --name sim-<what>-<arm> -- <command>` | The exact difference in prompt, opening and tools |
| Is it understood? | `live-seat.ts actor --tree <arm> --name sim-<what>-<arm> -- <command>` | [Acted seat](acted-seat.md) |
| Does the campaign take the right path? | `harness-builder.ts --dry-run`, `bun run runs rehearse` | Decisions, endings and event counts ([rehearsal](rehearsal.md)) |
| Do the walls hold? | `bun run test -- test/solve-sandbox.test.ts test/darwin-seatbelt.test.ts`, and `test/linux-bwrap.test.ts` on Linux | No failures on either system |

Write down the intended effect, the strongest objection and the side effects you will check before running (`AGENTS.md` §8 rule 4). A change nobody predicted is a finding. An expected change that never appears is `unreached`. Ignore the line naming the host code, which differs by design.

## 2. Hostile cases

Run these on macOS and Linux (`ANA_CHECK_HOST=<linux-runner> ANA_RUNNER_SPARE_HELD=1 bun run test -- <files>`) after touching `src/kernel/{check-child,verify,extract}.ts`, `src/tools/answer.ts`, `src/audit/` or `src/examiner/`.

- **Checks in Python** (`test/plain-workspace-and-hooks.test.ts`, `test/verify.test.ts`): stray `print` output and a patched `json.dumps` cannot forge a verdict. NumPy and Pandas values serialise. A killed, slow or missing external tool gives a non-result, never a failed answer.
- **Workspaces and hooks** (`test/plain-workspace-and-hooks.test.ts`, `test/review.test.ts`): submitting files needs no `answer.json`. Deleted files, links and size limits are tracked. A `before_submit` hook that cannot run is ignored during a solve and reported by `check_harness`. A harness with a withdrawn hook is refused. Audits running at once do not share folders.
- **Judge and scoring** (`test/judge.test.ts`, `test/judge-rubric.test.ts`, `test/round.test.ts`, `promotion-tuner/scripts/simulate-scoring.ts`): swapping the order cancels a preference for one position. No preference on the first call ends the pair. Mixed exams call the Judge only when the code scores tie. False steps stay at or below the level.

## 3. Finish

On a stack, start with what a seat sees or can do, then scoring and refusals, then readers and tools. Fix a defect in the commit that introduced it, restack ([stack-pr](../../stack-pr/SKILL.md)) and move both worktrees to Trash (`/usr/bin/trash ../anabasis-<arm>-<what>`, then `git worktree prune`).
