# Anabasis: the plan

This file holds the present: what each factor measures now, the changes on trial, what is settled, the settings at `HEAD` and the decisions that wait for the operator. Git keeps the history. The long register up to 25 December 2026 is at `3a7e49d13:docs/plan.md`, the October and November ledgers at `7f0add79:docs/plan.md`.

**A row on trial** names the decision, the count behind it and the one reading that ends it. That reading is a count from the logs of at most two campaigns or one outside sitting. Once it is there, the row is settled or withdrawn in the same change that reports it. A row whose reading two campaigns could have given and did not is decided on what is known, or removed. The operator's own decisions stay until the operator changes them. Their readings inform that choice.

## The factors and the v1.0 bar

`AGENTS.md` §1 says what each factor measures, `.claude/skills/system-audit/SKILL.md` holds the bars and their readers, and `docs/backlog/v1-bar.md` the reasons. Counted again on 25 December 2026 over `389` campaigns with `266` promotions (`table.ts --rows releases`).

| Pillar | Now | Missing |
| --- | --- | --- |
| `wall` | The landing of `v0.17.0` passed `ci.yml` on macOS and Linux. The open stack passes both suites | The same for the release that claims it |
| `supply` | In the last opening exam of `jobstat` the unaided Solver met `89` of `96` points in a median `145` seconds, right by code in `9` of `9` solves | Work that leaves a capable Solver room. This is the main problem inside |
| `climb` | `266` promotions. `60` of the last `118` starter checks confirmed one. Campaigns since 22 December have no such check: a promotion is one win on tasks written after the freeze | Two promotions in one campaign of the open stack |
| `outside` | On JobBench the built harness is ahead of the plain agent in `1` of `9` full native pairs and behind in `8`, by `22.9` of `518` points on average | A harness that wins outside. This is the main problem altogether |
| `false-positives` | The reference against itself, by the level the comparison ran at: `9/483` at `0.02` (95% bound `3.2%`, bar `4%`: met), `1/14` at `0.05` and `1/9` at `0.15` (bound `42.9%`, bar `30%`: open) | Some `15` more controls at `0.15`: `3` steps in `24` would meet the bar |
| `audit` | No blind label exists, so accuracy has never been measured | `30` rejections and `20` passes labelled by the operator |
| `grounding` | `77` of `1,698` drafted checks in `351` drafts declare a tool (`PHREEQC` on `buffer`, `GCC` with `ASan` on `kernel`) | One domain where removing the engine changes a verdict |
| `economy` | With Opus 5.5 medium, paired by task: `buffer` falls from `$0.32` and `7.0` minutes to `$0.11` and `0.8`, `jobstat` rises from `$0.26` and `1.7` minutes to `$0.33` and `1.9`. Harnesses promoted in December cost more than the plain start in `10` of `10` cases | Cost beside every claim of a gain |
| `systems` | The tools of one harness without its guide run outside for the first time on 25 December | That reading, then a cheaper solver with a harness against a dearer one without |

## On trial

| Change | Why, in counts | Level | What ends the trial |
| --- | --- | --- | --- |
| **Level `0.15`** (operator, 24 December) | 9 won, 4 lost and 7 level is a win (`p = 0.133`). At 20 tasks with a third level, a harness without a gain passes `9%` of comparisons (`3%` at `0.05`), and one that wins at that rate `54%` (`31%`) | Present in source | Solve each harness promoted between `0.05` and `0.15` once more, outside or against the starter. Report to the operator when fewer than half hold |
| **Version against version** (operator, 25 December) | The next candidate meets the harness compared last, so a campaign shows whether the Builder improves on itself. A version that lost more tasks than it won, or cost finished work, is not followed. Without that exception a second version no better than the plain agent is promoted in `38` to `100%` of simulated campaigns, with it in `11` to `15%` | Proved without a model | Two promotions over an unpromoted version that do not hold against the plain agent outside |
| **Pause after two comparisons** (operator, 24 December) | `113` of `131` first promotions came by the second comparison. Of `16` recent campaigns that went on without one, `2` were promoted later | Exercised live | Continued campaigns often win after two comparisons without a promotion |
| **Marks against points** (24 December) | A marker reads each answer alone against points fixed beforehand and never sees whose it is or another answer. Three campaigns read this way promoted nothing. On stored `jobstat` work the marks of another model give the plain agent `71.2%` and a harness `70.9%` (difference `-0.3`, 95% interval `-3.5` to `2.8`), so there the missing gain is no fault of the marker. An author's own model finds its points easier: the plain agent met `88%` of points its own model wrote and `68%` of another's | Exercised live | Mark `50` stored answers twice. Below `90%` agreement by point, repair the marker before its comparisons are believed |
| **The Auditor's pen** (24 December) | It answers each new task, attacks key and points, and repairs small faults before registration: `56` repairs in two campaigns. For `7` of `16` in the first, no answer had been scored before the repair | Exercised live | Recompute the next `20` repairs from the public files. Take the pen back if more than `4` made a sound key or point worse |
| **Whole commissions and Jobstat v24** (25 December) | Requests had shrunk from a median `386` words to `161` to `184`, and the unaided Solver's time from `233` to `79` to `134` seconds. In the first exam under the new text the request has `408` words and the Solver needs `145` seconds. The request grew and the work hardly did | Exercised live, one exam | The first `20` compared tasks: withdraw unless `15` have three linked stages and the unaided Solver's median passes `180` seconds. Withdraw too if more than a quarter of the lost points rest on a wrong or disputed key |
| **The difficulty scale** (operator, `src/examiner/difficulty.ts`) | The aim rises with the solver: a task the plain agent nearly solves is below the scale. Of `49` tasks graded under it one reached grade 5 and none more, though it asks for 5 to 7. Of `32` tasks with lost credit `9` were lost to a real choice, the rest to a wrong key, an unclear brief or noise | Exercised live | Blind grades of `20` new tasks beside the plain agent's points. Rewrite the scale if grades rise and its points do not fall |
| **Recompute a key where the plain agent lost credit, and try a second sound method** (24 December) | Between `12` and `28%` of the credit it lost in three comparisons rested on a wrong or disputed key, and in one `59%` more on a choice a second sound reading contradicts | Present in source | Withdraw if two exams still take more than a third of the lost credit from such keys, or if fewer than `10` of `40` tasks show a second method |
| **Leave out columns that name the deciding quantity** (24 December) | In `13` of `20` tasks a requested column did, and all four solves decided right on `18` | Present in source | Withdraw if the plain agent still decides `17` of `20` tasks right with fewer such columns |
| **The plain agent tries the first draft that passes its checks** (`referenceTrial`) | It has caught a check that refuses sound work in three openings, the last on 25 December, when a checker looked one folder too deep and refused three sound answers | Exercised live | Drop it if five openings in a row change nothing after it |
| **When an exam is sound** (24 December) | The Draft Auditor blocks only what changes the outcome on work a competent solver would hand in. Since then `7` of `8` openings froze an exam. The eighth ended after nine reviews, the last with `2` findings against `7` in the first | Exercised live | A frozen exam refuses or underrates sound work that the review had seen and called harmless |
| **Two critics with a free hand** (operator, 23 and 24 December) | One advises the Builder and one the Examiner, each in one conversation for the whole campaign. In four campaigns the first sent `61` findings: `13` helped later solves, `6` harmed, none turned a comparison. `12` of `26` repairs of a faulty tool helped and none harmed, against `1` and `6` of `31` new checks and rules. It now reads those counts | Exercised live, counts new | Withdraw the counts if new checks and rules are still more than half of its findings after two campaigns. Withdraw the Examiner's critic from the scorer if it names no scoring fault that a recount confirms |
| **The plain agent's work in the Examiner's view** (23 December) | The Examiner opened it in `8` of `8` writing sessions after a comparison since `v21`, in `2` to `6` calls each | Exercised live | Withdraw if the plain agent earns full credit on as many new tasks as before |
| **Deliveries as files for the Builder** (24 December) | It judges the work before it knows whose it is. In two campaigns the Builder opened the files in `34` and `35` calls and the key to the names in `16` and `17` | Exercised live, gain not shown | Withdraw if no change in a harness rests on a judgement made this way in two campaigns |
| **A few capable tools for work that returns** (23 and 24 December) | A tool that inspected files or wrote chosen functions into the Solver's script ran in nearly every solve. Calculators for one kind of problem ran in `17` of `600`, and with `jobstat` harnesses the Solver writes as much code as without. The Builder reads this and two more counts: no better answer could be traced to a check of the finished delivery, and answers suffered where a harness cut the Solver's reading short | Present in source | Withdraw the counts if the next two campaigns build the same kinds of tools. Withdraw the wording if no tool beyond scanning and checking runs in a quarter of the scored solves |

## Settled

Each line says what holds and what would open it again.

- **One evaluator for a whole campaign.** Campaigns that added evaluators after the opening promoted nothing in `7` tries, those since `v19` in `2` of `10`. It did not bring the first comparison forward: a median `136` minutes from the freeze against `148`. Open it again for a domain whose later work one evaluator cannot score.
- **Only a missing or unreadable file or a broken stated limit refuses work.** Contradictions cost credit. Since `v19` one compared task lost work to a faulty check. Open it again if work that contradicts itself wins by code.
- **One form of exam and of comparison.** Files with a Python check, the pair frozen first, tasks written after it. Older logs are read and not continued in the older forms. Open it again where the Examiner cannot write new tasks or files cannot carry the work.
- **Every task of a comparison that was read becomes practice.** No later comparison can count it. Open it again only with a count of tasks that should have stayed private.
- **One conversation for the Builder and one for the Examiner,** over compaction, pauses and login limits. A Builder that crashes in the middle of a tool call still ends the campaign (`docs/backlog/december-review.md`).
- **The Solver may edit its tools during a solve.** The edits end with the attempt.
- **Any sound method earns full credit where the brief leaves it open.** Checks read what sound methods share.
- **Withdrawn on their own counts.** Hooks of a harness (`525` pauses, `124` followed by any action, valid work `97%`, `98%` and `97%` after a used, an ignored and no pause), side-by-side votes of a Judge, a score for the author's own ordinary answer, rescoring kept answers after a changed check, the request to make examples harder after the trial, half of the next exam on practised kinds, a missing or contradicted fact in a third of the tasks, striking hints from the request, tests first and a trigger in every rule for the Builder, a second look at the finished work (`-2.0` of 100 points, 95% interval `-5.9` to `1.0`). Bring one back only when a paired trial on fresh tasks shows better deliveries with it than without. A gain in use, length or obedience is no such trial.

## Settings at `HEAD`

| Setting | Stands |
| --- | --- |
| Level and test | `0.15`, one-sided. The sign test where a marker reads the work, with a veto where the lead costs valid work, and Wilcoxon signed ranks where code alone scores. A registered comparison keeps its terms |
| Scored set | `SIZE = { tasks: 20, solves: 2 }`, `MIN_POWERED_TASKS = 15` (`src/kernel/compare.ts`). With a larger `--target` the start waits for three quarters of it, the early stop reads half of the tasks and the Examiner may propose `1.8` tasks for each one asked |
| Score | Validity first, then `[0, 1]`: the code objective (`TIE_TOLERANCE = 0.01`, a single number without items by its relative gain), averaged with the weighted share of points met, or that share alone where nothing is computable. Cost never enters |
| Solve budget and effort | `50` model turns and `30` minutes (`LIMITS`, `src/campaign/opening.ts`). Default effort `hhmm` on `opus` and `gpt`, `mmll` on `astra` (`tools/runs/fresh.ts`) |
| Network in a solve | Open for both sides of a campaign alike, closed for the verifier. Outside runs audit the hosts a solve reached (`studies/shared/pi-solve.ts`) |

## Decisions for the operator

- **The domain.** On `jobstat` nothing built so far beats the plain agent outside, and the last exam left it little room. A harness has paid where the same kind of work returns.
- **The bar for false promotions.** It is twice the level, so it rose from `4%` to `30%` with the level.
- **Marks in practice.** Practice shows the code score alone, and `26` of `27` practice solves of one campaign had at least `0.99`. A coarse band of the marks costs about `$0.12` a solve and changes `AGENTS.md` §1.
- **What the Solver reads about marking.** Under every campaign task of some `375` words stand some `540` more on scope, marking and rules, about `110` of them on the marking. Outside work says nothing of the kind. Leaving out the marking changes a solver input.
- **Blind labels.** Label `30` rejections and `20` passes (`tools/campaign/settle.ts`), or drop the factor.
- **A second domain that nothing was tuned on** (`truss`, `recode`, `seating` or `kernel`), and whether `v1.0` claims that a cheaper solver with a harness replaces a dearer one.
