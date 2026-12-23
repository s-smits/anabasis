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

Of 104 faults in `packages/ui/src/server/move.ts` that a pass had last reported as missed, 71 are caught today. The tests that catch them were written after that pass.

## Built

| Change | What it showed |
| --- | --- |
| A fault is named by its function, line, text and operator, and its number among identical ones | 92% of the names survive 40 commits, against 13% by offset; 71% survive 120 commits |
| The report names the tests that reach a file and were not tried | Reverse it if it stays silent over three passes |
| Misses whose code can go are listed on their own, apart from unchecked decisions | |
| `--suites test/<one>.test.ts` tries one test, and `--suites auto` on the same file runs only what is left | |
| The tests of a program are also tried on the files beside it | 60 of 195 files gain a test, for 2% more time on a missed fault |
| The skill is one page with the loop, and three references | From 26 KB to 6 KB before a reference is opened |

## What to build next

1. **Keep a verdict across an edit of the same file.** The names now allow it. The pass still drops every verdict of a file once the file or an import changes. Keep a catch while the function and the catching test are unchanged. *Do this only if* a pass that was cut off has to redo more than a quarter of its faults.
2. **Let a second run join the first.** Runs started beside each other compete for the same places, and the last one waits for all the others. Until then, give one run all the files.
3. **Say when a miss is older than its tests.** The report names tests that were not tried. It does not yet say that a test which reaches the file changed after the verdict. Until then, rerun old misses with `--only` before reading them.
4. **A script to compare old and new code.** Every simplification was proved by running both versions on recorded and made-up input, with a small script each time. Write one once the same script has been needed on three more owners.

5. **Reach by marking instead of by line coverage.** A call put at the start of every function in a throwaway clone, noted from any process and from the browser, tells exactly which functions the tests enter. On 3,808 functions it found 91 that no test entered, and after new cases 27, all explained. `reach.ts` still guesses for functions on one line and for programs a test starts. Two limits: `check-child.ts` cannot write from its sandbox, and a page left quickly loses its last marks.

## Rejected

- **Marking functions while a module loads.** A program started with a cleaned environment leaves no mark.
- **Leaving a function after five misses.** It saves 8% of the test runs and hides 42 of 246 misses.
- **Cutting the list of tests for a missed fault.** 4% of the caught faults need a test beyond the first forty.
- **Counting every test that names a file for all its imports.** It costs 11% more time for missed faults, nearly all on core files with about a hundred tests. The program's own folder is enough, at 2%.

## Faults still open

- **Investigation tools:** `tasks.ts` (`nearnessRows`, `feedbackRows`, `handoverRows`, `duplicateRows`), `climb.ts` (`transferRows`, `solveEconomyOf`, `epochSpendLines`), then `drafted.ts`, `pairs.ts`, `regressions.ts`, `promotion.ts`, `folds.ts`, `signals.ts`, `findings.ts`, `names.ts`, `backtrack.ts`.
- **Campaign page:** `campaign-data.ts`, and small display cases in `server/move.ts`. `route.ts` runs in a browser. `bun run ui:gate` opens a pane and goes back there, and does not check what the page remembers. The status 500 of a failed read has no test.
- **Core files:** the first full round over 26 of them runs now, 6,943 faults. Not in it yet: `agent/backends/{antigravity-auth,antigravity,claude}.ts`, `examiner/shell.ts`, `harness/starter.ts`, `sandbox/isolation.ts` and `src/meta/`.
- **macOS rules in `src/sandbox/policy.ts`:** 13 of the 438 faults in it, `src/tools/env.ts` and `src/examiner/shell.ts`. The file runs only in the box, which is Linux.
- **The repository's own checks:** `tools/loc/source-policy.ts` (34 of 122 missed), `tools/secrets/scan.ts`.
- **The Examiner's session:** `src/examiner/session.ts` (11 of 40 missed).
- **Only in the box, as their faults can end other programs:** `src/audit/auditor.ts`, `src/audit/probe.ts`, `tools/campaign/harness-builder.ts`, `tools/campaign/campaign-actions.ts`.
- **`tools/wri/wri.ts`:** `record`, freezing the log of a campaign that runs, a log that has moved, and a checkout for a run of another machine.
- **Mutation tool itself:** no test for the five-minute turn. A retry right after a broken connection can meet the lock of the batch before it, after which the host leaves the run.
- **Left on purpose:** the shape check in `tools/runs/alerts.ts`, which lets it recover from a damaged state file.

## Working rules that came out of it

- A missed fault is a lead. Check that the right test ran, in its present form, before writing another.
- On a file many tests reach, start with `--suites quick`: every test that reaches it and takes under five seconds. Then `--suites auto` on what is left. On nine core files `auto` alone gave 2 verdicts in ten minutes. A miss counts once the second round has it too.
- A number that only sets speed, memory or how soon a hint appears needs no test of its exact value.
- Delete first. Several misses first put down as harmless were guards that could simply go.
- Prove a simplification on recorded input before trusting the tests.
- One table with many rows beats several written-out results, and is shorter.
- Start a run from a worktree nobody edits. It takes the code once, and its own scripts from the worktree on every turn.
- A test that fails without a fault leaves every fault it reaches unread. Run the suite in a fresh clone first. One test read this machine's own files, and hid every miss of a run.
- `> -> >=` between the places of two different events in a log changes nothing, since no two events share a place. Look for `findLastIndex` first, which needs no made-up number for "none".
- Where two branches differ only in the sentence they log, put the differing fact into one sentence.
- A test may not leave files in the main checkout.
