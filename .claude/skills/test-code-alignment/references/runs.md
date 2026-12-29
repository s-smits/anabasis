# How a sweep works

## What is planted

`faults.ts` plants in the files of `reach-config.json`: an operator turned round, a limit moved by one, a condition or a guard taken out, a truth value or two rows swapped. Not planted, since a miss there says nothing: numbers from 1000 up, named settings at the top of a file, the edge of a comparison with the running clock, the options of a tool's form, the layout of printed JSON, and the swap of two sentences.

A fault is named by its function, its line, its text and its operator, so the name survives edits elsewhere. Identical faults in one function carry their number as well (`-1of2`).

## The notebook

`ana-mutants/facts.jsonl` stands in the git folder that all worktrees share, and only grows. Each row says which test noticed a fault, or which let it pass, and in which version.

- **A catch stays valid** while the statement or class member around the fault, the one test that noticed it, what stands outside every test in that file, and its helpers are unchanged. A test added beside it asks for nothing new.
- **A pass** counts for that version of the whole test file.
- **What they share is not seen.** A change in another function can undo a catch, and a type that widens two imports away can undo what the type checker refused. A settled fault is asked again only once its own text, its test or a direct import changes.

`ana-mutants/marks/` holds, per test file, the functions it entered, its time and its names. A sweep renews the marks of tests that changed. Before a miss stands, it renews those of every test that could reach the file.

## From fault to verdict

1. **The type checker first.** What it refuses can never be merged, so it counts as caught. One pass plants a fault in every file at once. An error that may come from a fault in a file it reads is tried again without that one.
2. **The tests that enter the function**, the likeliest first: those that caught most there, in little time. Two run alone, the rest in groups of up to six. A slow test file runs only the tests in it that enter the function.
3. **A failure is checked** on sound code. A test that fails there too is named and left out on that host. A test that hangs twice on a fault and not without it has caught it.
4. **A test that costs over ten minutes for each fault it notices**, and never noticed one in this file, is left out where another test enters the function. A sweep of a change (`--diff`) asks it too, after the likelier ones, so no fault there counts as missed while a test that enters its function has not been heard.
5. **Three tries without a verdict** end in `waiting`, with the reason.

## Where faults run

- On every free host of the check runner and here. `--exclude <host>` leaves one out, `here` included, and `ANA_CHECK_HOST=<host>` asks one alone. Another host that a benchmark holds sits out, and one whose benchmark starts during a sweep stops within half a minute and leaves, and one with several slots keeps the last for checks. A sweep takes three quarters of a host's cores, at most six, and half of them on a host kept for some `packs`. Where the operator lets it run beside a benchmark, start it with `EVAL_RUNNER=` empty. After five minutes a host hands its slot back and takes the next batch.
- **Shut in.** On Linux with bubblewrap each test run sees only its own processes, writes only in its own folders and has no network (`box.ts`). Code that ends processes or deletes folders runs nowhere else (`boxOnly`): such a fault once ended every program on four machines. Without such a host these faults stay `waiting`, and `status` says so.
- **Macs alone** take the files whose name begins with `darwin`. No fault is planted in `src/meta/darwin.ts`, which only macOS runs and which hands process numbers to code that ends processes.
- **A server outside** stands in `ANA_REMOTE_HOSTS`. It takes faults like any host, and never a campaign.

## Slow or stuck

| Sign | Do |
| --- | --- |
| A host `leaves out` a test that fails on sound code | Repair that test first. It holds up every fault it reaches |
| A few tests take most of the time | Make those faster before going on. `reach.ts --reverse` shows what each adds |
| A host `leaves` or `sits out` | The others go on. The next sweep asks it again |
| You want to stop | Interrupt it, or give `--until`. What is known stays known |

## What a test must do

- Give its children `stdio: "ignore"` and end them inside the test, since `--bail` skips `afterAll`. Never end processes by pattern.
- Use made-up process numbers no real process can have, such as `101.5`.
- Wait for a state, with `waitFor` in `test/helpers/processes.ts`, and never for a time.
- Read nothing of the machine it runs on: no home folder, no order of a folder listing, no login.
- Leave no files in the main checkout.
