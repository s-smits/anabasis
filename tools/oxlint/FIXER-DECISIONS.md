# Which rules fix, and which only report

Every `ana`, `anti-slop`, and `implicit-state` rule gates at `error`. **Four carry an autofixer; the rest intentionally report without fixing.**

## Criteria for an autofixer

A fixer must satisfy all four conditions:
1. **Mechanical fact, not design judgement**: one canonical rewrite visible to the rule (no guessing names or contracts).
2. **Wrong fixes fail loudly at the edited line**: compiler errors are acceptable; silent type widening or semantic drift is disqualifying.
3. **Matches established repository idiom**: verified empirically on the tree.
4. **Preserves the prompt for real repair**: never silence a rule while leaving the underlying smell unaddressed.

## The four rules that fix

| Rule | Automated edit | Why mechanical |
| --- | --- | --- |
| `no-hand-rolled-error-render` | routes through `errorMessage` / `asError` | single existing owners |
| `prefer-subpath-import` | relative climb → `#src/...` alias | resolved directly from `package.json` |
| `require-captured-json-runtime` | imports and calls `capturedJsonParse` | single owner and name |
| `require-meta-runtime-import` | redirects 7 `node:` builtins to `src/meta` | one-to-one wrappers only |

## Report-only rules (context unavailable per file)

Each states `no fix` in its source (`test/lint-registry.test.ts` enforces this):

- **Type design (6)**: `no-unproven-unknown-parameter`, `no-unknown-returns`, `no-unknown-type-aliases`, `no-unsafe-dictionary-type`, `no-runtime-typeof`, `require-safety-comment-for-type-assertion`.
- **Structural & boundary invariants (9)**: `no-comments`, `no-side-effect-in-predicate`, `no-hand-rolled-sleep`, `no-hand-read-argv`, `no-react-effect`, `no-lifetime-outside-owner`, `no-module-mocking`, `no-object-parameters`, `no-inline-slop-answer`.
- **Semantic ambiguity (2)**: `no-transposed-argument`, `no-hand-spelled-git`.
- **Implicit-state (3)**: `no-coupled-flags`, `no-marker-file-state`, `no-age-based-lock`.

## Fixable findings cannot use the ledger

Report-only false positives may be answered once in `tools/oxlint/not-slop.tsv`. Fixable rules are rejected by `bun run not-slop` and `bun run lint`: because `--fix` ignores the ledger, any false positive is a bug in the rule itself.
