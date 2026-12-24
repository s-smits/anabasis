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
| `reach.ts` marks every function instead of reading line coverage | Exact for functions on one line and in started programs. Nothing is noted from a browser |
| A child behind the wall counts as entered by the tests that start it, also when another test enters it directly | `check-child.ts` cannot leave a mark, so each of its faults met every suite. Twelve written exemptions went, the last in the ledger |
| A fault meets only the tests that enter its function (`--entered`) | By file 2 to 36 tests on average, from 31 to 84 |
| A test runs on healthy code only once it failed on a fault | A host starts on faults at once after a new commit, instead of after minutes |
| The map of entered functions names its commit, and another commit's is refused | An older map called faults missed that a newer test catches |
| The map run keeps the time each test takes | 107 of 160 tests had none and counted as quick; the Macs went from about 8 to 40 verdicts a minute |
| The quick round chooses per fault, and takes the shortest test where only slow ones enter the function | Before, such a fault met no test and still read as missed |
| A host gets a place per two cores, and the second half start a fault only while half the host is idle | With a place per four cores the hosts stood 70 to 95% idle during tests that wait |
| The type checker answers first (`types.ts`), and a refused fault needs no test | It refuses 3,002 of about 11,300 faults in `src/`, in seconds for the whole tree |
| Of a test file over ten seconds, a fault meets only the tests that enter its function | Eight files are that slow. Where a chosen test does not pass alone on sound code, the whole file runs |
| A test fails on its own time limit before the run is cut | A fault that makes a test wait for ever now gets an answer |
| A test that hangs twice on a fault and passes without it has caught it | A loop that blocks the program used to stay unread. One hung six suites, each of which ends in seconds on sound code. The limit is ten times a suite's usual time and 30 seconds, so a busy host alone does not reach it twice |
| A test cut off on sound code gets a second try | One slow moment on a busy host took a test out for the rest of its batch, and three faults stayed unread |
| A test that costs over an hour of running per fault it caught is left out where a nearer test enters the function (`withoutPassersBy`) | Read from earlier results on every run, so no list to keep. A file where the test caught something keeps it. Ten tests came out, at 1.1 to 13 hours per catch, and they took most of the time on faults nothing catches |
| A pass keeps a catch while the fault's own line and the test file that caught it are unchanged | An edit elsewhere in the file no longer costs a full round. A change in another function can undo a catch unseen, so ask every fault again before a release |
| Not planted: numbers from 1000 up, the edge of a comparison with the running clock, settings at the top of a file, the options of a tool's form, the layout of printed JSON, the swap of two sentences | A third of the misses in `src/` stood in such numbers, and no test should pin them |
| Not planted: `src/meta/darwin.ts` | Only macOS runs it, and its faults may run only in a box, which is Linux |
| The macOS wall has a file of its own (`src/sandbox/darwin-seatbelt.ts`), which only Macs take | It holds rules and ends or deletes nothing. A box passed over it and called its faults missed |
| The skill is one page with the loop, and three references | From 26 KB to 6 KB before a reference is opened |

## What to build next

1. **Let a second run join the first.** Runs started beside each other compete for the same places, and the last one waits for all the others. Until then, give one run all the files.
2. **Say when a miss is older than its tests.** The report names tests that were not tried. It does not yet say that a test which reaches the file changed after the verdict. Until then, rerun old misses with `--only` before reading them.
3. **Give no verdict where a test was skipped for the system.** A test file that passes with skipped tests counts as a miss when it runs alone. *Do this only if* more owners than `linux-bwrap.ts` need it.
4. **A script to compare old and new code.** Every simplification was proved by running both versions on recorded and made-up input, with a small script each time. Write one once the same script has been needed on three more owners.
5. **Shrink the older tests.** Shared helpers for files, recorded events and command lines took out about 1,200 lines without losing a check. Next come the largest test files. Use `reach.ts --reverse` for tests that enter nothing of their own.
6. **Carry catches into a new output file.** The likeliest test is learned from the output file alone, so a fresh one starts without history. Of 13,481 caught core faults, 13,461 fall to the six tests that did best in the same function or file.

## Rejected

- **Marking functions while a module loads.** A program started with a cleaned environment leaves no mark.
- **Leaving a function after five misses.** It saves 8% of the test runs and hides 42 of 246 misses.
- **Cutting the list of tests for a missed fault.** 4% of the caught faults need a test beyond the first forty.
- **Counting every test that names a file for all its imports.** It costs 11% more time for missed faults, nearly all on core files with about a hundred tests. The program's own folder is enough, at 2%.

## Where the core stands

Counted on 23 December 2026 over about 11,900 faults in `src/`, at the end of a sweep of nine hours.

| Verdict | Faults |
| --- | --- |
| Caught | 9,127 |
| Answered as harmless | 59 |
| Missed | 425 |
| Unread | 2,296 |

The sweep took 1,332 lines out of `src/` and 344 out of the tools, and added 2,501 lines of tests. That is too many tests. It found a handful of defects: a link in an export that could lead outside its folder, a failure in the Claude backend that nobody read and that ends the process, an `agy` note logged twice, a Claude tool call without arguments that ended the session, and a page detail that stayed marked as loading. The last hours found none. The skill now says when to stop.

Take up the rest only when one of these files changes for another reason, and then for its decisions:

- **Decisions:** `kernel/solves.ts`, `sandbox/policy.ts`, `kernel/compare.ts`, `agent/backends/models.ts`, `builder/session.ts`, `builder/tools.ts`.
- **Texts and reports, simplify only:** `campaign/summary.ts`, `examiner/prompt.ts`, `builder/prompt.ts`, `kernel/reports.ts`, and everything in `tools/wri/`.
- **The repository's own checks:** `tools/loc/source-policy.ts` (34 of 122 missed), `tools/secrets/scan.ts`.

## Working rules that came out of it

- Do not shorten the map of entered functions by hand. The run itself leaves out a test that costs far more than it catches.
- A missed fault is a lead. Check that the right test ran, in its present form, before writing another.
- On a file many tests reach, start with `--suites quick`: up to eight tests that enter the function and take under five seconds. Then `--suites auto` on what is left. On nine core files `auto` alone gave 2 verdicts in ten minutes. A miss counts once the second round has it too.
- A number that only sets speed, memory or how soon a hint appears needs no test of its exact value.
- Delete first. Several misses first put down as harmless were guards that could simply go.
- Prove a simplification on recorded input before trusting the tests.
- One table with many rows beats several written-out results, and is shorter.
- Start a run from a worktree nobody edits. It takes the code once, and its own scripts from the worktree on every turn.
- A test that fails without a fault leaves every fault it reaches unread. Run the suite in a fresh clone first. One test read this machine's own files, and hid every miss of a run.
- `> -> >=` between the places of two different events in a log changes nothing, since no two events share a place. Look for `findLastIndex` first, which needs no made-up number for "none".
- Where two branches differ only in the sentence they log, put the differing fact into one sentence.
- A test may not leave files in the main checkout.
- In a box a test's own process number is small. Give made-up processes numbers no real one can have, such as `101.5`.
