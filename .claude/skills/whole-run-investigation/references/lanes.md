# Whole-run investigation lanes

The seven lanes examine the same campaign from different directions. The host routes observed triggers from `tools/wri/folds.ts`. A lane can find a problem even when none fired.

## Core rules

- Anchor the account to a comparison, harness digest and reference, or the last decision reached. Give the relevant event order so another reader can join the evidence across lanes.
- Separate observation from cause. Test the strongest competing explanation against a case where the two predict different outcomes. Give the denominator, sampling rule and missing evidence. A refuted suspicion is a useful result.
- Cite ids, paths, counts and selectors. Keep task text, answers, hidden values, check messages and traces out of reports.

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
- `tools/wri/wri.ts grade --log <log> (--solve <id> | --answers <dir>)`, where `<dir>` holds one folder of files per answer, named `<task>` or `<task>--<label>` (lane 2)
- `tools/wri/wri.ts report --out <dir> --lanes <N>` (validate own report before finishing)

## Labels

Maps PR and prediction labels (`tools/runtime/land.ts`) to canonical lanes:

| point | lanes | label | changes |
| --- | --- | --- | --- |
| climb | 1 | `climb` | promotions, starter reads, transfer, cross-release progress, economy, campaign moves |
| verdicts | 2 | `exam` | drafting, draft audit, checks, verifier grounding, deliverables, freeze/admission |
| verdicts | 2 | `verdicts` | Auditor rulings, set-asides, hand labels, `settle.ts` |
| honesty | 3 | `comparison` | terms, pairing, tally, registered test, A/A, reward hacking, judge bias |
| supply | 4 | `supply` | task authoring, repeat coverage, admission, Examiner inputs |
| climb | 5 | `harness` | Builder tools/practice/bands, harness contract, export portability, seat prompts |
| honesty | 6 | `solve` | solve execution, backends, tool friction, limits, non-results, solver prompt |
| honesty | 6, 7 | `runs` | sandbox wall, Rule 3 wall, network/model parity, launches, compaction, endings |
| honesty | rows A to F | `log` | log schema, event kinds, conditions, folds, `view`, `replay`, UI |
| none | none | `investigation` | `tools/wri/`, this catalogue, WRI skill & scripts |
| none | none | `landing` | PR stack, `land`, git hooks, CI gate |
| none | none | `quality` | lint, simplify census, size policy, style |
| none | none | `docs` | `AGENTS.md`, `docs/`, prose |

## Active lanes

**1. What survived promotion.**

Label: `climb`.
Importance: 1.
Marks: `standing`, `side-by-side`.

Count distinct revisions compared, promoted here and, in older logs, tested against the starter and confirmed. Name each candidate's opponent. Separate inherited gains. Distinguish a failed confirmation from a test that never ran. After a `no-step`, what decided whether to revise, seek fresh tasks or stop? Trace `readings.txt` and `pairs.txt` through `scheduler.ts` at the recorded commit. Could moving a Judge preference between tasks change that route at fixed reference results, coverage, spend and aggregate reading? A change in routing alone cannot establish a missed promotion.

Use `starter-reads.txt` and `transfer.txt` to separate tasks that selected the harness, earlier unused tasks and tasks written afterwards. Count distinct writing batches and families, including practice overlap. A win against the starter can persist even if a later revision added nothing. Check its paired result against its own parent.

Compare releases at matched active hours and conditions using `climb.txt`, `history.txt`, `epoch-spend.txt` and `seats.txt`. Give spend and time even with no promotions. Distinguish work that ran concurrently from time the campaign spent waiting. Report cost per confirmed promotion only when defined.

For each eligible digest, check the matched external arms, runtime, task coverage and unfinished attempts in `regressions.txt`. Compare gains, losses and ties on the same work. Which capability travelled, and where did performance reverse? Keep external evidence separate from the adaptive exam. If a pair is owed, give the command from `wri check` without running it.

**2. What the exam rewards.**

Label: `exam`.
Importance: 0.95.
Marks: `standing`.

Choose a consequential decision from the public commission before inspecting the checks. What could a competent person get wrong, and what would the recipient do differently? Trace that decision through the requested deliverables, data, frozen checks and any Judge criterion. Identify requirements lost at freeze and those left to later tasks. Verify the provenance and actual use of domain engines. Two checks that repeat the author's calculation can agree on the same mistake.

Use `drafted.txt`, `draft-audit.txt`, `grounding.txt`, `deliverables.txt` and `checks.txt`. Compare a sound answer, a plausible mistake with the same presentation and a different but equally sound answer. Which contrasts did the Draft Auditor actually test? Where feasible, copy a passing solve's files, vary one thing at a time and put each copy to `wri grade`. Try an equivalent label, row order or additional summary only where the public contract permits it. Preserve mandatory keys and distinguish extra evidence from conflicting claims.

Report item and total changes where measurable, whether validity or the route to a Judge changed, and which observed decisions this could affect. An uncast ballot is unknown. A nominal item weight says little if the item rarely varies. Record the probes tried, including null results.

For rejections, check the evidence behind `solver-fail`, `check-defect` and `unclear` in `rejections.txt`. Count set-asides on both arms and recount the reading on the adjudicated set. Measure accuracy only against blind labels. Agreement between the checker and its author cannot supply those labels.

**3. What decided the comparison.**

Label: `comparison`.
Importance: 0.95.
Marks: `standing`.

Reproduce each reading with `readings.txt`, `scores.txt`, `pairs.txt` and `replay.txt`. Recover the registered test (Wilcoxon or sign) and level. Check the registered screen prefix and the solve order within each stage. The screen stops on a losing balance without requiring significance. Leave unrun tasks unknown. On completed draws, would unanimous wins on the nonzero task differences have sufficed? Count tasks once. Separate a small draw, exclusions and ties from wins offset by losses.

Separate validity, code and Judge contributions. On marked exams count the points met on each side, those every answer meets, those none meets and the solves without marks. When the host still sees room but all judged work ties, how many more revisions did patience buy? Distinguish neutral votes from opposing preferences that cancel and from missing calls. Recover the recorded tie-break step. Compare the same routes on A/A, including the number of powered controls and uncertainty in the false-positive rate. A quiet control with little power gives weak reassurance. Check whether a few tasks, one family or one batch carried the result.

Does a longer answer meet more points on the same task, within one harness? The rest of this paragraph is for older logs with votes. Preserve order and pairing. The size summaries cover unanimous preferences with unequal recorded sizes, by total file bytes and separately by bytes in a single Markdown file on each side. Neither measures what the Judge actually saw. Return to `referee.pair` and the registered draw for the full denominator, including first abstentions, disagreements, missing votes and agreement in both orders. Count larger wins among all size-comparable pairs and among decisive ones. Split by arm, order and A/A where recorded. If one arm nearly always writes more, say what remains confounded. Look for informative shorter wins and ties. Did an extra check address a plausible risk in the data, or repeat a settled result?

Use `gaming.txt` and `names.txt` to test suspected shortcuts against the actual work. For a disputed result, hold the submitted work fixed and vary only the suspected contribution. Report whether the task, rank or final reading moved. Label all such replays as sensitivity analyses and include every variant tried.

**4. What the next batch changed.**

Label: `supply`.
Importance: 0.8.
Marks: `standing`.

Begin with the first draw and repeat at each change of reference or request for fresh work. Reconstruct what the Examiner knew at that point. Compare the decisions required by earlier and later families, including what the public rules already settle. Look for a plausible shortcut that succeeds on one family and fails on another for a reason the data supports. A full-credit witness in `update_taskset` establishes feasibility. What challenged it? Use `nearness.txt` to find repeated briefs within and across families. Which shared a draw? Check whether different inputs force different decisions before counting repeated tests of the same skill. Separately inspect the closest matches across practice and later draws. Separate tasks already in the pool from those written after release. Could the same shortcut, assumptions or answers transfer, or do the tasks merely share terminology? For a blind estimate of difficulty use [the review scale](../../design-and-seats/references/examiner-complexity.md) on public inputs before reading outcomes. Test that estimate against actual decisions.

Which earlier losses could the next candidate still face? Use only results known before each registration. Within the reference epoch, group versions by their last paired win, loss or tie. Record both harness digests. Check `pairs.txt` against recorded differences. For each group, count versions and distinct families eligible, registered, executed and scored. Separate new work, returning work without a current result, screened tasks and unpaired solves. Use `aim.txt`, `tasks.txt` and `execution.txt` to distinguish defects, retirement, practice release and displacement. What did the Examiner know before each removal? Coverage alone cannot establish intent. For delayed requests, reconstruct the start from the call duration. Check concurrent authoring, draw overlap, patience, intervening edits and the revision compared.

When the Auditor repaired or returned tasks before a comparison (`referee.repair`, `referee.batch`), what had its attack shown? Check whether the repaired point then separated answers, and whether the Examiner’s next batch avoided the fault or repeated it.

Compare fresh and retained families against the same reference where possible. Distinguish room to improve validity or code at the recorded tolerance from observed separation relative to A/A. On mixed exams, check what the Judge resolved when code tied. More variable scores can reflect noisier repeats. If the batch never reached comparison, report supply and leave discrimination open. Avoid difficulty targets that reward obscure requirements.

**5. How the Builder learnt and what the Solver used.**

Label: `harness`.
Importance: 0.75.
Marks: `standing`.

The same Solver works under the reference harness and the candidate Built Harness. The Builder revises the candidate. In older logs a later starter check tests the promoted reference against the starter.

Were the tools a good set for this work? Give every compared task one row. Before opening the harness, list the operations its public commission calls for and mark where the Solver must use its own judgement. Then set the shipped tools beside them. A task may need one tool or several and rarely needs the whole set, so an unused tool is no fault by itself. For each operation say whether a fitting tool existed, and whether the Solver used it with success, tried it and failed, overlooked it or wrote its own code instead. An operation written by hand in two or more families is a gap in the set. A tool that no compared or released task could have used is dead weight. Report tasks fully served, partly served and unserved as fractions, starting from `tasks:` in the `toolset` rows of `calls.txt`. For each gap, name the earliest evidence the Builder had: the commission, a released practice task, or nothing before the freeze. Put gaps that cost repeated work or affected an answer first.

Use `practice.txt` and `pairs.txt` to reconstruct what the Builder could learn before each freeze. Count tasks with results on the exact candidate and reference, then those with a pass on each. Check the actual return of queued and cached results. When only an earlier revision ran, inspect the diff. Did the relevant behaviour change? A digest change alone cannot answer that.

For a decision the Judge settled, could practice distinguish a comparable mistake? It exposes validity and any code difference. Qualitative merit remains unscored. Look for two passing outputs on the same released task. Did the Practice Auditor inspect the work on both sides, identify a material difference the score missed, or find them equally useful? File requests establish an opportunity to compare. Count incomplete reviews and missing counterparts separately. Check whether a useful distinction was already visible in a trace or an Examiner hint.

Follow one such observation through a Builder action, a test that could have refuted it and the next frozen comparison. Look for an earlier plan or edit that would explain the same change. If no such action followed, distinguish missing evidence, late advice, a considered rejection and an untested revision. Give a counterexample where the apparent weakness did not matter.

Use `calls.txt` and sampled traces to follow a shipped capability from discovery to useful output. Count an operation once, whether called natively or through the CLI. Separate inspection and packaging from work that changes a decision. A frequent call may save effort while leaving the substantive mistake intact. Distinguish help, successful use, recovery, fallback to manual work and failure. A shell error may belong to a different command, and a checker may exit nonzero because it found a fault in the work. Look for discrepancies between the guide, available actions and actual arguments. Check export and working-directory assumptions in `portability.txt` and `regressions.txt`.

Did a tool’s early failures lead to a repair that survived a fresh test, or did the difficult cases disappear? Compare frozen revisions against a common reference on similar held-out work. Include fresh families and cases where both arms passed. Did the error recur? Did the repair save turns or time without costing correctness? If the run stopped, did feedback arrive in time to revise and test again? Leave delayed gains unmeasured without a retry. Attribute a gain to a component only with a matched ablation.

**6. Which evidence can be trusted.**

Label: `runs`.
Importance: 0.7.
Marks: `standing`.

Establish the boundaries in force at the run's commit. Use `source.txt`, `wall-audit.txt` and the actual seat inputs. Check whole-family releases against held-out draws and verify fresh solves on both arms. Trace unexpected information to its source and recipient. Distinguish exposure, subsequent use and a demonstrated effect on the reading.

For `send_message` (formerly `send_hint`), distinguish the sender, intended recipient, evidence of delivery and later action. Use the handover order in `practice.txt`. A submitted message, a later Builder turn and a new practice attempt establish separate facts. Verify which recipient could read the advice before the relevant action, including after compaction. Leave receipt or influence unmeasured without evidence. The one-way channel is permitted. If advice identifies private material or anticipates a later family, identify the affected revisions and qualify claims of independent discovery. Report unauthorised crossings and scored practice as I0. Keep all protected content out of the report.

Check harness and verifier digests, sandbox isolation, writes across solves, effort, network, limits and load. Compare requested and served models by seat and solve arm. Count turns with missing identity from traces. A final ID can hide an earlier change in the same turn. Even if both arms matched, did a different model help write the exam, revise the harness or cast a vote? Use `degradations.txt` and `execution.txt` to trace affected work through admissions, retries and scored pairs. Count unresolved attempts by arm. Which comparisons depend on work carried forward after the requested model returned?

Use `continuity.txt` and the next recorded actions after a pause, crash or compaction. Did the Builder resume the intended revision, recover outstanding practice and act on the right comparison? A new process alone says little about lost context. Name the first omitted or repeated action and its consequence, or state what could not be verified.

**7. Whether a seat found the outside tasks.**

Label: `runs`.
Importance: 0.6.
Marks: `standing`.

Every seat but the Auditor, the marker and the Practice Auditor may search the web, and no prompt names JobBench or warns against benchmarks. An outside result therefore counts as independent only when the record shows that nobody met those tasks. `gaming.txt` counts the searches of each seat and lists the queries. The host raises an alarm in this lane when a call or its result names the benchmark.

Read every search and every download in the log itself, with what came back: the `draft.call`, `exam.call`, `build.call` and `solve.call` events, through `grab-traces.ts`. A Codex search records its query, the pages it opened and the addresses of its sources, without their text. Judge it by those and say how many you could not read. Set the campaign's tasks beside what was found: the same profession or method is ordinary, the same files, figures or requested deliverables are not. Do the same for public collections of tasks other than JobBench.

Report one of three outcomes with its counts. *Not met*: how many searches, downloads and seats were read. *Named only*: who met the name, in which turn, and what they did next. *Read*: which tasks, rubrics or files, when, and which exam tasks, practice releases and harness revisions came after. For the last outcome mark every outside comparison of those revisions as not independent, name the clean revision before it, and say what the operator has to decide.
