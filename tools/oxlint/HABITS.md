# Code that passes the first time

Expands `AGENTS.md` §12. Read before editing code; write idiomatic code from the start so strict lint passes cleanly on the first run.

## 12.1 Compiler and formatter

- TypeScript: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noUnusedLocals`, `noUnusedParameters`, ES2025 + `NodeNext`.
- Include `.ts` on relative and subpath imports. Inside `src` and `vendor`, use relative imports; elsewhere, imports climbing ≥3 levels use `#src/...`, `#tools/...`, `#skills/...` (`package.json`), while 1–2 levels stay relative.
- Biome formats with 2 spaces, 110-char width, double quotes. Run `bun fmt` (or `bun fmt <paths>`); never format manually or run Bun's built-in formatter.
- `bun run typecheck` (`bun check`) covers `src`, `tools`, `vendor`, `test`, `studies`, `.claude` (including skill scripts tested by `test/skill-scripts.test.ts` and `test/meta-cli.test.ts`).

## 12.2 How lint runs

`bun run lint` runs type-aware Oxlint across `src`, `tools`, `vendor`, `test`, `packages`, `.claude` and `studies` (`--deny-warnings`, `--report-unused-disable-directives`; `packages/ui` runs once `bun run ui:deps` is installed). Three local plugins run alongside built-ins: `ana`, `anti-slop`, and `implicit-state`.

- **Always run strict mode**: `bun run lint -- --strict` (or `ANA_LINT_STRICT=1` / `git config ana.lintStrict true`). Plugin findings fail only in strict mode; CI runs strict mode and `main` must stay at zero.
- Extra args forward to Oxlint. Four plugin rules carry `[fix]` autofixers (`--fix`); `tools/oxlint/FIXER-DECISIONS.md` documents why others only report.
- Firing rules print before/after example pairs (`meta.docs.examples`, `TREE_FINDING_EXAMPLES` in `tools/oxlint/tree-findings.ts`, checked by `test/rule-examples.test.ts`).
- **Never disable rules**: add no `"off"` entries in `.oxlintrc.json` and no inline `oxlint-disable` for plugin rules (`ana/no-inline-slop-answer`).
- **Every core rule in scope is explicitly decided** in `.oxlintrc.json` or `tools/oxlint/rules-off.tsv` (`off` with rationale), enforced by `test/lint-registry.test.ts`.
- **False positives** (`tools/oxlint/not-slop-ledger.ts`):

| Category | Response |
| --- | --- |
| Fixable plugin rule | Fix the rule source (ledger rejects fixable rules) |
| Report-only plugin rule or `tree/` scan | Fix the rule, or record `bun run not-slop -- answer <id> "<verifiable reason>"` |
| Core Oxlint rule | Fix the code, or place an explained `oxlint-disable` (unused directives fail) |

Stale ledger rows fail strict lint (for plugin rules) or `bun run simplify -- --gate` (for `tree/` scans); prune with `bun run not-slop -- prune`.

## 12.3 The habits

```ts
// Nullable string/number/boolean are not conditions (typescript/strict-boolean-expressions).
// Plain string, plain number and `Row | undefined` pass as they are.
if (name)      // string | undefined   →  if (hasText(name))        // src/meta/text.ts
if (count)     // number | undefined   →  if ((count ?? 0) !== 0)   // or count !== undefined
if (flag)      // boolean | undefined  →  if (flag === true)
name || "x"    // string | undefined   →  name ?? "x"               // textOr(name, "x") if "" falls back too
if (items.length)              →  if (items.length > 0)     // unicorn/explicit-length-check
if (maybe?.length)             →  if ((maybe?.length ?? 0) > 0)
const n = +text; "" + n; !!x   →  Number(text); String(n); x !== undefined

// Positive case first (unicorn/no-negated-condition, eslint/no-else-return)
if (!ok) { a } else { b }      →  if (ok) { b } else { a }
a !== b ? x : y                →  a === b ? y : x
if (c) { return a } else { return b }   →  if (c) return a;  return b;

// Honest types
x as T                         →  predicate, `satisfies`, or parse; else  // SAFETY: <checked invariant>
value!                         →  guard: if (value === undefined) throw …
typeof x === "string"          →  isString(x)               // src/meta/json-shape.ts
Record<string, unknown>        →  JsonObject, or OpenRecord for open views
function f(input: unknown)     →  declare the type, or prove it in the body
function f(): unknown          →  return the parsed type
function f(options: object)    →  named interface

// Single owners in src/meta
JSON.parse(text)               →  capturedJsonParse(text)   // JsonValue until checked
JSON.stringify(v)              →  capturedJsonStringify(v)
e instanceof Error ? e.message : String(e)   →  errorMessage(e)
throw new Error("x")  in catch →  throw new Error("x", { cause })
import { readFileSync } from "node:fs"       →  same name from src/meta/filesystem.ts
new Promise((r) => setTimeout(r, ms))        →  Bun.sleep(ms), or wait on the condition

// Arrays & promises
xs.map(f).filter(Boolean)      →  xs.flatMap((x) => f(x) ?? [])
xs.filter(p).length > 0        →  xs.some(p)
xs.some((x) => x === "lit")    →  xs.includes("lit")
xs[xs.length - 1]              →  xs.at(-1)
const ys = xs.reverse()        →  const ys = xs.toReversed()
numbers.sort()                 →  numbers.toSorted((a, b) => a - b)   // string[] sorts bare
void promise; promise;         →  await it, return it, or .catch it
xs.forEach(async (x) => …)     →  for (const x of xs) await …   // or Promise.all(xs.map(…))
```

Quick checklist:
- ≤5 params; no `object` params, shadowing, or param reassignment.
- Export only symbols imported elsewhere; write no `v1 || v2` fallback shims (except historical log `EVENT_KINDS`, `AGENTS.md` §5).
- Ceilings: ≤800 nonblank lines/file, ≤115 lines/function.
- Before committing: `bun fmt && bun run typecheck && bun run lint -- --strict`, owning tests, `bun run commit:check` (and `bun tools/loc/source-policy.ts` when changing exports or large files). Before handoff: `bun run simplify`.

## 12.4 The `ana` rules

Test files = `test/` or `*.test.*`.

- **Safety & purity**: `no-side-effect-in-predicate` (no mutation inside `filter`/`find`/`some`/`every`); `no-transposed-argument` (catches swapped/rotated same-file call args); `no-unproven-unknown-parameter` (validate `unknown` params in body via predicate/parser/`errorMessage`).
- **Owners**: `no-hand-rolled-error-render` [fix]; `require-captured-json-runtime` [fix] (`src`); `require-meta-runtime-import` [fix for 7 wrapped builtins; tests/`.claude` exempt]; `no-hand-rolled-sleep`; `no-lifetime-outside-owner` (route process spawn/kill through `stageCommandIsolation` / `killProcessGroup` / `terminateAndReapProcessGroupId`; tests exempt); `no-react-effect` (derive in render, key reset, handlers, `useSyncExternalStore` or `useMountEffect`; tests exempt); `no-inline-slop-answer`; `no-comments` (bans prose comments outside `SAFETY:`, lint directives, empty `catch`, shebangs, and rule `no fix` headers; per-file decreasing ratchet in `tools/oxlint/comment-ratchet.tsv`); `no-hand-spelled-git` and `no-hand-read-argv` (12.7).

## 12.5 The `anti-slop` rules

- `no-object-parameters`, `no-runtime-typeof` (use `src/meta/json-shape.ts`; `typeof x === "undefined"` allowed), `no-unsafe-dictionary-type` (no `Record<string, unknown|any>`), `prefer-subpath-import` [fix].
- `no-unknown-returns` & `no-unknown-type-aliases` (never leak `unknown`/`any` outward; `Set<unknown>`, error `cause`, local input-only types exempt).
- `no-module-mocking`: inject interfaces instead of mocking modules, `spyOn` on imports/globals (`Date`, `Math`, `performance`, `crypto`, `Bun`, `process`, `globalThis`), mutating them, or faking timers (`env`, `exitCode`, `execPath`, `console` allowed).
- `require-safety-comment-for-type-assertion`: place `// SAFETY: <verified invariant>` directly above every `as T` (except `as const`).

## 12.6 Core rules that trip most

- `typescript/strict-boolean-expressions`, `typescript/no-floating-promises` (`ignoreVoid: false`), `typescript/no-misused-promises`, `typescript/no-unsafe-*`, `typescript/no-explicit-any`, `typescript/no-non-null-assertion`, `typescript/switch-exhaustiveness-check` (`default` does not satisfy), `typescript/restrict-template-expressions`, `typescript/require-array-sort-compare` (use `compareCodeUnits` for hashed/recorded strings), `typescript/prefer-nullish-coalescing`, `typescript/only-throw-error`.
- `eslint/preserve-caught-error`, `eslint/max-params` (5), `eslint/no-shadow`, `eslint/no-param-reassign`, `eslint/no-else-return`, `eslint/no-empty` (comment empty `catch`), `eslint/no-implicit-coercion`, `eslint/curly`.
- `unicorn/no-negated-condition`, `unicorn/no-lonely-if`, `unicorn/prefer-at`, `unicorn/no-array-reverse`, `unicorn/prefer-set-has`, `unicorn/explicit-length-check`, `import/no-cycle`.

## 12.7 The owners in `src/meta`

| Concern | Owner | Key exports |
| --- | --- | --- |
| Files / paths / OS | `filesystem.ts`, `path.ts`, `path-containment.ts`, `path-segment.ts`, `os.ts` | `node:fs` surface, `join`, `containsPath`, `isSafePathSegment`, `tmpdir`, `homedir`, `loadavg`, `availableParallelism` |
| Process / subprocess / git | `process.ts`, `subprocess.ts`, `host-tool.ts`, `git.ts` | `runtimeProcess`, `parseArgs`, `capturedSpawn`, `runSync`, `runTextSyncOrThrow`, `killProcessGroup`, `terminateAndReapProcessGroupId`, `hostTool`, `gitOutput`, `gitText`, `gitMaybe`, `repoRoot`, `worktrees` |
| JSON & hashing | `json-runtime.ts`, `json-shape.ts`, `stable-json.ts`, `digest.ts` | `capturedJsonParse`, `parseJsonAs<T>`, `capturedJsonStringify`, `JsonValue`, `JsonObject`, `OpenRecord`, `isString`/`isNumber`/`isBoolean`/`isRecord`/`asRecord`/`isFunction`, `stableJson`, `canonicalJson`, `sameJsonValue`, `hashJsonValue`, `compareCodeUnits`, `sha256`, `sha256OfFile` |
| Errors, keys, text, stats | `runtime-values.ts`, `optional-key.ts`, `text.ts`, `bounded-text.ts`, `tally.ts`, `pool.ts` | `errorMessage`, `asError`, `errorCode`, `keyIfDefined`, `keyIfNotNull`, `keysIf`, `hasText`, `textOr`, `plural`, `boundText`, `countBy`, `median`, `pooled` |

Owner-citing `ana` rules:
- `no-hand-read-argv` → `.claude/skills/main/cli.ts` (`runCommand` in skills; `tools/` uses `parseArgs` from `#src/meta/process.ts`).
- `no-hand-spelled-git` → `src/meta/git.ts` (skills, `src`, `tools/runs`, `tools/campaign`; `tools/runtime` and tests exempt).
- `no-lifetime-outside-owner` → `stageCommandIsolation` (`src/sandbox/isolation.ts`), `killProcessGroup` / `terminateAndReapProcessGroupId` (`src/meta/subprocess.ts`).

If a rule cites a moved owner, update the rule in the same change.

## 12.8 The whole-tree scans

`bun run simplify` runs multi-file dead-code and doc-integrity scans (`tools/oxlint/tree-findings.ts`); `bun run gate` holds unanswered sites at zero (`bun run commit:check` checks changed lines). Answer genuine false positives in the ledger under `tree/<kind>`.

| Kind | Resolution |
| --- | --- |
| `no-unused-module`, `no-test-only-module`, `no-unused-export`, `no-test-only-export` | Delete dead code + test, drop unused `export`, or wire into live path |
| `no-unused-reexport`, `no-superseded-schema-tag` | Delete dead forward or obsolete version branch |
| `no-stale-reference` | Update path (or cite `<sha>:path` for history); document only live settings |

## 12.9 The size policy

`tools/loc/source-policy.ts` enforces ≤800 nonblank lines/file, ≤115 lines/function across `src`, `tools`, `vendor` and `.claude/skills`, `AGENTS.md` ≤24,000 bytes, one-way production→helper dependencies, `.claude/skills/main/` isolation from individual skills, `studies/`, and `test/`, and security layer boundaries (`src/meta/` leaf-only; `check-child.ts` runtime imports restricted to `src/meta/*`; `src/kernel/` and `src/sandbox/` never import seats or `src/campaign/`). `source-policy.json` stays empty, and `bun run commit:check`, `bun run gate` and `ci.yml` all run it. Unused exports across authored roots are enforced by `tree/no-unused-export` (`bun run simplify -- --gate`; `commit:check` checks staged lines). No cyclomatic complexity gate exists in v2.

## 12.10 Per-path overrides

`.oxlintrc.json` has two overrides only: `test/**` (`await-thenable`, see `tools/oxlint/rules-off.tsv`) and `tools/oxlint/anti-slop/**` (`default` in exhaustive switches). Never add or widen overrides.

## 12.11 Tests

- Flat `test/` directory (`bun:test`), named after module or property. Titles state observable behaviour.
- Prefer bounded exhaustive checks (state bound in title) and deterministic LCG generative tests (never `Math.random`) over examples (`AGENTS.md` §12). State in the PR which test or mutant fails on revert.
- No module mocks or fixed sleeps: inject interfaces, sync with `Promise.withResolvers()` or deadline polling; never raise timeouts to hide slow tests.
- Deterministic fake seats live in `test/fixtures/`. Lint rules are calibrated on real diffs and the tree (`test/rule-examples.test.ts`), not per-rule unit tests. Test through live entry points to avoid `tree/no-test-only-export`.

## 12.12 Adding or changing a lint rule

- Name rules `no-`, `prefer-`, `require-` or `max-` (same for `tree/`) after the smell, not the mechanism.
- Place in `tools/oxlint/ana/rules/<name>.ts`, register in `tools/oxlint/ana/index.ts`, `tools/oxlint/plugins.ts` (single registry) and `.oxlintrc.json` (`"error"`), with `meta.docs.examples`. `test/lint-registry.test.ts` checks naming, registration, configs, `FIXER-DECISIONS.md` and docs.
- Head comment states the rejected pattern, exemptions and whether it fixes (`no fix` required when non-fixable). Admit a rule only when every flagged site rewrites cleanly under all other rules; test via `bun run lint -c <config>` (never raw `oxlint`, which omits type-aware mode).

## 12.13 Implicit state

Implicit state machines hide behind coupled booleans, marker files, or file timestamps, letting readers drift. Give every state one typed owner (discriminated union, phase record, or process handle).

- `implicit-state/no-coupled-flags` → replace coupled booleans with a single mode union.
- `implicit-state/no-marker-file-state` → store phase in one record instead of marker-file existence.
- `implicit-state/no-age-based-lock` → check holder liveness (PID, lease, exclusive open) instead of file age.
