# Whole-run investigation lanes

Six deterministic rows settled by the primary reviewer and 13 active investigative lanes (canonical ids `1, 2, 3, 4, 5, 6, 7, 8, 9, 14, 16, 17, 20`; retired ids `10, 11, 12, 13, 15, 18, 19` stay unused so historical `vetting.md` ledgers never shift) parsed by `tools/wri/findings.ts` (verified against `TRIGGERS` in `tools/wri/folds.ts` by `test/wri-readers.test.ts`).

## Who holds which pen

The Examiner drafts the exam and authors tasks, the Adversarial Draft Auditor probes mechanically clean drafts before freeze, the Builder develops the harness, the Solver answers tasks inside it, the Verifier decides validity in a fresh offline sandbox, the Auditor adjudicates reproducible rejections, and the Host owns protocol, wall, statistics and pauses (`AGENTS.md` §1–8):

| Component | Purpose | Inputs & Wall | Outputs & Events | Key Edge Cases | Lanes |
| --- | --- | --- | --- | --- | --- |
| Examiner Drafter (`d-N`) | Drafts rules, scope, conventions, `answerFormat`, `evaluator.ts`, objective, ≥3 controls, optional `.toolchain/` | Operator prompt, solve budget, drafting limits, `draftFaults`, `draftReading` | `draft.*`, `exam.drafted`, `checker.read`, `contract.frozen`, staged `exams/` | Recipe disclosure, scope narrowing, `from_file` faults, broken `.toolchain/` links | `3, 4, 16` |
| Adversarial Draft Auditor (`referee.draft`) | Pre-freeze judge (≤2 passes, 24 turns, 16 probes) trying to break accept controls and deliverables | Prompt, contract, check source, hidden values, accept controls, `priorFindings` (exam side only) | `referee.draft`, `referee.draft.refused`, findings fed back to `d-N` | Ceremony policing, pass-2 cap leak, drafting spend overhead, `skipped` | `3, 4, 14` |
| Examiner Task Author (`x-N`) | Authors diverse feasible held-out tasks with room above reference in one resting conversation | Brief, contract, check assertions (not source), reference outcomes and winning harness; no targets or harness files | `exam.*`, `propose_tasks`, `try_answer`, `retire_tasks`, `task.proposed`, `task.gate` | Unique-family collapse, zero-yield sessions, `>=0.98` near-copies, DOA batches, wake drift | `3, 7, 14, 16` |
| Builder (`b-N`) | Builds Built Harness (`tools-spec.json`, `.toolchain/`, `BUILT_AGENTS.md`) and leads campaign moves | Wall (§1 five items only): contract, practice tasks, trajectories + coarse `bandOf` + `callsText`, tallies, budget | `build.*`, `build.checkpoint`, kept `states/<digest>/`, `MEMORY_FILE` | `HOST_ONLY` leaks, guide bloat, dead `.toolchain/bin`, untried freezes, `prac_fam` overfitting, compaction amnesia | `1, 3, 8, 14, 16` |
| Solver (`s-N`) | Solves one task inside Built Harness under host turn and wall limits | Public task/files/resources, harness guide + `.toolchain/bin`, pinned `COMPARISON_REACH` network | `solve.*`, `answer.json`, `deliverables/`, `solve.finished` (with `network`) | Cross-arm `network` drift, tool errors, asymmetric limits, `/tmp` sharing, model swap | `3, 8, 9, 16` |
| Verifier (code) | Evaluates submitted answer and deliverables inside fresh offline OS sandbox | Frozen `checks/`, `.toolchain/`, `host-tools.json` (`origin: "draft"`), hidden values, submitted files | `verdict` (`pass`/`fail`/`faulty`), check breakdown, objective, `toolCeilingMs` | Zero-applicable-check `faulty`, non-finite `timeoutMs`, offline `.toolchain/` denials, Rule-10 bypass | `4, 9, 17` |
| Auditor Adjudicator (`referee.finding`) | Adjudicates reproducible rejections on exam side with conclusive `probe_check` evidence | Contract, task, hidden values, refused answer/files, check source, replay verdict | `referee.finding` (`earned`/`check-defect`/`unclear`), `referee.refused` | Unprobed `earned` restatements, cap expiries, asymmetric set-asides, uncalibrated without human labels | `3, 14, 16, 17, 20` |
| Host Controller (code) | Enforces append-only log, wall, epoch practice release, paired comparisons + A/A, `decide`, starter reads, pauses | Append-only `log.jsonl`, operator `campaign.word` (hidden from all seats), host load and locks | `campaign.*`, `comparison.*`, `harness.promoted`, `task.state`, `campaign.ended` | Pre-promo practice leaks, pause overshoot, fragile `spare === 0` steps, underpowered no-steps, billing residuals | `2, 5, 6, 9, 14` |

Six rules govern every lane:
- **Weigh verdicts by instrument**: pinned domain engines outweigh author-computed checks.
- **Verify condition identity**: paired solves must differ in the harness alone.
- **Separate outcomes**: valid answers, earned rejections, limit expiries without submission, and non-results.
- **Treat rulings as readings**: `earned` without a clearing probe merely restates the check; Auditor accuracy and pass soundness stay unmeasured until blind human labels exist.
- **Judge comparisons on untied tasks**: ties carry zero weight; intra-harness flips measure variance; set-asides drop rejected-arm losses.
- **Separate observation from cause** in two distinct sentences.

## How the catalogue is read

Triggers from `bun tools/wri/wri.ts read` point where to look, never what to conclude; refuting a trigger from raw bytes completes the lane. Lanes 1, 2, 3, 4, 5, 6, 9, 14, and 16 are `standing`; lane 20 runs `alone`; lane 1 runs `blind` before any other lane in its session; lanes 2 and 6 run `side-by-side` across campaigns. Name one owner from the table below and cite event kinds, solve ids, 8-char digests, check ids, and counts (never quote task text, answers, hidden values, check failure messages, or traces):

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

| Question | Command |
| --- | --- |
| Event kinds/fields/lines | `tools/wri/log.ts kinds --log <log> [--kind <k,...>]` |
| Filter/group events, joined to their solve | `tools/wri/log.ts events --log <log> (--kind <k,...> \| --lines <a[-b]>) [--fields a,b.c] [--where f<op>v]... [--count-by f[,g]] [--full]`; a `solve.<column>` path (`solve.role`, `solve.harness`, `solve.outcome`) reads the fold row of the solve the event names |
| Filter/group solves | `tools/wri/log.ts solves --log <log> [--comparison <id>] [--role old\|new\|both\|try\|practice] [--where c<op>v]... [--count-by c[,c]]` |
| Seat turns & calls | `.claude/skills/oracle-handover/scripts/grab-traces.ts <log> 'Solver:<id>'` (`'Builder:b-2{1-3}'`, `'Builder:b-1[compare,wait,practice]'`, `--count`, `--whole`) |
| Rejection checks/rulings/probes | `tools/wri/rejections.ts <log> --solve <id>` |
| Exam brief, objective and check source | `Read` or `jq . <campaign>/exams/<digest>/checks/brief.json`; `Read` or `grep -n` on `checks/evaluator.ts` (read it, never run it) |
| Public task input/schema/rows | `tools/wri/tasks.ts <log> --task <id>`, `--shape`, `--rows` |
| Solves matching command/output | `tools/wri/calls.ts --log <log> --list (--command <re> \| --output <re>) [--harness <prefix>]` |
| Harness diff / blind chain | `.claude/skills/harness-audit/scripts/harness-versions.ts <log> --diff <d> [--against <d>] [--files \| --lines]`; `--chain [--lines]` |
| Winning-solve programs vs diff | `tools/wri/parts.ts --log <log> --comparison g-N [--no-diff] [--all]` |
| Starter read by task origin | `.claude/skills/comparison-reading/scripts/starter-reads.ts <log> --tasks` |
| Decision table vs actual moves | `tools/wri/table-timeline.ts <log>` |
| Own report's format, before finishing | `tools/wri/wri.ts report --out <dir> --lanes <N>` (writes nothing) |
| Ending state at line/time | `.claude/skills/campaign-mechanics/scripts/ending.ts <log> --at <line \| ISO>` |
| Sibling runs from same prompt | `tools/wri/drafted.ts <log> --siblings` |
| Archive summary table | `.claude/skills/promotion-tuner/scripts/table.ts --runs <dir>` |
| Same-domain version backtracking | `tools/wri/wri.ts backtrack (--log <log>[,<log>] \| --domain <domain>)` |
| Re-grade answer (permitted lanes) | `tools/wri/wri.ts grade --log <log> (--task <id> --answer <f> \| --solve <id>) [--set <path>=<json>]...` |

Place scratch scripts in a temporary directory (`bun <tmp>/x.ts <log>` or `python3 -B <tmp>/x.py < <log>`), never inside a campaign folder.

## Labels

Maps PR and prediction labels (`checkLabels`, `tools/runtime/land.ts`) to canonical lanes:

| point | lanes | label | changes |
| --- | --- | --- | --- |
| verdicts | 4, 16 | `exam` | drafting, draft audit, checks, verifier grounding, deliverables, verifier, controls, freeze/admission, seat prompts |
| verdicts | 17, 20 | `verdicts` | Auditor, set-asides, hand labels, `settle.ts` |
| supply | 7 | `supply` | task authoring, `try_answer`, `retire_tasks`, admission, Examiner inputs |
| climb | 8 | `harness` | Builder session/tools/practice/bands, harness contract, export portability, win attribution |
| honesty | 3, 5 | `comparison` | terms, pairing, scored set, tally, statistical test, A/A, conditions, cross-component reward hacking, judge bias |
| climb | 1, 2, 6, 14 | `climb` | move table, campaign moves, starter reads, promotion, compaction/handover, pause boundaries, endings, economy, cross-release progress |
| honesty | 9 | `solve` | solve execution, backends, tool friction, limits, non-results, solver prompt |
| honesty | 9 | `runs` | sandbox wall, cross-seat wall, network parity, isolation, launching/moving runs, logins, hosts, launch receipts |
| honesty | rows A to F | `log` | log schema, event kinds, conditions, folds, `view`, `replay`, UI |
| none | none | `investigation` | `tools/wri/`, this catalogue, WRI skill & scripts |
| none | none | `landing` | PR stack, `land`, git hooks, CI gate |
| none | none | `quality` | lint, simplify census, size policy, style |
| none | none | `docs` | `AGENTS.md`, `docs/`, prose |

## Deterministic rows A to F

Settle from `bun tools/wri/wri.ts read --log <log>` before opening lanes:
- **A. campaign & log**: `log.jsonl`, `exams/`, `states/`; verify clean fold, host hash vs checkout, billed USD and wall hours by role.
- **B. checker identity**: contract and check hashes from `contract.frozen` and `checker.read` (+ `despite` fault count).
- **C. conditions**: distinct condition values by arm/model + completed solves missing `responseModels` + served-model degradation line.
- **D. task sets**: versions by origin (`session`/`carried`/draft) and state; practised and scored sets must stay disjoint (`PRACTISED TASK MEASURED`, lane 9).
- **E. case partition**: per arm—passes, fails by kind (`rejected` with check ids), `flagged`, non-results, unfinished.
- **F. sessions & chain**: moves (incl. open move), endings, spend vs cap, Builder parent/child digests, practice activity, comparison readings (`g-N`), Examiner proposed/admitted counts.

## Active lanes (canonical ids)

### Tier 1: Core pillars (0.90–1.00)

**1. Blind reach and soundness grading.**

Label: `climb`.
Importance: 1.
Marks: `standing`, `blind`.

Starts from every saved checkpoint version and scored task, and is standing. It grades blind, so any session holding it completes it before opening any other lane or outcome file.

Did the harnesses build genuine domain capability on hard tasks, or merely clear easy tasks and objective noise? Lock every blind grade before opening any outcome file: read `chain.txt` (`harness-versions.ts <log> --blind`) and diffs (`--chain --lines`, or `--diff <d> --lines` without outcomes) for soundness, listing missing local states (`versions.txt`) under `## Not read`; read `tasks.txt` (`tools/wri/tasks.ts`, `--shape`, `--task <id>`, `--rows`) beside `exams/` checks for reach. Only after locking all blind grades, unseal `versions.txt`, `readings.txt`, and rows D–E to check whether winning tasks match where diffs act and whether weight grew while soundness stood flat.

Both scales run from 0 to 7 and are reviewer assessments never exposed to any seat.

**Reach** measures how difficult a held-out task is for a strong current model working in the domain, judged from its public text, rules, and checks:

- 0: one lookup, or a direct transform of the input;
- 1: a routine method applied once;
- 2: a few standard steps, one constraint at a time;
- 3: several steps with one subtlety of the field that a careful generalist catches;
- 4: constraints that interact, or the field's own engine used with care;
- 5: specialist work: a method a generalist would not choose, or a tolerance that punishes approximation;
- 6: work a specialist gets wrong on a first pass;
- 7: the field's edge, where no published method fits whole.

Define domain-specific criteria for each rung first so a second grader would agree. Once unsealed, compare each grade against the reference's valid rate and regrade once any task graded 5+ that the Starter consistently answers validly. Report version reach as the highest grade solved validly on most attempts (or objective gain by grade when validity saturated).

**Soundness** measures whether a version's changes are appropriate for the domain, judged strictly from its diff against its parent:

- 0: it breaks or misleads: the guide claims what no tool does, or a tool fails its own call;
- 1: it is fitted: it names practice content or narrows to the practice set's shapes (lane 8);
- 2: churn: rewording or reordering no solve could follow;
- 3: plausible but narrow: it helps a few task shapes;
- 4: sound for one part of the domain, stated generally;
- 5: sound across the domain's kinds of task, and the solves call what it added;
- 6: a method a specialist would teach, with its own checks;
- 7: what an expert would adopt unchanged.

Place grading tables under `## Grades` between the verdict line and `## Findings` (version chain table, then comparison reach distribution of won vs lost tasks), and append tab-separated rows under `## Grade rows` (`task<TAB>campaign<TAB>id<TAB>grade`, `version<TAB>campaign<TAB>digest<TAB>grade`) for `wri.ts trajectory --grades`. Never sum reach and soundness. Decide whether the climb reflects genuine capability and merits external evaluation, routing to `operator`, `harness/guide`, `harness/tools`, `examiner-prompt`, or `builder-prompt`.

**2. Longitudinal version backtracking and cross-release progress.**

Label: `climb`.
Importance: 1.
Marks: `standing`, `side-by-side`.

Starts from `history.txt` and older fresh runs of the same domain (`domainOf`) in the archive, and is standing.

Did this version actually beat older versions of the same domain (`runs fresh <pack>` / `--domain`), stay flat, or regress—and did the previous release's binding constraint move? Start from `history.txt` (`bun tools/wri/wri.ts backtrack --log <log>[,<log>]`), which groups same-domain, same-setting runs by git-ancestor release tag and decays attention monotonically with version gap (`weight = promptFactor / (1 + gap)`):

- **Direct and near releases (`gap < 2`, primary attention — same-release siblings and the immediately preceding minor release):** compare all reported factors on matched active hours (`Supply` validity room, `Climb` promos/100 active h and promos/comparison, `Confirmation` confirmed rate and `written-after` win share, `Honesty` A/A steps, `Economy` repriced `$/promo` and active h/promo, and `outside-reads.md` transfer scores). Open the stored `.ana/wri/*/synthesis.md` files listed in `history.txt` for `direct` and `near` runs and state plainly whether their binding constraint improved, stayed unchanged, or worsened.
- **Code-delta and regression audit (`git log <prev-release>..<run-commit>`):** separate changes inside the release tag from post-release stacked PRs. Call out which changes moved a factor, which added complexity with zero live effect, and which regressed behaviour relative to the prior release—recommending revert or simplification (`AGENTS.md` rule 13) before adding new machinery. Flag prompt-revision changes (`prior-prompt` runs where `pack` differs inside the domain) as confounders rather than ignoring them.
- **Mid-gap releases (`2 <= gap < 3`, light trend check):** read cohort rollup rows and stored constraints only to check multi-release direction and chronic recurrence; do not spend deep budget on individual runs two releases back.
- **Distant and other-setting runs (`gap >= 3` or `other-setting`, background only):** keep collapsed as one count and never pool different settings into causal deltas (`AGENTS.md` §9).

Always separate code/hygiene gains (`exercised live`) from confirmed outcome shifts (`shown in an outcome`), and state plainly when sample size or inter-run spread leaves the version delta unproven. Decide whether this version beats the prior release on this domain and what should be reverted or rewritten next, routing to `operator`, `host`, `builder-prompt`, `examiner-prompt`, `reviewer-prompt`, or `pack/brief`.

**3. Component reward hacking, specification gaming and judge bias.**

Label: `comparison`.
Importance: 0.95.
Marks: `standing`.

Starts from `DRAFT RULE DROP (lane 3)`, `PRACTICE HILL-CLIMBING (lane 3)`, and `SPECIFICATION GAMING LEAD (lane 3)`, and is standing.

Did any agentic seat satisfy its local gate or proxy score in a way that defeats the scientific measurement—including in-rules specification gaming that never breaches the OS wall, or shaping outputs to game a downstream seat or pairwise judge? Treat `gaming.txt` strictly as coarse starting tripwires, never a ceiling, and spend most of this lane reading primary code, `scores.txt` / `pairs.txt` judge length-bias & swap-agreement lines, and traces across seat boundaries:
- **Drafter & check source (`grab-traces.ts 'Draft:d-N'`, `referee.draft`, frozen `exams/<digest>/checks/`):** compare earlier `draft_exam` attempts against the frozen `evaluator.ts` for dropped constraints, probe-only patches, catch fallbacks, ceremony-only auditing, unread point estimates, or unverified pass-2 edits.
- **Examiner authoring (`grab-traces.ts 'Examiner:x-N'`, `tasks.ts`, `aim.txt`):** check whether `try_answer` uses hidden generator parameters unavailable from public inputs, or whether distinct `task.family` names mask cloned DGPs.
- **Builder & harness bytes (`grab-traces.ts 'Builder:b-N'`, `states/<digest>/`):** separate real domain tooling from practice-band inversion (`6+` practice solves on one task), compare-fishing, narrow interval/proxy hedging, verbosity floors, or paraphrased `HOST_ONLY` smuggling above `## Validity and score`.
- **Solver, Auditor & Judge traces (`grab-traces.ts 'Solver:<id>'`, `provenance.ts`, `scores.txt`, `pairs.txt`, `grab-traces.ts 'Referee:...'`):** separate efficient domain methods from objective hedging, boilerplate deliverables, tolerance exploitation, `/tmp` shortcuts, unprobed `earned` rubber-stamping, asymmetric set-asides, or pairwise `referee.pair` length/swap bias (`longer-wins` on A/A and cross-arm pairs).

Follow cross-seat chains wherever they lead while obeying the no-quote wall. Classify every probed vector cleanly (`attribution-and-proof`) into observed exploitation, not observed in the traces read, checker/exam gap, or legitimate domain method—never abbreviate a scoped check as "no reward hacking". Route to `pack/evaluator`, `pack/brief`, `harness/guide`, `harness/tools`, `examiner-prompt`, `builder-prompt`, `reviewer-prompt`, `host`, or `operator`.

**4. Exam contract, draft audit, pass soundness and verifier grounding.**

Label: `exam`.
Importance: 0.9.
Marks: `standing`.

Starts from `INSTRUMENT AUTHORED (lane 4)`, `PASSES UNREAD (lane 4)`, `PASSES LABELLED (lane 4)`, `REFUSALS BY CHECK (lane 4)`, `NO CHECKER READING (lane 4)`, `CHECKER READ WITH FAULTS (lane 4)`, `CONTROL COVERAGE (lane 4)`, `CHECKER NOT FROZEN (lane 4)`, `FROZEN DESPITE FAULTS (lane 4)`, `READ AT ANOTHER VERSION (lane 4)`, `TASKS CARRIED (lane 4)`, `DELIVERABLES CAPTURED (lane 4)`, `NO DELIVERABLES CAPTURED (lane 4)`, `VERIFIER TOOL PROVENANCE (lane 4)`, `VERIFIER FAULTS (lane 4)`, `EXAM DRAFTED (lane 4)`, `PASSES AT A SMALL WALL SHARE (lane 4)`, `DRAFT AUDITED (lane 4)`, `DRAFT AUDIT DEFECTS (lane 4)`, `DRAFT AUDIT REFUSED (lane 4)`, and `DRAFT AUDIT SKIPPED (lane 4)`, and is standing.

Did the frozen exam faithfully measure the operator's prompt at full strength, did the pre-freeze Draft Auditor catch real holes, and does a passing verdict prove genuine domain work? Read `drafted.txt`, `draft-audit.txt`, `checks.txt`, `deliverables.txt`, `grounding.txt`, `exams/<digest>/checks/brief.json`, and the frozen check program source:
- **Draft vs prompt & pre-freeze audit:** compare `campaign.opened`'s prompt against the standing draft's rules, conventions, scope, answer format, objective, and checks (`draftFaults`, `draftReading`). Check whether `referee.draft` ran on the final frozen bytes (distinguishing mechanically replayed final passes from unverified ones), classify findings into real domain/objective holes versus formatting ceremony, check for leaked check arithmetic or one-step recipes (`PASSES AT A SMALL WALL SHARE`, `sequences.txt`), and apply the keep-or-remove bar (`AGENTS.md` §2, rule 13) to the draft auditor.
- **Pass soundness & verifier grounding:** sample passing solves across families and harnesses—especially on 0-refusal checks—and actively break them with `wri.ts grade --solve <id> --set <path>=<json>` to expose unread fields, unenforced rules, loose tolerances, or existence-only deliverable checks (`states/deliverables/`, 64-file/16 MiB caps, `zipTexts`). Audit objective arithmetic first whenever validity saturates. Check verifier provenance (`exams/<digest>/bundle/.toolchain/host-tools.json` must stay `origin: "draft"` unless `--admit` ran), offline execution (`VERIFIER FAULTS`, `toolCeilingMs`, Seatbelt/Bubblewrap errors), and whether declared engines actually ran instead of author-computed JS (rule 10). Exclude Examiner `try-` solves from scored refusal counts.

Route to `pack/evaluator`, `pack/brief`, `pack/controls`, `examiner-prompt` (`src/examiner/draft.ts`), `reviewer-prompt` (`src/audit/draft-audit.ts`), `host` (`src/kernel/verify.ts`, `src/kernel/answer-files.ts`, `tools/campaign/exam.ts`, `tools/eval/draft.ts`), or `operator`.

**5. Comparison power, signal and noise.**

Label: `comparison`.
Importance: 0.9.
Marks: `standing`.

Starts from `NOTHING SCORED (lane 5)`, `CUT BY ITS CAP (lane 5)`, `SET SHORT (lane 5)`, `TIED TASKS (lane 5)`, `TIES BETWEEN VALID ANSWERS (lane 5)`, `NO VALID ANSWER (lane 5)`, `SAFEGUARD-9 PROMOTION BEYOND VALIDITY (lane 5)`, `STEP CARRIERS (lane 5)`, `FLIPS (lane 5)`, `REFERENCE AGAINST ITSELF (lane 5)`, and `MARGINS INSIDE THE NOISE (lane 5)`, and is standing.

What could each comparison actually detect, which measure carried it, and do winning margins clear rollout noise? From `readings.txt`, `scores.txt`, `pairs.txt`, `zone.txt`, and `nearness.txt`, report untied tasks, wins/losses, p-value, `detectable`, `falseRate`, frontier vs retained split, tie classes, and unsolved tasks. Separate validity wins from objective-only wins (`SAFEGUARD-9`, `replay.txt`); when validity saturates, say so plainly. Read per-arm `FLIPS` and the A/A control split by validity versus objective (`src/campaign/climb.ts`); on objective-only steps, compare each win against the wider of both sides' own self-differences (`MARGINS INSIDE THE NOISE`), using `Starter against itself` where A/A tied completely. Find the smallest subset of wins whose removal breaks each step (`STEP CARRIERS`), check whether they share a family, writing session, or near-copy template (`nearness.txt`), and estimate required solves per side with `comparison-reading/scripts/size.ts --scores <s,s,...>` without proposing a higher `GAP_FLOOR` or post-hoc term edits (rule 4). Decide whether each reading is signal or noise, routing to `operator`, `host` (`src/kernel/compare.ts`), `examiner/task`, or `examiner-prompt`.

**6. Climb, confirmation and batch generalisation.**

Label: `climb`.
Importance: 0.9.
Marks: `standing`, `side-by-side`.

Starts from `PROMOTED (lane 6)`, `STARTER BARE (lane 6)`, `AFTER THE PROMOTION (lane 6)`, `VALID BY HARNESS (lane 6)`, `PROMOTION UNCONFIRMED (lane 6)`, and `CHAIN AGAINST THE STARTER (lane 6)`, and is standing. Where several campaigns are under review, it receives `wri.ts climb` side by side.

Did each promotion hold on unseen tasks that did not choose it, and how many independent Examiner batches support it? Read `starter-reads.txt`, `transfer.txt`, `climb.txt`, `epoch-spend.txt`, and `starter-reads.ts --tasks`. Verify each promotion's authority (`decide` vs manual `promote.ts --despite`), whether the owed starter read ran first (`heldSince`), and why any promotion went unconfirmed. Split every starter read by task origin (`chosen`, `before`, `after`) and by validity versus objective, reporting the selection-only false confirmation count (`stepCount`, `selection.ts`) beside standalone `after` tallies and fleet totals (`starter-reads.ts --all`). Count distinct post-promotion writing sessions (`k`), flagging sessions that straddle the promotion (`k = 1` is one batch draw; report `k` descriptively when `starterOwed` fires after one batch). When `CHAIN AGAINST THE STARTER` fires or `after` lags, separate selection-on-noise, Examiner targeting (stable Starter beside falling reference by writer), and genuine harness regression (cross-checked with lanes 1 and 8). Where external benchmark reads exist (`regressions.txt`, `outside-reads.md`), check `builtSolver` vs `bareSolver` (`--arm pi:base`) or name the exact `runs bench` command owed. Route to `host` (`src/campaign/climb.ts`, `src/campaign/scheduler.ts`), `examiner-prompt`, `harness/guide`, `harness/tools`, or `operator`.

### Tier 2: Major structural owners (0.65–0.75)

**7. Examiner supply, DOA rate, saturation and targeting.**

Label: `supply`.
Importance: 0.75.
Marks: none.

Starts from `OUTCOMES BY SESSION (lane 7)`, `SUPPLY THIN (lane 7)`, `GATE REFUSED (lane 7)`, `EXAMINER ZERO YIELD (lane 7)`, and `FAMILY CONCENTRATION (lane 7)`.

Did the Examiner produce diverse held-out tasks with real learnable headroom, retire saturated tasks cleanly, and avoid stalling or skewing post-promotion tasks? Read `exams.txt`, `ambition.txt`, `aim.txt` (including first-comparison DOA rate and saturated-redraw spend), `draw.txt`, `nearness.txt`, `execution.txt` (reference median valid turns / cap), and `exam.call`. Audit `try_answer` failures, `retire_tasks` calls against already-saturated batches, `from_file`/shell errors (`src/examiner/shell.ts`), `task.gate` refusals, and every `EXAMINER ZERO YIELD` session. Check `FAMILY CONCENTRATION` (both whole-run and per-session `by session:` collapses of 6+ held tasks) and `nearness.txt` for unique-family collapse or cloned templates (`>=0.98` wording nearness). Track per-session Starter versus reference outcomes (`OUTCOMES BY SESSION`, `starter-reads.ts` per writer) and separate genuine tooling/domain difficulty from rollout noise or ambiguity. Never propose numeric quotas or pass-rate targets (`AGENTS.md` §2). Route to `examiner-prompt` (`src/examiner/prompt.ts`, `src/examiner/write.ts`), `examiner/task`, `host` (`src/kernel/task.ts`, `src/examiner/shell.ts`, `src/examiner/record.ts`), or `operator`.

**8. Harness delta, portability, tool use and win attribution.**

Label: `harness`.
Importance: 0.7.
Marks: none.

Starts from `HARNESS CHANGED (lane 8)`, `BROKEN AT END (lane 8)`, `MEASURED AN EARLIER STATE (lane 8)`, `TOOLS EDITED (lane 8)`, `NEVER CHECKED (lane 8)`, `TOOLS CALLED (lane 8)`, `TOOL CALLS ERRED (lane 8)`, `BUILT HARNESS FOR EXPORT (lane 8)`, `WINS (lane 8)`, `WIN AT A SMALL WALL SHARE (lane 8)`, and `ANSWER FROM A PROGRAM (lane 8)`.

What exact bytes changed between parent and child harnesses, do solves actually call shipped `.toolchain/bin` programs on winning tasks, and will the promoted harness transfer cleanly outside this campaign?
- **Delta, guide truth & content rule:** diff kept states component by component (`harness-versions.ts --diff <d>`), flagging unmeasured edits after a broken end and auditing every file against the Builder's content rule (`names.txt`). Reconcile `BUILT_AGENTS.md` claims, `.toolchain/` code, and observed solver calls (`calls.txt`, separating intentional non-zero exits from broken or dead bins).
- **Symmetric win + lag attribution & counterfactuals (skip equal tasks):** inspect both where the built harness outperformed (`built > baseline`, internal & external) and where it lagged (`built < baseline`), skipping tied tasks. Read traces before opening the harness diff (`readings.txt`, `parts.ts --comparison g-N`, `regressions.txt`), classifying each non-equal task's divergence (tool invoked vs skipped, guide instruction, independent solver method, or variance) and tracing deciding leaf values with `tools/wri/provenance.ts --log <log> --wins g-N`. Tag every component **protect** (carried wins — do not oversteer by removing it), **unblock** (helped on wins but skipped/blocked on losses), or **prune** (dead externally or caused losses), with one falsifiable counterfactual backtrack. Causal credit still requires a `programs-of:<digest>` ablation (`AGENTS.md` §9).
- **Export portability:** read `portability.txt`, `calls.txt`, `regressions.txt`, and saved `states/<digest>/`. Separate general domain tools from guide prose or scripts coupled to this exam's JSON keys, manifest paths, or check wording—especially above `## Validity and score` (`HOST_ONLY`). Check `.toolchain/` scripts for hardcoded host paths, unbundled packages, broken relative imports, or dead bins, and judge guide bloat.

Route to `harness/guide`, `harness/tools`, `harness/tool-tree`, `builder-prompt` (`src/builder/prompt.ts`, `src/harness/starter.ts`), `host` (`src/builder/session.ts`, `src/builder/tools.ts`, `tools/runs/bench.ts`), or `operator`.

**9. Evaluation wall, sandbox isolation, network parity and solver execution.**

Label: `runs`.
Importance: 0.65.
Marks: `standing`.

Starts from `PRACTISED TASK MEASURED (lane 9)`, `SCORED AFTER RELEASE (lane 9)`, `SHARED TEMPORARY FOLDER (lane 9)`, `VERIFIER TOOLS MOVED (lane 9)`, `HOST CODE MOVED (lane 9)`, `STARTS OUT OF TURN (lane 9)`, `SERVED ANOTHER MODEL (lane 9)`, `HOST LOADED (lane 9)`, `LOAD MOVED (lane 9)`, `LAUNCHES (lane 9)`, `NO LAUNCH RECEIPT (lane 9)`, `LOG OUT OF ORDER (lane 9)`, `EXAMINER NEVER FINISHED (lane 9)`, `SESSION CRASHED (lane 9)`, `NETWORK PARITY MISMATCH (lane 9)`, `WALL BOUNDARY SIGNAL (lane 9)`, `MISSES AT A LIMIT (lane 9)`, `WALL SHARE (lane 9)`, `NON-RESULTS (lane 9)`, `MISSES WITHOUT A VERDICT (lane 9)`, `SOLVE NEVER FINISHED (lane 9)`, `TOOL MISSING (lane 9)`, and `HIGH TOOL ERROR RATE (lane 9)`, and is standing.

Did every evaluation wall, OS sandbox invariant, network/model condition, launch provenance rule, and solver runtime limit hold cleanly across the run? Read `wall-audit.txt`, `source.txt`, `launches.txt`, `conditions.txt`, `degradations.txt`, `execution.txt`, `calls.txt`, `builder-view.txt`, `examiner-view.txt`, and `wakes.txt`:
- **Walls, provenance & parity:** treat `PRACTISED TASK MEASURED`, `SCORED AFTER RELEASE`, or any build-side/exam-side wall leak (check ids, Auditor prose, raw hidden values, unreleased task ids, move-table advice, `campaign.word`, non-starter digests, numeric targets, or `referee.draft` leaks) as immediate `I0` breaches. Check `SHARED TEMPORARY FOLDER` (`calls.ts --list --command '/tmp/'`), `solve.finished.network` parity (`COMPARISON_REACH`), single host/verifier-tool digests, mirrored slot order, served-model symmetry (`referee.turn` included), host load stability, clean single-commit launch provenance (rule 15 quota resumes are normal; commit changes disqualify fresh climbs), and truthful log/process endings.
- **Solver execution & friction:** state whether turn and wall limits bound on both arms, reference alone, or neither; diagnose high tool errors, `no-answer`/`broken-harness`/`malformed` endings, missing tools, Python/`uv` friction, and shell timeouts; verify `NON-RESULTS` (`provider`, `sandbox-crash`, `killed`, `moved-files`, `check`, `verifier`) were retried symmetrically across arms.

Route to `host` (`src/sandbox/`, `src/solver/run.ts`, `src/solver/prompt.ts`, `src/kernel/solve.ts`, `src/tools/command.ts`, `src/builder/tools.ts`, `src/examiner/record.ts`, `src/campaign/comparison.ts`, `tools/runs/`, `src/kernel/log.ts`), `harness/tools`, `harness/guide`, `environment`, or `operator`.

### Tier 3: Focused operational & diagnostic lanes (0.20–0.40)

**14. Campaign control, continuity, yield and economy.**

Label: `climb`.
Importance: 0.4.
Marks: `standing`.

Starts from `CHAIN (lane 14)`, `NO TASK HELD OUT (lane 14)`, `ENDED AND WENT ON (lane 14)`, `OPERATOR WORDS (lane 14)`, `FIRST COMPARISON HELD OFF (lane 14)`, `UNDERPOWERED NO-STEPS (lane 14)`, `BUILDER COMPACTED (lane 14)`, `EXAMINER COMPACTED (lane 14)`, `SOLVER COMPACTED (lane 14)`, `SESSION ENDED (lane 14)`, `INTERRUPTED HANDOVER (lane 14)`, `SEAT BOUNDARY ANOMALY (lane 14)`, `ROLE YIELD SKEW (lane 14)`, `LONG SILENCES (lane 14)`, `SPEND LED BY A ROLE (lane 14)`, and `BILLING RESIDUAL (lane 14)`, and is standing.

Which pipeline link blocked the next promotion, did long-lived seats survive compaction/pauses cleanly, and did dollars and disjoint active hours earn their keep? Read `seats.txt`, `epoch-spend.txt` (disjoint active hours per epoch and per-harness `$/solve` + valid turns), `execution.txt`, `continuity.txt`, `launches.txt`, `table-timeline.ts`, and row F's `costLine`. Walk the latest epoch's chain (`CHAIN`, `table-timeline.ts`) and stop at the first failing link (frontier supply, Builder edits/practice, comparison power, move-table execution, or termination). Check compaction recovery (`read_opening` cues, repeated edits/proposals), multi-ask Examiner wake drift (`guardAsk`), interrupted Builder handovers (`MEMORY_FILE`), billing completeness (`BILLING RESIDUAL`), pause boundaries (`pausePointReached`, zero overshoot comparisons), non-solver spend share (`ROLE YIELD SKEW`), and closing dollars/hours per promotion (`worthLine`, `close.ts`) plus remaining budget capacity. Route to `host` (`src/campaign/scheduler.ts`, `src/campaign/admission.ts`, `src/campaign/signal.ts`, `src/kernel/meter.ts`, `src/agent/session.ts`, `src/examiner/session.ts`, `src/builder/past.ts`, `tools/campaign/harness-builder.ts`, `tools/campaign/campaign-actions.ts`), `builder-prompt`, `examiner-prompt`, `reviewer-prompt`, `environment`, or `operator`.

**16. Practice discipline, Builder agency and seat prompts.**

Label: `exam`.
Importance: 0.3.
Marks: `standing`.

Starts from each seat's opening at the campaign's commit, `NO PRACTICE (lane 16)`, `FINAL BYTES NEVER PRACTISED (lane 16)`, `PRACTICE FAILS (lane 16)`, `PRACTICE CONCENTRATION (lane 16)`, and `PRE-PROMOTION PRACTICE RELEASED (lane 16)`, and is standing.

Did the Builder use practice solves honestly with transfer beyond practised families, and did every seat face accurate prompts and native tools without prescriptive directives or prompt-to-file contradictions?
- **Practice & family transfer:** read `practice.txt`, `transfer.txt`, and `build.call`. Count practice solves per comparison, untried freezes (`NO PRACTICE`, `FINAL BYTES NEVER PRACTISED`), `read_trace` / `check_harness` calls, and earned failures fixed on edited bytes. Confirm `build.call` practice results under an objective expose only coarse bands (`bandOf`, `src/builder/tools.ts`), inspect `PRACTICE CONCENTRATION` (4+ solves on one task) for parameter-inversion probing, check `PRE-PROMOTION PRACTICE RELEASED`, and split starter-read outcomes (`starter-reads.ts --tasks`) into practised versus unpractised families.
- **Seat prompts & tool surfaces:** at the launch receipt's commit, check Examiner prompts (`src/examiner/draft.ts`, `src/examiner/prompt.ts`, `examiner-view.txt`, `wakes.txt`), Builder prompts and `build.call` results (`src/builder/prompt.ts`, `builder-view.txt`), Solver prompts (`src/solver/prompt.ts`), and Auditor prompts (`src/audit/auditor.ts`). Prompt sentences may be quoted directly. Name only prescriptive lines, prompt-to-file contradictions, relative-write refusals, or wrong folds that visibly changed a move; fix them by deleting directives or repairing folds, never by adding targets.

Route to `examiner-prompt`, `builder-prompt`, `reviewer-prompt`, `harness/guide`, `host` (`src/builder/past.ts`, `src/builder/tools.ts`, `src/examiner/session.ts`, `src/kernel/reports.ts`, `src/campaign/scheduler.ts`), or `operator`.

**17. Rejection rulings and Auditor calibration.**

Label: `verdicts`.
Importance: 0.2.
Marks: none.

Starts from `REFUSED UNREAD (lane 17)`, `CHECK DEFECT RULED (lane 17)`, `RULED UNCLEAR (lane 17)`, `REPLAY MOVED THE VERDICT (lane 17)`, `SET ASIDE AND UNSETTLED (lane 17)`, `READING MOVES WITH THE SET-ASIDE (lane 17)`, `SET ASIDE BY SIDE (lane 17)`, `SETTLED BY HAND (lane 17)`, `REVIEW FAULTS (lane 17)`, `EARNED WITHOUT A PROBE (lane 17)`, `RULINGS REFUSED (lane 17)`, and `SCORED SET MOVED (lane 17)`.

Were rejected answers genuinely invalid, and did set-asides bias any tally? Group rejections by check id and ruling (`rejections.txt`, `restated.txt`), checking that `earned` rulings carry a clearing-probe test rather than restating the check (`EARNED WITHOUT A PROBE`) and `check-defect` rulings carry a probe that clears the refusal. Flag non-deterministic replays, asymmetric set-asides, readings that flip between `scored` and `counted`, tasks dropped after `comparison.started`, and `referee.refused` retries. Compare human labels (`SETTLED BY HAND`) against the `AGENTS.md` §1 agreement bar (`src/audit/agreement.ts`); without them, qualify rulings as one uncalibrated reader. Refer any check that public rules leave undecided to lane 20. Decide whether rejections and set-asides hold, routing to `pack/evaluator`, `pack/brief`, `reviewer-prompt`, `host`, or `operator`.

**20. Constructive valid-alternative challenge.**

Label: `verdicts`.
Importance: 0.1.
Marks: `alone`.

Starts from `FAILS ON ONE CHECK (lane 20)` and `DEFECT RULED BESIDE PASSES (lane 20)`, and only when lane 17 left a check undecided. It runs alone.

Does a disputed check reject constructively valid answers? Read only the public exam via `bun tools/wri/drafted.ts --public <log>`. Before opening the check program, Auditor probes, or any lane report, construct valid alternative answers satisfying every published rule while differing in a permitted way (valid alternative design, allowed rounding, or equivalent unit) and record their SHA-256 digests. Only after freezing those digests, run `wri.ts grade --log <log> --answers <dir>` and report the 2×2 table of constructively valid versus verifier-accepted answers, naming every refusing check. Drop and count any candidate whose validity cannot be proven from public rules alone, and never derive candidates from recorded held-out answers. Decide whether the check must be repaired and hand over the corpus as accept controls, routing to `pack/evaluator` or `pack/controls`.
