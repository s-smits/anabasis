# Terms, the scored draw, and the solves

Read this reference for comparison terms, held-out task selection, and solve outcome classification
(`AGENTS.md` section 7). The authoritative specifications live in the head comments of
`src/kernel/compare.ts` (tally, test, step), `src/campaign/round.ts` (execution), and
`src/campaign/comparison.ts` (re-reading logs).

## Terms first

`comparison.started` logs the two harnesses, experimental setting, scored task list, solves per
side, significance level, objective rule, dollar cap, and any `--predict` hypothesis before the
first solve launches; resuming a comparison refuses any change to these terms.

## The scored draw

In new Examiner campaigns, `build.checkpoint` pins the challenger and incumbent. The Examiner
writes the next draw under the frozen contract. Register the first `--target` admitted held tasks
proposed after that checkpoint in log order. Exclude closed practice families and tasks awaiting
review. Checkpoint order establishes when a proposal entered the system. It cannot establish when
the Examiner first conceived it or independence from earlier families.

Both arms run afresh. One completed test decides promotion. The default one-sided level is 0.05.
A loss screen (`SCREEN_TASKS`, `isScreenLosing`) can end the comparison as `no-step` after its first
10 tasks when the candidate is already losing. It cannot promote. Retained tasks stay available for
review, practice release and private removal. Older openings and static packs use the epoch draw
in `scoredSet` and the same screen.

## Fresh solves

Workers process whole tasks in hashed order, mirroring which harness runs first within each task
(`round.ts`). Mirroring balances execution order, though it does not control for transient host load
or cache state. The Solver handles transient failures with up to three reruns. After exhaustion
the task stays incomplete for that invocation. Remaining reference solves can still run after
candidate exhaustion. A solve enters a comparison only if its start event explicitly references that
comparison: the experimental condition hashes host code that can change between comparisons, and
reusing frozen reference solves across comparisons would introduce correlated bias into every
subsequent reading (rule 5).

## How a solve ends

`AGENTS.md` section 7 lists how each solve outcome (`src/kernel/solve.ts`) is classified. Two edge
cases warrant note: a deadline reached after a model stays silent for ten minutes with no tool
running is classified as a `provider` non-result (`SILENT_SECONDS`), and a `malformed` flag is
reported separately (`flagged`), with a task flagged by both arms scored as a tie.
