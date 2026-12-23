---
name: test-code-alignment
description: "Verify deterministic test-to-code alignment on demand via function reachability (`reach.ts`, `answered-reach.tsv`) and mutation testing (`mutate.ts`, `nightly.ts`, `commit-r` step 5): ensure every live production function is entered by at least one component/property/boundary test, delete or simplify cold code and dense survivor clusters via `commit-r` before adding tests, keep test growth net-flat or falling, and keep exemptions lean and verified."
---

# Test-to-Code Alignment

Deterministic, on-demand verification that production code and component tests stay aligned under a light, non-unit-test regime (`AGENTS.md` §8 rules 12–13, §12; `tools/oxlint/HABITS.md` §12.11). Invoked through this skill when auditing a PR, compartment, or whole tree — never as a brittle blocking coverage gate.

Run `reach.ts` first to find unentered functions. Then use `mutate.ts` to check whether the tests notice changed decisions. Start with the affected paths and existing component tests. Delete dead code before adding a test.

## Commands

```sh
# Depth 1: deterministic function reachability (test <-> code alignment)
(cd <tree> && bun run ui:deps)
bun .claude/skills/test-code-alignment/scripts/reach.ts <tree> [paths...] [--config <file>] [--diff <base>] [--suites <file>]... [--suites-map] [--unentered] [--json] [--timeout s]
bun .claude/skills/test-code-alignment/scripts/reach.ts <tree> --orphan-tests [--json]
bun .claude/skills/test-code-alignment/scripts/reach.ts <tree> --reverse [--json] [--timeout s]
bun .claude/skills/test-code-alignment/scripts/reach.ts <tree> --save-lcov <scratch>/mac.lcov
bun .claude/skills/test-code-alignment/scripts/reach.ts <tree> [--lcov <scratch>/mac.lcov]...

# Depth 2: mutation testing (branch-level proof on configured owners & commit-r step 5)
bun .claude/skills/test-code-alignment/scripts/mutate.ts list <copy> <files...> [--diff <base>] [--ids]
bun .claude/skills/test-code-alignment/scripts/mutate.ts run <copy> <files...> --out <scratch>/kills.jsonl --suites auto|<suites.json> [--fleet] [--exclude <host>]... [--local N] [--diff <base> | --only <ids>] --stop-at-kill --timeout 120
bun .claude/skills/test-code-alignment/scripts/mutate.ts report <scratch>/kills.jsonl... [--old old] [--before <pass.jsonl>] [--survivors | --clusters]
bun .claude/skills/test-code-alignment/scripts/nightly.ts <tree> --state <dir> [--until HH:MM] [--timeout s] [--diff <base>] [--local N] [--exclude <host>]...
```

Use `--diff <base>` for changed lines, including untracked files. Use `list --ids` to save a selection for `run --only`. With `--suites auto` each file gets the nightly suite selection, including indirect imports and spawned paths. Give a suite JSON file for an explicit comparison. Run sweeps outside GitHub Actions.

Run `report` from the measured checkout. Pass results for one revision and suite plan in retry order. Each mutant ID takes its last row across all inputs. Keep separate revisions and independent suite plans apart. Use `--clusters` for function owners, operator frequencies, source lines and unread IDs. File shares divide open survivors by all generated mutants in the file. The final count uses measured rows in the selected sample. Unread rows cannot be answered and never increase the `--before` allowance.

## Depth 1: Function reachability (`reach.ts`, `reach-config.json`, `answered-reach.tsv`)

`reach.ts` loads default `roots`, `exclude` globs, and `suites` from `.claude/skills/test-code-alignment/reach-config.json` (overridable via `--config <file>` or explicit positional `[paths...]`), walks target `.ts`/`.tsx` files with the TypeScript AST (`functionsOf`) to collect every named production function (`function` declarations, class methods/accessors/constructors/arrow fields, and local and module-level named arrows and function expressions, excluding anonymous inline callbacks), runs Bun's native parallel LCOV (`bun test --parallel=... --coverage --coverage-reporter=lcov`) inside an isolated scratch dir without touching `test/.test-timings.json`, groups unentered functions by file sorted largest cluster first, and classifies every function deterministically (exit `0` clean, exit `1` unentered/stale/redundant findings, exit `2` CLI/test failure):

- **`entered`:** at least one executable line strictly inside the function's body executed (`DA > 0`, skipping signature/module-load lines on arrow/function expressions), or a single-line expression arrow in a file where a single capture hit all functions (`FNH === FNF`).
- **`answered`:** unentered function explicitly documented in `.claude/skills/test-code-alignment/answered-reach.tsv` (`path`, `name`, `kind`, `reason`) under a closed vocabulary: `spawn-boundary` (runs inside a spawned child process or external binary host; name the verifying test or gate command in `reason`), `live-only` (live external provider/network/SSH/interactive-TTY boundary excluded from model-free tests per `AGENTS.md` §10), or `os-only` (unreachable on the measured OS when reading single-OS LCOV). `reach.ts` fails on duplicate, stale (deleted or renamed functions, out-of-root paths, and excluded paths on full, `--diff`, and matching directory runs), or redundant rows once already covered so exemptions auto-shrink; `test/reach.test.ts` checks the repository ledger for duplicate and stale rows on every gate run.
- **`unentered`:** `0` executed body lines (`reach.ts` exits `1`). Clear via the triage order below before running Depth 2.
- **`spawn-only`:** file with `0` in-process function hits (`FNH === 0` or unimported) reachable within a spawned entrypoint's own directory subtree (from a spawning test or an entered same-directory production spawner via static + relative dynamic imports). Because closure never crosses directory subtrees, an untested `src/` file can never hide behind a spawned `tools/` CLI. Keep core logic in-process behind testable entry points where practical rather than growing `spawn-only` shells.
- **`inline-arrow`:** single-line arrow/function expression (or block whose statements all sit on the signature line) inside an imported file where `FNH > 0` and no single capture reached `FNH === FNF` (Bun emits only file-level `FNF`/`FNH`, not per-function `FNDA`, so single-line callables cannot be upgraded by merging two partial captures). Listed under `inlineArrows` in `--json` for deterministic inspection.

For whole-tree cross-OS sweeps, collect `--save-lcov` on macOS and Linux and pass repeatable `--lcov` flags so Darwin-only (Seatbelt) and Linux-only (Bubblewrap) functions resolve cleanly by deterministic set union. The view-model suite imports React. Run `bun run ui:deps` in both checkouts before capturing coverage. Chromium is unnecessary.

## Reverse reach and pruning

Use `--orphan-tests` for a static audit of configured suites plus every suite in `test/` and `packages/ui/test/`. The import and spawn graph follows test helpers. Production includes configured roots, core, UI, tools and skills, excluding test paths and modules flagged as unused or test-only by `treeFindings`. Exit 1 means a disconnected suite or a helper under `test/helpers/` with no path from a connected suite. Suites reaching only tools or skills appear under `tooling`. Other suites reaching only excluded or out-of-scope files appear under `outside`. Both are informational. Review `blocks` at the reported lines. The TypeScript scan follows local declarations and assignments from `test`, `it` and `describe` calls, including modifiers. Computed paths, framework hooks and code outside those roots can escape this scan.

Use `--reverse` to add isolated Bun LCOV for each configured suite, bounded by `ANA_TEST_WORKERS`. Each row counts distinct production file and line pairs with positive hits and how many only that suite hit. Uniqueness is relative to the configured run. A scratch preload ensures an import-free suite still writes LCOV. Exit 2 means invalid options or a failed capture. Combined LCOV cannot attribute lines to suites.

Review zero-production rows for subprocesses and other execution boundaries first. For zero-unique rows, name the invariant and a surviving test that catches the same failure before pruning. Verify relevant mutants with and without the candidate. Shared lines alone say nothing about assertion strength. Keep independent wall, property, boundary and regression checks.

## Scoping and running fleet sweeps

- **Run Depth 1 before Depth 2:** clear `0`-hit functions with `reach.ts` in seconds before spending compute mutating unreachable code.
- **Wait out active stack churn:** do not run a multi-hour mutation sweep while a large share of the open stack is actively being rewritten; rebase onto the settled stack top and diff against `origin/main` (`--diff origin/main`).
- **One source scope.** Reach and nightly use `reach-config.json` for `src/`, `tools/` and the non-browser UI. A pass reads the lines changed since the last complete pass. Without one, or after a rebase, it reads the lines changed since `origin/main`. When `HEAD` adds nothing to `origin/main` it reads every line. `--diff` names another base. Files with the fewest mutants go first. A configuration change invalidates the completion marker. A file it brings into scope is read only where the stack changed it, so name an older base with `--diff` for the rest. Missing suites and unread results leave the pass incomplete. Check the browser views with `bun run ui:gate`.
- **A box is an ordinary host (`box.ts`, `box/Dockerfile`):** its login lands in a lasting Debian 13 container, which the pass recognises by a file in the image and never starts, builds or stops. `ANA_REMOTE_HOSTS` lists servers outside: mutants go there as to any host, a check when `ANA_CHECK_HOST` names the server or it needs Linux and no Linux host of `ANA_HOSTS` is under half load, and a campaign never. Batches go to whichever worker is free, with one limit: files that end processes, delete folders or handle process numbers, and all of `src/meta`, `tools/runs` and these scripts (`boxOnly`), go only to a box, since such a mutant once killed every program on four machines. Without a box these stay unrun, and the run says how many. In a box each test run sees its own processes alone, writes in its own folders alone and has no network (`shutIn`), so a mutant that ends or deletes everything harms that run alone and counts as caught. One during which the box ran out of memory reads as unread. The box is Linux, so the macOS side of `src/sandbox/isolation.ts` has no mutation pass: change its test first.
- **Host isolation and local execution:** throttle hosts when keeping CPU below 50%, and hold the nightly lock dir so scheduled sweeps do not collide. Local clones initialise one standalone git template copied across slots, private `TMPDIR`s, and clean child envs (stripping ambient fleet vars and provider logins); each suite runs an unmutated baseline first, one that starts programs only once a mutant fails in it (with LCOV on non-spawning suites so 0-hit functions skip cleanly), and under `--stop-at-kill`, `mutate.ts` tries proven killers first and marks untested suites `null`. Run OS-specific owners (`src/sandbox/linux-bwrap.ts`) on a runner of that OS instead of treating skipped suites as survivors.
- **Spawned children & static-import reach:** `reach.ts --diff` and `nightly.ts` share `shared.ts:indexSuites` (static runtime imports via `gate.ts:within`, AST path literals, and `productionSpawners` / `spawnerGatesFor` for spawned production children like `src/kernel/check-child.ts`). Non-importing suites and spawning suites are never pruned by LCOV. Modules imported only with `import type` or spawned dynamically outside `productionSpawners` still need explicit repeatable `--suites <file>` flags when checked in isolation.
- **Stream partial results and never re-sweep clean chunks:** `mutate.ts` writes per-file `.jsonl` rows incrementally; triage and patch finished files while long sweeps are still running, skip untouched or already-100%-killed chunks, and re-verify fixes strictly via `--only` on the surviving/modified lines.

## Pre-release stack pass (fluid / optional)

Before launching paid dual-family release proof runs (and before `bun run land -- <top> --merge` dispatches `ci.yml`), run one stack-top alignment pass after consolidation and `bun run land -- <top> --sanitize` (skip or narrow on doc-only stacks, narrow hotfixes, or explicit operator waiver):

- **Why before proofs:** `tools/runtime/release-proof.ts` pins `--proof` receipts to the exact stack top `headSha`; running after `--sanitize` lets any alignment-fix PR stack *before* proofs start instead of invalidating finished proof runs during `--merge`.
- **Depth 1 (full-diff Reach):** run `reach.ts <tree> --diff origin/main` across all changed files in `reach-config.json` (unioning Linux LCOV via `--lcov` when `src/sandbox/` or cross-OS files changed), clearing unentered functions and stale/redundant `answered-reach.tsv` rows.
- **Depth 2 (scoped diff-line mutation).** Run `nightly.ts <tree> --diff origin/main` on the same source scope. Read the cluster table across all unresolved survivors. At least five survivors in a function or ten in a file trigger a `commit-r` simplification review. Follow the same triage for high survivor density and repeated shapes below. A survivor count never mandates a unit test. Prefer a single observable failure at an existing end-to-end entry point. Keep the `<= 10%` answer cap.
- **Falsifier:** if diff-line mutation produces `> 25%` non-actionable presentation/equivalent friction or drives net-positive test-line growth across two releases, review the affected clusters while keeping Reach strict.

## Triage order (shared across Depth 1 and Depth 2)

1. **Cluster before touching any test:** group all `0`-hit functions and mutation survivors for an owner and its adjacent sibling files together before editing. Rerun older survivors cheaply with `--only <ids> --stop-at-kill` on direct suites first, widening only for what still lives. Work diff-scoped findings before historical ones.
2. **Delete, inline, or rewrite via [commit-r](../commit-r/SKILL.md) first:** treat `0`-hit functions and dense survivor clusters (`>= 5` in one function, `>= 10` or at least two covering `>= 20%` of all mutants in one file, or repeated shapes across sibling files) primarily as a signal to **delete dead code or rewrite production owners** — not to pad unit tests. Delete dead helpers and speculative fallbacks (`H1`, `H2`), collapse duplicate state/readers across adjacent files (`H6`, `H8`), narrow types and remove `-1` sentinels (`H7`), and adopt native/upstream primitives (`H3`: `Intl.ListFormat`, `.toReversed()`, `localeCompare`, `Math.max`, `slice(since)`, `pi`/Bun stdlib).
3. **Fix live defects & inert component fixtures in place:** fix real bugs upstream; repair existing component test fixtures that short-circuit before reaching the tested function or branch (for example a missing family, setting, cap, or shadowed setup) before writing any new test.
4. **Close remaining load-bearing paths through component/property/boundary entry points (`AGENTS.md` §12):**
   - Extend an existing component test, bounded-exhaustive check, state-space / seeded-LCG generator, perturbation wall, or compact table rather than adding per-function unit tests or multi-dozen-line hand-rolled fixtures.
   - **Test-bloat stop rule:** measure both prod and test nonblank lines via `git complexity <base> HEAD`. Aim for **net-flat or falling total lines** (`prod + tests <= 0`) by shrinking owners and consolidating overlapping example suites via a `commit-r` Suite Consolidation pass. Adding `> ~25` test lines for one owner — or adding markedly more test lines than prod lines removed — signals returning to step 2.
   - Never kill a mutant or hit a function by pinning incidental prose, hashes, cursors, or independent row order, and never bypass `no-module-mocking` or `tree/no-test-only-export`.
5. **Answer genuine boundary exemptions sparingly:**
   - **Depth 1 (`answered-reach.tsv`):** record only exact `(path, name)` rows with `spawn-boundary`, `live-only`, or `os-only` and a concrete `reason` naming the verifying test or live boundary — never excuse dead code or untested pure folds. Prune stale and redundant rows promptly.
   - **Depth 2 (`answered-survivors.tsv`, `<= 10%` of pass survivors):** `mutate.ts report --before <pass.jsonl>` fails above 10% answered. Accepts `equivalent` (proved identical on all reachable inputs) and `presentation` / `unit-only` (only after verifying deletion/folding is worse). Prune rows whose source line changed or vanished (`test/commit-r-mutate.test.ts` enforces zero stale rows here, `test/reach.test.ts` for the Depth 1 ledger).
6. **Prove alignment & report whole-surface yield:** rerun `reach.ts` and targeted mutant IDs (`survivors.ids.txt`) verifying `0` unexpected `unentered` functions, `0` stale ledger rows, and `killed` with zero `unread`, then run `bun fmt`, `typecheck`, `lint -- --strict`, `bun tools/loc/source-policy.ts`, `simplify -- --gate`, and `git complexity <base> HEAD`. Report denominators: functions entered (`entered/checkable`), answered rows, survivors read, owners/adjacent components rewritten via `commit-r`, net prod lines, net test lines, defects fixed, and rows answered or pruned.

## What to keep vs what to skip

Judge every survivor on whether a real failure mode, simplification, or missing contract stands behind it.

### Keep and fix (high-yield classes)

- **Inert component fixtures:** fix existing fixtures that silently bypass the branch they were written to test before writing any new test — for example a missing `task.gate`, `setting`, or `solves` dropping a report, a timestamp computed once outside a retry callback expiring a wait window before Attempt 2, a single-task baseline collapsing within-task vs cross-task span checks, or valid UTF-8 bytes masquerading as a binary file.
- **Delete-first production simplifications:** replace coupled nullable fields (`report | null` + `reported | null`) with a discriminated union; replace once-only counters (`>= 1` / `+= 1`) with booleans; remove redundant defaults/branches already owned by callees or callers (`?? default` when callee defaults, `upTo = events.length - 1` → `events.length`, `xs.length > 0 ? fn(xs) : []` when `fn([])` returns `[]`, `workspace ? [] : undefined` when verifier treats both identically, `let stop = false` → direct `break`, `raw !== 0` on `Math.sign(0)` products); collapse duplicate sibling helpers and parallel-array indexing (`differences[at] ?? 0`).
- **Unexercised modes, security boundaries, and recovery paths:** close real behavioural gaps on new contract/execution modes not yet wired through downstream seats (such as plain-workspace rejection auditing), OS/sandbox validators (invalid env names or NUL bytes, escaping paths), crash-resume guards (skipping Stage 1 screening once Stage 2 solves exist), exact protocol/cap/tolerance edges (`TIE_TOLERANCE`, `24_000`-byte preview caps, `maxChars`, child exit/throw/missing-check/timeout reaping), and §6 protocol defaults pinned once in the measured-constants table.
- **Infinite-loop `unread` loop shapes:** split `for (...; i < len && going(); ...)` into `for (...; i < len; ...) { if (!going()) break; ... }` so `&& -> ||` fails fast instead of hanging until `--timeout`.
- **Lean fixture reuse:** share one `runCase` / `setup` helper across related checks, settle already-built logs in place (2–3 lines) instead of duplicating synthetic logs across suites, and fold multi-case fault checks into compact `for (const [...] of [...])` tables.

### Skip (do not chase, distort code for, or re-run)

- **Algebraic or De Morgan shuffles:** never rewrite clear boolean logic (`!(a && b)` ↔ `!a || !b`, `flatMap` gymnastics) merely to dodge a mutation operator; simplify only when the code gets genuinely cleaner and narrower.
- **Incidental prose and error-string pinning:** never assert model-facing wording, display headers, or diagnostic copy solely to kill a mutant (`AGENTS.md` §12); assert prompt/staging output only where it encodes a structural contract or Rule 3 wall.
- **Equivalent mutations** need a proof on reachable inputs. For example, a comparison start and a promotion occupy different log indices. Similar output, a small numerical difference or the cost of a fixture does not establish equivalence. Try a recorded boundary, fake host, provider replay or injected clock before calling a path live-only. Test counts, limits and identifiers when they change a decision.
- **Already-swept or untouched chunks:** skip files outside the diff and chunks already confirmed clean; verify edits strictly with `--only` on surviving/modified lines.

## Routing patterns & `commit-r` step 5

| Pattern | Route |
| --- | --- |
| `0`-hit function from `reach.ts` with no live caller or speculative guard | [simplify](../simplify/SKILL.md) (`H1`/`H7`/`H8`): delete or inline into caller |
| `0`-hit function on a live feature or error path | Repair inert component fixture or widen existing component/property test through public entry point |
| `0`-hit function behind a spawned child boundary or live provider | Record exact `(path, name)` in `answered-reach.tsv` (`spawn-boundary` or `live-only`) citing its verifying test |
| Dense survivor cluster (`>= 5` in one fn, `>= 10` or at least two covering `>= 20%` of all mutants in one file) or repeated shape across siblings | [commit-r](../commit-r/SKILL.md): Owner Rewrite of full owner + adjacent prod components before touching tests |
| Test additions outpacing prod cuts (`test +lines >> prod -lines` or `> ~25` lines/owner) | [commit-r](../commit-r/SKILL.md) Owner Rewrite + Suite Consolidation: simplify owner and fold overlapping example fixtures into E2E/space/table checks |
| Hand-rolled comparator, list formatter, reverse index loop, or `-1` sentinel | [simplify](../simplify/SKILL.md) (`H3`/`H7`): adopt native primitive (`localeCompare`, `Intl.ListFormat`, `.toReversed()`, `number \| null`, `slice(since)`) |
| Redundant `A \|\| B`, unreached `?? default`, or already-validated seam | [simplify](../simplify/SKILL.md): delete guard or narrow the type |
| Presentation survivors inside a decision owner | [commit-r](../commit-r/SKILL.md): separate pure fold from prose |
| `swap rows` in decision table | [promotion-tuner](../promotion-tuner/SKILL.md): check reachability; pin precedence only if order decides |

- **Comparative (`--old`; `commit-r` Suite Consolidation):** run `old`, `new`, `kept` suites on `<copy>` with old tests restored. **`> 15%` unexplained `O-` survivors or any `unread` halts the pass.**
- **Solo (`commit-r` Owner Rewrite):** run untouched E2E/component + kept suites after L1 (`reach.ts`) reaches `0` unentered; close decision/wall/refusal survivors delete-first.
- **Skip `mutate.ts`** on pure low-importance amputations (keep fast L1 `reach.ts --diff`).

## Rot & process hygiene

- **Stale IDs & ledger rows:** mutant IDs encode `<file>:<sourceOffset>:<label>` (TypeScript UTF-16 offsets); edits above a line shift IDs (`stale --only IDs` warning → rerun on current tree). Each `answered-survivors.tsv` row must match a generated mutant on the stated source line. Name the exact operator and a reason. Each row must identify one site. Wildcards and duplicate entries fail.
- **Execution:** `mutate.ts` runs mutants across the fleet (`--fleet`, default in `nightly.ts`) and here across `--local N` disposable clones (default `min(4, cores/2)`), through the check runner's own slots (`tools/runtime/router/slot.ts`): a batch takes free slots of a host and gives them back when it ends. A host with two or more slots keeps one for checks. A host a benchmark holds is skipped. `fleet.ts` streams guided dynamic batches with per-commit clone reuse and cached LCOV baselines so SSH drops or single-host baseline failures requeue immediately onto healthy hosts. A host that cannot join is named with its reason. Verdicts received before a dropped connection count, and that host goes on. One that brings none takes no more. After five minutes a host starts no new mutant and hands its check slot back. Verdicts from a stream that contradicts itself do not. Every host receives the suites that have killed on a file, in this pass or an earlier one, and tries those first. After a commit change the runner checks the owner and test dependencies of every earlier pass, including imports of spawned CLI programs. One unchanged suite that caught the fault suffices. A survivor needs a verdict from every current suite. `nightly.ts` advances `done.json` only after a complete scheduled pass with zero unread mutants and no untested owners. Exit `3` signals open survivors, unread mutants or incomplete coverage.
- **Processes & copies:** Linux places default clones, temporary files and coverage in claimed test scratch. They leave on exit or in the next `runs retire --yes` after a crash. Supply `--clones` to keep copies. Each mutant runs in its own reaped process group (give test children `stdio: "ignore"` and stop them inside the test, since `--bail` skips `afterAll`; never kill by pattern). Initialise `<copy>` as git repo for git/`treeFault` tests, lower multi-minute timeouts on `<copy>`, and use `cp -cRp` clones for filesystem-mutating code.

## When to combine or hand off

| Scenario | Combine with / hand off to |
| --- | --- |
| Dense survivor cluster (`>= 5` in one fn / `>= 10` in one file) or repeated shapes | [commit-r](../commit-r/SKILL.md) (rewrite owner before adding tests) |
| Closing single survivors or 0-hit dead branches structurally (`H1`/`H3`/`H6`/`H7`) | [simplify](../simplify/SKILL.md) |
| Checking reachability or precedence of decision-table `swap rows` survivors | [promotion-tuner](../promotion-tuner/SKILL.md) |
| Proving a behavioural change alongside mutation checks before live spend | [try-before-launch](../try-before-launch/SKILL.md) |
| Running full preflight, policy, and gate verification after closing survivors | [repository-practice](../repository-practice/SKILL.md) |
