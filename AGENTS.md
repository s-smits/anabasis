# AGENTS.md

Invariants, diagnostic model, and ownership map for Anabasis. Read the owning skill before editing; live source and logs outrank prose.

| Scope | Read first | Related skills | Verify with |
| --- | --- | --- | --- |
| Seats, prompts, wall, harnesses | `design-and-seats` (§1–3) | `try-before-launch`, `system-audit` | `seat-view.ts`, wall & sandbox tests |
| Campaign loop, log, practice, endings | `campaign-mechanics` (§4–6) | `run-management`, `run-improvement-campaign`, `anti-regression`, `whole-run-investigation`, `oracle-handover` | `runs replay`, `runs rehearse` |
| Comparisons, scoring, A/A, `scheduler` | `comparison-reading` (§7–8) | `promotion-tuner` | `promotion-tuner` archive replay |
| Code, checks, claims, stack, writing | `repository-practice` (§9–14), `tools/oxlint/HABITS.md` | `stack-pr`, `consolidate-stack`, `simplify`, `commit-r`, `test-code-alignment` | `bun run gate`, `preflight.ts` |

Scripts: `bun .claude/skills/<skill>/scripts/<name>.ts`. Docs: `docs/plan.md`, `docs/backlog/v1-bar.md`, `docs/model-families.md`, `docs/v1.md`, `studies/`. Nudges: `tools/runtime/moments.ts`.

## How to think here

Only three invariants are sacred: the isolation wall (Rule 3), held-out paired evaluation (Rules 1, 4–8), and the append-only log (§5). Everything else—gates, heuristics, prompts, tools, skills—is disposable scaffolding; if it adds friction, misses unseen transfer, or fires `0/N` on archive replay, delete it instead of guarding around it.

Watch for recurring errors in interpretation.
- **In-loop illusion:** Campaign promotions are leads, not proof; harnesses can win in-loop yet lose outside via filename/layout coupling, premature shortcutting, guide bloat, or judge bias.
- **Measurement illusion:** Zero promotions often come from the exam or scoring rule (compressed ceilings, improper loss scaling, `baseStarter` saturation, rollout noise, rank starvation) rather than a weak Builder—audit headroom and A/A spread first.
- **Complexity illusion:** Regex nannies, keyword filters, wrapper tools, and shims treat symptoms; fix, delete, or rewrite the owning module from small primitives (`@earendil-works/chord`, `pi`, Bun, Seatbelt/Bubblewrap) and hold net prod complexity flat or falling (~80–90% gain at ~20–30% code).
- **Single-slice illusion:** One run, model family (`Claude` vs `Codex`), OS (`macOS` vs `Linux` Bubblewrap), or layout (`./` vs exported subdirs) never proves generality.
- **Delayed gains:** A new tool can slow solves before the Builder has repaired it. Compare successive versions on fresh tasks, include early stops, and call a hypothesis without a retry untested.

Start from primary sources (`HEAD`, raw logs, production folds), name the falsifying count before editing, brief reviews unanchored, verify findings at source, and drop refuted priors.

## 1. What Anabasis does

From a domain prompt alone—no external tasks or grades—Anabasis builds a portable **Built Harness** (`.toolchain/` + lean `agent/BUILT_AGENTS.md`) for a fixed **solver**: Examiner stages OSS engines and authors grounded exams; Builder wraps domain engines and tools beside a lean guide; paired comparisons (§7) solve held-out tasks afresh on both arms:

> Is the candidate harness better than the reference harness, for this solver, on held-out tasks that neither was built on?

### The four reported factors

Tie changes to a factor and empirical count (`docs/plan.md`, `question-and-factors.md`):
- **Task supply** *(precondition)*: informative held-out gradient (`src/kernel/compare.ts`); frontier clears `comparisonFloor` (`src/kernel/compare.ts`).
- **1. Climb:** promotions/campaign (`src/campaign/climb.ts`) against the incumbent. Keep historical starter confirmations separate; never expose targets to seats.
- **2. False-positive rate:** embedded A/A control; 95% exact bound `≤ 2×` the level, over all powered A/As of a release at that level. One step in a control condemns no run.
- **3. Audit accuracy:** Auditor rulings (`src/audit/`); on `≥ 30` blind labels (`≥ 8` defects), `≥ 3/4` detection and `≤ 1/10` voided `solver-fail`.
- **4. Economy:** list-price dollars and active hours/promotion (`tools/campaign/close.ts`, `src/kernel/meter.ts`).

### Trade-offs to keep in view

- **Grounding and ranking.** Ground exams in OSS engines and multi-file datasets. The brief defines the work. The Examiner chooses how to rank valid answers and the Auditor attacks the measure before the freeze and every new task before it counts. Use `code` for a continuous quantity that keeps rewarding a better method, and `hidden.points` for decisions and the figures they rest on. A marker reads each answer alone against those points. Never grade prose by regex.
- **Validity and headroom.** Binary `valid` separates constrained tasks and sets a floor for open-ended work. Keep `[0, 1]` scores proper and affine on averaged losses. Avoid curves that cap single-draw losses. Measure `baseStarter` headroom empirically. If both arms stay less than `TIE_TOLERANCE` from the ceiling, the measure is saturated. Near the floor, check feasibility and partial credit. Compare paired gaps with A/A spread to assess noise. Practice scores by code alone. Held-out work also earns the points its reader can use.
- **Unseen transfer over proxies:** Check unseen work separately (`starter-reads.ts` for historical epochs). Claim transfer only with blind native-`pi` benchmarks vs `bareSolver` (`runs bench`), across macOS and Linux.

### Two sides and the isolation boundary

The host publishes the public contract, resources and open released practice under read-only `shared/` for the Builder, task-writing Examiner and Practice Auditor (`practiceSplit` keeps a deterministic public-contract subset of each release sealed by whole family until a one-shot `practice({ fresh: true })` reading opens it; the Examiner and its exam-side Practice Auditor still see all released tasks). Each writes in its own workspace. The Examiner sees per-task reference outcomes. Practice feedback includes outcomes, failure kinds, traces, handwork gaps and paired signs, with coarse objective bands only where code alone scores, and never raw values or point marks. Held-out feedback is aggregate only (plus handwork totals, without function or task names). The host also supplies the operator’s brief, limits, budget and task counts.

The Auditor is the exam’s adversary and holds a pen. Before new tasks are registered, the plain agent tries each once (`src/campaign/room.ts`). Work it already does well goes back, except for a quarter of the draw. Then the Auditor answers the tasks, attacks their keys and points, and repairs small faults itself (`src/audit/batch.ts`). Where the plain agent fell short, a task stays only once the Auditor has shown the error in its work. The host keeps a repair only when the author’s answer still passes. Larger faults go back to the Examiner, who owns the request, its files and the scorer’s design. A comparison that has begun fixes its tasks.

The Practice Auditor runs inside `compare`, before the pair is frozen and after its tasks are released, in two strictly isolated persistent conversations (`auditor/work` and `auditor/exam`). It warns and never blocks. The work part reads both harnesses and the Solver’s work on released tasks (with compared outcomes withheld) and writes to the Builder alone; it never sees checks, hidden values or points. Before the first freeze and after each comparison the exam part reads the scorer, the reference’s delivered work and scores (`plain-answers/`) and the hidden values and points of released tasks (which the Examiner already owns, without harnesses, `solveLines` or `read_trace`) and writes to the Examiner alone. It reads released tasks only. Only its explicit messages travel (`send_message`), and `practiceAdvice` rejects cross-part senders. No seat has a reply tool.

## 2. The stance: code owns the conditions, models own the content

Code and OS kernels own walls, limits, verification, pairing, swaps, weights, statistics, caps, and the log; models own domain content and judgement (`design-and-seats` `stance.md`).

1. **Facts, not targets or rituals.** Frame prompts positively; never expose numeric pass-rate targets; generalise across families (`docs/model-families.md`) via effort; treat prompt edits as reversible experiments.
2. **Rigid OS walls, unhobbled workspaces.** Prefer atomic home files and standard coding/shell tools over wrapper tools; hide only hidden values, credentials, and other seats' files (`src/tools/command.ts`). The Builder may not name a task, copy its text or embed its answer, and its harness must run without this campaign: no campaign or home paths, nothing fetched during a solve (`src/builder/store.ts`).
3. **Close gaming structurally.** Whole-family practice splits, `check_harness`, coarse bands (`TIE_TOLERANCE`), offline sandboxed verification, pre-freeze baseline/probe acceptance, the `Draft Audit`, the review of every new task, and marks against points fixed before the solving close gaming without nannies. The marker never sees which harness wrote an answer, nor another answer beside it.

## 3. The agents

`design-and-seats` (`seats.md`, `operator-and-harness.md`) owns seat tools and home layouts:
- **Examiner** (`src/examiner/`): `bash`/`read`/`write`; stages OSS engines, drafts exams, and writes tasks with their private points after the pair is frozen.
- **Builder** (`src/builder/`): edits `harness/`, runs practice, inspects traces, freezes candidates; sees only §1's inputs and `kept/`.
- **Solver** (`src/solver/`): native tools declared in `agent/tools-spec.json` and implemented in `.toolchain/bin/`, selected coding tools (`read`, `bash`, `edit`, `write`), `submit` (the files it leaves in its working directory), bounded by OS wall and `$ANA_SOLVE_CPUS`.
- **Verifier** (`src/kernel/verify.ts`, `src/kernel/check-child.py`): offline Python checks and code objectives; `{ pass, detail }` stays exam-side (`accept.ts`, Auditor, Examiner).
- **Auditor** (`src/audit/`): attacks the draft and every new task, repairs `hidden` values and points before registration, rules on reproducible rejections (`solver-fail`, `check-defect`, `unclear`) with probes, and marks each compared answer alone against its points (`referee.marks`, exam side only).

A content-addressed **harness** (`.toolchain/`, optional `agent/BUILT_AGENTS.md`, `agent/tools-spec.json`) has two states: **`baseStarter`** === **`bareSolver`** (`src/harness/starter.ts`; + `HARNESS.md` = **Starter Pack**) and **`builtSolver`**.

### What waits for the operator

Seven decisions belong strictly to the operator (`operator-and-harness.md`): (1) exam freeze/rejection or admitting authored checks, Examiner `.toolchain/` engines, or `judge` items; (2) blind verdict labels; (3) budget cap and payer/backend; (4) infeasible tasks; (5) manual promotion; (6) solver inputs/limits; (7) stopping a live run. Unattended launches pre-authorise a fault-free freeze, authored checks, first-party judged items and rule promotions unless `--hitl` is set. Approval covers only what it names (`"keep going"` grants none); host says `"a person"` only for these seven.

## 4. The Harness Builder

One persistent Builder (`tools/campaign/harness-builder.ts`) drives `compare`; host auto-runs one persistent Examiner (`tools/campaign/campaign-actions.ts`), pauses Builder's clock during host work, and owns stops, promotions, and hidden `nextAction` (`src/campaign/scheduler.ts`). Two invariants: comparisons test distinct frozen digests and promote through `isStepResult`; refused moves append nothing except `build.checkpoint` frozen for `compare` (`campaign-mechanics`).

## 5. The log

`.ana/d2/<name>/log.jsonl` (`src/kernel/log.ts`, append-only, fsynced) is the sole record; all state and reports are pure folds. A **condition** (`src/kernel/solves.ts`) fixes solve params so solves compare only across the tested variable. Keep one store and one reader, never hand-edit logs (`runs copy|move|retire`), keep all historical `EVENT_KINDS` readable, and keep logs out of prompts, PRs, commits, and transcripts.

## 6. A campaign's commands

`tools/campaign/harness-builder.ts` runs unattended to typed endings (`Ending`, `src/campaign/admission.ts`); steer via `tools/campaign/signal.ts`. In new Examiner campaigns, `update_taskset` admits additions and discards named tasks privately, while the host owns practice release (`releasePendingPractice`). A practised family may return in a task written later, and the reading shows practised and new kinds apart. The Auditor may return a new task before registration. Otherwise only the Examiner chooses what to remove. Moves clear admission and stop rules before appending (`campaign-mechanics`).

## 7. How a comparison is read

New Examiner campaigns freeze the challenger and incumbent, register newly proposed tasks and solve both arms afresh. One test at the opening level (default 0.15) decides promotion, and only a promotion moves the opponent (`opponentOf`). Starter re-checks and reverts occur only in older logs (`comparison-reading`). Outcomes (`src/kernel/solve.ts`) split into valid pass, failure, excluded (unruled/`check-defect`/`unclear`), and retried non-result (excluded from denominators). Scoring (`src/kernel/compare.ts`, unweighted) ranks validity first, then each solve’s score on `[0, 1]`: the code objective (a single number without items by its relative gain), or with a Judge item the mean of code and the weighted share of points met (points alone when nothing is computable). Older logs with `referee.pair` votes keep their own reading and continue only at their own commit. One exact one-sided paired test (`isSignificant`) yields the reading beside an embedded A/A control: the sign test where a marker reads the work, with a veto where the lead costs finished work, and signed ranks where code alone scores. Cost stays out of the score: on new comparisons (`margin: true`), a harness whose valid-adjusted paired solve cost (allowing cost to rise in proportion with extra valid solves) is at least `1.25×` (`1 / THRIFT.ratio`) with `wilcoxonP <= 0.05` (`isDearer`) is vetoed; on code-scored exams (`thrift: true`, no marker), a harness over at least 15 tasks with no loss in valid work, mean quality within `2pp` of the best-quality promoted ancestor, no significant quality drop, and mean solve cost at or below `0.80×` (`wilcoxonP <= 0.05`) can also step (`isThrifty`), tested inside the A/A control as well; stalled rounds with headroom trigger `stopRule`.

## 8. Rules

1. **Only held-out comparisons decide**—never practice, prose, reviews, or tests.
2. **Only the Examiner authors the exam.** The Auditor may repair a new task’s hidden values and points before registration. Practice feedback can question coverage or fairness. Never patch domain rules, checks, tasks, packs, kept harnesses, or logs; fix cross-domain defects.
3. **Only §1's inputs cross the wall.** With the same explicit messages and budget, perturbing hidden values, points, checks, `judge` criteria, marks or held-out winners must leave Builder and Solver messages byte-identical. Keep other Examiner messages private and test both directions of the boundary on seat PRs.
4. **Pre-register terms before solving; never alter post hoc.** New work cannot enter a registered draw. Nobody repairs or withdraws a registered task.
5. **Solve both arms afresh under identical conditions** (no cached comparison solves).
6. **Single rollouts are weak evidence**; label any single solve shown to an agent.
7. **Non-results are neither passes nor fails**; retry and exclude from denominators.
8. **Rejections count only once adjudicated**; blind operator labels override Auditor rulings.
9. **Grade by files and rules, never by likeness to one answer.** Answers of the author and the Auditor show whether a task can be done and how it is marked. Every sound method counts. The plain agent’s one try sorts tasks before registration and is never counted. No stronger solver filters tasks and no agent looks answers up.
10. **No unadmitted agent-authored measurement instrument.** Unpinned checks, Examiner `.toolchain/` engines, and `judge` items fault unless admitted.
11. **Host owns resource limits**; workspace files requesting extra time, turns, or disk have no effect.
12. **One owner per decision, one reader per fact.** Delete duplicates.
13. **Add machinery only on empirical evidence** (`owner → live reader → decision → evidence → hostile test`). Keep new diagnostics read-only until a replay flips decisions, and delete what they supersede. The same holds for rules: name the count that ends one, and drop it when that count arrives.
14. **Stop when nothing can be learned** (refuse invalid launches; skip dead providers).
15. **Credit and session limits are normal, not defects.** Wait out named resets or resume from the log at the same commit; investigate only non-limit 429s, timeouts, or crashes.

## 9. Status, evidence and claims

Rungs (never vague "done"): `planned` < `present in source` < `proved without a model` < `exercised live` < `shown in an outcome`, or `withdrawn`.
Source order: `log events > log fold > source & tests > printed line > PR text > agent's account`.

| Claim | Required evidence |
| --- | --- |
| Step / no step | Reading with condition & `N` (a step alone cannot establish transfer and no-step cannot establish equivalence) |
| Mechanism / refusal | Live log event or refusal text (proves trigger alone, not gain) |
| Harness attribution | Ablation against `programs-of:<digest>` |

Tests prove paths, not model gain; one OS proves nothing about another's wall; a run speaks only for its commit (`runs source`). Quote denominators, binomial CIs (`0/n`: `≤ 3/n`), looks, and matched active hours; separate **instrument health** from **product outcome**.

## 10. Runs with a real model

For our campaigns use `runs fresh <domain>` with the active brief in `tools/runs/domains.json` at the campaign commit. It launches with `--ablation`, so the host pauses once after two candidate comparisons. Pass `--no-ablation` only on explicit operator instruction. Check the resolved pack in the preview and verify matching opening prompts before comparing runs. Keep external benchmark selection independent.

Live runs spend budget and require explicit operator approval per named run naming the backend (`real-model-runs.md`). Seats run in Seatbelt (macOS) or Bubblewrap (Linux); an unavailable wall is a typed non-result. Launch from a clean dedicated worktree at one published commit (never main; inherited promotions never count), simulate and predict first (`try-before-launch`), verify reviewer auth on target host for judged runs, never stop a live run to patch it, report every attempt, and never open, print, or copy `--env-file` or `.env*`.

## 11. Working in the repository

Use pinned Bun (`package.json`), keep `.githooks` on, run `bun run test -- <paths>` while iterating and `bun run gate` at top (`repository-practice`); `ci.yml` runs once per landing. Move towards the next phase or stacked PR while waiting on verifications and reviews. Read each result, and fix what it finds in the PR it belongs to before calling that PR done. **Never touch:** `.ana/` (except `.ana/wri/`), `data/runs/`, packs, checks, kept harnesses, `.env*`, credentials, deps, shell profiles, or SSH (`vendor/` needs verbatim provenance + documented edits). Keep operator infra (hosts, accounts, jobs, home paths, full run names) out of tracked files, commits, and PRs.

Follow `stack-pr`: one worktree/PR, no `git stash`, every commit passes checks, stack via `land -- <top> --sanitize` (`--from` and merge/tag wait on operator), never edit another session's PR/worktree/run, push `--force-with-lease`, label category + `I0`–`I3` (no title prefixes). Releases consolidate at top (`consolidate-stack`), read their proof runs by `lifecycle-policy.md` (advisory on `0.x`, blocking from `1.0` unless met or waived with `--waive-proof <reason>`), and land via `land --merge --tag vX.Y.Z`. Upgrades delete superseded code and migrate renames in the same PR.

## 12. Code that passes the first time

Run `bun run fmt <paths>` on edited files before staging. Let `bun fmt` (`bunfig.toml`) decide line breaks.

Read `tools/oxlint/HABITS.md` before editing—it owns the lint checklist, `src/meta/` catalogue, and test rules. It also owns the size and layer walls that `tools/loc/source-policy.ts` enforces, with `AGENTS.md ≤ 24,000` B.
- **Zero debt:** Keep `bun run lint -- --strict`, `bun run simplify -- --gate` and `ana/no-comments` at zero and never disable a plugin rule. Decisions live in `docs/adr/`. Reuse upstream primitives and rewrite brittle owners from scratch.
- **Tests:** Prefer bounded exhaustive, state-space, perturbation-wall and table tests over examples. Try a check on sound work as much as on faulty work. Kill mutant survivors by deleting or simplifying code first (`commit-r`).

## 13. Writing

Plain, calm European English: principles, current behaviour, and rationale—never chronology. Give exact figures with denominators/axes, §14 terms, backticks for identifiers/paths, and state each fact once in its owner.

## 14. Terms and map

**Held-out:** scored, hidden from Builder. **Practice:** released tasks, unscored; their families may return with new data. **Valid:** passes checks in limits. **Reference harness:** the one the next candidate meets, `baseStarter` at first. **Round:** Builder + comparison. **Scrub:** stop, no WRI. **Pause:** clean stop → WRI → repairs → draft PR (`terms-and-map.md`).

```text
src/meta leaf owners   src/kernel log, verifier, scoring, folds   src/sandbox Seatbelt/bwrap   src/agent runtimes
src/tools shared tools src/harness harness/starter  src/solver solves   src/builder, src/examiner, src/audit seats
src/campaign round, admission, comparison, opening, scheduler, climb   tools/{campaign,eval,runs,wri,runtime,oxlint,loc,secrets}
packages/ui log UI     vendor upstream copies       .claude/skills procedures & main/
```
