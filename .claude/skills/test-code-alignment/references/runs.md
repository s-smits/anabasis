# Running faults

```sh
M=.claude/skills/test-code-alignment/scripts/mutate.ts
bun $M list <tree> <files...> [--diff <base>] [--ids]
bun $M run <tree> <files...> --out <kills.jsonl> --suites auto|quick|<a.test.ts,b.test.ts>|<suites.json> [--fleet] [--exclude <host>]... [--local N] [--diff <base> | --only <ids>] [--entered <json>] [--stop-at-kill] [--timeout 120] [--until <date and time>]
bun $M report <kills.jsonl>... [--old old] [--before <pass.jsonl>] [--survivors | --clusters]
bun .claude/skills/test-code-alignment/scripts/nightly.ts <tree> --state <dir> [--until HH:MM] [--timeout s] [--diff <base>] [--local N] [--exclude <host>]...
```

`--diff <base>` takes the changed lines, new files included.

## Which tests a fault meets

`--suites quick` tries the eight likeliest tests that reach the file and are not known to take over five seconds, by the times in `test/.test-timings.json`. The test named after the file is always one of them, as it catches most. Where only slower tests enter the function, the shortest of them runs. The run that makes the map writes these times, as it runs every test in full. A run with `-t` writes none, and a test without a time counts as quick. A fault they let pass reads as unread, because scoring code is entered by 80 tests and trying them all twice took most of a run. Follow it with `auto` and the same `--out`, which gives what is left every test. A second `quick` takes only faults without a row.

`--suites auto` tries every test that reaches the file: by import, also indirectly, by starting a program that imports it, and by naming a program in the same folder. A file imported only through `import type`, or started in a way the scan cannot see, needs its test named by hand.

A repair round has three passes on one commit, with one map and the same `--out`: `--only <open ids> --suites auto`, then `quick` on all files, then `auto` on what is left. So the answer on a repair comes first.

In a tree with a `tsconfig.json` the type checker goes first (`types.ts`). What it refuses can never be merged, so it counts as caught by `bun check` and meets no test. Each check holds one fault per file, and what it refuses is tried again beside other faults, since an error can come from a neighbour. 2,483 open faults took 109 seconds, and 485 were refused. An error about an unused name does not count.

With `--stop-at-kill` the tests that caught most on that function and file go first, and the run stops at the first catch. Tests not reached stay `null`. Nothing is tried on healthy code beforehand. Once a test fails on a fault, it runs once without the fault. If it fails there too, it is named and left out from then on. The answer is kept per commit.

`--entered <json>` names, per file and function, the tests seen to enter it. Save it with `reach.ts <tree> --save-entered <json>` on the same commit, in about three minutes. A map from another commit is refused, because a test written since would count as a miss without having run. A fault in such a function meets only those, also when they start programs. Of a test file that takes over ten seconds, the map also names the tests that enter the function, and a fault meets those first, without the rest of the file. Where they do not pass alone on healthy code, or code outside a test enters the function, the whole file runs. A function the list does not name meets every test. On the core files this left 2 to 36 tests a function, by file, where a fault met 31 to 84.

## Where it runs

- **`--fleet`** sends one snapshot, taken when the run starts, to every free host. The code measured stays that snapshot, but the scripts are read again on every turn, so run from a worktree nobody edits. `--local 0` keeps this machine out. A host that cannot join is named with its reason, and one that a benchmark holds is skipped.
- **Slots.** A batch takes one free slot of the check runner (`tools/runtime/router/slot.ts`) and has one place per two cores in it, at most four. The second half of the places start a fault only while half the host is idle. The heavy suites start programs of their own: with every place always in use, a host with eight cores stopped answering, and with half of them the hosts stood idle during tests that wait. A host with two or more slots keeps one for checks. After five minutes a host finishes its fault, hands the slot back and waits its turn.
- **One run with all files** beats several beside each other: they compete for the same slots.
- **Results arrive line by line** in the output file, in the order they finish. Work on finished files meanwhile. Starting the same command again continues where it stopped.
- **Without `--fleet`** it uses private copies here, by default as many as a slot takes. On Linux they stand in the test scratch and leave on exit, or with the next `runs retire --yes` after a crash; `--clones` keeps them. Hold the nightly lock folder when a scheduled pass could start.
- **Broken connections.** Verdicts received before the break count, and that host goes on. A host that brought none takes no more, and its batch goes to the others. A stream that contradicts itself does not count.

## Shut in

On a Linux host with bubblewrap each test run is shut in (`box.ts`). It sees its own processes alone, writes in its own folders alone or in a layer over the home folder that ends with it, and has no network, so a fault that ends or deletes everything harms that run alone and counts as caught. A run during which the host ran out of memory is unread. A public server runs all of this in one lasting container (`box/Dockerfile`), whose login is an ordinary host to the run.

- **Only shut in (`boxOnly`):** files that end processes, delete folders or handle process numbers, and all of `src/meta`, `tools/runs` and these scripts. Such a fault once ended every program on four machines. With `--fleet` and no such host they stay unrun, and the run says how many. Without `--fleet` a Mac refuses them.
- **Two runs side by side** keep every host busy: the files of `boxOnly` on the Linux hosts, the others on the Macs. In one run the Macs wait for the last of them.
- **Servers outside** stand in `ANA_REMOTE_HOSTS`. They take faults like any host, and never a campaign.
- **macOS:** `src/meta/darwin.ts` runs only on a Mac and hands process numbers to code that ends processes, so no fault is planted there and `test/process-table.test.ts` alone guards it. `src/sandbox/darwin-seatbelt.ts` holds the macOS wall. A box never takes a file whose name begins with `darwin`, so only Macs read its faults. Run `src/sandbox/linux-bwrap.ts` on Linux hosts alone, with `--exclude` for the others: a Mac skips its tests, and a file that passes with skipped tests counts as a miss.

## What a test must do

- Give its children `stdio: "ignore"` and end them inside the test, since `--bail` skips `afterAll`. Never end processes by pattern.
- Leave no files in the main checkout.
- Have a git repository in `<tree>` when it plants faults in git or a tree, and `cp -cRp` copies when it changes files.

## The nightly pass

`nightly.ts` reads the lines changed since its last complete pass, or since `origin/main`, or every line when `HEAD` adds nothing to it. `--diff` names another base. Its scope is `reach-config.json`: `src/`, `tools/` and the page code without a browser. A change to that file starts the count anew, but a file it brings in is read only where the stack changed it, so name an older base for the rest. Files with the fewest faults go first.

An earlier verdict is kept when the file, what it imports and the catching test are unchanged. A miss needs a verdict from every current test. The pass is complete only with nothing unread and a test for every file. Exit `3` means open misses, unread rows or an incomplete pass. It first makes the list of entered functions for the changed files, and goes on without it when that run fails. Check the browser views with `bun run ui:gate`.

Do not start a long pass while much of the stack is being rewritten.

## Before a release

Optional, once per stack, after consolidation and `land -- <top> --sanitize` and **before** the proof runs, since proofs are tied to the top commit. Skip it for documentation or a small repair.

1. `reach.ts <tree> --diff origin/main`, with the list from Linux added when `src/sandbox/` changed.
2. `nightly.ts <tree> --diff origin/main`, then the loop of the skill.

Reconsider this pass if more than 25% of the misses lead to nothing, or tests grow on balance over two releases.
