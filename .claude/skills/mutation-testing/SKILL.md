---
name: mutation-testing
description: "Run and triage mutation passes (`mutate.ts`, `nightly.ts`, `commit-r` step 8): escalate dense survivor clusters to `commit-r` rewrites of full files and adjacent prod components before adding tests, keep test growth net-flat or falling, and cap `answered-survivors.tsv` at <= 10%."
---

# Mutation Testing

Mechanical mutation oracle for high-importance Anabasis owners (`AGENTS.md` §8 rules 12–13, §12; `tools/oxlint/HABITS.md` §12.12). A surviving mutant means no suite noticed the branch — treat survivors primarily as a signal to **rewrite or simplify production owners** (full file and coupled sibling components via [commit-r](../commit-r/SKILL.md)), not to pad unit tests.

## Commands

```sh
bun .claude/skills/mutation-testing/scripts/mutate.ts list <copy> <files...>
bun .claude/skills/mutation-testing/scripts/mutate.ts run <copy> <files...> --out <scratch>/kills.jsonl --suites <suites.json> [--fleet] [--only <ids>] --stop-at-kill --timeout 120
bun .claude/skills/mutation-testing/scripts/mutate.ts report <scratch>/kills.jsonl [--old old] [--before <pass.jsonl>] [--survivors]
bun .claude/skills/mutation-testing/scripts/nightly.ts <tree> --state <dir> [--until HH:MM] [--timeout s] [--diff <base>] [--full]
```

Always judge mutants via `mutate.ts run --only` (never hand-edit tokens or layer result files by hand). Sweeps run locally or on idle fleet runners (`repository-practice/references/local-checks.md`), never in GitHub Actions.

## Scoping and running fleet sweeps

- **Wait out active stack churn:** do not run a multi-hour diff sweep while a large share of the open stack is actively being rewritten; rebase onto the settled stack top and diff against `origin/main` (`--diff origin/main`).
- **Order core-first:** run core owners before peripheral tooling (`src/kernel/` → `src/campaign/` → `src/audit/` → `src/builder/` → `src/examiner/` → `src/harness/` → `src/solver/` → `src/sandbox/` → `tools/campaign/` → remaining `src/` and `tools/`).
- **Host isolation and CPU caps:** exclude every host running a live campaign (`runs pulse`) so sweeps never contend with paid solves; throttle local workers (`--local 1`, `nice -n 10`) when keeping local CPU below 50%, and hold the nightly lock dir so scheduled sweeps do not collide.
- **Static-import reach gaps:** `nightly.ts` selects suites via static runtime imports (`gate.ts:within`), so modules imported only with `import type` or spawned by path (for example worker scripts) report 0% kills unless mapped explicitly or checked directly with `mutate.ts run --suites`.

## Triage order

1. **Cluster before touching any test:** group all survivors for an owner and its adjacent sibling files together before editing. Rerun older survivors cheaply with `--only <ids> --stop-at-kill` on direct suites first, widening only for what still lives. Work diff-scoped survivors before historical ones.
2. **Escalate dense clusters to proactive [commit-r](../commit-r/SKILL.md) rewrites (full file + adjacent prod components):** when one function holds `>= 5` survivors, one file holds `>= 10` survivors (or `>= 20%` of its diff mutants), or adjacent owners repeat the same surviving shape (hand-rolled loops, comparators, formatters, duplicate spend/state accumulators, `-1` sentinels, layered path patchers, or defensive checks for already-validated seams), **stop adding tests**. Run a `commit-r` pass over the full file and its coupled sibling owners: delete dead strata (`H1`, `H2`), collapse duplicate state/helpers across adjacent files (`H6`, `H8`), narrow types and remove sentinels (`H7`), and replace custom glue with native/upstream primitives (`H3`: `Intl.ListFormat`, `.toReversed()`, `localeCompare`, `Math.max`, `slice(since + 1)`, `pi`/Bun stdlib) so the surviving branches cease to exist structurally.
3. **Fix live defects & inert fixtures in place:** fix real bugs upstream; repair existing test fixtures that short-circuit before reaching the tested branch (for example a missing family, setting, or scale field, or floating-point drift off an exact boundary) before writing any new test.
4. **Close remaining load-bearing invariants under a strict test budget (`AGENTS.md` §12):**
   - Extend an existing bounded-exhaustive, state-space, seeded-generator, perturbation-wall, or compact table check by a few rows rather than adding multi-dozen-line hand-rolled event fixtures.
   - **Test-bloat stop rule:** measure both prod and test nonblank lines via `git complexity <base> HEAD` / `measure.py`. Aim for **net-flat or falling total lines** (`prod + tests <= 0`) by shrinking owners and consolidating overlapping example suites via a `commit-r` Test pass. Adding `> ~25` test lines for one owner — or adding markedly more test lines than prod lines removed — is a signal to return to step 2 and rewrite the owner and adjacent components more cleanly instead.
   - Never kill a mutant by pinning incidental wording, hashes, cursors, or independent row order.
5. **Answer sparingly (`<= 10%` of pass survivors):** `report --before <pass.jsonl>` fails above 10% answered. `answered-survivors.tsv` (`path`, `label`, trimmed `source`, `kind`, `reason`) accepts:
   - `equivalent` (proved identical on all reachable inputs: e.g. `<` vs `<=` on disjoint event indices, algebraic identities),
   - `presentation` / `unit-only` (choices — verify deletion/folding is worse first).
   Prune rows whose source line changed or vanished (`test/commit-r-mutate.test.ts` enforces zero stale rows).
6. **Prove kills & report whole-surface yield:** rerun targeted IDs (`survivors.ids.txt`) verifying `killed` with zero `unread`, then run `bun fmt`, `typecheck`, `lint -- --strict`, `source-policy.ts`, `simplify -- --gate`, and `git complexity <base> HEAD`. Report denominators: survivors read, owners/adjacent components rewritten via `commit-r`, net prod lines, net test lines, defects fixed, and rows answered or pruned.

## Routing patterns & `commit-r` step 8

| Pattern | Route |
| --- | --- |
| Dense cluster (`>= 5` in one fn, `>= 10` or `>= 20%` in one file) or repeated shape across sibling files | [commit-r](../commit-r/SKILL.md): rewrite full owner + adjacent prod components so branches vanish before touching tests |
| Test additions outpacing prod cuts (`test +lines >> prod -lines` or `> ~25` lines/owner) | [commit-r](../commit-r/SKILL.md) Rewrite + Test pass: simplify owner and fold overlapping example fixtures into space/table checks |
| Hand-rolled comparator, list formatter, reverse index loop, or `-1` sentinel | [simplify](../simplify/SKILL.md) (`H3`/`H7`): adopt native primitive (`localeCompare`, `Intl.ListFormat`, `.toReversed()`, `number \| null`, `slice(since + 1)`) |
| Redundant `A \|\| B` or already-validated seam | [simplify](../simplify/SKILL.md): delete guard, make invariant unrepresentable |
| Unreached `?? default` | [simplify](../simplify/SKILL.md): narrow the type |
| Presentation survivors inside a decision owner | [commit-r](../commit-r/SKILL.md): separate pure fold from prose |
| `swap rows` in decision table | [promotion-tuner](../promotion-tuner/SKILL.md): check reachability; pin precedence only if order decides |

- **Comparative (`--old`; `commit-r` Test pass / interface-preserving Rewrite):** run `old`, `new`, `kept` suites on `<copy>` with old tests restored. **`> 15%` unexplained `O-` survivors or any `unread` halts the pass.**
- **Solo (interface-changing Rewrite):** run `new` + `kept`, close decision/wall/refusal survivors.
- **Skip** on pure low-importance amputations.

## Rot & process hygiene

- **Stale IDs:** IDs encode `<file>:<byteOffset>:<label>`; edits above a line shift IDs (`stale --only IDs` warning → rerun on current tree).
- **Placement:** `spread` fans mutants across `checkPlaces` / `fleetPlaces` + `--local N`; each place runs unmutated baseline first (`null` on failing baseline, short-circuiting immediately on `"elsewhere"` / `NO_VERDICT`). Verify slots loaded within the first minutes (`stderr` shows skipped places). `nightly.ts` advances `done.json` only at zero `unread`; exit `3` signals open survivors/untested diffs.
- **Processes & copies:** each mutant runs in its own reaped process group (give test children `stdio: "ignore"` and stop them inside the test, since `--bail` skips `afterAll`; never kill by pattern). Initialise `<copy>` as git repo for git/`treeFault` tests, lower multi-minute timeouts on `<copy>`, and use `cp -cRp` clones for filesystem-mutating code.

## Related skills

- [commit-r](../commit-r/SKILL.md) · [simplify](../simplify/SKILL.md) · [promotion-tuner](../promotion-tuner/SKILL.md) · [system-path-simulation](../system-path-simulation/SKILL.md) · [repository-practice](../repository-practice/SKILL.md)
