# ADR 0005: Append-only campaign log, decision table, and pause boundaries

## Status

Accepted

## Context

Every campaign persists all state in a single append-only `log.jsonl` file (`AGENTS.md` §5). Multiple processes can read or append concurrently, crashes can leave half-written lines or open sessions, and the host must choose the next campaign move deterministically from the log alone.

## Decisions

1. **Exclusive descriptor locking, hardlink-safe truncation, and raw-byte filtering (`src/kernel/log.ts`, `src/meta/filesystem.ts`)**
   - `append` synchronises concurrent writers with libc `flock` (`lockExclusiveSync`), which releases automatically on descriptor close or crash.
   - `truncatePartial` reads backward through the locked descriptor to find the last newline, leaves already-whole files untouched (safe on read-only or hardlinked copies), and detaches shared hardlinks (`detachHardlink`) before truncating in place.
   - `eachEvent` and `read` skip excluded event kinds directly from fixed byte chunks using the fixed `"at"` prefix offset (`AT_END = 31`, `","kind":"`) without decoding or JSON-parsing skipped trace events.
   - `EVENT_KINDS` retains retired event kinds so historical campaign logs remain readable.

2. **Ordered campaign decision table (`src/campaign/scheduler.ts`, `ROWS`, `decide`)**
   Rows evaluate in fixed priority order:
   1. `stop`: operator stop word or promotion cap ends the campaign unconditionally.
   2. `exam`: unsettled exam runs before bounds because reading an exam bills nothing; drafting checks bounds first because drafting bills.
   3. `bound`: spent budget, consecutive provider crashes (`CRASHES_IN_A_ROW = 3`), improvement patience (`MAX_STALLED_ROUNDS`), or cap-short comparison. Under a spent budget, an already-read step promotes first because promotion bills nothing.
   4. `unfinished`: resume an in-progress comparison before starting new work.
   5. `decision`: a frozen pair asks the Examiner for the tasks it still lacks, then compares the same two harnesses. New tasks are tried and reviewed after each writing session (`readyNewTasks`). The pair ends as `no-room` once as many sessions in a row as the patience limit left no usable task and what they wrote was returned.
   6. `tasks`: pack intake, initial practice release, or the operator `tasks` word (after any waiting promotion so the Examiner writes for the new reference).
   7. `step`: promote the newest harness that read a step against the current reference.
   8. `no-room` / `build`: end when as many comparisons in a row as the patience limit left no scoring headroom; otherwise run Builder.

3. **Practice release (`src/kernel/reports.ts`, `freshPractice`; `src/campaign/scheduler.ts`, `tasksToAskFor`)**
   A release takes what no later comparison can count: every opening task at the start, and every task of a comparison once it is read. Nothing is released while a frozen pair awaits its decision, or after a comparison that stopped on check defects. `tasksToAskFor` counts what a frozen pair still lacks of its target.

4. **Interrupted session recovery and attribution (`src/kernel/trace.ts`, `openSeats`, `cutSessions`, `cutCounts`, `ownersOf`, `ownedBy`)**
   - Unfinished sessions and solves are billed from their metered turn and compaction events rather than zero so crashes cannot bypass caps.
   - `cutCounts` reconstructs in-flight draft attempts (detecting solves started after the last completed `draft_exam` call) and admitted Examiner tasks (`task.gate`) so a killed session that held tasks is not misclassified as `cutShort` with zero output.
   - In Builder-led campaigns, comparisons and Examiner sessions execute inside the Builder's time window; `ownersOf` attributes each solve to its explicit `asked` owner (or enclosing Builder for practice) so an open Builder is never billed for comparison or Examiner spend.

5. **Armed pause boundaries with fail-safe expiration (`src/campaign/opening.ts`, `awaitingPromotion`, `pausePointReached`, `pauseReachedAt`, `paused`)**
   Bounded pauses (`--after reported`) wait until a step that was read is promoted (`awaitingPromotion`), latching onto the start of the contiguous reached suffix. Once reached, a pause holds new solves and moves for `PAUSE_STOP_WINDOW_MS` (180 s) so a dead `runs pause` process cannot deadlock a campaign indefinitely.
   `pre-solves` counts a `campaign.move` that names a comparison not yet started. The campaign records that move, reads the pause and stops itself before `comparison.started`, so no solve of that comparison can start between the move and a waiter’s next look.
