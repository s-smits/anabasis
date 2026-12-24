---
name: test-code-alignment
description: "Check that the tests notice what the code decides: which functions a test enters (`reach.ts`) and which small planted faults a test catches (`mutate.ts sweep`, `mutate.ts status`). Use when auditing a PR, a compartment or the whole tree, in `commit-r` step 5, after replacing tests, and before a release. Every open fault ends caught, gone or no longer planted, by deleting and simplifying before adding a test."
---

# Test-to-code alignment

Plant one small fault. Does any test notice? If none does, the code does nothing, a fixture stops short, or a decision has no test. Ask in that order (`AGENTS.md` §8 rules 12–13, §12).

```sh
S=.claude/skills/test-code-alignment/scripts
bun $S/mutate.ts sweep <tree> [path]... [--diff <base>] [--exclude <host>]... [--until <time>]
bun $S/mutate.ts status <tree> [path]... [--diff <base>]
bun $S/reach.ts <tree> [path]... [--diff <base>]
```

`sweep` asks what is still open and `status` reads the answers without running a test. Both exit `1` while a fault is open. There is one notebook per repository, shared by all its worktrees, so nothing is asked twice and any run may stop at any moment. Give the same command again to go on.

## The loop

Run `reach.ts` first. A function it calls `open` is entered by no test, so no fault in it can be noticed ([references/reach.md](references/reach.md)).

1. **Sweep** the changed lines (`--diff <base>`) or whole files, in the background. Edit freely meanwhile: a sweep works on the code as it stood when it began.
2. **Read** `status`. It groups what is open by function and says where to simplify first.
3. **Doubt the miss** before you act on it. Say why no test can see this fault. Then try the ways out in this order.
4. **Delete** the guard, the second condition or the fallback, or rewrite the function ([simplify](../simplify/SKILL.md), [commit-r](../commit-r/SKILL.md)). First ask what happens when the assumption behind the guard fails, and look in recorded runs whether it ever did. Compare the old and the new version on recorded input.
5. **Repair the fixture** that stops short of the branch it was written for.
6. **Extend a test** at an existing entry point: a row in a table, or one more step in a walk through a whole command.
7. **Fix all of it in one batch**, then sweep again. Only what your edits touch is asked again.

Shapes for steps 4 to 6 are in [references/patterns.md](references/patterns.md).

## What `status` says

| State | Meaning | Next |
| --- | --- | --- |
| `caught` | A test that passes on sound code fails on the fault, or the type checker refuses it | Nothing |
| `answered` | A row in `answered-survivors.tsv` proves that it changes nothing | Nothing |
| `missed` | Every test that can reach it passed | Steps 3 to 6 |
| `lost` | An earlier version of a test noticed it, and no present one does | Look at the edit of that test first |
| `waiting` | Tests are left to run, or none could give a verdict; the reason stands beside it | Sweep, or repair the reason |

**`waiting` with a reason is a fault of the system.** A test fails here without any fault, hangs, or no host may run it. Repair that. Never answer it and never leave it.

## When it is done

Every fault ends in one of three ways, and `status` exits `0`.

1. **Caught** by a test or by the type checker.
2. **Gone**, because the code became simpler.
3. **No longer planted**, because its kind says nothing. Change `faults.ts` after counting what that kind caught and missed over all of `src/`. A kind goes only when its misses stand far above the rest.

An answer in the ledger is the exception. It is for one fault that is proved to change nothing on any input that can occur. The row (`path`, `label`, `source`, `kind`, `reason`) must match exactly one present fault, or the tools and the tests refuse it. `presentation` and `unit-only` need the proof that deleting is worse. Before writing one, try naming the value: a named setting at the top of a file is not planted.

## Limits

- **Lines.** Code and tests together stay level or fall, counted on every commit. More than about 25 new test lines for one owner means going back to step 4.
- **Never pin** wording, a hash, a cursor or row order for a fault, mock a module, or export something only tests use (`AGENTS.md` §12).
- **Never make clear logic less clear** to avoid an operator.
- **Leave out** pure wording and layout. Reports and readers are simplified, not tested further.

## Replacing tests

Run `reach.ts --json` and sweep the owner before you touch its tests, replace them, and do both again. A function that is no longer `entered` lost its last test. `lost` then lists what only the old tests noticed. Each needs a check in the new test or a reason why it does not matter ([commit-r](../commit-r/SKILL.md), Suite Consolidation).

## Before a release

Once per stack, after consolidation and `land -- <top> --sanitize` and before the proof runs, which are tied to the top commit: `reach.ts` and `mutate.ts sweep`, both with `--diff origin/main`. Skip it for documentation or a small repair.

## References

| Read | For |
| --- | --- |
| [references/runs.md](references/runs.md) | What is planted, how a verdict comes about and stays valid, where faults run, a sweep that is slow or stuck |
| [references/reach.md](references/reach.md) | Functions no test enters, tests that test nothing, `answered-reach.tsv` |
| [references/patterns.md](references/patterns.md) | Shapes worth fixing, and shapes to leave |
| `docs/backlog/mutation-testing.md` | What was counted, tried and rejected, and what to build next |
