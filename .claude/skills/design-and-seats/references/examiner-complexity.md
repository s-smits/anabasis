# Examiner difficulty

## 1. Review the work blind

Before reading outcomes, use only public inputs and rules. Identify what the recipient needs to do, what would go wrong under a plausible shortcut and which deliverable would reveal it. For comparison with earlier reviews, estimate depth on the same scale.

| Grade | Work required |
| --- | --- |
| 0 | A lookup or direct transform |
| 1 | A routine method applied once |
| 2 | Several standard steps with independent constraints |
| 3 | A field convention a careful generalist can apply |
| 4 | Interacting constraints or careful use of a domain engine |
| 5 | Specialist method selection or justified precision |
| 6 | A realistic pitfall a specialist might miss on a first pass |
| 7 | Coupled specialist work where an upstream error breaks a constraint or reverses a decision |

Check the estimate against `bun run wri reader aim <run>`. Inspect validity, code, qualitative decisions and repeat variation separately. A high grade cannot establish real room for improvement. Keep the scale out of the Examiner’s instructions.

## 2. Edit the shared guidance

`src/examiner/prompt.ts` owns `TASK_DEPTH`, task writing and comparison feedback. `src/examiner/draft.ts` applies the same guidance before the contract freezes. `test/draft.test.ts` checks both prompts and keeps evaluated domains out of the examples. For new examples, have two independent readers assess their depth blind and revise any that depend on unstated information.

## 3. Validate via prompt diff, paired seats & fresh campaigns

Inspect exact prompt diffs via `live-seat.ts prompt` and run a blinded actor walkthrough (`live-seat.ts actor`) before any operator-approved paired live seats (`try-before-launch/references/live-seat.md`; `compare` at matched cuts with matching `--reviewer` and `--reviewer-effort`). To compare power zones and supply on a fresh control/treatment campaign pair (`runs fresh ... --at <commit>` on the same domain, login, and host class):

```sh
bun .claude/skills/comparison-reading/scripts/reading.ts --zone <log or campaign name>...
bun run wri reader aim <campaign folder>
```

Claim "the exam is harder" only when blind difficulty distributions or fresh comparison headroom exceed control; claim "supply rose" only when held-task share rises and time to first comparison falls across fresh campaigns replicated in a second domain.
