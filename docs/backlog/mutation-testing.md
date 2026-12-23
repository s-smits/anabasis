# Smarter mutation testing

Mutation testing plants one small fault at a time and asks whether a test notices. It should point at code to delete and at behaviour nobody checks, cost little enough to run every night, and never call a fault missed that a test would have caught.

The skill is `.claude/skills/test-code-alignment/`. Work on this list belongs there, in the check router beside it (`tools/runtime/router/`), and in the skills that send people to it (`commit-r`, `simplify`, `repository-practice`, `consolidate-stack`, `stack-pr`).

## What the counts say

Counted on 23 December 2026 over 18,050 stored verdicts of the full passes.

| Question | Count |
| --- | --- |
| Stored verdicts whose fault can still be found in the code | 741 of 18,050 |
| Test runs spent on faults that no test caught | 84,151 of 170,338 |
| Caught faults that the file's most successful test would have caught | 9,077 of 14,557 |
| The same for its three most successful tests | 12,691 of 14,557 |
| `delete if` missed | 635 of 2,304 |
| `0 -> 1` missed | 378 of 1,573 |
| `=== -> !==` missed | 399 of 3,458 |

A rerun of 13 faults that a pass had reported as missed found 8 that an existing test catches. The pass had not tried that test. In `tools/runtime/router/slot.ts` 63 faults read as missed because the router's own test was never tried.

## What to build, in this order

1. **Give a fault a name that survives edits.** Its id holds the offset in the file, so one added line above it makes the verdict worthless. Use the function, the text of the line, the operator and its place among equal ones. Then a pass can keep a verdict while the line, the file's other code it depends on and the catching test are unchanged, and `run --only` accepts older lists. *Reverses if* fewer than a third of the verdicts survive an ordinary day of commits.
2. **Say how sure a miss is.** Print beside each missed fault how many tests ran, how many can reach the file, and which were left out. A miss for which a reachable test was left out is unread, not missed. *Reverses if* the list of doubtful misses stays empty over three passes.
3. **Label the misses that ask for deletion.** A guard whose removal nobody notices, a second condition that never decides, a loop bound beside `?? ""`: print these first, as code to delete, apart from behaviour to test. Of 246 misses that still match the code, 17 are guards against `undefined` or `null`.
4. **Try the new test alone first.** While closing misses, `run --suites` with only the test just written gives an answer in seconds, and the full selection is needed only for what it still misses. Make this one option instead of a hand-written JSON file.
5. **Compare old and new code directly.** Every simplification so far was proved by running both versions on recorded and made-up input. Offer this as a small script that takes two checkouts, a function and a source of inputs.
6. **One queue for several runs.** Runs started beside each other compete for the same slots, and the last one waits for all the others. Let a new run join the one that is going.
7. **Make the skill shorter.** The text is 26 KB. State the working loop on one page and move the reference material to `references/`.

## Rejected

- **Leaving a function after five misses.** It saves 8% of the test runs and hides 42 of 246 misses.
- **Cutting the list of tests for a missed fault.** 4% of the caught faults need a test beyond the first forty.
- **Counting every test that names a file for all its imports.** It costs 11% more time for missed faults, nearly all on core files with about a hundred tests. The program's own folder is enough, at 2%.

## Faults still open

- **Investigation tools:** `tasks.ts` (`nearnessRows`, `feedbackRows`, `handoverRows`, `duplicateRows`), `climb.ts` (`transferRows`, `solveEconomyOf`, `epochSpendLines`), then `drafted.ts`, `pairs.ts`, `regressions.ts`, `promotion.ts`, `folds.ts`, `signals.ts`, `findings.ts`, `names.ts`, `backtrack.ts`.
- **Campaign page:** `server/{move,logs,campaigns,api}.ts`, `route.ts`, `campaign-data.ts`. The status 500 of a failed read has no test.
- **Core:** `src/builder/store.ts`, `src/kernel/meter.ts`, `src/kernel/compare.ts`, `src/builder/prompt.ts`, the rest of `src/audit/judge.ts`.
- **Only in the box, as their faults can end other programs:** `src/audit/auditor.ts`, `src/audit/probe.ts`, `tools/campaign/harness-builder.ts`, `tools/campaign/campaign-actions.ts`.
- **`tools/wri/wri.ts`:** `record`, freezing the log of a campaign that runs, a log that has moved, and a checkout for a run of another machine.
- **Mutation tool itself:** no test for the five-minute turn. A retry right after a broken connection can meet the lock of the batch before it, after which the host leaves the run.
- **Left on purpose:** the shape check in `tools/runs/alerts.ts`, which lets it recover from a damaged state file.

## Working rules that came out of it

- A missed fault is a lead. Check that the right test ran before writing another.
- Delete first. In the last ten files most dense clusters held code that did nothing.
- Prove a simplification on recorded input before trusting the tests.
- One table with many rows beats several written-out results, and is shorter.
- A run works on the copy taken when it starts. The checkout may change while it goes on.
- A test may not leave files in the main checkout.
