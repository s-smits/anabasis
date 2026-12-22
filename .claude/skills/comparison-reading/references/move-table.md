# What follows a reading: the move table and supply patience

Read this reference to understand or modify how the next campaign move and supply patience are
determined (`AGENTS.md` section 7).

## What follows a reading

`nextAction` in `src/campaign/scheduler.ts` takes the first applicable row.

1. Check operator stops, exam admission and resource bounds. A recorded win may still settle at the budget boundary.
2. Resume any unfinished comparison on its registered draw. A frozen pair awaiting its draw asks the Examiner for the missing tasks, then compares the same digests.
3. Prepare the pack, handle explicit task requests and let the Examiner choose initial practice.
4. Promote a qualifying challenger. Otherwise continue the same Builder conversation with the current incumbent.

For historical openings and static packs, the scheduler also handles automatic practice selection
and headroom-based replenishment. Starter comparisons and reverts occur only in older logs. Keep
those readings separate from the single incumbent decision.

## Supply patience

`supplyRun` (`stalledRounds`, `scheduler.ts`) counts consecutive failed supply attempts against `--patience`: comparisons against the reference that leave
no room, and completed Examiner sessions that admit zero tasks. The comparison that initially
revealed the shortage is excluded. Reaching the threshold terminates the campaign with `no-room`
when seeking headroom, or `exam` when seeking tasks. Any comparison that finds room, any promotion,
or any Examiner session whose newly admitted tasks have not yet been compared resets the counter.
