---
name: test-code-alignment
description: "Verify deterministic test-to-code alignment on demand via function reachability (`reach.ts`, `answered-reach.tsv`) and mutation testing (`mutate.ts`, `nightly.ts`, `commit-r` step 5): ensure tests enter every live function of the core and every file of the tools, delete or simplify cold code and dense survivor clusters via `commit-r` before adding tests, keep test growth net-flat or falling, and keep exemptions lean and verified."
---

# Test-to-Code Alignment

Two questions, asked when auditing a PR, a compartment or the whole tree (`AGENTS.md` §8 rules 12–13, §12). Neither is a coverage gate.

- **Reach (`reach.ts`):** does any test enter this function? Takes one run of the tests. In `src/` every function counts. Elsewhere a file counts, and functions no test enters are only listed with their component.
- **Mutation (`mutate.ts`):** plant one small fault. Does any test notice? Takes minutes to hours.

A fault nobody notices is a lead. It means one of three things, and the order matters: the right test was not tried, the code does nothing, or a decision has no test. Several misses first put down as harmless were guards that could simply go.

## The loop

1. **Reach first.** Clear functions no test enters before planting faults in them.
   ```sh
   (cd <tree> && bun run ui:deps)
   bun .claude/skills/test-code-alignment/scripts/reach.ts <tree> --diff <base> --save-entered <scratch>/entered.json
   ```
2. **Plant the faults** in the changed lines, or in whole files. The list from step 1 lets a fault meet only the tests that enter its function.
   ```sh
   M=.claude/skills/test-code-alignment/scripts/mutate.ts
   bun $M run <tree> <files...> --diff <base> --out <scratch>/kills.jsonl --suites quick --entered <scratch>/entered.json --fleet --stop-at-kill --timeout 120
   ```
3. **Read the clusters**, never single faults, for the file and its neighbours together. Run `report` from inside `<tree>`: it reads the code and the answers of the folder it runs in.
   ```sh
   bun $M report <scratch>/kills.jsonl --clusters
   ```
4. **Doubt the miss.** `quick` tries the eight likeliest tests. One known to take over five seconds joins only if it has caught something in that function. What they let pass is mostly unread. Give it every test before you judge it (`--suites auto --stop-at-kill`, same `--out`). A miss from an incomplete selection proves nothing.
5. **Delete.** Start with the list "no test notices these going". Remove the guard, the second condition or the fallback, or rewrite the function ([simplify](../simplify/SKILL.md), [commit-r](../commit-r/SKILL.md)). Prove it on real input: run the old and the new version on recorded data plus a few hundred thousand made-up cases, and compare every result.
6. **Repair a fixture that stops short** of the branch it was written for.
7. **Only then extend a test**, at an existing entry point. One table with many rows, or one walk through a whole command, beats an example per fault.
8. **Try the new test alone**, then everything on what it leaves. Both commands write to the same file, so the second runs only what the first missed.
   ```sh
   bun $M report <scratch>/kills.jsonl --survivors > <scratch>/ids.txt
   bun $M run <tree> <files...> --only <scratch>/ids.txt --out <scratch>/again.jsonl --suites test/<one>.test.ts --stop-at-kill --timeout 120
   bun $M run <tree> <files...> --only <scratch>/ids.txt --out <scratch>/again.jsonl --suites auto --fleet --stop-at-kill --timeout 120
   ```
9. **Finish.** Lines you changed carry new names, so plant faults in them again (step 2) and run `reach.ts --diff <base>` once more. Then zero unread, `bun run gate`, and `git complexity <base> HEAD`. Report faults read and caught, lines of production and test code, defects fixed and rows answered.

## Limits

| When | Then |
| --- | --- |
| `>= 5` misses in one function, or in one file `>= 10`, or two covering `>= 20%` of its faults | Rewrite the owner through `commit-r` before touching a test |
| More than ~25 test lines for one owner, or tests growing faster than code shrinks | Go back to step 5. Aim for `prod + tests <= 0` lines |
| Answered misses above 10% of what the pass found | `report --before <pass.jsonl>` fails. Fix more, answer fewer |
| Unread rows | They are no verdict. Rerun them. They cannot be answered and do not raise the 10% |
| Killing it needs exact wording, a hash, a cursor or row order | Leave it. Never pin those for a fault (`AGENTS.md` §12) |
| Catching it needs a mocked module or an export only tests use | Leave it. Never bypass `no-module-mocking` or `tree/no-test-only-export` |
| Clear logic would become less clear | Leave it. No rewriting `!(a && b)` to dodge an operator |

An answer goes into `answered-survivors.tsv` (`path`, `label`, `source`, `kind`, `reason`) and must match exactly one fault. `equivalent` needs a proof over every input that can occur. `presentation` and `unit-only` come after showing that deletion is worse. Prune a row once its line changes.

## When it is done

Every fault in the files you chose ends in one of three ways. None is left open.

1. **Caught** by a test that passes on the healthy code, or by the type checker.
2. **Gone**, because the code became simpler and the place no longer exists.
3. **Not planted any more**, because its kind says nothing. Change `faults.ts`, with a count of what that kind caught and missed over all of `src/`. A kind goes only when its misses stand far above the rest: in `src/` 5% of the faults were missed, and a third of those in numbers from 1000 up. A comparison with the running clock keeps its edge too: no test lands on the exact millisecond, and none of the nine in `src/` was caught.

An answer in the ledger is the exception, for a single fault that is proved to change nothing.

- **Unread is no end state.** Find out why there is no verdict: a test that was left out, a time limit, or a test that fails here without the fault. Repair that, then run it again.
- **A slow test holds up every pass.** When a few tests take most of the hours, make those faster before running on.
- **Count test lines on every commit.** When tests have grown by more than the code shrank, the next step is a deletion.

## Reading a result

- **killed:** a test that passes on the healthy code failed, or `bun check` refuses the fault.
- **survived:** every test tried still passed.
- **unread:** no verdict, from a broken connection or a test that also fails without the fault. A test that hangs twice on a fault and passes without it has caught it.

A fault is named by its function, its text, its line and its operator (`<file>:<name>:<label>`). Identical faults in one function also carry their place and number (`-1of2`), so all of them get new names when one is added or removed. Swapping two of them, or replacing one by another, keeps the names and so moves their results: run those again. The name survives edits elsewhere in the file, so an older list still works with `--only` and an older result can still be reported. Such a verdict is about the code as it was then: rerun it when the function or its helpers changed. A miss whose name matches nothing is reported as stale.

Pass the results of one revision to `report` in retry order. The last row of a fault counts. Keep different revisions in separate files. Two selections share a file only as in step 8, where the second goes on with what the first missed.

## References

| Read | For |
| --- | --- |
| [references/reach.md](references/reach.md) | How `reach.ts` classifies functions, `answered-reach.tsv`, lists from two systems, finding tests that test nothing |
| [references/runs.md](references/runs.md) | Where faults run, the box, what a run does with hosts and tests, the nightly pass, the pass before a release |
| [references/patterns.md](references/patterns.md) | Shapes worth fixing and shapes to leave, with the route for each |

Compare two test suites while consolidating them with `--suites <suites.json>` (`old`, `new` and `kept`, with the old tests put back), without `--stop-at-kill`, and `report --old old`: `> 15%` unexplained `O-` or any `unread` stops the work ([commit-r](../commit-r/SKILL.md), Suite Consolidation). Skip mutation for pure wording and layout.

## When to combine or hand off

| Scenario | Skill |
| --- | --- |
| A dense cluster, or the same shape in neighbouring files | [commit-r](../commit-r/SKILL.md) |
| A single guard, fallback or hand-made helper | [simplify](../simplify/SKILL.md) (`H1`, `H3`, `H6`, `H7`) |
| `swap rows` in a decision table | [promotion-tuner](../promotion-tuner/SKILL.md): pin the order only if it decides |
| Proving a change in behaviour before live spend | [try-before-launch](../try-before-launch/SKILL.md) |
| Gate, policy and preflight after closing misses | [repository-practice](../repository-practice/SKILL.md) |

What the tool should learn next is in `docs/backlog/mutation-testing.md`.
