---
name: mutation-testing
description: "Run and triage mutation passes (`mutate.ts`, `nightly.ts`, `commit-r` step 8): delete or narrow surviving branches first, close invariant clusters, and cap `answered-survivors.tsv` at <= 10%."
---

# Mutation Testing

Mechanical mutation oracle for high-importance Anabasis owners (`AGENTS.md` §8 rules 12–13, §12; `tools/oxlint/HABITS.md` §12.12). A surviving mutant means no suite noticed the branch — the cheapest kill is usually deleting or narrowing production code, not adding a test.

## Commands

```sh
bun .claude/skills/mutation-testing/scripts/mutate.ts list <copy> <files...>
bun .claude/skills/mutation-testing/scripts/mutate.ts run <copy> <files...> --out <scratch>/kills.jsonl --suites <suites.json> [--fleet] [--only <ids>] --stop-at-kill --timeout 120
bun .claude/skills/mutation-testing/scripts/mutate.ts report <scratch>/kills.jsonl [--old old] [--before <pass.jsonl>] [--survivors]
bun .claude/skills/mutation-testing/scripts/nightly.ts <tree> --state <dir> [--until HH:MM] [--timeout s] [--diff <base>] [--full]
```

Always judge mutants via `mutate.ts run --only` (never hand-edit tokens or layer result files by hand). Sweeps run locally or on the fleet (`repository-practice/references/local-checks.md`), never in GitHub Actions.

## Triage order

1. **Confirm cheaply:** `nightly.ts` selects suites reaching the owner via runtime imports (`gate.ts:within`), direct importers first, fastest first. Rerun older survivors with `--only <ids> --stop-at-kill` on direct suites first, widening only for what still lives. Work diff-scoped survivors before historical ones.
2. **Delete or narrow before testing:** check whether callers or `data/runs/` ever need the surviving branch (`simplify` `H1`, `H6`, `H7`). Delete dead guards, collapse duplicates, narrow types to remove `?? default`, or delegate to upstream primitives. Run owning suites and search real logs before claiming invariance.
3. **Fix live defects & inert fixtures in place:** fix real bugs upstream; repair test fixtures that short-circuit before reaching the tested branch.
4. **Close load-bearing invariants with one check per cluster (`AGENTS.md` §12):** bounded exhaustive, state-space, seeded generator, perturbation wall, or table check; else a live entry-point case. Never kill a mutant by pinning incidental wording, hashes, cursors, or independent row order.
5. **Answer sparingly (`<= 10%` of pass survivors):** `report --before <pass.jsonl>` fails above 10% answered. `answered-survivors.tsv` (`path`, `label`, trimmed `source`, `kind`, `reason`) accepts:
   - `equivalent` (proved identical on all reachable inputs: e.g., `<` vs `<=` on disjoint indices, algebraic identities),
   - `presentation` / `unit-only` (choices — verify deletion/folding is worse first).
   Prune rows whose source line changed or vanished (`test/commit-r-mutate.test.ts` enforces zero stale rows).
6. **Prove kills & report yield:** rerun targeted IDs (`survivors.ids.txt`) verifying `killed` with zero `unread`, then run `bun fmt`, `typecheck`, `lint -- --strict`, `source-policy.ts`, and `simplify -- --gate`. Report denominators: survivors read, prod lines deleted, defects fixed, checks added, and rows answered.

## Routing patterns & `commit-r` step 8

| Pattern | Route |
| --- | --- |
| Redundant `A \|\| B` or already-validated seam | [simplify](../simplify/SKILL.md): delete guard, make invariant unrepresentable |
| Unreached `?? default` | [simplify](../simplify/SKILL.md): narrow the type |
| Presentation survivors inside a decision owner | [commit-r](../commit-r/SKILL.md): separate pure fold from prose |
| `swap rows` in decision table | [promotion-tuner](../promotion-tuner/SKILL.md): check reachability; pin precedence only if order decides |

- **Comparative (`--old`; `commit-r` Test pass / interface-preserving Rewrite):** run `old`, `new`, `kept` suites on `<copy>` with old tests restored. **`> 15%` unexplained `O-` survivors or any `unread` halts the pass.**
- **Solo (interface-changing Rewrite):** run `new` + `kept`, close decision/wall/refusal survivors.
- **Skip** on pure low-importance amputations.

## Rot & process hygiene

- **Stale IDs:** IDs encode `<file>:<byteOffset>:<label>`; edits above a line shift IDs (`stale --only IDs` warning -> rerun on current tree).
- **Placement:** `spread` fans mutants across `checkPlaces` / `fleetPlaces` + `--local N`; each place runs unmutated baseline first (`null` on failing baseline). Verify slots loaded within the first minutes (`stderr` shows skipped places). `nightly.ts` advances `done.json` only at zero `unread`; exit `3` signals open survivors/untested diffs.
- **Processes & copies:** each mutant runs in its own reaped process group (give test children `stdio: "ignore"` and stop them inside the test, since `--bail` skips `afterAll`; never kill by pattern). Initialise `<copy>` as git repo for git/`treeFault` tests, lower multi-minute timeouts on `<copy>`, and use `cp -cRp` clones for filesystem-mutating code.

## Related skills

- [commit-r](../commit-r/SKILL.md) · [simplify](../simplify/SKILL.md) · [promotion-tuner](../promotion-tuner/SKILL.md) · [system-path-simulation](../system-path-simulation/SKILL.md) · [repository-practice](../repository-practice/SKILL.md)
