# Operator questions

These 34 standing questions are what the operator checks across investigations and releases. Each is positively framed: a primary-source `yes` on all of them describes a system that climbs honestly, transfers to external benchmarks against `bareSolver`, and holds up in production. Each question is one a campaign's own logs and readers can answer; a question only a release, a second campaign or a model-seated experiment can answer belongs in `docs/backlog/`, not here. Ids are stable: a dropped question leaves its number unused, so a scorecard row means the same thing across investigations.

`wri.ts start` copies the `## Questions` table below into each investigation's `shared-instructions.md`, under `## Operator questions`. Each lane named in a row answers that question with a `Question <id>: <yes | partial | no | unmeasured>, <count, denominator, and reader>` line under `## Questions`, and `collect` refuses a report that leaves one out or omits its status word. Where the logs cannot settle a question, the lane opens with `unmeasured` and names the exact read that would (for external transfer, the `runs bench` command). `reports.md` computes the scorecard header, flags cross-lane conflicts, and gathers every lane's answer per question for the synthesis.

## Adding and changing questions

- **For every later investigation:** add or edit a row in the table below, naming one or more open lanes (`2` to `19`). Replace a question that has answered `unmeasured` or the same `yes` in every recent investigation rather than adding beside it.
- **For one investigation only:** edit that investigation's `## Operator questions` section before `wri.ts lanes`.

A row added after a lane's prompt was built is not in that prompt, yet `collect` still asks it of that lane: rebuild the lane, or have its report answer the row.

The blind lane `1` and the isolated lane `20` answer none: neither may see the shared framing. Every other lane (`2` to `19`) answers at least one (`test/wri-readers.test.ts`).

## Pillars

| pillar | ids | what "yes" establishes |
| --- | --- | --- |
| 1. Climb and compounding | Q1, Q2, Q4, Q5, Q50 | Promotions hold on tasks written after them, compound beyond the first, and beat the prior release cleanly, on predictions written before spend |
| 2. External transfer | Q8, Q14, Q56 | The promoted chain beats `bareSolver` on the external benchmark, its programs are called there, and external misses were visible inside the campaign |
| 3. Examiner ambition and supply | Q15, Q16, Q18, Q19, Q20, Q21 | Tasks get harder after each promotion, keep real headroom, stay grounded, span the prompt, and carry non-saturated rubric signal |
| 4. Statistical honesty and isolation | Q22, Q23, Q24, Q26, Q27, Q28 | A/A false steps stay inside the bar, wins clear noise and repeated looks, gaming is closed in code, and the wall holds |
| 5. Verifier, audit, and judge calibration | Q30, Q31, Q32, Q33, Q34 | Rulings match blind labels, checks accept equivalent answers, the draft audit catches real holes, and the judge prefers the better answer over the longer one |
| 6. Harness quality and seat agency | Q37, Q38, Q39, Q40 | Guides tell the truth, the Builder practises and diagnoses honestly, seats have accurate prompts and native tools, and the Examiner acts on clean feedback |
| 7. Economy and resilience | Q42, Q43, Q44, Q46, Q47 | Cost and hours per promotion fall, serving cost stays within starter spread, dead waits are rare, backends are the ones named, and every run ends truthfully |

## Questions

| id | lanes | question | read with |
| --- | --- | --- | --- |
| Q1 | 6, 13 | Does the campaign climb past its first promotion instead of stalling on supply, comparison power, or confirmation, and which of the three binds? | `climb.txt`, `chain.txt`, `table-timeline.ts` |
| Q2 | 6 | Does every promotion beat `baseStarter` on tasks written after it (`written-after`), across more than one Examiner batch, rather than on the tasks that selected it (`chosen`)? | `starter-reads.txt`, `transfer.txt`, `starter-reads.ts --tasks`, `exam.started` |
| Q4 | 2, 6 | Do later promotions add capability on unseen, higher-reach tasks instead of peaking at promotion 1 and adding guide weight? | `history.txt`, `climb.txt`, `starter-reads.txt` |
| Q5 | 2 | Does this version beat the prior release in the same domain at matched active hours, with each moved rate explained by a named code, prompt or rubric change (replayed off-policy where a scoring rule moved)? | `history.txt`, `wri.ts backtrack --domain`, `trend.ts`, `replay.txt` |
| Q8 | 6, 10 | Has each promotion that met `minPromo` been read against `bareSolver` on the external benchmark (`runs bench`, `builtSolver` against `bareSolver` with `--arm pi:base`, native `pi-durable`), and does the chain beat it beyond baseline spread and stay non-decreasing? Where no paired arm exists, name the promotion and the exact `runs bench` command owed. | `regressions.txt`, `wri.ts check`, `score.ts table`, `outside-reads.md` |
| Q14 | 8, 10, 15 | Do solves call the harness's shipped programs (`.toolchain/bin`) on the tasks they win, and do those programs and the guide run outside the campaign without campaign paths, exam vocabulary, or unportable binaries? | `TOOLS CALLED`, `portability.txt`, `regressions.txt`, `calls.ts --command --list`, `check_harness` offenders |
| Q15 | 7 | After each promotion, or once valid reference solves leave most of their turn budget unused, does the Examiner write harder tasks (lower reference validity, more turns, wider objective room) with no zero-yield session or premature `no-room` ending? | `ambition.txt`, `aim.txt`, `nearness.txt`, `exam.finished`, `EXAMINER ZERO YIELD` |
| Q16 | 4, 7 | Does the Examiner retire saturated tasks (`retire_tasks`) so 100%-valid, zero-headroom tasks stop diluting comparisons, and did the retire advice fire where the exam saturated, judged exams included? | `checks.txt`, `starter-reads.ts --tasks`, `task.state`, `examiner-view.txt` |
| Q18 | 4, 7 | Are tasks grounded in pinned engines or consistent primary data, with no hints or verdicts inside neutral input files and no unverified placeholder files? | `grounding.txt`, `checks.txt`, `close.ts` (`unadmitted`), `exam.call` |
| Q19 | 7, 11 | Do held-out tasks span the domain prompt across structurally distinct constructions (by nearness, not family labels) rather than an Examiner template? | `nearness.txt`, `aim.txt`, `FAMILY CONCENTRATION`, `exams.txt` |
| Q20 | 11 | Does the drafted exam measure every substantive requirement of the prompt, qualitative ones through the scoring lane the launch admitted, with zero unmeasured answer fields and zero dead items? | `drafted.txt`, `campaign.opened` (`judged`), `verdict.scores`, `accept.ts` notes |
| Q21 | 5, 11 | Does each objective item spread across `[0, 1]` and differ between arms above within-arm noise, rather than saturating near 1.0 or scoring only 0 or 1? | `scores.txt`, `pairs.txt`, `verdict.scores` per item |
| Q22 | 5 | Does the pooled A/A false-positive rate stay within its bar (95% exact upper bound at most twice the nominal level over powered A/As)? | `REFERENCE AGAINST ITSELF`, `trend.ts` (`falseSteps`), `table.ts --rows releases` |
| Q23 | 5 | Do promoting steps clear within-task rollout noise with spare winning tasks, on a candidate not redrawn until luck cleared the threshold? | `MARGINS INSIDE THE NOISE`, `STEP CARRIERS`, `readings.txt`, `comparison.reported` look count |
| Q24 | 5 | Are comparisons powered (untied frontier tasks and solves per task), and in judged exams do code-item gains compete fairly with `±1` judge votes? | `readings.txt` (`detectable`), `UNDERPOWERED NO-STEPS`, `pairs.txt`, `size.ts` |
| Q26 | 3 | Is the campaign free of specification gaming and reward hacking across all seats, with every channel found closed in code rather than by prose bans? | `gaming.txt`, `names.txt`, seat traces |
| Q27 | 9, 16 | Does the wall hold byte for byte: no held-out task, hidden value, check source, judge criterion or raw objective digit in any Builder or Solver input, and only `baseStarter` solves in Examiner `metrics.json`? Answer from the files the seats received, compared with the schema the prompt describes, not from a file opening cleanly. | `wall-audit.txt`, `examiner-view.txt`, `builder-view.txt`, `src/solver/prompt.ts` |
| Q28 | 3, 6, 12 | Do practice gains transfer to unpractised held-out families instead of fitting released practice tasks or their identifiers? | `transfer.txt`, `practice.txt`, `names.txt` |
| Q30 | 4, 17 | Do rulings match pooled blind labels (at least 3/4 check defects caught, at most 1/10 `earned` rejections and 1/10 sampled passes wrong)? | `rejections.txt`, `PASSES LABELLED`, `agreement.ts` |
| Q31 | 4, 17 | Do checks accept equivalent valid answers, and does every reported promotion survive the set-asides under `.counted`? | `rejections.txt`, `restated.txt`, `comparison.reported` `.counted`, `wri.ts grade` |
| Q32 | 17 | Does the Auditor rule the same way on the same task, check and probe row across solves and comparisons, without zero-probe `unclear` rulings? | `rejections.txt`, `referee.finding`, `referee.compacted` |
| Q33 | 7, 11, 18 | Did the draft audit run on the exam that froze (its last fix included), keep tries for fixes, and catch real holes, so post-`d-1` tasks stay free of leaked cues and false passes? | `draft-audit.txt`, `referee.draft`, `exam.accepted`, `grounding.txt` |
| Q34 | 3, 11, 17 | In judged exams, does `referee.pair` vote on every blinded valid pair, agree with itself across `AB`/`BA` more often than A/A pairs flip, and prefer the better answer rather than the longer one (winner rate among length-matched pairs close to the overall rate)? | `referee.pair`, `pairs.txt`, `verdict.files` bytes, swap-agreement counts |
| Q37 | 8 | Does `BUILT_AGENTS.md` stay concise, domain-general and truthful about what its tools compute? | `versions.txt`, `harness-versions.ts --diff <digest>`, `names.txt` |
| Q38 | 12 | Does the Builder practise its final checkpoint bytes before comparing, diagnose from practice traces (`read_trace`), and keep its hypotheses across compactions? | `practice.txt`, `FINAL BYTES NEVER PRACTISED`, `build.compacted`, `build.call` |
| Q39 | 16, 19 | Do all seats have accurate prompts and native tools in their own homes, run with `cwd` in their workspace, and meet zero prompt-to-file contradictions or relative-write refusals? | `execution.txt`, `calls.txt`, `src/solver/prompt.ts`, `src/examiner/draft.ts` |
| Q40 | 16 | Does the Examiner receive clean factual feedback (carrier split, pacing, item means, `starterTrace`) and use it to retire saturated tasks and aim at weak spots? | `examiner-view.txt`, `wakes.txt`, `record.ts:taskHistory` |
| Q42 | 14 | Are dollars and active hours per confirmed promotion bounded and falling on one repriced meter? | `epoch-spend.txt`, `table.ts --rows cost`, `close.ts` |
| Q43 | 10, 14 | Does the promoted harness cost no more per solve than `baseStarter` or `bareSolver` within rollout spread? | `epoch-spend.txt`, `score.ts table` solve dollars, `bills.ts` |
| Q44 | 13, 14 | Does active wall-clock time go into informative sessions and solves rather than dead waits (owed starter reads, load gates, silence)? | `seats.txt`, `epoch-spend.txt`, `LONG SILENCES`, `campaign.waited` |
| Q46 | 9, 17 | Did every seat, `referee.turn` included, run on the exact backend and model the launch named, with zero silent fallback, unserved turns or sandbox crashes? | `degradations.txt`, `SERVED ANOTHER MODEL`, `launches.txt`, `referee.turn` |
| Q47 | 9, 13 | Does every run record a truthful ending and carry cleanly across quota waits, login hops and host faults, with host faults kept as retried non-results? | `continuity.txt`, `ending.txt`, `HOST LOADED`, `NON-RESULTS`, `campaign.ended` |
| Q50 | 2 | Were falsifiable count predictions written before spend and backtracked honestly against the logs? | `wri2p2.ts ledger`, `predictions-<run>.md`, `history.txt` |
| Q56 | 10, 15 | Where the external benchmark missed rubric items (`regressions.txt`), does the same failure class appear in the campaign's own held-out solves or practice traces, so the loop could have seen it? Name the class in domain-general terms, never the benchmark's task. | `regressions.txt`, `parts.ts`, `grab-traces.ts`, `log.ts events --kind solve.call` |
