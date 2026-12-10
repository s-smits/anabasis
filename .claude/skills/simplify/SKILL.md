---
name: simplify
description: "Run `/simplify` before committing: `H1`–`H11` cuts, adjacent-file folds, `not-slop.tsv`, complexity measurement (`git complexity`), and comment ratchet (`ratchet.ts`)."
---

# Simplify, complexity & comments

Repository `/simplify` workflow, complexity instrumentation (`stack-complexity.py` / `git complexity`), and `ana/no-comments` audit (`ratchet.ts`; see [references/complexity-and-comments.md](references/complexity-and-comments.md)). Work inline without touching another session's PR; fix uncovered correctness bugs under task authority and report them separately.

## 1. Route the invocation (and escalate early to `commit-r`)

Scope defaults to named arguments (code, worktree, PR, commit, range, paths) or the working diff against base:

| Request or trigger | Procedure |
| --- | --- |
| `"remove X"` / `"sloppy, find another way"` | Cut the entire strand (step 5); never return a smaller X or wrapper |
| `"too sloppy"` / `"rewrite from scratch"` / `"overkill"` | Escalate directly to [commit-r](../commit-r/SKILL.md) (no separate `/simplify` pass after squash) |
| `"why do we even need X?"` / `"one layer higher"` | Name the owning abstraction first; revert leaf patches and fix the single shared layer |
| `"is it simple enough?"` / `"git complexity"` | Measure with `stack-complexity.py --per-file` and give a read-only verdict first |
| `"consolidate files"` / `"merge adjacent modules"` | Run step 3's adjacent-file fold check (`H8`); escalate cross-compartment rewrites to `commit-r` |
| Comment cleanup / `ana/no-comments` ratchet | Audit categories & tighten `tools/oxlint/comment-ratchet.tsv` via `ratchet.ts` ([complexity-and-comments.md](references/complexity-and-comments.md)) |
| Bare `/simplify` on own diff or PR | Read the diff as if a colleague wrote it; apply steps 2–6 |
| Mutation survivor / cold function ([test-code-alignment](../test-code-alignment/SKILL.md)) | Try `H1`, `H6`, and `H7` before adding any test; kill clusters, never pinned wording |

**Self-escalate to `commit-r`** whenever (a) a diff carries `>= 3` interacting patches/workarounds, (b) you are simplifying a hand-rolled adapter or implicit state machine, or (c) local cuts leave total concepts or branches flat because the compartment boundary itself is wrong.

## 2. Run deterministic checks & measure before editing

```sh
bun run lint -- --strict
bun run simplify -- --gate
bun tools/loc/source-policy.ts
python3 .claude/skills/simplify/scripts/stack-complexity.py --per-file <base> HEAD
```

For whole-stack 17-metric comparisons, run `git complexity origin/main HEAD` (`stack-complexity.py --per-file`). Prune stale ledger rows (`bun run not-slop -- prune`) and challenge every existing `not-slop.tsv` answer touching your area.

## 3. Concept map, altitude & structural shapes (`H1`–`H11`)

Read **outside the diff** first (every caller, sibling owners, `git log origin/main..HEAD -- <files>`; fold fixes to your own earlier stack PR into that PR). Run four probes:
1. **Concept inventory:** list every added/kept type, function, export, flag, env knob, file, branch, fallback, and prose block.
2. **Revert-to-Minimal Probe:** what is the smallest edit from `<base>` passing behavioural tests? Every extra line must name the invariant or failure mode it prevents.
3. **Upstream primitive check:** verify native flags, env vars, Bun/OS primitives, or installed dependency exports (`pi-*`) before keeping custom glue.
4. **Adjacent-file fold check:** fold sibling files in a touched directory whenever they share one owner/state, form a single-importer or mutual-import seam, fit under 800 nonblank lines, and cross no `source-policy.ts`, Rule 3 wall, or lazy CLI startup boundary.

Evaluate shapes from largest cut to smallest:

| # | Shape | Resolution |
| --- | --- | --- |
| H1 | **Unused or invariant in practice** | Count across callers and `data/runs/`; delete while keeping historical `EVENT_KINDS` |
| H2 | **Generational accretion** (two eras, date-branch, controller patch for weak seat) | Delete superseded stratum or fix at the seat |
| H3 | **Missing upstream/platform primitive** | Delegate to native CLI flag, Bun/OS primitive, `src/meta`, or installed `pi` helper |
| H4 | **Instance-level / low-altitude patch** | Revert leaf edit; fix single owning abstraction |
| H5 | **Prose compensating for fixable code** | Make invalid state unrepresentable in code and delete the prose |
| H6 | **Duplicate reader / scattered implicit state** | Call the owning production fold (`AGENTS.md` §5, rule 12) or one discriminated union |
| H7 | **Guard for unreachable state** | Cite upstream refusal/type invariant + hostile test, then delete guard |
| H8 | **Wrapper reflex & fragmented siblings** | Call owner directly, inline, or fold adjacent file under 800 lines |
| H9 | **Redundant I/O, repeated work, excess memory** | Stream, hoist, lazy-import, symlink read-only trees; reject speculative cache shims |
| H10 | **Test, fixture & execution bloat** | Amputate presentation suites; consolidate high-importance suites via `commit-r` + `mutate.ts` |
| H11 | **Prose & comment bloat** | State once in owner; strip tautologies/stale/excuse comments (`ratchet.ts`) |

**Simplification ladder** (stop at first rung that holds): (1) broken rule-13 chain (`owner → live reader → decision → evidence → hostile test`: delete); (2) handled one layer higher; (3) already owned in repo; (4) upstream/native primitive; (5) one table-driven expression; (6) minimal implementation (~80% outcome in 20–30% of the code).

## 4. Disagreement test, invariants & budgets

- **Disagreement test:** a site stays only on **one verifiable sentence** naming a file, test, log, or `AGENTS.md` rule (`"a test pins it"`, `"touches many files"`, `"just a few lines"` fail). Record retained scan sites via `bun run not-slop -- answer <id> "<reason>"`.
- **Must not cut:** (1) Rule 3 wall byte-identity (`seat-view.ts` + wall tests); (2) typed `null` for unknown; (3) historical `EVENT_KINDS`; (4) code owns conditions / models own content (`AGENTS.md` §2) and rules 4, 5, 7, 8; (5) protected paths (`AGENTS.md` §11).
- **Budgets:** bug fix `<= 5` prod lines, `<= 1` new function, `0` new modules; pure simplification `<= 0` net prod lines. Ceilings: 800 lines/file, 115 lines/fn (`source-policy.json` stays empty). Tighten `comment-ratchet.tsv` via `bun .claude/skills/simplify/scripts/ratchet.ts --write` whenever comments drop.

## 5. Follow the strand & mandatory hostile full-diff audit

Remove or update every field, guard, caller, test, `not-slop.tsv`, `comment-ratchet.tsv`, `answered-survivors.tsv`, and doc path in the same pass. Before committing, read the **entire `git diff <base>`** with fresh eyes against five gates:
1. Any new wrapper, helper, flag, module, or un-folded single-importer sibling (`H8`)?
2. Does every surviving hunk pass the Revert-to-Minimal Probe and Disagreement Test?
3. Did total concepts, files/edges, branches, and net prod lines actually fall?
4. Is any removed strand half-cleaned (orphans, comments, ledger rows)?
5. If patch-on-patch layers remain, stop and escalate to `commit-r`.

## 6. Verify & report

Re-run `git complexity <base> HEAD --per-file`, `bun run runs replay` (on log changes), owning tests, `bun run commit:check`, and `bun run gate`. Lead your report with one sentence on what got simpler + commit SHA, then grouped cuts (`removed` | `folded` | `kept: <sentence>` | `open`), before/after metrics, ledger audit, and any pattern recurring at `>= 3` sites for the lint census.

## When to combine or hand off

| Scenario | Combine with / hand off to |
| --- | --- |
| Escalating `>= 3` interacting patches, implicit state machines, or wrong boundaries | [commit-r](../commit-r/SKILL.md) (full compartment rewrite; skip `/simplify` after squash) |
| Closing surviving mutants structurally (`H1`/`H3`/`H6`/`H7`) before adding tests | [test-code-alignment](../test-code-alignment/SKILL.md) |
| Consolidating or shrinking an entire multi-PR open stack | [consolidate-stack](../consolidate-stack/SKILL.md) + [stack-pr](../stack-pr/SKILL.md) |
| Checking Rule 3 wall parity when simplifying seat or harness files | [design-and-seats](../design-and-seats/SKILL.md) (`seat-view.ts`) |
| Checking source policy, doc limits, and preflight before committing | [repository-practice](../repository-practice/SKILL.md) (`preflight.ts`) |
