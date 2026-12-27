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
no task it can use. At `--patience` the campaign ends as `exam`. A session that was killed does not
count, and a usable new task starts the count again. As many comparisons in a row without headroom
end it as `no-room`.
