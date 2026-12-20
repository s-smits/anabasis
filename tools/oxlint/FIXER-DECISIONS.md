# Which rules fix, and which only report

Every `ana` and `anti-slop` rule gates at `error`. **Five carry an autofixer; the rest intentionally report without fixing.**

## Criteria for an autofixer

A fixer must satisfy all four conditions:
1. **Mechanical fact, not design judgement**: one canonical rewrite visible to the rule (no guessing names or contracts).
2. **Wrong fixes fail loudly at the edited line**: compiler errors are acceptable; silent type widening or semantic drift is disqualifying.
3. **Matches established repository idiom**: verified empirically on the tree.
4. **Preserves the prompt for real repair**: never silence a rule while leaving the underlying smell unaddressed.

## The five rules that fix

| Rule | Automated edit | Why mechanical |
| --- | --- | --- |
| `no-hand-rolled-error-render` | routes through `errorMessage` / `asError` | single existing owners |
| `no-hand-rolled-json-narrow` | `isString`/`isNumber`/`isRecord` null ternary → `asString`/`asNumber`/`asRecord` | single existing owners for `JsonValue`/`unknown` narrowing |
| `prefer-subpath-import` | relative climb → `#src/...` alias | resolved directly from `package.json` `imports` / `tsconfig.json` `paths` |
| `require-captured-json-runtime` | imports and calls `capturedJsonParse` / `capturedJsonStringify` | single owner and name |
| `require-meta-runtime-import` | redirects 7 `node:` builtins to `src/meta` | one-to-one wrappers only |

## Report-only rules (context unavailable per file)

Each states `no fix` in its source (`test/lint-registry.test.ts` enforces this):

- **Type design (6)**: `no-unproven-unknown-parameter`, `no-unknown-returns`, `no-unknown-type-aliases`, `no-unsafe-dictionary-type`, `no-runtime-typeof`, `require-safety-comment-for-type-assertion`.
- **Structural & boundary invariants (14)**: `no-comments`, `no-focused-or-skipped-test`, `no-math-random`, `no-short-circuited-await`, `no-side-effect-in-predicate`, `no-hand-rolled-sleep`, `no-timed-test-sentinel`, `no-hand-read-argv`, `no-react-effect`, `no-lifetime-outside-owner`, `no-module-mocking`, `no-object-parameters`, `no-inline-slop-answer`, `require-abort-race-guard`.
- **Semantic ambiguity (2)**: `no-transposed-argument`, `no-hand-spelled-git`.

## Fixable findings cannot use the ledger

Report-only false positives may be answered once in `tools/oxlint/not-slop.tsv`. Fixable rules are rejected by `bun run not-slop` and `bun run lint`: because `--fix` ignores the ledger, any false positive is a bug in the rule itself.
