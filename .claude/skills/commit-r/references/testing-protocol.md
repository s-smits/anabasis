# Testing, Mutation Verification, and Suite Acceleration

Detailed testing protocol for [commit-r](../SKILL.md) and [simplify](../../simplify/SKILL.md) (`AGENTS.md` §12, `tools/oxlint/HABITS.md` 12.12).

## Surface importance triage

Split mixed compartments (`tools/runs/`, `tools/wri/`, `packages/ui/`, or files mixing decision folds with summary prose) by surface before writing, rewriting, or deleting tests:

| Surface importance | Examples | Testing protocol | Mutation oracle (`mutate.ts`) |
| --- | --- | --- | --- |
| **High-importance owner** | Measurement/scoring/statistics, `decide`/admission/practice/stop state machines, Rule 3 wall & blindness, verifier/acceptance/referee/provenance/OS isolation, locks/refusals/git/landing safety, log durability | Follow `AGENTS.md` §12 in order: (1) bounded exhaustive checks against an independent rule/count (≤~10s via symmetry; cover real cutoffs/production sizes); (2) state-space search with cross-move invariants (never single-row mirrors) or seeded LCG generators counting reached branches; (3) shared perturbation walls and pure invariant/view-model tables; (4) named examples **only** at process/file/provider/OS-wall boundaries, nearest hostile refusal, or real-run regressions | **Required** in step 5 (L2, after L1 `reach.ts` hits `0` unentered); solo on Owner Rewrites, comparative (`--old`) during Suite Consolidation when deleting or replacing high-importance suites |
| **Low-importance / presentation surface** | Report or CLI wording & layout, per-reader/per-lane/per-script formatters, per-rule lint fixtures, browser click-flows, thin wrappers, convenience cases | **Write no new unit tests**; amputate wording/example suites outright, keeping only any wall/blindness, refusal, or numeric-decision boundary inside the file. Rely on types, strict lint, shared runners (`test/rule-examples.test.ts`, `test/lint-registry.test.ts`, view-model tables + smokes), L1 `reach.ts`, and step 1/5's real-input oracle | **Skip** L2 on pure low-importance amputations; verify surviving boundary tests, L1 `reach.ts`, `bun run gate`, and real-input oracle/replay instead |

Importance belongs to a line, not a file: decision code inside a report module is high-importance, and prose inside a decision owner is not. Never write tautological properties (re-implementing the function under test or mirroring single table rows), report-wording assertions, per-mutant pins (a literal hash, cursor, exact sentence or probe string that kills one mutant), module mocks, fixed sleeps, or test-only exports (`tree/no-test-only-export`). Pin measured constants (`JUDGE_STEP`, `TIE_BREAK_STEP`, `TIE_TOLERANCE`, `SIZE`, `PATIENCE`) once.

## Mutation verification

Owned by [test-code-alignment](../../test-code-alignment/SKILL.md) (`scripts/reach.ts`, `scripts/mutate.ts`, and `scripts/nightly.ts`): covers deterministic function reachability (`reach.ts`, L1), rewrite-time solo and Suite Consolidation comparative (`--old`, ≤15% unexplained `O-` bar, zero `unread`) mutation oracles for `commit-r` step 5 (L2), standing nightly fleet sweeps (`--fleet`), survivor triage, equivalent-mutant retirement, and clone/timeout hygiene.

## Concurrent protocols (`tla-ts`)

Model check only when a rewrite introduces or replaces a protocol between concurrent actors: a lock and its takeover, claiming and releasing a sandbox root, a process lifecycle, or seats that wait on each other. Elsewhere the bounded exhaustive and state-space checks above find the same faults on the real code.

- Keep the model `<name>.tla.ts` in scratch and import the pure production fold it drives. A hand-copied abstraction proves only itself.
- Run `bunx --bun tla@0.0.24 -checkDeadlock -strictThrows -continue -noTE -lncheck final -coverage 1 <name>.tla.ts`. The defaults allow deadlock and stop at the first violation. An action whose last coverage count is `0:0` was never taken, so the pass says nothing about it. Leave `-coverage` out where it crashes on a run of more than a minute.
- After a rewrite of a modelled owner, check the model against the new code before running it again. A model of code that is gone still passes.
- An invariant finds a bad state. A hang needs a liveness tag such as `@eventually` or `@leadsTo`. Add `@fair` only to an action the real system guarantees will run.
- Seed the fault the protocol is meant to prevent and see the check fail before trusting a pass.
- Replay each counterexample in the real code. Keep that replay as the regression test and discard the model.

A pass covers the modelled actors and bounds. It says nothing about the operating system, the network or code outside the model.

## Suite acceleration and concurrency edge cases

- **Measure on an idle runner**: rank slow files from an idle runner's `test/.test-timings.json` (`LIVE test/ SUM / workers`), never from a loaded laptop. Keep `ANA_TEST_WORKERS` within core headroom—oversubscribing causes kernel contention and timeout flakes.
- **Parallelise safely**: prefer `describe.concurrent`, async `capturedSpawn` (capped by a small semaphore when fanning out many subprocess cases), cached `Promise` fixture templates (`prepared ??= ...`), and read-only `symlinkSync` instead of repeated `cpSync`.
- **Sequential boundaries**: Bun interleaves consecutive `describe.concurrent` blocks. Keep tests in a plain `describe` (or isolated per-case directories) whenever they mutate `Bun.env` or `spyOn`, share external cost/timestamp windows (such as a shared `shim.jsonl`), or assert tight wall-clock bounds (e.g. `< 4000ms` deadline checks).
- **Child processes**: a test that starts a child gives it `stdio: "ignore"` and ends it inside the test; `--bail` skips `afterAll`, and an inherited pipe or a looping orphan outlives the suite.
- **No speculative runtime shims**: reject process-global bundler or runtime cache layers added solely to speed up tests; fix the owning hot path (single-pass OS scans, lazy CLI imports, bounded pools) or delete redundant work.
- **Strand cleanup**: remove restored old tests from `<copy>` and verify idle-runner before/after timings (bounded checks ≤~10s).
