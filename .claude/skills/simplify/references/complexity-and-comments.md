# Complexity measurement & comment ratchet

Measurement instruments and comment-hygiene automation owned by [simplify](../SKILL.md). Measure before and after with identical commands and report both in the PR body (metrics price structural surface area, not decision value, `AGENTS.md` rule 13). Re-run `bun run hooks:install` after updating `package.json` so `git complexity` points to `.claude/skills/simplify/scripts/stack-complexity.py`.

## 1. Whole-stack complexity (`stack-complexity.py` / `git complexity`)

```sh
git complexity                              # HEAD vs parent (alias from `bun run hooks:install`)
git complexity <base> <head>                # two revisions or a stack
python3 .claude/skills/simplify/scripts/stack-complexity.py origin/main HEAD
python3 .claude/skills/simplify/scripts/stack-complexity.py origin/main '#<bottom>' '#<top>'
python3 .claude/skills/simplify/scripts/stack-complexity.py --repo /abs/worktree --per-file origin/main HEAD
```

Measures 17 metrics across `src`, `tools`, `packages`, `.claude/skills` (excluding `test`, generated, `vendor`):
- **Size:** source files, nonblank source & test lines.
- **Branching:** lexical decision points (`if`/`for`/`while`/`case`/`catch`/`&&`/`||`/`??`/`?.`/`:?`) and per-100-lines density (advisory; no CI branch-count gate, `HABITS.md` §12.10).
- **Coupling & interface (lexical):** import edges, mean fan-out, hubs (`>= 90th` pct), max fan-in, exports, optional `?:` fields, `>= 5`-param signatures.
- **Rules & prose (regex proxies):** refusal codes, env knobs, `not-slop.tsv` rows, `copiedFileLimits`, prompt literal bytes (`PROMPT_FILES`).

Always fetch first and compare against `origin/main` (merge-base default; `--literal-base` for exact tips).

## 2. Single-diff budgets & per-function branches (`measure.py`, `scope.sh`)

```sh
python3 .claude/skills/simplify/scripts/measure.py --base <pre-change ref> [-C <worktree>]
.claude/skills/simplify/scripts/scope.sh [<PR#>|<commit>|<a..b>|<paths>] -C <worktree> -o <scope.diff>
python3 .claude/skills/simplify/scripts/measure.py --diff <scope.diff> --base <pre-change ref> -C <worktree>
```

Reports ranked per-function cyclomatic complexity (via `oxlint`; advisory `--complexity 21`, ceilings 115 lines/fn and 800/file), export caller counts (`UNUSED`/`one-caller`), **budget** (net prod/test lines, added/deleted files, net functions, new imports), and added 3-line duplicates (`repeats`). Evaluate prompt/doc changes as delivered to the consuming seat (`AGENTS.md` §2, §13); never trade an `AGENTS.md` §8 rule for lower metrics.

## 3. Comment audit & ratchet (`ana/no-comments`, `ratchet.ts`)

`ana/no-comments` bans prose comments (`//`, `/* */`, JSDoc) outside machine-enforced markers (`SAFETY:`, lint directives, empty `catch` notes, shebangs, and `no fix` headers in `tools/oxlint/*/rules/*.ts`). Files absent from `tools/oxlint/comment-ratchet.tsv` stay locked at zero; listed files carry a per-file ceiling that strict lint rejects both when exceeded and when left stale after deletions.

```sh
bun .claude/skills/simplify/scripts/ratchet.ts                       # remaining comments across tree
bun .claude/skills/simplify/scripts/ratchet.ts --list <prefix>       # inspect non-exempt comments
bun .claude/skills/simplify/scripts/ratchet.ts --strip <prefix> [--yes] # dry-run or strip + tighten
bun .claude/skills/simplify/scripts/ratchet.ts --write               # tighten ratchet after manual edits
```

Classify every audited comment against the code (`git grep` every cited symbol/flag; skip `vendor/`):

| Category | Definition | Action |
| --- | --- | --- |
| **Tautology** | Repeats symbol name, type, or adjacent code | Delete |
| **Stale** | Cites retired versions, v1 history, or deleted files | Delete |
| **Excuse** | Justifies a hack, private mirror, or shim | Delete; log actionable item in `docs/backlog/comment-excuses.md` |
| **Drifted** | Real non-code reason with stale symbol/flag names | Tighten accurately in place |
| **Decision Record** | Non-obvious architectural, statistical, or wall constraint | Move to `docs/adr/NNNN-<slug>.md` (`docs/adr/README.md`) and delete inline |

Never delete machine-enforced comments (`SAFETY:`, lint directives, empty `catch` notes, shebangs, or `no fix` headers). Collapse multi-line `// SAFETY:` comments onto one line. `ratchet.ts --write` refuses to raise any existing ceiling. After stripping comments, run `bun fmt <prefix>`, run `bun tools/loc/source-policy.ts` and drop any `export` whose sole remaining mention was inside a deleted comment, keep ADRs and backlog entries free of stale backticked paths (`tree/no-stale-reference`), and verify `bun run typecheck && bun run lint -- --strict` plus `bun run test -- test/lint-registry.test.ts test/rule-examples.test.ts`.
