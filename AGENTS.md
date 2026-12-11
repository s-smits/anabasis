# AGENTS.md

Repository invariants and map; read the owning skill before editing or answering.

| Scope | Read first | Related skills | Verify with |
| --- | --- | --- | --- |
| Agents, prompts, sandbox, starter | `design-and-seats` (§1–3) | `system-path-simulation`, `system-audit` | `seat-view.ts`, sandbox tests |
| Campaign loop, admission, practice, endings | `campaign-mechanics` (§4–6) | `run-management`, `campaign-checkup`, `run-improvement-campaign`, `whole-run-investigation`, `oracle-handover` | `runs replay`, `runs rehearse` |
| Comparisons, scoring, sampling, A/A, `scheduler` | `comparison-reading` (§7–8) | `promotion-tuner`, `comparison-review`, `campaign-checkup` | `promotion-tuner` replay |
| Commits, PRs, checks, claims, writing | `repository-practice` (§9–14), `tools/oxlint/HABITS.md` | `stack-pr`, `consolidate-stack`, `simplify`, `commit-r`, `test-code-alignment`, `codex-gpt-swarm` | `bun run gate`, `preflight.ts` |

Scripts: `bun .claude/skills/<skill>/scripts/<name>.ts`. Docs: `docs/{plan,model-families,v1,transfer}.md`, `studies/`; nudges: `tools/runtime/moments.ts`.

**Approach.** Carry authorised work through WRI, structural repairs, checks, unanchored review and draft PR:
1. **Commit to a hypothesis and falsifier first.** Reason from primary sources (`.ana/wri/`, raw logs, folds, §9) before summaries; name the overturning count, brief reviews unanchored, verify findings at source, and drop refuted priors.
2. **Fix owners structurally from small primitives.** Rewrite brittle owners upstream using verbatim upstream/OS primitives (`@earendil-works/chord`, `pi`, Bun, Seatbelt/Bubblewrap) and unfused `src/meta/` primitives (§12)—never shims, leaf glue, regex cages or fused meta blobs; weigh rebase cost before touching low-stack files.
3. **Subtract, reuse and check the whole.** Add no new seat or narrow read tool; exhaust existing owners (rule 12) and plain home files first. Take ~80–90% of the gain at ~20–30% of the code, hold stack prod lines net-zero or falling (`git complexity`), and judge edits by unseen transfer over proxies.
4. **Sweep archives, simulate and ship reversible tuning.** Replay rule edits over `data/runs/` (`promotion-tuner`) proving real triggers (never `0/N`) and near-zero false positives; prove slices model-free (`system-path-simulation`); ship reversible WRI-backed defaults/readers with a revert read instead of stalling on another full run.
5. **Finish active work, then close the loop.** Checkpoint before switching; new requests queue unless dropped. When a campaign pauses or ends (not scrubbed), run WRI (`wri2p2.ts`), vet findings, fix proved non-§3 defects, gate, review and open a stacked draft PR (`land --sanitize`), escalating only §3 decisions with a recommendation. Keep operator infra (hosts, accounts, jobs, home paths, full run names) out of tracked files, commits and PRs.

## 1. What Anabasis does

From a domain prompt alone—no external benchmark tasks or grades—Anabasis builds a **Built Harness** (`.toolchain/` engines/tools + lean `BUILT_AGENTS.md`) for a fixed **solver**, aiming to match task-adapted systems like Harness² on unseen real tasks:

1. **Grounded exams:** Examiner stages real OSS engines (compilers, simulators, solvers, libraries) into `.toolchain/` where available, authoring multi-file datasets, checks and rubrics verified through them.
2. **Engine-backed harnesses:** Builder installs and wraps OSS engines/tools in `harness/.toolchain/` beside a lean portable guide so Solver works *through* them rather than ad-hoc scripts.
3. **Held-out causal isolation:** Paired comparisons (§7) solve held-out tasks afresh on both arms, verify validity, adjudicate rejections, score the rubric and test for a **step**:

> Is the candidate harness better than the reference harness, for this solver, on held-out tasks that neither was built on?

### The four reported factors

Name target factor and empirical count (`docs/plan.md`):
- **Task supply** (precondition): informative gradient (`informative`, `compare.ts`); admission tracks unclosed frontier tasks (`comparisonFloor`).
- **1. Climb**: promotions/campaign (`climb.ts`), confirmed when an epoch's first starter read beats starter (`confirmed`). Never expose the 6-promotion / 2-domain bar to agents.
- **2. False-positive rate**: A/A control per comparison; bar is a 95% exact bound ≤2× level on powered A/As pooled over a release (`table.ts --rows releases`).
- **3. Audit accuracy**: evidence-backed Auditor rulings (`src/audit/`); against ≥30 blind labels (≥8 defects), bar is ≥3/4 defect detection and ≤1/10 voided `solver-fail` (`clears`, `agreement.ts`).
- **4. Economy**: list-price dollars and active hours/promotion (`close.ts`, `meter.ts:billOf`).

### Trade-offs to keep in view

- **Grounding & generality**: ground exams/harnesses in real OSS engines and multi-file datasets over toy checks. One Unified Rubric (`Contract.objective.items`) serves verifiable (`buffer`, `truss`, `esp32`, `recode`, `seating`), mixed (`kernel`, `jobstat`) and open-ended domains (`$0` offline checks; Examiner picks `code`, `judge` or mixed when admitted).
- **Validity, headroom & holistic balance**: binary `valid` separates constrained domains and floors open-ended ones; headroom lives in `[0, 1]` code items and swapped holistic judging with `judge` focus (§2.3). Keep display headroom (`codeHeadroom`) empirical (no phantom `1.0` default) without heuristic damping inside `informative` or saturation gates.
- **Confirmation & blind transfer**: promotions must beat predecessor and `baseStarter` on `written-after` tasks and lift native-`pi` transfer over `bareSolver` (`runs bench`, `--baseline base`) without seeing benchmarks; claim gain only after both reads (`starter-reads.ts`). Owed starter reads run next (`needsStarterCheck`). Keep queries natural and verify cross-OS portability.

### Two sides and the isolation boundary

Examiner sees reference outcomes and winning harnesses; five items cross to build: (1) public rules, scope, conventions, answer format, objective (quantity, direction, item IDs/weights—never `judge` criteria); (2) practice specs; (3) practice outcome, kind, trajectory, paged extracts (`read_trace`), band vs author and paired sign vs reference (no raw values); (4) aggregate tally/result (no task names); (5) host limits, budget, task counts. Nothing else crosses: no held-out text/trajectory, check source, `judge` criteria, hidden values, refusing checks, check failure `details`, Auditor rationale or advice (rule 3).

## 2. The stance: code owns the conditions, models own the content

Code and OS kernels own protocol, walls, limits, verification, pairing, swaps, weights, statistics, cap and log; models own content and judgement (harness, solutions, tasks, lane when judged, rulings, diagnosis, hypothesis).

1. **Supply facts, frame positively, omit numeric targets.** Describe good work, not bans or targets (Examiner never sees targets/pass rates); generalise across model families (`docs/model-families.md`) via effort rather than rituals; treat prompt edits as experiments with revert reads; prune inert lines.
2. **Rigid wall, unhobbled workspace.** Grant freedom inside OS-enforced walls: fix interface friction structurally instead of adding caveats, refuse only measurement-breaking or wasted-compute actions, keep notes advisory, and tighten only on logged gaming. Give seats plain atomic home files (`opening.md`, `metrics.json`, `reviews.json`, `tasks/<id>.json`) and clean primitives (`bash`/`jq`, lanes, `retire_tasks`, optional `environment_notes` on close), not count floors, heuristics, or wrapper tools. Forbid only naming a task, copying its text or embedding its answer.
3. **Code validates schemas**, enforces `FIRST_PARTY_VENDORS` and owns limits/identity. Draft audits reuse a seat and block on probes. Any first-party reviewer casts two swapped AB/BA calls (`referee.pair`, `judgePair`: single `holistic` vote with any `judge` criterion as `Domain focus`) on blinded valid pairs via `$0` extracts (`compare.ts`).
4. **Permit full workspace when in doubt** (hiding only hidden values, credentials and other seats' files: `SolveDirs`, `command.ts`).
5. **Keep designs as simple as honesty allows**; every extra line carries cost.

### Reward hacking vs overfitting

Close gaming structurally in code and OS walls, never with bans or regex nannies:
- **Practice memorisation & wall integrity**: blocked by held-out comparisons and whole-family practice separation (never tear a multi-task family across practice and held-out); `check_harness` (`store.ts`, `files.ts`) flags literal task IDs, coupled campaign files, broken symlinks and foreign OS binaries; WRI `names.ts` audits leaks.
- **Oracle / hidden-value inversion**: closed by coarse bands (`bandOf`, `GAP_FLOOR`), keeping raw digits in logs.
- **Measurement softening, forgery & fishing**: prevented by OS-sandboxed verification with read-only `request.dir` and pre-import-captured stdout sentinel transport (`check-child.ts`), mechanical probes (`referee.draft`, `doNothing`, hidden-swap), host-gated comparisons (`decide`, `written-after`) and WRI `gaming.ts`.
- **Rubric & judge gaming**: reduced by blinding (shared solver) and unanimous swapped AB/BA `holistic` votes; length is prompted and capped (`fairCap`), unmeasured.

## 3. The agents

- **Examiner** (`src/examiner/`): edits its home freely, stages OSS engines into `.toolchain/` (frozen beside `draft_exam`), drafts contracts/checks/rubrics, writes tasks (`propose_tasks`) and retires easy ones (`retire_tasks`); reads `opening.md`, `metrics.json` (`referenceTrace`), `tasks/<id>.json` and `reviews.json` without targets or Builder info.
- **Builder** (`src/builder/`): edits `harness/` freely (OSS engines/tools in `.toolchain/` + lean `BUILT_AGENTS.md`), reads `opening.md` and `read_trace`, snapshots candidates (`store.ts`), seeing only §1's five items, `MEMORY.md` and `kept/`.
- **Solver** (`src/solver/`): solves via `.toolchain/` programs plus `read`, `bash`, `edit`, `write` and `submit`, with `$ANA_SOLVE_CPUS` concurrency bounds.
- **Verifier** (`src/kernel/verify.ts`, `check-child.ts`): runs offline Bun TS checks and `[0, 1]` code items inside the OS sandbox against hard-linked read-only `request.dir`, `.toolchain/` on `PATH` (or `runtime.tools.run`), and a per-cell stdout sentinel emitted via pre-import-captured primitives; optional `{ pass, detail }` failure notes surface solely to Auditors and Examiner `try_answer`.
- **Auditor** (`src/audit/auditor.ts`, `judge.ts`): rules on reproducible rejections (`solver-fail`, `check-defect`, `unclear`) with cached baseline probes and wall-clock pacing, and runs swapped `referee.pair` on judged rubrics (exam side only).

A content-addressed **harness** (`.toolchain/`, optional `BUILT_AGENTS.md` and `tools-spec.json`) has two physical states: **`baseStarter`** === **`bareSolver`** (`starter.ts`: `pi-durable` + 4 coding tools, no guide/programs; + `HARNESS.md` = **Starter Pack**) and **`builtSolver`** (promotions beat `baseStarter`).

### What waits for the operator

Seven decisions need approval (`operator-and-harness.md`; unattended launch pre-authorises freeze, `--admit-authored`, first-party judged items and promotion unless `--hitl`): freezing/rejecting contract/checks or admitting authored/judged instruments (`accept.ts --freeze`, `--admit`, `--admit-judge`); blind labels; cap/payer; infeasible tasks; manual promotion (`promote.ts --harness <digest> --yes`, `--despite`); solver inputs/limits (`baseStarter`, env, limits); stopping a live run. Recommend with evidence while continuing other work; approval covers only what it names ("keep going" grants none; a cycle covers runs, pauses, stack patches). Host says "a person" solely for these seven.

## 4. The Harness Builder

One Builder (`harness-builder.ts`) drives comparisons via `compare`; the host auto-runs and tops up one persistent Examiner on opening, thin pools and post-comparison wakes (`campaign-actions.ts`), pausing Builder's wall clock inside `bench.within` around host-managed waits. Host owns stops, practice release and promotions; Builder never sees `nextAction` (`scheduler.ts`). Comparisons test frozen digests (`isSignificant` promotes); unchanged harnesses re-compare only when `scheduler.ts` asks; refused actions are not moves; embed standing facts in tool results and atomic `opening.md`.

## 5. The log

`.ana/d2/<name>/log.jsonl` (`src/kernel/log.ts`, append-only, fsynced) is the sole record; state/reports are pure folds over it. A **condition** (`condition.ts`) fixes solve parameters; solves compare only when differing solely in the tested variable.

1. **No second store** (persist as log events) and **no second reader** (call the owning fold).
2. **Never edit logs or hand-author events** (`runs copy|move|retire`; only `retire` deletes); **keep all `EVENT_KINDS` readable**.

Logs hold hidden exam values—keep out of prompts, PRs and transcripts; copied runs omit binaries and are read-only.

## 6. A campaign's commands

`bun tools/campaign/harness-builder.ts` runs unattended until `budget`, `stop`, `exam`, `no-room`, `environment`, `operator` or `finished` (3 no-move sessions); operators steer via `tools/campaign/signal.ts` (hidden from seats). Config locks solver, limits, `--target`, `--solves`. Practice releases whole families from reference solves only (≤ half held-out pool, keeping `comparisonFloor` via `practiceDue`). Moves pass `admission.ts`, session admission and stop rule (`--past-stop "<why>"` overrides); nothing appends before refusal except `build.checkpoint` frozen by `compare`. Defaults live in code: `SIZE` (`size.ts`), `PATIENCE` (`reports.ts`), `GAP_FLOOR`/`JUDGE_STEP` (`compare.ts`), `LIMITS` (`campaign.ts`), flags (`campaign-terms.ts`).

## 7. How a comparison is read

Comparisons pre-register terms, solve both arms afresh on tasks written since the active promotion (newest epoch first) and pair rollouts. **Outcomes** (`solve.ts`): pass = valid; failure = `solver-fail` rejection, limit expiry, `no-answer`, `broken-harness`, `malformed`; excluded = unruled, `check-defect`, `unclear`; non-result (retried, excluded) = `provider`, `sandbox-crash`, `killed`, `moved-files`, `check`, `verifier`. **Scoring** (`pointsOf`, unweighted): validity first, then unified objective (`[0, 1]` code items, plus unanimous swapped `holistic` judging via `JUDGE_STEP` when `hasJudge`, breaking exact code ties on mixed rubrics); cost never enters scores. Exact one-sided paired Wilcoxon signed-rank test (`isSignificant`) registers `step`, `no-step`, `not-scored`, `check-defects` or `no-change`. `nextAction` (`scheduler.ts`) picks actions; 6 comparisons that left room, or reverts, without a step trigger `stopRule`.

## 8. Rules

1. **Only held-out comparisons decide**—never practice, prose, reviews or tests.
2. **Only Examiner authors the exam; nobody coaches it.** Never patch domain rules, checks, tasks, packs, kept harnesses or logs; fix cross-domain host/prompt/contract defects.
3. **Nothing crosses the wall except §1's five items.** Perturbing hidden values, checks, `judge` criteria or held-out winners leaves Builder/solver messages byte-identical except budget; seat wording stays editable (§2.1; tests `builder`, `builder-led`, `wall-practice`, `judge-rubric`); note wall checks on PRs touching those surfaces.
4. **Pre-register comparison terms before solving; never alter them post hoc.** Examiner writes and retires tasks between comparisons.
5. **Solve both arms afresh under identical conditions** (no cached solves).
6. **Single rollouts are weak evidence**; label any single solve shown to an agent.
7. **Non-results are neither passes nor fails**; retry and exclude from denominators.
8. **Rejections count only once adjudicated**; blind operator labels override Referee.
9. **No reference answers, stronger solvers or answer-finding agents** (generation parameters are task facts).
10. **No unadmitted agent-authored measurement instrument.** Unpinned authored checks, Examiner-staged `.toolchain/` engines and `judge` items fault unless admitted (`--admit`, `--admit-authored`, `--admit-judge`).
11. **Host owns resource limits**; files requesting more time, turns or disk have no effect.
12. **One owner per decision, one reader per fact.** Remove any second owner.
13. **Add machinery only on empirical evidence**: `owner → live reader → decision → evidence → hostile test`. Collapse seams first; new diagnostics report only until replay flips decisions; delete superseded code (or list readers under "Not done"); additions >~50 prod lines justify why nothing simpler fits.
14. **Stop when nothing can be learned** (refuse invalid launches; skip dead providers).
15. **Credit/session limits are normal, not defects.** Resume from the log at the run's commit once quota recovers or on another login; investigate only non-limit 429s, timeouts or crashes.

## 9. Status, evidence and claims

Rungs (not "built"/"done"): `planned` < `present in source` (commit + live reader) < `proved without a model` (bounded check/property, replay, rehearsal) < `exercised live` (live log event) < `shown in an outcome` (replicated on fresh solves), or `withdrawn`.

```text
log events > log fold > source & tests > printed line > PR text > agent's account
```

Ground conclusions and subagent reports higher; state causal claims as falsifiable hypotheses. Tests prove paths, not model gain; one OS proves nothing about another's wall; a run speaks only for its commit (`runs source --has <text>`). Verify reviewer counts and `file:symbol` at source; check callers before claiming absence.

| Claim | Required evidence |
| --- | --- |
| Step / no step | Reading with condition & sample size (unqualified step needs fresh confirmation; no-step never proves equivalence) |
| Mechanism / refusal | Live log event where trigger fired / refusal text (proves only trigger) |
| Harness attribution | Ablation against `programs-of:<digest>` |

Give every rate its denominator and binomial interval (0/n: ≤3/n), count looks behind a reading, and compare matched active hours, not wall-clock span. Separate **instrument health** (clean runs, 0 A/A steps, low crashes) from **product outcome** (`written-after` vs `chosen`, internal vs `baseStarter`, external vs `bareSolver`, same-domain delta vs prior version). Triage via folds (`backtrack.ts`, `table.ts`, `trend.ts`, `starter-reads.ts`, `score.ts`).

## 10. Runs with a real model

Live runs spend budget and need approval per named run naming the backend; seats run in Seatbelt/Bubblewrap (unavailable wall = typed non-result):
1. **Worktree is the condition**: clean worktree at a published commit (`runs fresh`), `src/` untouched; paid seats refuse main checkout or `ana-followed` (`treeFault`).
2. **Simulate & predict before spending** (Approach 4, `--dry-run`); backtrack at promotions, resolve before forking.
3. **1–2 concurrent rounds/host** (`leastOccupied`); verify reviewer auth on target host for judged runs; **never open, print or copy `--env-file`**.
4. **Never stop a live run to patch it** (stack fixes for fresh runs); **read logs first**; **report every attempt**; **measured runs open fresh projects at one commit** (inherited promos never count).

Check conditions before blaming a harness; react to `runs alerts`/`runs pulse`, not polling.

## 11. Working in the repository

Use pinned Bun (`package.json`), keep hooks on, run `bun run test -- <paths>` while iterating and `bun run gate` at top (`repository-practice`). GitHub Actions runs only `ci.yml`, once per landing (<$100/month).

**Never touch**: `.ana/` (except `.ana/wri/`), `data/runs/`, packs, checks, kept harnesses, `.env`, credentials, deps, shell profiles or SSH. `vendor/` needs verbatim upstream provenance and documented local edits.

### The stack and pull requests

Releases land a full stack via `land --merge --tag vX.Y.Z`, enforcing fresh `--proof` logs at `top` for **both** Claude and Codex (`0` A/A false steps, `0` reverts, `0` unadmitted instruments; patch `0.x.y+1`: ≥1 confirmed promo/family; minor `0.x+1.0`: ≥2/family + factor shift; major `1.0`: ≥6 across ≥2 domains) plus 3 reviewers—waivable only via operator `--waive-proof "<why>"`. Compare by commit (`runs source`), not version. Consolidate deeply before release (`consolidate-stack`): compartment rewrites at top over adjacent folds.

Run `stack-pr` (`scripts/stack.ts`) before branching/pushing: extend owning PR or stack a draft (`land -- <top> --sanitize`, `--from` needs approval); one worktree/PR, no `git stash`, every commit passes checks; never edit another session's PR/worktree/run (replaying unchanged on restack is fine); push only your branch (`--force-with-lease`), verify remote, leave merging to operator. Label PRs by category (`CATEGORIES`, `land.ts`) and importance (`I0`–`I3`); no title prefixes.

**Dependency upgrades** (`pi-*`, Bun, `oxlint`, `vendor/`): read changelog/exports, delete superseded code, migrate renames in the same PR and list adopted/declined cuts.

## 12. Code that passes the first time

Zero strict-lint findings; never disable plugin rules (`bun run not-slop` for report-only sites; core `oxlint-disable` needs `-- <≥3-word reason>`). Import `node:` via `src/meta`, parse JSON via `capturedJsonParse`/`parseJsonAs` in src/vendor/tools/skills, ≤800 nonblank lines/file, ≤115 lines/fn, export only imported symbols.

- **Primitives & reuse:** Keep `src/meta/` small and unfused; reuse upstream (`@earendil-works/chord`, `pi`, Bun) and `asString`/`asNumber`/`asRecord`/`recordOf`/`errorMessage`/`replaceFile`/`gitText` over glue; rewrite brittle owners from scratch.
- **Types & comments** (`ana/no-comments`, `anti-slop`): no `unknown` leaks or prod double casts (`as unknown as T`); each `as T` needs a standalone `// SAFETY: <≥3-word invariant>` (no orphan `SAFETY:` or `as above`). Delete prose comments; move decisions to `docs/adr/`.
- **Tests** (`HABITS.md` §12.11): prefer bounded exhaustive, seeded-LCG/reachable-log, shared wall (`wri-walls`, `wall-practice`) and table tests; examples only at boundaries/regressions. Pin §6 defaults once; no mocks, `.only`/`.skip`, bare `expect()`, `Math.random()`, sleeps or test-only exports; simplify code before adding tests (`commit-r`). Check unmasked exit codes.
- **Layer & helper walls** (`source-policy.ts`, `tools/secrets`): prod (`src/`, `vendor/`, `packages/`, `tools/` not `wri/`) ← `tools/wri/` / `.claude/skills/main/` / skill `scripts/`. `src/meta/` leaf-only; `check-child.ts` imports runtime `src/meta/*`; `kernel`/`sandbox`/`solver`/`tools`/`harness`/`agent`/`builder` stay isolated from upper/exam layers; no secrets or local home paths.

## 13. Writing

Plain English: state principles, current behaviour and rationale, not chronological narratives. Give exact figures with measured axis, §14 terms and backticks for identifiers/paths; state each fact once in its owner (rewrite prompts, never append).

## 14. Terms and map

**Held-out**: scored, hidden from Builder. **Practice**: released, unscored. **Valid**: passes checks in limits. **Reference harness**: `baseStarter` until promoted. **Round**: Builder + comparison. **Scrub** a run: stop, no WRI. **Pause** a run: clean stop, then WRI → repairs → draft PR. Glossary: `terms-and-map.md`.

```text
src/meta runtime owners  src/kernel log, conditions, verifier, comparison, reports
src/sandbox OS sandbox  src/agent agent session runtime  src/tools shared tools
src/harness Built Harness  src/solver one solve  src/builder, examiner, audit
src/campaign round, admission, scheduler, state, summary, opening, signal
tools/campaign commands  tools/runs run registry  tools/wri run investigation
tools/runtime lint, test, gate, land, moments  packages/ui read-only log page  vendor copied
.claude/skills procedures & scripts  .claude/skills/main shared script library
```
