# What two months of runs and sessions left open

A review on 24 December 2026 read the run logs, investigation notes, forecasts, pull requests and operator sessions since 24 October in 25 separate lanes. This is the merged list, the most valuable first. **Checked** means recounted at the source afterwards. **Reported** means one lane's count, to be checked before a change depends on it.

## The main problem

Built harnesses win inside a campaign and do not carry over outside.

- Inside, a promoted harness holds its lead when solved again: 84 comparisons ahead, 9 behind, of 124 (reported).
- On JobBench it is ahead of the plain agent in 1 of 10 full native pairs and behind in 9, by 21.6 points of 518 on average (checked).
- More promotions do not help: -11, -15 and -12 points after 1, 2 and 3 of them, over 19 pairs (reported).

Work that does not bear on this comes second.

## Next, without a new decision

1. **Let the Examiner write while the Builder works.** They overlapped for 2 to 3 minutes per campaign since `v18`. Writing takes 17 to 126 of 193 minutes per round, and the code for the overlap is there, unused (reported).
2. **Mark each answer when it is solved**, not after the last solve. About 10 minutes per comparison (reported).
3. **Reopen a crashed Builder**, under the limit of three that the Examiner has. One crash ends the campaign today. First prove that reopening repeats no tool effect.
4. **Count libraries as well as programs** in the line that tells the Builder what its solves used. A library that no solve imports is invisible to it now.
5. **Let a comparison wait out a network failure**, as a session already does. Six minutes without network ended one after 12.9 hours (reported).
6. **Let the Auditor change a new task only after an answer of its own shows the fault.** For 7 of 16 repairs in `v26a` no answer had been scored first (reported).
7. **Compare the cost of two harnesses on the tasks both solved** in the figures the Practice Auditor gets.
8. **Let the wall audit read every kind of call.** It reads 14% of them, and reports cite its zero as proof. A wider scan of 138,388 calls found nothing either (reported).

What waits for the operator stands in `docs/plan.md`. Two counts belong to it. Of 33 retries after a comparison that ended behind, 25 kept more than 80% of the losing guide and none dropped it (reported). The Examiner's message to the Builder was removed as never used, yet it was used 19 times in 11 runs (checked), and an earlier review called 4 of 4 messages leaks.

## Small repairs in the code

- **pi's limits for tool results** are copied as numbers in `src/tools/answer.ts` (`RESULT`). Take them from `@earendil-works/pi-durable`, or let `test/walled-env-conformance.test.ts` hold them equal.
- **Claude Code's inner limits** (`WINDOW_BOUNDS`, `BARE_WINDOW` in `src/agent/backends/claude.ts`) were read from its bundled program. Let `test/claude-code.test.ts` cover the window and automatic compaction too.
- **Arguments sent as JSON text** are decoded in the Examiner's tools alone (`decodedJsonText`). Decode once where a backend hands over a call.
- **A child that fills its capture and exits with 0** needs a test of its own (`cappedAt` in `src/meta/subprocess.ts`).
- **Two merged library interfaces** (`ObjectConstructor` in `src/meta/process.ts`, `ArrayConstructor` in `src/meta/json-shape.ts`) may be unnecessary under TypeScript 7.
- **A check gets `runtime` twice,** on its request and as second argument (`src/kernel/check-child.ts`). Keep the second once no frozen exam reads the first.
- **`studies/shared/foreign-python.ts`** can go once no harness we still solve outside predates `.toolchain/setup`, with the two installer settings in `src/sandbox/isolation.ts`.

## Tried often and refuted

- Asking for harder tasks in words. It took 23 commits, and of 9 changes that were followed up one helped (reported).
- Lowering the solver's turn limit to make room.
- Persuading the solver to use a tool it leaves alone. Remove the tool instead.
- Reading one outside sitting as a verdict on one harness.
