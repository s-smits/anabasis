# What follows a reading: the move table and supply patience

Read this reference to understand or modify how the next campaign move and supply patience are
determined (`AGENTS.md` section 7).

## What follows a reading

`nextAction` in `src/campaign/scheduler.ts` takes the first applicable row.

1. Check operator stops, exam admission and resource bounds. A recorded win may still settle at the budget boundary.
2. Resume any unfinished comparison on its registered draw. A frozen pair awaiting its draw asks the Examiner for the missing tasks, then compares the same digests.
3. Prepare the pack, handle explicit task requests and release practice.
4. Promote a qualifying challenger. Otherwise continue the same Builder conversation with the current incumbent.

Starter comparisons and reverts occur only in older logs. Keep those readings separate from the
single incumbent decision.

## Supply patience

`idleSessions` (`scheduler.ts`) counts the Examiner sessions in a row since the frozen pair that added
no task it can use. At `--patience` the campaign ends: as `no-room` where the plain agent or the
Auditor returned what those sessions wrote, and otherwise as `exam`. A session that was killed does not
count, and a usable new task starts the count again. As many comparisons in a row without headroom
also end it as `no-room`.

## Room before a comparison

On a `0` to `1` or marked scale the plain agent tries every new task of a frozen pair once
(`tryWritten`, `src/campaign/room.ts`). These solves are on the `calibrate` side, so no comparison,
practice or price counts them. A task it scores `0.9` or more on goes back at gate `3`, except the
first quarter of the target, which shows harm on work that needs no harness. The Auditor then rules
on the gap in the others. Both happen after every Examiner session of a pair, so the next session
writes with the reasons for the returned tasks before it. The Auditor may return a task from any of
these sessions.
