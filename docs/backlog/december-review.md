# What two months of runs and sessions left open

A review on 24 December 2026 read the run logs, investigation notes, forecasts, pull requests and operator sessions since 24 October in 25 separate lanes. This is the merged list, the most valuable first. **Checked** means recounted at the source afterwards. **Reported** means one lane's count, to be checked before a change depends on it.

## The main problem

Built harnesses win inside a campaign and do not carry over outside.

- Inside, a promoted harness holds its lead when solved again: 84 comparisons ahead, 9 behind, of 124 (reported).
- On JobBench it is ahead of the plain agent in 1 of 9 full native pairs and behind in 8, by 22.9 points of 518 on average (checked).
- More promotions do not help: -11, -15 and -12 points after 1, 2 and 3 of them, over 19 pairs (reported).

Work that does not bear on this comes second.

## Next, without a new decision

1. **Rule once per task.** Each refused answer is ruled alone, and nobody tells the Auditor that every try failed the same check. The same cause got opposite rulings on 3 tasks since 20 December. Where all solves of a task were refused, the task was at fault in 49 of 52 rulings (reported). One ruling per task and check also lets `exactReplicateRuling` go.
2. **Let the Examiner write while the Builder works.** They overlapped for 2 to 3 minutes per campaign since `v18`. Writing takes 17 to 126 of 193 minutes per round, and the code for the overlap is there, unused (reported).
3. **Mark each answer when it is solved**, not after the last solve. About 10 minutes per comparison (reported).
4. **Reopen a crashed Builder**, under the limit of three that the Examiner has. One crash ends the campaign today. First prove that reopening repeats no tool effect.
5. **Count libraries as well as programs** in the line that tells the Builder what its solves used. A library that no solve imports is invisible to it now.
6. **Let a comparison wait out a network failure**, as a session already does. Six minutes without network ended one after 12.9 hours (reported).
7. **Let the Auditor change a new task only after an answer of its own shows the fault.** For 7 of 16 repairs in `v26a` no answer had been scored first (reported).
8. **Compare the cost of two harnesses on the tasks both solved** in the figures the critic gets.
9. **Let the wall audit read every kind of call.** It reads 14% of them, and reports cite its zero as proof. A wider scan of 138,388 calls found nothing either (reported).
10. **Bring the version 1 bar up to date.** `system-audit`, `docs/plan.md` and `v1-bar.md` still name level `0.02`, pairwise votes and starter confirmations. `release-proof.ts` refuses a proof run with any A/A step, which at `0.15` refuses about half of all sound releases.
11. **Lead the transfer claim with the outside read.** `comparison-reading` starts at a starter re-check that new campaigns no longer have.
12. **Keep the Examiner's conversation over a login limit**, as the Builder and the Auditors do. Rare in December.

## Waiting for the operator

- **Marks in practice.** Practice shows the code score alone, and 26 of 27 own practice solves in `v26e` had 0.99 or more. A coarse band of the marks costs about $0.12 a solve and changes a rule in `AGENTS.md` §1.
- **The bar for false promotions.** It is twice the level, so it rose from 4% to 30% with the level.
- **Which part loses outside.** The harness's programs without its guide (`programs-of:`) has never been solved outside.
- **After a loss, start again from the reference.** Of 33 retries after a comparison that ended behind, 25 kept more than 80% of the losing guide and none dropped it (reported).
- **Cost.** Harnesses promoted in December cost more than the plain start in 10 of 10 cases, at a median of 1.33 times (reported).
- **Blind labels.** None exists, so audit accuracy has never been measured. Label 30 rulings or drop the factor.
- **The Examiner's message to the Builder** was removed as never used. It was used 19 times in 11 runs (checked), and an earlier review called 4 of 4 messages leaks.

## Tried often and refuted

- Asking for harder tasks in words. It took 23 commits, and of 9 changes that were followed up one helped (reported).
- Lowering the solver's turn limit to make room.
- Persuading the solver to use a tool it leaves alone. Remove the tool instead.
- Reading one outside sitting as a verdict on one harness.
