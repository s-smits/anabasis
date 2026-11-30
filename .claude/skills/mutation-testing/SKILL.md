---
name: mutation-testing
description: "Use when running or reading nightly mutation passes, confirming surviving mutants on the fleet, triaging survivors (delete or narrow the code first, then real defects, generalised invariant checks and proved equivalents), keeping the answered-survivors ledger to at most a tenth of a pass's survivors, or running the step-8 mutation oracle for commit-r. Owns scripts/mutate.ts and scripts/nightly.ts."
---

# Mutation Testing

Mechanical mutation oracle for high-importance Anabasis owners, grounded in `AGENTS.md` (Approach 1–4, §8 rules 12–13, §9 evidence rungs, §12 test-shape hierarchy) and `tools/oxlint/HABITS.md` §12.12. Syntactic mutants (`scripts/mutate.ts`) and nightly sweeps over each day's diff (`scripts/nightly.ts`) feed a triage whose first question is whether the surviving code earns its keep: a survivor means no test noticed the behaviour, so the cheapest kill is usually a smaller program, not a new test.

## How this skill connects to `AGENTS.md` and sibling skills

- **[`simplify`](../simplify/SKILL.md) (Approach 2–3):** every survivor is first read against its concepts, altitude, upstream primitives and shapes (`H1`–`H11`). Prefer the design with about 80% of the behaviour in a fraction of the code; a version three times shorter that does slightly less beats a defended original.
- **[`commit-r`](../commit-r/SKILL.md) & [`testing-protocol.md`](../commit-r/references/testing-protocol.md):** importance triage decides which owners deserve checks (measurement, Factor 1–4 folds, Rule 3 walls, `decide`/admission/stop rules, verifier/audit/sandbox/lock boundaries). `commit-r` runs this oracle at step 8.
- **[`promotion-tuner`](../promotion-tuner/SKILL.md) & [`system-path-simulation`](../system-path-simulation/SKILL.md):** replay `data/runs/` before deleting a rule or guard; mutants catch boundary and logic gaps, never omitted requirements, so pair sweeps with rehearsals and Rule 3 perturbation walls.
- **[`reduce-complexity`](../reduce-complexity/SKILL.md), [`repository-practice`](../repository-practice/SKILL.md), [`local-checks`](../local-checks/SKILL.md):** measure before/after, report §9 denominators and rungs; sweeps run locally and on the fleet, never in GitHub Actions.

## Commands

```sh
bun .claude/skills/mutation-testing/scripts/mutate.ts list <copy> <files...>
bun .claude/skills/mutation-testing/scripts/mutate.ts run <copy> <files...> --out <scratch>/kills.jsonl --suites <suites.json> [--fleet] [--only <ids>] --stop-at-kill --timeout 120
bun .claude/skills/mutation-testing/scripts/mutate.ts report <scratch>/kills.jsonl [--old old] [--before <pass.jsonl>] [--survivors]
bun .claude/skills/mutation-testing/scripts/nightly.ts <tree> --state <dir> [--until HH:MM] [--timeout s] [--diff <base>] [--full]
```

`mutate.ts run --only` is the one way to apply and judge a mutant. Never hand-edit a token, write a private applier or range driver, or layer result files by hand: those reproduce the oracle without its baseline, coverage, timeout and resume rules.

## Reading survivors

1. **Confirm the survivor is real, cheaply.** `nightly.ts` picks every test that reaches the owner through runtime imports (`tools/runtime/gate.ts:within`, without type-only edges) or names its path, the same reach in diff and full mode (a diff pass carries forward an earlier commit's verdicts when nothing a job reaches changed); it orders direct importers first, then fastest by `test/.test-timings.json`, then by file size, and falls back to directory mentions only when nothing matched. Rerun a survivor from an older pass with `--only <ids> --stop-at-kill` against the owning suites first (the file's own and direct importers), widening to the full reach only for what still survives. Work diff-scoped and new survivors before historical ones.
2. **Delete or narrow before testing.** Read the expression inside its function, callers and suites and ask why nothing noticed it. A branch no suite, caller or archived log depends on is a deletion lead, not a gap: delete the guard, collapse the duplicate path, narrow the type so the `?? 0` fallback cannot arise, or replace hand-rolled code with an upstream or native primitive. "It is tested, so it is relevant" is not a reason to keep a branch whose tests were written to keep it. Before claiming a deletion is invariant, run the owning suites with it applied and search real logs for the state it handled; a reasoned-only deletion that fixtures later refute is an overturned verdict, so check first.
3. **Fix live defects and inert tests in place.** When the code is wrong today, fix the owning module upstream. When a test's fixture short-circuits before the branch it claims (failing an earlier gate), fix that fixture rather than adding a second test.
4. **Close load-bearing invariants with one check per cluster.** For what survives step 2 on a high-importance owner, write the subsuming check, in `AGENTS.md` §12 order: a bounded exhaustive, state-space, seeded-generator, perturbation-wall or table check; else a case folded into a live entry point (`harnessBuilder`, `examine`, `revisionRunner`, `openSuccessor`, `freezeCandidate`, `runs` commands) through a real fixture; a narrow unit test only where neither reaches. A good check kills a cluster across a file. Never kill a mutant by pinning wording, a literal hash or cursor, an exact sentence, a probe string, or the order of independent rows: such a pin freezes incidental output and fails on every harmless edit. Rule 3 walls assert that hidden inputs leave seat messages unchanged; they never freeze the wording itself.
5. **Answer what remains, rarely: at most a tenth of a pass's survivors.** Fix the other nine tenths through steps 2–4; `report --before <pass.jsonl>` reads the survivors the earlier pass found and exits 1 while more than a tenth of them stand answered after the fixes. `answered-survivors.tsv` (`path`, `label`, trimmed `source`, `kind`, `reason`; label `*` covers a wholly presentational line) has three kinds of different strength:
   - `equivalent` is a proof: identical behaviour on all reachable inputs. Typical classes are strict vs non-strict comparison between indices of distinct event kinds, which are never equal; negative-sentinel shifts against non-negative indices; algebraic or monotone identities (check a non-obvious one with a bounded script). A guard made redundant by an earlier invariant belongs in step 2, not here.
   - `presentation` and `unit-only` are choices. Before writing one, ask whether the line would improve if it were deleted, folded into a caller, or moved out of a decision owner; and read each line, since no file is wording because of its name. A pass whose ledger grows faster than its deletions has skipped step 2.
   - `report` and `nightly.ts` count an answered survivor as closed, and `report` exits 1 while any unanswered survivor or unread mutant stands (an unkilled row whose ID names no mutant of the file as it stands reads unread) or a ledger row's source matches no line of its file (`test/commit-r-mutate.test.ts` holds the repository's ledger to this). Rows match on source text, so a row whose line was edited or deleted lapses: prune it in the same change.
6. **Prove each kill and count the yield.** Rerun the targeted ids (`nightly.ts` writes `survivors.ids.txt` / `survivors.diff-<base>.ids.txt` beside `report.md`) and confirm per line that every intended mutant flips to `killed` with no `unread`; a survivor on a line you wrote a test for proves the test inert. Then `bun fmt`, `bun run typecheck`, `bun run lint -- --strict`, `bun tools/loc/source-policy.ts`, `bun run simplify -- --gate`. Report survivors read, production lines deleted, defects fixed, checks added (and the clusters each killed), equivalents and choices answered, each with its denominator.

## Routing survivors

| Survivor pattern | Signal | Route |
| --- | --- | --- |
| `A \|\| B` where `B` holds whenever `A` does, or a callee already checks | Double validation across a seam | [`simplify`](../simplify/SKILL.md): delete the guard, make the invariant unrepresentable |
| `?? default` never reached | Over-wide type or dead fallback | [`simplify`](../simplify/SKILL.md): narrow the type |
| Many presentation survivors inside a decision owner | Prose entangled with a fold | [`commit-r`](../commit-r/SKILL.md) / [`reduce-complexity`](../reduce-complexity/SKILL.md): split the pure fold out |
| `swap rows` in a decision table | Unpinned precedence, or disjoint rows | Check reachability via [`promotion-tuner`](../promotion-tuner/SKILL.md); pin precedence only if order decides |

## Rewrite-time oracle (`commit-r` step 8)

- **Comparative (`--old`; Test pass or interface-preserving Rewrite):** run `old`, `new` and `kept` suites on `<copy>` with old tests restored. Each `O-` survivor is a real gap (close it with a bounded or property check, never by pasting back old examples) or deliberately retired incidental wording (say so in the commit message). **More than 15% of `O-` unexplained, or any `unread` row, halts the pass.**
- **Solo (interface-changing Rewrite):** never mix incompatible `old` and `new` suites on one copy; run `new` + `kept`, read `--survivors`, close decision, wall and refusal branches.
- **Skip** on pure low-importance amputations; rely on surviving boundary tests, `bun run gate` and the real-input oracle.

## Mutation rot

- **Moved code and stale ids (high):** ids encode `<file>:<byteOffset>:<label>`, so any edit above a survivor shifts it; `mutate.ts` warns `stale --only IDs` on stderr. `0 mutants run` on a stale list proves nothing: rerun against the current tree.
- **Fixture-blind tests and diff baselines (medium):** a happy-path fixture leaves covered-looking lines alive, and diff runs skip unchanged lines whose callee changed; rerun the whole owner (or `--full`) after refactors.
- **Answered rows (low):** an equivalence can become observable when its invariant relaxes; reread an owner's rows whenever it changes.

## Execution and process hygiene

- **Placement:** `mutate.ts` deals mutants to slots that pull work (`spread` over `checkPlaces`, or `fleetPlaces` under `--fleet`, plus `--local N`; `tools/runs/host-config.ts`). Each worker owns a copy of the tree (`<out>.clone-<k>` or `--clones <prefix>`); routed copies ship to the check router as one commit. Each place first runs every suite unmutated: a failing suite reads `null` there, a place where none passes takes no mutants, and a suite run here that starts no process records LCOV so a mutant on a line it never runs reads `false`. Under `--stop-at-kill` a mutant tries the suites that killed on its file first, then the caller's order, then the rest, each bounded by `min(--timeout, 30 s + 10× its unmutated time)`; a hang or a run without a pass, fail or bail count records `null`. Unrun mutants stay unrecorded, so rerunning resumes.
- **Check the launch within its first minutes:** every place should have passed its baseline and be loaded to its slots (one-minute load per core near the slot share). A place that took nothing has skipped silently: read its stderr (a copy without the host list, a suite failing unmutated there, a router exit) rather than waiting for the pass to end short.
- **Nightly:** after a complete `OWNERS` pass writes `done.json`, `nightly.ts` runs in diff mode (`addedLines`, `src/meta/git.ts`): mutants on lines gained under `src/` and `tools/` since that pass (falling back to `merge-base(origin/main, HEAD)` after a rebase, or `--diff <base>`), carrying forward earlier verdicts for jobs whose reach is unchanged. `--full` (Sundays, re-passed when a full pass hits `--until`) sweeps every owner against the prior full pass. Both use `--fleet`, local slots for half the cores and `--stop-at-kill`. `done.json` advances only after a pass with zero `unread`; a pass cut by `--until` or a baseline failure leaves it behind, so confirm it advanced or the next night repeats the whole set. Exit 3 signals survivors, `unread`, untested changed files or an unfinished pass. Scheduling lives outside the repository.
- **Processes:** each mutant's `bun test` runs in its own process group, reaped when it exits, so a child left by a hanging mutant dies with it. A test that starts a child gives it `stdio: "ignore"` (an inherited pipe keeps the run unread long after exit) and ends it inside the test, since `--bail` skips `afterAll`. Stop leftovers only by the exact PIDs your own run started, never by pattern.
- **Copies:** initialise `<copy>` as a git repo when tests exercise git or `treeFault`; lower multi-minute `setDefaultTimeout` values on `<copy>` so deadlocking mutants fail per test instead of reading `unread`; for filesystem-mutating code use a `cp -cRp` copy-on-write clone with retargeted symlinks and gitdirs.
