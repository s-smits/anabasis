---
name: repository-practice
description: "Check repo rules (`AGENTS.md` §9–14), evidence rungs, protected paths, local/fleet check routing, GitHub Actions budget, and `preflight.ts`."
---

# Repository practice & check placement

Expands `AGENTS.md` §9–14 and governs where checks run (local hooks, fleet router, or `ci.yml`). Source code is authoritative; update diverging references in the same change.

| Area | Reference | What it explains |
| --- | --- | --- |
| 9. Evidence & claims | [references/evidence-and-claims.md](references/evidence-and-claims.md) | Evidence rungs (`planned` → `shown in an outcome`) and claim limits |
| 10. Real-model runs | [references/real-model-runs.md](references/real-model-runs.md) | Nine run conditions, `/goal`, macOS/Linux OS sandboxes, seat roots, network |
| 11. Working in repo | [references/working-in-the-repository.md](references/working-in-the-repository.md) | Commands, hooks, protected paths, PR labels, reviews, subagents |
| 11. Checks & CI | [references/local-checks.md](references/local-checks.md) | Local vs fleet router (`ANA_CHECK_HOST`) vs `ci.yml` (<\$100/mo budget) |
| 12–13. Code & writing | [references/code-and-writing.md](references/code-and-writing.md) | Strict linting, dependency direction, space-based tests, prose rules |
| 14. Terms & map | [references/terms-and-map.md](references/terms-and-map.md) | Canonical terminology, seed definition, and directory ownership |

Read `tools/oxlint/HABITS.md` in full before writing code.

## Scripts

```sh
bun .claude/skills/repository-practice/scripts/preflight.ts [--base <rev> | --commit <rev>] [--stack]
bun tools/loc/source-policy.ts
```

- **`preflight.ts`** (`test/repository-practice-script.test.ts`): inspects working tree, `--base`, or `--commit` and reports doc-only status (`DOCUMENTATION`), one-hop `nearbyTests`, `ui:gate` need, touched `moments.ts` obligations (Rule 3 wall, historical replay, rehearsal, cross-OS check), `source-policy.ts` length limits (`800` lines/file, `115` lines/fn), §13 prose findings, hook/worktree readiness (`treeFault`), `--stack` position, and suggested `importance:` + category labels. Read-only; `bun run commit:check` and `bun run gate` perform actual validation.
- **`tools/loc/source-policy.ts`** owns one-way import direction enforcement across production (`src/`, `vendor/`, `packages/`, `tools/` outside `tools/wri/`) and `.claude/skills/main/`.
- **Actions budget**: inspect with `gh run list --limit 40` before and after any check-relocation change (budget: 1 `ci.yml` run per stack landing, under \$100/month; see [references/local-checks.md](references/local-checks.md)).

## When to combine or hand off

| Scenario | Combine with / hand off to |
| --- | --- |
| Branching, pushing, restacking, sanitizing, or writing release notes | [stack-pr](../stack-pr/SKILL.md) (`stack.ts`, `bun run land`) |
| Shrinking an open stack or folding multi-PR churn before landing | [consolidate-stack](../consolidate-stack/SKILL.md) (`analyze.ts`, `republish.ts`) |
| Running pre-commit simplification, complexity checks, or comment ratchets | [simplify](../simplify/SKILL.md) or [commit-r](../commit-r/SKILL.md) → [test-code-alignment](../test-code-alignment/SKILL.md) |
| `preflight.ts` flags a seat/wall surface (`seat-view.ts` required) | [design-and-seats](../design-and-seats/SKILL.md) |
| `preflight.ts` flags scoring/log replay or live-run checks | [comparison-reading](../comparison-reading/SKILL.md) + [run-management](../run-management/SKILL.md) + [campaign-checkup](../campaign-checkup/SKILL.md) |
