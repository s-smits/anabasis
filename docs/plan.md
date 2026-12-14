# Anabasis: the plan

This file keeps the present only: the four factors with their recorded values, the rows still
open with their level, the tuning that stands, and the decisions waiting for the operator. The
plan as it stood until 20 October (revision 414 of "Anabasis: one plan", with the repository's
notes to that day), its history and the simplification plan of 11 October were removed that day,
and are read with `git show 7f0add79:docs/plan.md` (`plan-history.md`, `simplify.md`). A comment
that cites a row, a phase or a section of `7f0add79:docs/plan.md` means that text. Its 26 refusals
under "What we will not do" all still stand.

A row's level uses the ladder of `AGENTS.md`, section 9. A pull request that moves a row changes
its level here, and nowhere else.

## Goal and the four factors

What each factor is, how it is measured and its bar are `AGENTS.md`'s ("The four reported
factors"). The values below are recounted on 5 November 2026 from the records gathered in
`data/runs`, the largest copy of each campaign with rehearsals left out (209 campaigns, read through
`epochsOf`; a campaign held only in a worktree of the central host is not among them), unless a row
names another reading.

| # | Factor | Now | Row of the v1.0 bar |
| --- | --- | --- | --- |
| S | Supply | Fresh buffer campaigns hold out tasks after each promotion: on 20 October r3's Examiner proved 89 author answers (`task.feasible`) over 5 epochs | supply |
| M1 | Climb | 135 promotions in 62 campaigns, 7 confirmed (`confirmed`, read over a campaign by `barLines`, `src/campaign/climb.ts`), each in a campaign of its own: forkedPR530, forkedPR583, forkedPR592, fullrun, last and v065-b in buffer, forkedPR631 in jobstat. Four fresh buffer campaigns reached six or more promotions, each at one commit (v065-a 7, r3 6, forkedPR377 6, forkedPR506 6): 25 promotions, 3 starter comparisons tallied, none confirmed. Of the 13 epochs whose starter comparison tallied a task, the reference led in 11 and 7 cleared. 122 epochs have none, 120 of them from commits before the host owed it whatever waits; at commits that hold the owed row (`heldSince`, `src/campaign/scheduler.ts`) 2 of 4 promotions were read and both confirmed, and no campaign there has made a second promotion. Elsewhere at most job 3, esp32 2, recode 2, kernel 2, truss 1, jobstat 1 | climb (operator, 25 October: six, observed, no quota; 12 until then) |
| M2 | Honesty | 1 A/A step in the 128 A/A readings able to read one, of 274 read (buffer forkedPR294, v0.6.1), 3 read either way. After a sixth promotion: 2 readings, 1 able, 0 steps. The bar's ten are unmeasured: a campaign that gains nothing after its sixth reaches `stop` seven comparisons in where each leaves room, and a release cycle's cap of two ends it long before (`test/decide-explore.test.ts` bounds an epoch's no-steps with room by the patience) | honesty |
| M3 | Verdicts | 0 hand labels: no log holds a hand label, and of 12 packets drawn in 6 campaigns none is labelled. 1,030 rejections lie in comparisons (962 ruled earned, 35 check-defect, 33 unclear); the most rejections `settle.ts` would draw over one campaign's comparisons is 22, so the bar's 30 takes packets pooled across campaigns, which no reader pools yet | verdicts |
| W | Economy | r3: $401 billed for 5 promotions, 25 active hours. All fresh campaigns at 29 October: $8,060 for 92 promotions, $87.61 each ("Where the dollars went"). All 209 at 5 November: $14,165 billed for 135 promotions, none ended on its budget. Of 73 closed epochs after set-up 70 stand within the bar, and of 62 open ones 60 (`barLines`, `src/campaign/climb.ts`) | economy |

## The v1.0 bar, now

What each row requires, its threshold and the reader that prints it are the system-audit skill's
table, "The pillars and the v1.0 bar". This table holds each row's value and level only. Read on
16 November 2026 from `promotion-tuner/scripts/table.ts --rows runs` and `--rows cost` over the 248
campaigns whose last event falls on or after 1 September, `comparison-reading/scripts/starter-reads.ts
--all --since 2026-09-01`, a search of every gathered and live log for a hand label, and `bun run
runs view` and `comparison-reading/scripts/reading.ts --zone` of two campaigns: the candidate, a
fresh jobstat campaign live at `908d221a0` that opened from a prompt and whose every launch names
that commit, kept running past its second promotion, and the buffer control at `2a111ae4b`, at rest
after its second. The counts of 7 November are in `docs/backlog/v1-bar.md`. The outside row
and economy's dollars a solve were read on 20 November from the gathered JobBench store with
`studies/harness2/score.ts table`.

| Row | Now | Level | Status |
| --- | --- | --- | --- |
| wall | At the head of the landing of 16 November the whole gate passed on macOS (its `ana/commit` status). No Linux suite had run there when this row was written: no Linux runner has taken checks since 12 November, the last Actions run on `main` is a dispatched one of 10 November that failed, and v0.11.0's notes record 1 of 2,115 Linux tests failing at the merge with a targeted rerun that passed. The candidate's 763 finished solves and the control's 505 hold 0 sandbox crashes | Proved without a model on macOS; exercised live | Not met at the top: Linux unread |
| supply | Candidate: 7 comparisons, 7 to 23 untied tasks each, so every one could read a step; the reference was valid in every solve of all 7, 0 of 110 scored tasks left room on validity, and both steps were won on the objective alone. Control: room on validity on 8 of 99 scored tasks, 1 of 2 steps won on validity. Record: 46 of 152 steps won on validity (buffer 30 of 96, jobstat 2 of 37) and room on validity on 578 of 7,648 scored tasks; in the 26 campaigns from v0.10.0 on, 3 of 31 steps and 13 of 1,643 tasks | Exercised live | Untied tasks met; in jobstat validity decides almost no step, threshold proposed |
| climb | Candidate: 2 promotions, both confirmed, at $614 of a budget of 800. Control: 2 promotions, neither confirmed (15-3-3 and 18-6-3 against the starter). Record: 192 promotions; of 67 starter reads 33 confirm, against 26.1 expected where the tasks written after are drawn by sign and the others stand (jobstat 17 of 38 against 15.5, buffer 16 of 28 against 10.6). On the tasks written after alone 13 reads are a step for the reference, 13 a step for the starter, 33 no step and 8 too few (jobstat 5 and 10, buffer 8 and 3), and the reference stands 364-322-44 there. The most confirmed in one campaign is 5 in buffer (7 promotions, ended on its budget) and 3 in jobstat (3 promotions, ended on its budget at $793); 228 campaigns hold none, 11 one and 7 two | Exercised live | Not met: at most 3 of 6 in jobstat and 5 of 6 in buffer, and the default budget ends a jobstat campaign near its third |
| honesty | Candidate: no sixth promotion; 0 steps in its 6 A/As able to read one. The two campaigns on record that passed a sixth promotion ran 12 A/As after it, none able to read a step and 7 tying every task, so the reference's own A/A reads no false rate there; the starter against itself in their 16 starter comparisons, all able, read 0 steps. Record: 2 A/A steps in 73 able (2.7%) | Exercised live | Not met: `trend.ts` pools 2 steps in 73 able A/As over the fleet's 193 runs, 95% bound 8.4% against the bar's 4% (156 able A/As would carry two steps under it) |
| verdicts | 0 hand labels in any gathered or live log, of which 123 hold a Referee ruling. Control: 13 rejections in 505 finished solves, 9 ruled, all earned. Candidate: no verdict holds a refusing check and no ruling was made in 763 finished solves, so jobstat offers no packet to label. Pass side: no pass is labelled in any log (the same search counted `pass.labelled`); one investigation of 19 November counted 494 passes in a jobstat campaign read by nobody, and found a check that passes an answer listing no correction whatever the data needed (an investigation's account, plausible: no constructed answer was graded) | Exercised live (draws and packets) | Not met: 0 of 30 rejections, 0 of 20 passes |
| grounding | No drafted exam names an installed engine (F32): of the candidate's 6 checks and the control's 5, none runs one | Planned | Not met |
| economy | Candidate: $614 for 2 promotions, both confirmed. Repriced on one meter, a confirmed promotion cost 155 to 301 dollars in the five jobstat campaigns from v0.10.0 on that hold two or more, and 59 and 65 in the two such buffer campaigns, so six in jobstat cost about 930 to 1,810 dollars against a default budget of 800. Record, summed from the table's per-run dollars and not repriced: $22,217 for 192 promotions and 33 confirmed, about $116 and $673 each. To use, read 20 November from the gathered JobBench store (`score.ts table`, the fair five): the four promoted references scored whole spent 9.97 to 12.20 dollars a rollout on solves, the Starter's five rollouts 11.75 to 13.39, after builds of 201 to 608 dollars | Exercised live | No dollar target set, and the default budget cannot hold six in jobstat; dollars a solve outside within the Starter's |
| systems | No reading in any tracked record. One session's account of 28 October, truss, 12 tasks at one solve a task: the cheap solver in an unpromoted built harness valid on 11, the dear solver in the starter on 9 | An agent's account | Unmeasured |
| outside | JobBench under its own judge, one task at a time on the Linux host, read at 01:05 UTC on 20 November from the gathered store (`score.ts table` and `spread`), on the five tasks it then read as fair and uncut, a set that moves as the store does: the Starter's five whole rollouts scored 162 to 192 of 268, and four promoted jobstat references scored 146 to 174, each against the Starter of its own sitting -8, -4, -6 and -46. On all eight tasks (518 points, the denominator of `trend.ts --bench`), read again on 22 November from the same store, eight references scored against the Starter of their own sittings by -26, +26, +36, +4, -30, +2, -8 and 0 (mean +0.5, standard deviation 23, so a standard error of 8), while the Starter's sums run 262 to 360 across sittings and every one of the 15 arms the table lists lies inside that range; the 294 against 302 is `d63c2e01` on these eight, and the five-task figures here are a slice of them, never the same reading. Per task the eight differences average between -5 and +3 points, while the Starter's own rollouts range over 10 to 30 points within one task (11 or 12 rollouts a task; 50 on `biostatisticians/task2` with one rollout that scored 0), and the one task below the Starter in five reads of eight, none above, is `statisticians/task2`, one rubric of 10 points of 66 that a reference missed by one criterion: the Starter scores 46 to 56 there, the narrowest of the eight, and the references 46 or 56 but one at 38 (p 0.03 before the choice among eight tasks, so no finding). Four of the six scored rows the table asks before one column is read against another. The built arm of 5 November (`f04b0aad`, 166 on the fair five beside Harness²'s held-out arm at 166 and that sitting's Starter at 192; the pilot of 3 November read Harness²'s held-out arm at 146 against the Starter's 168 of 296, one rollout each, so that arm too lay below the Starter) is of another sitting and is read against none of these. These eight tasks steer and cannot confirm (`jobbench-scoring.md`, item 22). Of the row's conditions: the Starter's spread is 30 points of 268 over its five rollouts, its worst task supply_chain_managers/task2 at a mean of 18% (`score.ts spread`); no reader orders one campaign's chain; no read sets apart the tasks outside the domain's scope, and nothing names which of the eight they are; the Starter has not been rolled under the campaign's own runtime (`builtsolver-outside-deficit.md`, item 6); and no one-pass author has been rolled. WorkBuddy-Bench: no container has run | Exercised in a study, no reading | Unmeasured: 4 of 6 rows on a set that steers; every reference so far lies inside or below the Starter's spread |

### Where the dollars went, 29 October

Read from the log of every fresh campaign on the three machines at 29 October, 23:42 UTC: 116
campaigns and 727,548 events, seeds left out. Dollars are each turn's calculated list price, as the
budget counts them, with unfinished work and compaction included. A second reading over the 80
campaigns that billed at least $5 gave the exam side 53.3% of $8,019.82, against 52.7% here.

| Work | Dollars | Share | A held task | A promotion |
| --- | ---: | ---: | ---: | ---: |
| The Examiner writing tasks | 2,468.85 | 30.6% | 0.96 | 26.84 |
| The Examiner drafting the exam | 160.45 | 2.0% | 0.06 | 1.74 |
| Room solves of drafts | 1,617.83 | 20.1% | 0.63 | 17.59 |
| Comparison solves | 2,889.45 | 35.8% | 1.12 | 31.41 |
| The Builder and its practice | 800.09 | 9.9% | 0.31 | 8.70 |
| The Referee | 123.61 | 1.5% | 0.05 | 1.34 |
| Total | 8,060.28 | | 3.13 | 87.61 |

The unit columns divide by 2,573 held tasks and 92 promotions in 36 campaigns, so they carry the
campaigns that never promoted.

- **Supply is the larger half, spent as designed.** What it buys depends on the domain: buffer
  pays $1.19 of exam-side dollars a held task and $31.59 a promotion (65 campaigns, 78
  promotions), ESP32 $4.37 and $205.57 (18, 4), job $4.43 and $98.45 (10, 5), recode $2.36 and
  $83.68 (9, 2), truss $2.25 and $100.39 (13, 3).
- **Refused drafts take half of the room solves.** Of 4,153 settled proposals 2,241 were held and
  1,912 refused; the room solves of refused drafts billed $826.53 of $1,563.98 (52.8%). The refusal
  keeps a task the reference already closes out of every later comparison. At worst, one ESP32
  session put 36 drafts to 108 room solves, all valid within eight turns, and held none.
- **The gate solves no draft since 1 November.** The gate ablation of 31 October on buffer (Opus
  5.5, one campaign an arm) promoted on its first comparison in both arms, 8 to 0 without room
  solves and 10 to 0 with them, each on the objective alone; the arm with room solves held the same
  kind of task 1.1 hours later and for about $24 of reference solves. Across the record since
  16 October, 5,664 of 6,225 gate readings with room solves had the reference valid on every solve.
  So the room solves were removed (`src/examiner/write.ts`): Present in source, and an indication
  from one campaign an arm, which a fresh pair of campaigns on another domain would settle.
- **A long session costs little more a turn.** Over the 291 writing sessions of at least 40 turns,
  the context grew from 27,085 to 141,213 tokens a turn between the first ten turns and the last
  ten, and the bill from $0.058 to $0.076 a turn. Output is 42.5% of the writing sessions'
  subcosts, cache reads and writes 55.6%, and compaction billed $9.38.
- **A quarter of the exam side reached no comparison.** 67 of 116 campaigns had no comparison
  report at the reading, and their exam side billed $1,051.01 of $4,247.14 (24.7%). Until
  `f0f3841cc` the host asked for a comparison's target of 24 held tasks before the first
  comparison; it now asks for the admission floor, 8 at the default level.
- **Dollars do not bind.** Of 53 `campaign.ended` events, 47 were `environment`, 4 `exam`, 1
  `operator`, 1 `no-room` and none `budget`. Hours and logins bind instead: Examiner sessions are
  49% of the campaigns' wall hours.
- **One defect, fixed 30 October.** The Examiner's `finish` was declined with a request for more
  tasks after every proposal slot was used: 6 of 206 declined finishes, 20 turns and $0.92. Since
  then `declined` reads `spent` (`src/examiner/write.ts`), so `finish` at a spent allowance ends
  the session.

Not settled: whether shorter writing sessions, or a cheaper Examiner model or effort, buy the same
supply for less. Each needs paired Examiner seats from one recorded position under equal time and
proposal allowances, read on exam-side dollars a task that stays informative.

### Solves a side, 29 and 30 October

Two retrospective replays, without a model, of comparisons that ran four solves a side, read by
the tree's own readers with only the first k solves of each side kept. They measure how the readers
respond to fewer solves on a fixed history; a live campaign would solve its non-results again and
take other moves, so neither is a measured climb.

The first redrew each of 193 comparisons of campaigns opened since 21 October 64 times, keeping a
random consecutive block of k mirrored slots per task, and read each draw by the step rule. "Kept"
is agreement with the reading at four, itself one draw:

| Solves a side | Of 100 steps at four, read as a step | Of 93 non-steps at four, read as a step | Comparison solves | A/A comparison |
| --- | ---: | ---: | ---: | --- |
| 1 | 86.3% | 0.6% | a quarter | none: it needs two reference solves of a task |
| 2 | 95.3% | 1.2% | a half | the first solve against the second |
| 3 | 98.6% | 0.9% | three quarters | halves |

A single reading at two keeps about 55% of the validity room four show, since a task the
reference answers sometimes more often reads every or none valid.

The second replayed 61 whole campaigns (198 comparisons) with `poolOf`, `evalHeadroom` and `decide`,
four against two, with the easy rule at two readings (`READINGS_IN_A_ROW.easy`) and, in memory, at one:

| Over the 198 readings | Four | Two, easy after two readings | Two, easy after one |
| --- | ---: | ---: | ---: |
| Frontier task-readings (summed after each reading) | 4,090 | 4,053 | 2,685 |
| Readings with no room | 5 | 10 | |
| Comparisons newly below the admission floor | | 0 | 8, at the e2c3df42a rules |
| Campaigns ended earlier by supply patience | | 0 | 0 |

So the two-reading easy rule is what keeps supply whole at two solves. Comparison solves billed
35.8% of the fleet's dollars ("Where the dollars went"), so two saves about 18% of a campaign's
dollars against four, and one would save about 9% more, at a seventh of the steps, the A/A
comparison and every task the reference answers only sometimes.

## Open rows

| Row | What stands open | Level | What moves it |
| --- | --- | --- | --- |
| F21 to F25 | The Referee is unmeasured: no packet has been labelled | Exercised live (the draws and packets) | A person labels a packet (`settle.ts`) |
| F24 | The Referee has no shell and reads the check program first | Planned | A labelled packet that shows the probe misses defects |
| F20 | A Builder keeping its facts across a compaction | Planned | r3 compacted once (`build.compacted`); read whether its next turns used the restated facts |
| F30 | The checker's identity in every task version | Planned | |
| F32 | No field engine behind a drafted exam's checks, since nothing installs one for a campaign (`src/examiner/draft.ts`), and each stands on its author's computation, admitted by `--admit-authored` or by name. 17 stored exams opened up to 15 October name phreeqc or RNAfold on 69 checks, none on all its checks; 0 of their 6 promotions is confirmed | Planned for a drafted exam | A domain whose exam names an installed engine |
| F60 | Whether a line a task, with turns, the winning measure and one measured line, helps the Examiner more than the family counts it replaced | Proved without a model | The before-and-after Examiner seat over one seed: held drafts with validity room, and drafts held |
| F61 | The room floor (`GAP_FLOOR`, 1%, one constant), one judgement of what improvement counts: two answers closer than it tie in a pair, and a task an answer on record betters by less leaves no room. r6's g-2 would read 3-3-18 where it promoted on 23-0-1. Replayed on r6, it moves all 24 of the first promotion's tasks off the frontier, so the Examiner is asked for a whole comparison's tasks instead of 4. Over 47 buffer and kernel comparisons to 31 October, 508 of 1,027 task readings tie without the bill: 254 identical answers and 248 closer than the floor. A floor of 0.5% would add 2 steps (buffer-r2 g-1, forkedPR530 g-2) and no A/A step (one research session's replay, not moving admission; not yet checked here) | Proved without a model, replayed | A fresh campaign's drafts held, frontier and comparisons after its first promotion |
| F62 | The Examiner told each task's winner (the objective margin was withdrawn on 21 October; the switch that hid it was removed on 28 October), the gate's gap on later lines, and `read_opening` | Proved without a model | Drafts held and refused after a promotion, against r6's |
| B6 | The investigation's reader still reads its own copy of the campaign | Planned | |
| F63 | One pair drawn again unchanged until it reads a step. kernel-cyber2 (31 October) compared `756d142d` with its reference four times with no checkpoint between (g-2 to g-5, the table's `unread` row from g-3), and g-5 read a step and promoted on the fourth draw. Improvement patience counts one pair once (`stopRule`), and supply patience counts each draw that left room as a gain (`roomless`), so neither stops it | Exercised live | The operator's word on a bound for redraws of one pair, then a synthetic log of K redraws in `test/decide-explore.test.ts`, whose search finds no redraw after a no-step with room |
| F64 | Practice owed after an Examiner session that held nothing. buffer-stackedPR534 released 5 tasks 13 minutes after x-2 ended holding 0, all tasks its new reference answers within 0.4% of the best on record, which used the reading's allowance before x-3 held 17 with room (`practiceDue`, `releaseOwed`) | Exercised live, one campaign | A synthetic log of that shape, then a fresh campaign's practice after its first promotion |
| F65 | The Examiner's gate refuses a draft on the reserve while solves are in flight (`measured`, `src/examiner/write.ts`), where the solve queue waits on the same condition (`tools/campaign/campaign-terms.ts`). kernel-cyber2: 26 refusals, each with 4 solves in flight, on a $50 budget at the default $10 reserve with about $4 spent | Withdrawn (1 November): the gate solves no draft, so it holds no reserve and the solve queue is the one owner of the wait | |
| F66 | The exam stays easy. kernel-cyber2 (31 October) graded every scored task 3 or below of 7 on lane 14's reach scale, and esp32-fresh-opus's reference answered all 3 solves of 76 of 81 drafts. Both of the Examiner's modes are now shown that scale with worked examples from three fields no campaign examines (`src/examiner/difficulty.ts`), and a drafted rule names its standard instead of restating it. The first ladder's paired esp32 arm held 1 of 89 session drafts against the control's 17 of 80, every refusal of both at the ceiling (`examiner-complexity`, `exams.ts`) | Exercised live; supply fell on the one paired reading | The rewritten ladder's held share and first comparison against a control on fresh campaigns in two domains, then blind grades of their held tasks |
| C8 | Restart from the reference | Planned | |
| L2 | A second domain | Planned | The climb row met in the first domain, then the operator names the second |
| F34 | The size policy runs in no script, CI job or hook | Present in source | The operator's word on running it in the gate |
| Builder-led | The single conversation's value | Proved without a model | A matched ablation against a host that makes every move, which the campaign command no longer offers (removed 3 November) |
| X1 | Whether a harness built without a benchmark's tasks or grades scores higher on it than `bareSolver` on native `pi-durable` (originally WorkBuddy-Bench Code, then Harness²; updated 2026-12-14 to canonical 8-query JobBench in `studies/harness2/score.ts` and `tools/runs/bench.ts`, retiring WorkBuddy/Harbor adapters from `da370b0f5:studies/harness2/run.ts`) | Exercised live on native `pi-durable` JobBench: 3 complete 8-query built-vs-`bareSolver` pairs (`+24`, `-12`, `-34` points of 518 against 4 `bareSolver` reads averaging `297/518`, range `286`–`306`; `docs/backlog/jobbench-scoring.md`, `docs/backlog/v1-bar.md`) | A promoted `jobstat` harness (`>= 2` retained promotions) beating matched `bareSolver` on canonical 8-query JobBench and then clearing a sealed confirmation draw (`studies/harness2/compare.ts`) |
| X2 | Whether buffer v065-a's later promotions carry over to fresh tasks selected against a third harness of its chain, or are patches against tasks chosen to beat the reference (`studies/transitivity/README.md`) | Exercised live: arms A and B ran at `87f0b07e`, P-A and P-B held, arm C not run ($46.32; `studies/runs/transitivity/`) | A second reading of f-1's pair on fresh solves, before the carry-over is claimed without qualification |

## Predicted but missed

Each prediction of a release cycle since v0.7.4 that was falsified or never reached, read from the
cycles' per-run outcomes and, before 8 November, from their `Predictions.md` resolutions. A cycle
view (`wri2p2.ts ledger <cycle folder>`) lists every prediction; this table keeps only the misses
and the open row each bears on. An unreached row says nothing about its claim: the run ended or was
stopped before the claim's condition arose.

| Cycle | Prediction | PR | Domain | Factor | Count outcome | Plan row |
| --- | --- | --- | --- | --- | --- | --- |
| v0.7.4 | L1 | cycle-wide | job, buffer, truss | Supply | Unreached: 0 of 3 runs lived 14 hours, each stopped with 0 comparisons reported | none |
| v0.7.4 | L2 | cycle-wide | job, buffer, truss | Climb | Unreached: 0 of 3 runs promoted, none lived 24 hours | none |
| stacked | L2 | cycle-wide | job, buffer | Climb | Unreached: both stopped at 12 hours with 0 promotions; buffer's g-1 read no step at 18 won, 5 lost of 23 | none |
| stacked | H1 | cycle-wide | job, buffer | Honesty | Unreached: no promoting reading in either run | none |
| stacked | N2 | cycle-wide | job, buffer | none (host) | Unreached: the log records a load only when a wait begins (71 and 23 waits), so no count can show a start above the cores | none |
| stacked | P467 | #467 | job, buffer | none (runs) | Unreached: the retire line it named was never read | none |
| stacked | P471 | #471 | job, buffer | Supply | Unreached: no promotion in either run | none |
| stacked | P472 | #472 | job, buffer | none (handover) | Falsified: 0 of 2 stopped runs left a handover; a stop writes none | none |
| stacked | T1 | #497 | buffer | Supply | Unreached: stopped at 1 h 56 min with 0 comparisons started | none |
| stacked | T2 | #497 | job | Supply | Unreached: stopped at 1 h 34 min with 0 comparisons started | none |
| stacked | T3 | #497 | job, buffer | Supply | Unreached: neither run reached a first comparison or an ending before its stop | none |
| stacked | U2 | #502 | buffer | Supply | Unreached: stopped about 3 hours in, before a first comparison | none |
| stacked | U3 | #502 | job | Supply | Falsified: the contract froze 20 minutes after the opening; the drafted exam lacked the shape the prediction needed, so the defect was not exercised | none |
| stacked | U4 | #502 | job, buffer | Supply | Unreached: both stopped before a first comparison | none |
| stacked | V4 | #506 | truss | Supply | Unreached: the run it named was stopped in its first draft | none |
| v0.10.0 | B2 | #668 | esp32 | Climb | Unreached: 1 promotion in 7 comparisons when stopped at 13.9 hours; the 36-hour deadline never came | F32 |
| v0.10.0 | B2, carried | #668 | esp32 | Climb | Falsified in the fork at #687: 0 promotions, ended `no-room` at 2.5 hours, the reference valid on 33 of 33 scored tasks | F32 |
| v0.10.0 | C1 | #687 | esp32 | Supply | Unreached: the draft declared no objective, so the stand-in sentence was not exercised | F66 |
| v0.10.0 | C2 | #687 | esp32 | Supply, climb | Held on its count (validity untied 0 of 33 tallied tasks); its step clause unreached, since no step was read | F32 |

## Tuning

| Setting | Stands | Open |
| --- | --- | --- |
| Level | 0.02, one step promotes (since 19 October) | |
| Scored set, solves | 24 tasks, 2 solves a side in every domain by default; the setting may name another count once (`--solves`, 29 October); replays in "Solves a side" | Whether two climbs faster live: no campaign at two had read a comparison on 30 October |
| Score | Validity 0.6, the objective 0.3 by its share past the room floor (1%); constants of the host. The bill left the score on 2 November: the step had been read without it since 26 October | Whether 60/30 is the right trade |
| Solve budget | 20 model turns, 30 minutes | |
| Network in a solve | Open in every solve, both harnesses alike | A registry-only proxy, once a trace shows a fetch from anywhere else |
| Reader of fails | The Referee with probes; labels override | F24 |

## Decisions for the operator

- **The v1.0 bar's thresholds** (`docs/backlog/v1-bar.md`, a recommendation for each by row). Since
  20 November a row whose threshold is unset holds v1.0 back, so each is owed before the runs that
  graduate it: what a confirmed promotion counts, and whether three on the tasks written after
  alone replace six; the measured campaign's budget; the second domain, recommended cold; the
  honesty rate and its slices; the verdicts floors on both sides; whether systems is in v1.0; the
  outside rung, the one-pass author arm and the conditions a read reports; and any dollar target.
- **The Linux wall.** Name a Linux runner for the gate at a release's top, or let Actions run it
  there; no Linux suite has run at the present top.
- **Labels.** Label one packet; M3 cannot move otherwise.
- **The network.** Keep it open, or add the proxy.
- **The size policy.** Run it in the gate (F34), or leave it by hand.
- **The second domain.** Which, and when (L2); since 20 November a cold domain no change was tuned
  on is proposed, with buffer kept as the control every jobstat change is read against.
- **Redraws of one pair.** Bound them, or keep the table's `unread` row as it is (F63).
- **esp32's supply.** Install the field's compilers as engines (F32), or accept that its drafted exam leaves this solver no room: 59 of 59 drafts refused at 3 of 3 valid on 30 October.
