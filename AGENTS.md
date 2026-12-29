# AGENTS.md

What holds in Anabasis, how to judge a change, who owns what. Read the owning skill first. Source and logs outrank prose.

| Scope | Read first | Related skills | Verify with |
| --- | --- | --- | --- |
| Seats, prompts, wall, harnesses | `design-and-seats` (§1–3) | `try-before-launch`, `system-audit` | `seat-view.ts`, wall & sandbox tests |
| Campaign loop, log, practice, endings | `campaign-mechanics` (§4–6) | `run-management`, `run-improvement-campaign`, `anti-regression`, `whole-run-investigation`, `oracle-handover` | `runs replay`, `runs rehearse` |
| Comparisons, scoring, A/A, `scheduler` | `comparison-reading` (§7–8) | `promotion-tuner` | `promotion-tuner` archive replay |
| Code, checks, claims, stack, writing | `repository-practice` (§9–14), `tools/oxlint/HABITS.md` | `stack-pr`, `consolidate-stack`, `simplify`, `commit-r`, `test-code-alignment` | `bun run gate`, `preflight.ts` |

Scripts: `bun .claude/skills/<skill>/scripts/<name>.ts`. Docs: `docs/plan.md` (rules on trial), `docs/backlog/v1-bar.md`, `docs/model-families.md`, `docs/v1.md`, `studies/`. Nudges: `tools/runtime/moments.ts`.

## How to think here

Three things are sacred: the isolation wall (Rule 3), held-out paired evaluation (Rules 1, 4–8) and the append-only log (§5). Gates, prompts, tools and skills are scaffolding. Where one adds friction, misses a gain on new work or fires `0/N` on an archive replay, delete it.

The aim is a harness that does new work better. More promotions through easier work, a looser level or a kinder score are no improvement. Ask in this order:

1. **Is there something to win?** Room is what the plain agent leaves unscored. Without it no harness can win and no scoring rule finds a gain. With a median room of `0.032` on late `jobstat`, harnesses led by `0.05` in `2` of `41` comparisons; with `0.247` on `buffer`, in `16` of `25` (`limits-and-room.md`). An exam that is too easy says nothing, however early it arrives.
2. **Is that room real?** A low score is often a faulty key. Of `32` late `jobstat` tasks on which the plain agent fell short twice, two readers each found `6` sound. Recompute the key before you call work hard.
3. **Does the harness mend what goes wrong there, and lose nothing elsewhere?** A tool for what the model already does only costs. On `134` marked `jobstat` tasks harnesses won `29` marks on points about what would change the answer and lost `30` on the rest, so they ended level with the plain agent. Name the mistake, mend that one and count both sides.
4. **Does it hold on new work?** Practice, and tasks that helped to choose a harness, flatter it. Work written afterwards counts, then outside work. A promotion is a lead.

Errors that keep coming back:
- **Patching symptoms** with regex nannies, filters, wrapper tools and shims. Rewrite or delete in the owning module, from small primitives (`chord`, `pi`, Bun, Seatbelt/Bubblewrap). Keep production complexity flat or falling.
- **Trusting one slice.** One run, model family, OS or folder layout never proves generality. Harnesses that won inside lost outside through filenames, layout, shortcuts or a long guide.
- **Judging a tool too soon.** It can slow solves until it is repaired. Compare versions on fresh tasks, early stops included. Without a retry a hypothesis is untested.

Start from `HEAD`, raw logs and production folds. Before you edit, name the count that would prove you wrong. Brief reviewers without your conclusion, verify findings at source and drop refuted ideas.

## 1. What Anabasis does

From a domain prompt alone, without outside tasks or grades, Anabasis builds a portable **Built Harness** (`.toolchain/` and a lean `agent/BUILT_AGENTS.md`) for a fixed **solver**. Paired comparisons (§7) ask:

> Is the candidate harness better than the reference harness, for this solver, on held-out tasks that neither was built on?

### The four reported factors

Tie every change to a factor and a count (`question-and-factors.md`):
- **Task supply** *(precondition)*: enough new tasks with room on sound keys (`src/campaign/room.ts`) to clear `comparisonFloor` (`src/kernel/compare.ts`).
- **1. Climb:** promotions per campaign against the incumbent (`src/campaign/climb.ts`), apart from historical starter confirmations.
- **2. False-positive rate:** the embedded A/A control over all powered A/As of a release at one level; 95% exact bound `≤ 2×` that level. One such step condemns no run.
- **3. Audit accuracy:** Auditor rulings on `≥ 30` blind labels (`≥ 8` defects): `≥ 3/4` detected, `≤ 1/10` of real `solver-fail` voided.
- **4. Economy:** list-price dollars and active hours per promotion (`tools/campaign/close.ts`).

### Trade-offs to keep in view

- **Grounding and ranking.** Ground exams in OSS engines and files. The Examiner chooses how to rank valid answers: `code` for a quantity that keeps rewarding a better method, such as the expected cost of a plan (`src/examiner/commission.ts`), and `hidden.points` for decisions and the figures they rest on. Unsaid rules, planted traps and distance to the author's plan make no room. Never grade prose by regex.
- **Validity and headroom.** `valid` is a floor for open-ended work and separates constrained tasks. Keep `[0, 1]` scores proper and affine on averaged losses, without curves that cap single-draw losses. If both arms stay within `TIE_TOLERANCE` of the ceiling, the measure is saturated. Near the floor, check feasibility and partial credit. Read gaps beside the A/A spread.
- **New work over proxies.** Read work that no Builder has seen apart (`starter-reads.ts` for historical epochs). Claim transfer only with blind native-`pi` benchmarks against `bareSolver` (`runs bench`), on macOS and Linux.

### Two sides and the isolation boundary

**Shared.** The host publishes the public contract, resources and open released practice under read-only `shared/` for the Builder, the task-writing Examiner and the Practice Auditor. Each writes in its own workspace. `practiceSplit` seals part of each release by whole family until a one-shot `practice({ fresh: true })` opens it; the Examiner sees all released tasks. The host adds the operator’s brief, limits, budget and task counts.

**What the Builder reads.** From practice: outcomes, failure kinds, traces, tool use and paired signs, with coarse objective bands and handwork gaps where code alone scores. Where a marker reads the work, also the score, every point and the marker’s reason on the open practice it solved, and that family never returns. From held-out work: aggregates and tool use only, without function or task names. The Examiner sees per-task reference outcomes.

**The Auditor** is the exam’s adversary and holds a pen. It reviews a draft in full once, or again when its kinds of work change, and otherwise checks the repairs. Where scores run from 0 to 1 or a marker reads, the plain agent tries each new task once before registration (`src/campaign/room.ts`), and work it already does well goes back, except for a quarter of the draw, per writing session the lowest scores first. The Auditor then answers the tasks, attacks their keys and points and repairs small faults (`src/audit/batch.ts`). A task on which the plain agent fell short stays only once the Auditor has shown the error in its work, a repair only when the author’s answer still passes. Larger faults go back to the Examiner, who owns the request, its files and the scorer’s design.

**The Practice Auditor** speaks inside `compare`, before the freeze and after the release. It reads both harnesses and the Solver’s work on released tasks, compared outcomes withheld, and warns the Builder alone (`send_message`). It never blocks and never sees checks, hidden values or points. No seat has a reply tool.

**Web search.** Examiner, Builder and Solver use their model’s own search, on both arms alike; Tavily serves only models without one (`webSearchOf`). The reviewing seats have no search tool. No prompt warns against public benchmarks. Lane 7 of `whole-run-investigation` reads what was searched and found, and an outside result is independent only where no seat met those tasks.

## 2. The stance: code owns the conditions, models own the content

Code and OS kernels own walls, limits, verification, pairing, swaps, weights, statistics, caps and the log. Models own domain content and judgement (`design-and-seats` `stance.md`).

1. **Facts, not targets or rituals.** Give seats facts in a positive tone, never a target such as a pass rate. Serve model families by effort (`docs/model-families.md`). A prompt edit is a reversible experiment.
2. **Rigid OS walls, free workspaces.** Prefer home files and standard shell tools to wrappers. Hide only hidden values, credentials and other seats' files (`src/tools/command.ts`). The Builder may not name a task, copy its text or embed its answer. Its harness must run without this campaign: no campaign or home paths, nothing fetched during a solve (`src/builder/store.ts`).
3. **Close gaming by structure.** Whole-family practice splits, `check_harness`, coarse bands, offline verification, the review of every draft and task, and points fixed before the solving need no nannies. The marker never sees which harness wrote an answer, nor another answer beside it.

## 3. The agents

Five agents around one host system, and the operator keeps it at that. One reviewer model, which every paid campaign names, serves Auditor, Referee and Practice Auditor in separate conversations. `design-and-seats` (`seats.md`, `operator-and-harness.md`) owns tools and home layouts.
- **Examiner** (`src/examiner/`): stages OSS engines, drafts the exam, and writes tasks with private points while the Builder works, for the next comparison.
- **Builder** (`src/builder/`): edits `harness/`, practises, inspects traces and freezes candidates. It sees only §1's inputs and `kept/`.
- **Solver** (`src/solver/`): has selected coding tools, those of its harness (`agent/tools-spec.json`, `.toolchain/bin/`) and `submit`, within the OS wall and `$ANA_SOLVE_CPUS`.
- **Auditor** (`src/audit/`): attacks the draft and every new task, repairs the tasks (§1), and rules on reproducible rejections (`solver-fail`, `check-defect`, `unclear`) with probes. As Practice Auditor it advises the Builder on released work (§1).
- **Referee** or marker (`src/audit/judge.ts`): marks each answer alone against its points. Marks of compared work (`referee.marks`) stay on the exam side.

The **Verifier** (`src/kernel/verify.ts`, `check-child.py`) is host code: offline Python checks and code objectives. Its `{ pass, detail }` stays exam-side.

A content-addressed **harness** has two states: **`baseStarter`** === **`bareSolver`** (`src/harness/starter.ts`; + `HARNESS.md` = **Starter Pack**) and **`builtSolver`**.

### What waits for the operator

Seven decisions belong strictly to the operator (`operator-and-harness.md`): (1) exam freeze/rejection or admitting authored checks, Examiner `.toolchain/` engines, or `judge` items; (2) blind verdict labels; (3) budget cap and payer/backend; (4) infeasible tasks; (5) manual promotion; (6) solver inputs/limits; (7) stopping a live run. Unattended launches pre-authorise a fault-free freeze, authored checks, first-party judged items and rule promotions unless `--hitl` is set. Approval covers only what it names (`"keep going"` grants none). The host says `"a person"` only for these seven.

## 4. The Harness Builder

One persistent Builder (`tools/campaign/harness-builder.ts`) drives `compare`. The host runs one persistent Examiner (`tools/campaign/campaign-actions.ts`), pauses the Builder's clock during host work, and owns stops, promotions and the hidden `nextAction` (`src/campaign/scheduler.ts`). Comparisons test distinct frozen digests and promote through `isStepResult`. Refused moves append nothing except a `build.checkpoint` frozen for `compare`.

## 5. The log

`.ana/d2/<name>/log.jsonl` (`src/kernel/log.ts`, append-only, fsynced) is the sole record, and all state and reports are pure folds of it. A **condition** (`src/kernel/solves.ts`) fixes solve params, so solves differ only in the tested variable. Keep one store and one reader, never hand-edit a log (`runs copy|move|retire`), keep all historical `EVENT_KINDS` readable, and keep logs out of prompts, PRs, commits and transcripts.

## 6. A campaign's commands

`tools/campaign/harness-builder.ts` runs unattended to typed endings (`Ending`, `src/campaign/admission.ts`); steer via `tools/campaign/signal.ts`. The Examiner adds and discards tasks privately through `update_taskset`, and the host releases practice (`releasePendingPractice`). A practised family may return on new files unless the Builder has read its points (`shownFamiliesOf`), and the reading shows practised and new kinds apart. Before registration the host returns work without room and the Auditor faulty tasks; otherwise only the Examiner removes one. A campaign that keeps leaving nothing to win ends as `no-room`. Moves clear admission and stop rules before appending.

## 7. How a comparison is read

The host freezes challenger and incumbent, registers newly written tasks and solves both arms afresh. One test at the opening level (default `0.15`) decides, and only a promotion moves the opponent (`opponentOf`). `comparison-reading` (`tally-and-test.md`) owns the figures.

- **Outcomes** (`src/kernel/solve.ts`): valid pass, failure, excluded (unruled, `check-defect`, `unclear`) and non-result.
- **Score** (`src/kernel/compare.ts`, unweighted): validity first, then each solve on `[0, 1]`: the code objective or, with a Judge item, the mean of code and the weighted share of points met (points alone when nothing is computable).
- **Test** (`isSignificant`): one exact one-sided paired test beside an embedded A/A control. A sign test where a marker reads the work, with a veto where the lead costs finished work; signed ranks where code alone scores.
- **Cost** stays out of the score and refuses no step; a comparison's report names it beside the gain. On exams scored by code alone, a harness that is clearly cheaper without losing validity or quality can also step (`isThrifty`), and the A/A control tests that too.
- Comparisons in a row without a step end the campaign (`stopRule`). Older logs keep their own reading (starter re-checks, reverts, `referee.pair` votes, the veto on a dearer harness) and continue only at their own commit.

## 8. Rules

1. **Only held-out comparisons decide**, never practice, prose, reviews or tests.
2. **Only the Examiner authors the exam.** The Auditor may repair a new task’s hidden values and points before registration. Practice feedback can question coverage or fairness. Never patch domain rules, checks, tasks, packs, kept harnesses or logs; fix cross-domain defects.
3. **Only §1's inputs cross the wall.** With the same explicit messages and budget, perturbing hidden values, points, checks, `judge` criteria, marks or held-out winners must leave Builder and Solver messages byte-identical, apart from the points and marks of open practice the Builder solved and the tally of a `fresh` reading. Keep other Examiner messages private and test both directions of the boundary on seat PRs.
4. **Pre-register terms before solving; never alter post hoc.** New work cannot enter a registered draw. Nobody repairs or withdraws a registered task.
5. **Solve both arms afresh under identical conditions**, tools and web search included. No cached comparison solves.
6. **Single rollouts are weak evidence**; label any single solve shown to an agent.
7. **Non-results are neither passes nor fails**; retry and exclude from denominators.
8. **Rejections count only once adjudicated**; blind operator labels override Auditor rulings.
9. **Grade by files and rules, never by likeness to one answer.** Every sound method counts. Answers of the author and the Auditor only show whether a task can be done and how it is marked. The plain agent’s one try sorts tasks before registration and is never counted. No stronger solver filters tasks. A seat may look up standards, methods and published figures, never the answer to a task.
10. **No unadmitted agent-authored measurement instrument.** Unpinned checks, Examiner `.toolchain/` engines, and `judge` items fault unless admitted.
11. **The host owns resource limits**; no workspace file can ask for more time, turns or disk.
12. **One owner per decision, one reader per fact.** Delete duplicates.
13. **Add machinery only on empirical evidence** (`owner → live reader → decision → evidence → hostile test`). Keep new diagnostics read-only until a replay flips decisions, and delete what they supersede. Give every new rule the count that ends it, and drop it when that count arrives.
14. **Stop when nothing can be learned** (refuse invalid launches; skip dead providers).
15. **Credit and session limits are no defects.** Wait out named resets or resume from the log at the same commit. Investigate only other 429s, timeouts and crashes.

## 9. Status, evidence and claims

Rungs (never vague "done"): `planned` < `present in source` < `proved without a model` < `exercised live` < `shown in an outcome`, or `withdrawn`.
Source order: `log events > log fold > source & tests > printed line > PR text > agent's account`.

| Claim | Required evidence |
| --- | --- |
| Step / no step | Reading with condition, `N` and room. A step alone shows no transfer. No-step shows no equivalence, and without room it says nothing |
| Mechanism / refusal | Live log event or refusal text (proves the trigger, not a gain) |
| Harness attribution | Ablation against `programs-of:<digest>` |

Tests prove paths, no gain. One OS proves nothing about another's wall, and a run speaks only for its commit (`runs source`). Quote denominators, binomial CIs (`0/n`: `≤ 3/n`), looks and matched active hours. Keep **instrument health** apart from **product outcome**.

## 10. Runs with a real model

Go from free to dear and stop at the first step that proves you wrong (`try-before-launch`, `run-improvement-campaign`):

1. **Without a model:** replay the archive, rehearse scripted campaigns that win, tie and lose, and simulate from logged solves what the change could gain.
2. **A written forecast** before any spending: what you expect, what would refute it and what the trial cannot show. Record the result beside it.
3. **One live seat**, resumed at the decision under test.
4. **A small harness directly** against the plain agent, on new tasks with proven room.
5. **A campaign:** `runs fresh <domain>` with the active brief in `tools/runs/domains.json` at the campaign commit. It launches with `--ablation`, so the host pauses once after two candidate comparisons. Pass `--no-ablation` only on explicit operator instruction. Check the resolved pack in the preview, and matching opening prompts before you compare runs.

From step 3 on, each named run needs explicit operator approval that names the backend (`real-model-runs.md`). Approval of one step never covers the next. An unavailable wall (Seatbelt on macOS, Bubblewrap on Linux) is a typed non-result. Launch from a clean dedicated worktree at one published commit, never main; inherited promotions never count. Verify reviewer auth on the host. Never stop a live run to patch it, report every attempt, and never open, print or copy `--env-file` or `.env*`. Keep external benchmark selection independent.

## 11. Working in the repository

Use pinned Bun (`package.json`), keep `.githooks` on, run `bun run test -- <paths>` while iterating and `bun run gate` at the top (`repository-practice`). `ci.yml` runs once per landing. Go on with the next PR while checks and reviews run, but read each result and fix what it finds before you call that PR done.

**Never touch:** `.ana/` (except `.ana/wri/`), `data/runs/`, packs, checks, kept harnesses, `.env*`, credentials, deps, shell profiles, or SSH (`vendor/` needs verbatim provenance + documented edits). Keep operator infra (hosts, accounts, jobs, home paths, full run names) out of tracked files, commits and PRs. Never edit another session's PR, worktree or run.

`stack-pr` owns the stack: one worktree per PR, no `git stash`, every commit passes its checks, `land -- <top> --sanitize`, push with `--force-with-lease`, a category label and `I0`–`I3`. `--from`, merges and tags wait for the operator. Releases consolidate at the top (`consolidate-stack`), read their proof runs by `lifecycle-policy.md` (blocking from `1.0`) and land via `land --merge --tag vX.Y.Z`. An upgrade deletes the code it supersedes and migrates renames in the same PR.

## 12. Code that passes the first time

Read `tools/oxlint/HABITS.md` before editing. It owns the lint checklist, the `src/meta/` catalogue, the test rules and the size and layer walls of `tools/loc/source-policy.ts` (`AGENTS.md ≤ 24,000` B). Run `bun run fmt <paths>` before staging.
- **Zero debt:** Keep `bun run lint -- --strict`, `bun run simplify -- --gate` and `ana/no-comments` at zero and never disable a plugin rule. Decisions live in `docs/adr/`. Reuse upstream primitives, rewrite brittle owners. Search `studies/` and the skills too before you call code unused.
- **Tests:** Prefer bounded exhaustive, state-space, perturbation-wall and table tests over examples. Try checks on sound work as much as on faulty. `reach.ts` and `mutate.ts` (`test-code-alignment`) stay: whatever is cut, tests cover every decision that remains. Kill surviving mutants by simplifying code first (`commit-r`).

## 13. Writing

Plain, calm European English: principles, present behaviour and reasons, never chronology. Exact figures with denominators or axes, §14 terms, backticks for identifiers and paths, each fact once. Correct your own errors openly.

## 14. Terms and map

**Plain agent:** the Solver without a built harness. **Room:** what it leaves unscored on sound keys. **Held-out:** scored, hidden from Builder. **Practice:** released tasks, never scored in a comparison. **Valid:** passes checks in limits. **Reference harness:** the one the next candidate meets, `baseStarter` at first. **Round:** Builder + comparison. **Scrub:** stop, no WRI. **Pause:** clean stop → WRI → repairs → draft PR. More terms and the source map: `terms-and-map.md` in `repository-practice`.
