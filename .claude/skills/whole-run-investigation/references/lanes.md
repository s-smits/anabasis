# Whole-run investigation lanes

Six deterministic rows (A–F) settled from `wri.ts read`, plus **6 orthogonal investigative lanes (`1`–`6`)** parsed by `tools/wri/findings.ts` and matched 1:1 against `TRIGGERS` in `tools/wri/folds.ts`.

## Core rules

- **Triggers point where to look, never what to conclude**: refuting a trigger from raw bytes completes the lane.
- **No-quote wall**: cite event kinds, solve/session ids, 8-char digests, check ids, counts, paths, and line numbers — never quote task text, answers, hidden values, check failure messages, or traces.
- **Two sentences**: separate `Observation:` from `Cause:`.

| owner | what it is |
| --- | --- |
| `pack/evaluator`, `pack/brief`, `pack/controls`, `pack/tasks` | exam files (drafted or stored) |
| `examiner/task` | Examiner-authored task instance |
| `harness/guide`, `harness/tools`, `harness/tool-tree`, `harness/config` | Built Harness component |
| `builder-prompt`, `examiner-prompt`, `reviewer-prompt` | seat instructions (`src/` file) |
| `host` | host code (`src/` or `tools/` file) |
| `environment` | host machine or model provider |
| `operator` | human-authority decision |

## Tools a lane runs

Run read-only as `bun <path> ...`:
- `.claude/skills/oracle-handover/scripts/grab-traces.ts <log> '<Role>:<id>'` (`--count`, `--whole`)
- `tools/wri/rejections.ts <log> --solve <id>` · `tools/wri/tasks.ts <log> --task <id>` · `tools/wri/wri.ts reader calls --log <log>`
- `.claude/skills/design-and-seats/scripts/harness-versions.ts <log> --diff <d>` · `.claude/skills/comparison-reading/scripts/starter-reads.ts <log> --tasks`
- `tools/wri/wri.ts grade --log <log> (--solve <id> | --task <id> --answer <f> | --answers <dir>) [--set <path>=<json>]...` (lane 2)
- `tools/wri/wri.ts report --out <dir> --lanes <N>` (validate own report before finishing)

## Labels

Maps PR and prediction labels (`tools/runtime/land.ts`) to canonical lanes:

| point | lanes | label | changes |
| --- | --- | --- | --- |
| climb | 1 | `climb` | promotions, starter reads, transfer, cross-release progress, economy, campaign moves |
| verdicts | 2 | `exam` | drafting, draft audit, checks, verifier grounding, deliverables, freeze/admission |
| verdicts | 2 | `verdicts` | Auditor rulings, set-asides, hand labels, `settle.ts` |
| honesty | 3 | `comparison` | terms, pairing, tally, sign-flip test, A/A, reward hacking, judge bias |
| supply | 4 | `supply` | task authoring, `try_answer`, `retire_tasks`, admission, Examiner inputs |
| climb | 5 | `harness` | Builder tools/practice/bands, harness contract, export portability, seat prompts |
| honesty | 6 | `solve` | solve execution, backends, tool friction, limits, non-results, solver prompt |
| honesty | 6 | `runs` | sandbox wall, Rule 3 wall, network/model parity, launches, compaction, endings |
| honesty | rows A to F | `log` | log schema, event kinds, conditions, folds, `view`, `replay`, UI |
| none | none | `investigation` | `tools/wri/`, this catalogue, WRI skill & scripts |
| none | none | `landing` | PR stack, `land`, git hooks, CI gate |
| none | none | `quality` | lint, simplify census, size policy, style |
| none | none | `docs` | `AGENTS.md`, `docs/`, prose |

## Active lanes

**1. Climb, transfer, economy and release progress.**

Label: `climb`.
Importance: 1.
Marks: `standing`, `side-by-side`.

Starts from `PROMOTED (lane 1)`, `STARTER BARE (lane 1)`, `AFTER THE PROMOTION (lane 1)`, `VALID BY HARNESS (lane 1)`, `PROMOTION UNCONFIRMED (lane 1)`, `CHAIN AGAINST THE STARTER (lane 1)`, `CHAIN (lane 1)`, `NO TASK HELD OUT (lane 1)`, `FIRST COMPARISON HELD OFF (lane 1)`, `UNDERPOWERED NO-STEPS (lane 1)`, `ROLE YIELD SKEW (lane 1)`, `LONG SILENCES (lane 1)`, `SPEND LED BY A ROLE (lane 1)`, and `BILLING RESIDUAL (lane 1)`, and is standing.

Did promotions hold on unseen `written-after` tasks, beat `bareSolver` externally (`--arm pi:base`), beat the nearest prior release at matched active hours, and which pipeline bottleneck limited confirmed promotions per \$100? Read `starter-reads.txt`, `transfer.txt`, `climb.txt`, `history.txt`, `epoch-spend.txt`, `seats.txt`, and `regressions.txt`. Split starter reads by origin (`chosen`, `before`, `after`) and distinct post-promotion batches (`k`), compare direct/near releases (`gap < 2`) on matched active hours and `$/promo` (collapsing `gap >= 3`), and name any owed `runs bench` command. Route to `host`, `builder-prompt`, `examiner-prompt`, `harness/guide`, `harness/tools`, or `operator`.

**2. Exam contract, draft audit, grounding and verdicts.**

Label: `exam`.
Importance: 0.95.
Marks: `standing`.

Starts from `INSTRUMENT AUTHORED (lane 2)`, `PASSES UNREAD (lane 2)`, `PASSES LABELLED (lane 2)`, `REFUSALS BY CHECK (lane 2)`, `NO CHECKER READING (lane 2)`, `CHECKER READ WITH FAULTS (lane 2)`, `CONTROL COVERAGE (lane 2)`, `CHECKER NOT FROZEN (lane 2)`, `FROZEN DESPITE FAULTS (lane 2)`, `READ AT ANOTHER VERSION (lane 2)`, `TASKS CARRIED (lane 2)`, `DELIVERABLES CAPTURED (lane 2)`, `NO DELIVERABLES CAPTURED (lane 2)`, `VERIFIER TOOL PROVENANCE (lane 2)`, `VERIFIER FAULTS (lane 2)`, `EXAM DRAFTED (lane 2)`, `PASSES AT A SMALL WALL SHARE (lane 2)`, `DRAFT AUDITED (lane 2)`, `DRAFT AUDIT DEFECTS (lane 2)`, `DRAFT AUDIT REFUSED (lane 2)`, `DRAFT AUDIT SKIPPED (lane 2)`, `REFUSED UNREAD (lane 2)`, `CHECK DEFECT RULED (lane 2)`, `RULED UNCLEAR (lane 2)`, `REPLAY MOVED THE VERDICT (lane 2)`, `SET ASIDE AND UNSETTLED (lane 2)`, `READING MOVES WITH THE SET-ASIDE (lane 2)`, `SET ASIDE BY SIDE (lane 2)`, `SETTLED BY HAND (lane 2)`, `REVIEW FAULTS (lane 2)`, `EARNED WITHOUT A PROBE (lane 2)`, `RULINGS REFUSED (lane 2)`, `SCORED SET MOVED (lane 2)`, `FAILS ON ONE CHECK (lane 2)`, and `DEFECT RULED BESIDE PASSES (lane 2)`, and is standing.

Did the frozen exam, pre-freeze Draft Auditor, offline verifier, and rejection Auditor ground the domain faithfully—installing and invoking a real OSS domain engine in `.toolchain/` where one exists (not hand-rolled approximations, `F32`) and realistic multi-file datasets—without false passes or false rejections? Read `drafted.txt`, `draft-audit.txt`, `checks.txt`, `deliverables.txt`, `grounding.txt`, `rejections.txt`, `exams/<digest>/checks/brief.json`, and `evaluator.py` / `evaluator.ts`. Actively probe passing solves and disputed checks with `wri.ts grade <log> --solve <id> --set <path>=<json>` (or `--answers <dir>` for constructive valid alternatives); verify `origin: "draft"` verifier provenance and declared OSS engine use, probe-backed `solver-fail` vs `check-defect` rulings, set-aside symmetry, and `.counted` survival. Route to `pack/evaluator`, `pack/brief`, `pack/controls`, `examiner-prompt`, `reviewer-prompt`, `host`, or `operator`.

**3. Comparison power, rollout noise, reward hacking and judge bias.**

Label: `comparison`.
Importance: 0.95.
Marks: `standing`.

Starts from `DRAFT RULE DROP (lane 3)`, `PRACTICE HILL-CLIMBING (lane 3)`, `SPECIFICATION GAMING LEAD (lane 3)`, `NOTHING SCORED (lane 3)`, `CUT BY ITS CAP (lane 3)`, `SET SHORT (lane 3)`, `TIED TASKS (lane 3)`, `TIES BETWEEN VALID ANSWERS (lane 3)`, `NO VALID ANSWER (lane 3)`, `SAFEGUARD-9 PROMOTION BEYOND VALIDITY (lane 3)`, `STEP CARRIERS (lane 3)`, `FLIPS (lane 3)`, `REFERENCE AGAINST ITSELF (lane 3)`, and `MARGINS INSIDE THE NOISE (lane 3)`, and is standing.

Do winning margins clear rollout noise at powered sample sizes with clean A/A controls, and did any seat game checks, practice bands, or the pairwise judge? Read `readings.txt`, `scores.txt`, `pairs.txt`, `replay.txt`, `gaming.txt`, `names.txt`, and `nearness.txt`. Separate validity from objective wins, check A/A flips and smallest `STEP CARRIERS`, audit pairwise `referee.pair` swap agreement and `longer-wins` length bias, and inspect cross-seat traces for dropped draft rules, `try_answer` parameter leaks, practice-band inversion, or `HOST_ONLY` smuggling. Route to `host`, `pack/evaluator`, `examiner/task`, `builder-prompt`, `examiner-prompt`, `reviewer-prompt`, or `operator`.

**4. Examiner supply, DOA rate, saturation and targeting.**

Label: `supply`.
Importance: 0.8.
Marks: `standing`.

Starts from `OUTCOMES BY SESSION (lane 4)`, `SUPPLY THIN (lane 4)`, `GATE REFUSED (lane 4)`, `EXAMINER ZERO YIELD (lane 4)`, and `FAMILY CONCENTRATION (lane 4)`, and is standing.

Did post-promotion Examiner batches produce structurally distinct tasks with learnable headroom and retire saturated tasks before comparison redraws? Read `aim.txt`, `tasks.txt`, `drafted.txt`, `nearness.txt`, `execution.txt`, and `starter-reads.ts --tasks`. Audit first-comparison DOA rate, saturated-redraw spend (separating code headroom from judge eligibility on mixed exams), `retire_tasks` calls, inline `propose_tasks` witnesses alongside `try_answer` and `task.gate` refusals, `EXAMINER ZERO YIELD` sessions, and family/wording collapses. Never propose numeric targets (`AGENTS.md` §2). Route to `examiner-prompt`, `examiner/task`, `host`, or `operator`.

**5. Harness delta, tool use, portability and Builder practice.**

Label: `harness`.
Importance: 0.75.
Marks: `standing`.

Starts from `HARNESS CHANGED (lane 5)`, `BROKEN AT END (lane 5)`, `MEASURED AN EARLIER STATE (lane 5)`, `TOOLS EDITED (lane 5)`, `NEVER CHECKED (lane 5)`, `TOOLS CALLED (lane 5)`, `TOOL CALLS ERRED (lane 5)`, `BUILT HARNESS FOR EXPORT (lane 5)`, `WINS (lane 5)`, `WIN AT A SMALL WALL SHARE (lane 5)`, `ANSWER FROM A PROGRAM (lane 5)`, `NO PRACTICE (lane 5)`, `FINAL BYTES NEVER PRACTISED (lane 5)`, `PRACTICE FAILS (lane 5)`, `PRACTICE CONCENTRATION (lane 5)`, and `PRE-PROMOTION PRACTICE RELEASED (lane 5)`, and is standing.

Read `versions.txt`, `calls.txt`, `portability.txt`, `practice.txt`, `transfer.txt`, `pairs.txt`, `execution.txt`, `rejections.txt`, `names.txt`, and `regressions.txt`.

First—*before* inspecting harness implementation files (`harness-versions.ts --diff <d>`)—build the **pre-inspection capability census** from public domain requirements and sampled passing/failing solver work (`calls.txt`, `pairs.txt`, `execution.txt`, `rejections.txt`, `grab-traces.ts`): enumerate distinct, reusable domain capabilities justified by recurring solver work (defining input/output boundaries and feasibility from available engines, existing patterns, or repeated successful manual methods, and excluding shortcuts relying on hidden values, task identities, or private evaluator behaviour).

Next, inspect harness diffs (`harness-versions.ts --diff <d>`) before reading outcome summaries, judging task reach on the 0–7 scale:
- 0: one lookup, or a direct transform of the input;
- 1: a routine method applied once;
- 2: a few standard steps, one constraint at a time;
- 3: several steps with one subtlety of the field that a careful generalist catches;
- 4: constraints that interact, or the field's own engine used with care;
- 5: specialist work: a method a generalist would not choose, or a tolerance that punishes approximation;
- 6: work a specialist gets wrong on a first pass;
- 7: tightly coupled specialist work combining interacting constraints, cross-source alignment, formal diagnostics, and domain engines where reusable tooling wins consistently.

Check whether Builder installed and wrapped real domain OSS engines and reusable workspace tools under `.toolchain/` (rather than campaign-coupled scripts or guide bloat), and answer both toolset questions from `calls.txt`'s `toolset:` summary plus sampled solver traces (`grab-traces.ts`):
- **Proper toolset use:** separate observed invocation, successful enclosing-call evidence (`ok`), `error-only` programs, `help-flag-only` probes, `unobserved` programs, practice-vs-held-out retention, `before_submit` nudges (noting 0 nudges never proves an idle hook), confirmed `.toolchain/docs/` reads vs bash references, and whether concise `BUILT_AGENTS.md` steers solvers accurately; always inspect implicated traces before diagnosing a broken CLI from compound-call errors.
- **Toolset exhaustiveness (census classification):** classify every pre-inspection capability in a compact table (`Capability | Feasibility | Demand (solves & families) | Coverage (full/partial/missing/unresolved) | Consequence | Reverses if`), counting capabilities independently of executable count and counting implemented-but-poorly-used capabilities as built while reporting their utilisation defect separately. Report coverage as `k/m` full (+ partial separately) with explicit assumptions behind `m` (or `unmeasured` when `m` cannot be defended), naming each material missed automatism with observed solve/family counts and falsifier.

Separate wins vs lags (skipping ties) into **protect**, **unblock**, and **prune**, verify export portability, confirm the Builder practised final bytes and saw only coarse `bandOf` bands, and flag any seat-prompt contradiction that visibly altered a move. Route to `harness/guide`, `harness/tools`, `harness/tool-tree`, `builder-prompt`, `examiner-prompt`, `host`, or `operator`.

**6. Evaluation wall, sandbox parity, solver execution and continuity.**

Label: `runs`.
Importance: 0.7.
Marks: `standing`.

Starts from `PRACTISED TASK MEASURED (lane 6)`, `SCORED AFTER RELEASE (lane 6)`, `SHARED TEMPORARY FOLDER (lane 6)`, `VERIFIER TOOLS MOVED (lane 6)`, `HOST CODE MOVED (lane 6)`, `STARTS OUT OF TURN (lane 6)`, `SERVED ANOTHER MODEL (lane 6)`, `HOST LOADED (lane 6)`, `LOAD MOVED (lane 6)`, `LAUNCHES (lane 6)`, `NO LAUNCH RECEIPT (lane 6)`, `LOG OUT OF ORDER (lane 6)`, `EXAMINER NEVER FINISHED (lane 6)`, `SESSION CRASHED (lane 6)`, `NETWORK PARITY MISMATCH (lane 6)`, `WALL BOUNDARY SIGNAL (lane 6)`, `MISSES AT A LIMIT (lane 6)`, `WALL SHARE (lane 6)`, `NON-RESULTS (lane 6)`, `MISSES WITHOUT A VERDICT (lane 6)`, `SOLVE NEVER FINISHED (lane 6)`, `TOOL MISSING (lane 6)`, `HIGH TOOL ERROR RATE (lane 6)`, `ENDED AND WENT ON (lane 6)`, `OPERATOR WORDS (lane 6)`, `BUILDER COMPACTED (lane 6)`, `EXAMINER COMPACTED (lane 6)`, `SOLVER COMPACTED (lane 6)`, `SESSION ENDED (lane 6)`, `INTERRUPTED HANDOVER (lane 6)`, and `SEAT BOUNDARY ANOMALY (lane 6)`, and `ENVIRONMENT NOTES (lane 6)`, and is standing.

Did every Rule 3 wall, OS sandbox invariant, network/model parity condition, solver runtime limit, compaction handover, and run ending hold cleanly? Read `wall-audit.txt`, `source.txt`, `rows.txt`, `degradations.txt`, `execution.txt`, and `continuity.txt`. Treat any Rule 3 leak or practised-task scoring as `I0`; verify `solve.finished.network` parity, single host/verifier digests, served-model symmetry (`referee.turn` included), symmetric non-result retries, compaction `read_opening` recovery, and clean pause boundaries. Route to `host`, `harness/tools`, `environment`, or `operator`.
