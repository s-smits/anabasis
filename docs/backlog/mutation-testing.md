# Smarter mutation testing

Mutation testing plants one small fault at a time and asks whether a test notices. It should point at code to delete and at behaviour nobody checks, cost little enough to run often, and never call a fault missed that a test would have caught.

The skill is `.claude/skills/test-code-alignment/`. Work on this list belongs there, in the check router (`tools/runtime/router/`), and in the skills that send people to it (`commit-r`, `simplify`, `repository-practice`, `consolidate-stack`, `stack-pr`).

## The design, and the count behind each part

| Part | Why |
| --- | --- |
| One notebook for every verdict, which only grows, shared by all worktrees | Results used to lie in a file per run. Of 18,050 stored verdicts only 741 could still be matched to a fault, and a repair asked for thousands of runs anew |
| A fault is named by its function, line, text and operator | 92% of the names survive 40 commits, against 13% by position in the file |
| A catch is bound to the single test that noticed | Bound to the file, one test added beside it made every catch of that file count for nothing |
| The type checker answers first | It refuses about a quarter of the faults in `src/`, in seconds for the whole tree |
| A fault meets only the tests that enter its function | 2 to 36 test files on average, from 31 to 84 |
| Marks per test file, renewed only for tests that changed | One map for the whole tree took minutes after every commit, and an old one called faults missed that a newer test catches |
| A miss stands only after every test that could reach the file has marks of this very tree | A rerun of 13 reported misses found 8 that an existing test catches. That test had not been tried |
| One graph of imports, and of programs named in a file, says which test can reach what | Three scans did this, each by its own rules. The graph loses none of the 8,779 pairs they found together, adds about 6,000, and takes under a second. The marks decide what a test really enters |
| A sweep works on a frozen copy | Edits during a run changed the scripts halfway |
| A test that costs over ten minutes for each catch, and never noticed one in this file, is left out where a nearer test enters the function | Ten tests took most of the time on faults nothing catches. Replayed over a sweep with 3,934 catches, this limit skips none of them. The rule reads earlier results, so there is no list to keep |
| A test that hangs twice on a fault and passes without it has caught it | One loop that blocked the program hung six test files and used to stay without a verdict |
| A test asked for by name that did not run gives no verdict, and its whole file is asked instead | A name that held a temporary folder changed on every run. No test ran, and that read as a miss |
| Faults in code that ends processes or deletes folders run only shut in | Such a fault once ended every program on four machines |
| Kinds that say nothing are not planted | A third of the misses in `src/` stood in numbers from 1000 up, which no test should pin |

The rewrite of 24 December 2026 took the scripts from 4,274 lines to about 2,540 and their tests from 2,831 to about 740. Both list the same 30,003 faults.

## What to build next

1. **Plant a call taken out.** Two mistakes made during the repairs were lines that had gone missing: the removal of a folder, and a list that was no longer handed on. No test noticed, and no operator plants that. Count first what it catches and misses over `src/`.
2. **Two sweeps at once.** They share the notebook, but may ask the same fault at the same time. *Do this only if* it happens in practice.
3. **Give no verdict where a test was skipped for the system.** A test file that passes with skipped tests counts as a miss when it runs alone. *Do this only if* more owners than `linux-bwrap.ts` need it.
4. **A script to compare old and new code.** Every simplification was proved by running both versions on recorded and made-up input, with a small script each time. Write one once the same script has been needed on three more owners.
5. **Shrink the older tests.** The first pass took all tests from 83,441 to 73,431 nonblank lines. `review`, `round`, `examiner`, `draft`, `judge`, `builder-led`, `campaign`, `wall-practice` and `examiner-record` are still in their old form.

## Rejected

- **Marking functions while a module loads.** A program started with a cleaned environment leaves no mark.
- **Leaving a function after five misses.** It saves 8% of the test runs and hides 42 of 246 misses.
- **Cutting the list of tests for a missed fault.** 4% of the caught faults need a test beyond the first forty.
- **Two rounds, quick and full.** A fault the quick round let pass was read as missed. One order by likelihood does both.
- **A list of tests to leave out, kept by hand.** It went stale within a day. The notebook knows.
- **A cap on the share of answers.** It says nothing about a single answer. Each one needs its proof.

## Where the core stands

A sweep over `src/` on 24 December 2026 covered 10,320 faults at one commit.

| Verdict | Faults |
| --- | --- |
| Caught | 10,261 |
| Answered with a proof | 52 |
| Missed | 0 |
| No verdict | 0 |
| Waiting for macOS (`darwin-seatbelt.ts`) | 7 |

Repairs led there from 425 misses and 2,296 faults without a verdict. They found a handful of defects: a link in an export that could lead outside its folder, a failure in the Claude backend that nobody read and that ends the process, an `agy` note logged twice, a Claude tool call without arguments that ended the session, and a page detail that stayed marked as loading.

The tools and the page code come next, in this order: the repository's own checks (`tools/loc/source-policy.ts`, `tools/secrets/scan.ts`), then decisions in `tools/campaign/`. Reports and readers (`tools/wri/`) are only simplified.

## What it taught

- **No verdict is a fault of the system.** Each one had a cause: a test that failed on that host, a wait for a time instead of a state, a limit too short for a busy machine, a test that read the machine's own files. One such test holds up every fault it reaches.
- **Fix in one batch, then sweep.** A sweep after every repair took most of the hours.
- **Doubt the miss.** Many were a test not tried, or tried in an older form.
- **Ask what follows before a guard goes.** Two guards that no test missed were needed.
- **Ask what an empty or broken value becomes before a line gets shorter.** `Number("")` is 0 where `parseInt` gives no number, and 0 names a process group. No planted fault shows that.
- **Name a setting instead of answering for it.** A named setting is not planted, and the code reads better.
- **Fewer switches.** Every option for choosing tests was a way to read a wrong result.
- **Lines decide.** The first pass added 2,501 lines of tests. Shared helpers and tables took back about 1,200.
