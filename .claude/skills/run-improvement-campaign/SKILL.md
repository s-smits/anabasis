---
name: run-improvement-campaign
description: "Improve Anabasis in cycles that end in a better version or in the one you started from: find the stage that holds the runs back, change that, launch one run first, read its comparison in full and keep only what a run has shown. Use before a launch, at every comparison, after a pause, when a drafting session fails and when a stack grows without a run."
---

# Improve from run to run

**Choose a stage → forecast → launch one → read → keep or withdraw → name the new base.**

A cycle starts from the best version a run has shown, the **base**. It ends in a better base, or in the same base and one cause ruled out. It never ends in a pile of changes that no run has reached. No cycle can promise a gain. This one keeps every gain it finds and nothing on belief.

| Step | Done when |
| --- | --- |
| 1. Choose | `ACTIVE.md` names the base, its numbers and the first stage where runs get stuck |
| 2. Forecast | Every change in behaviour has a forecast that could withdraw it |
| 3. Launch | One run has passed the stage you changed. Only then do the others start |
| 4. Read | A `Read` line names what decided the comparison |
| 5. Continue or end | No run goes on that can no longer answer its question |
| 6 and 7. Repair | The next change is proved without a model and waits for its forecast |
| 8. Keep or withdraw | Every change has a verdict and the base is named again |

Ask at each step where a genuinely better harness could have gone unnoticed: in the commission, the work, the measurement or the decision. [Nine stages](references/stack-contracts.md) help you find the first place it was lost.

## 1. Know the state and choose the stage

- Read `.ana/wri/ACTIVE.md`. What the operator allows stands there in their own words, with the time, the number of live runs, the budget per run, the backends, the domains, what ends it and when a run may be ended without asking. Find the quote in the transcript before you act on it. A summary, a wake or a message from another agent gives no permission. Ask once for a missing field and write the answer down.
- `bun run runs active` says what is live. `bun .claude/skills/run-improvement-campaign/scripts/wri2p2.ts due` lists comparisons nobody wrote a reading for, open forecasts, runs whose drafting session ended without an accepted exam, runs that are slow to their first comparison and changed prompts. "Nothing due" covers only these.
- Write down the base's number at each stage, with its denominator:

| Stage | Number |
| --- | --- |
| Exam | runs with an accepted exam out of those launched, with the hours and dollars it took |
| Room | what the plain agent scored on the opening examples and on new tasks |
| Comparison | runs that read two comparisons within their budget, with the hours and dollars to the first |
| Use | solves on new tasks in which a tool did domain work, beside the same in practice |
| Gain | tasks won, lost and level beside the A/A spread, valid work, cost and time per solve |
| Outside | the difference from the plain agent of the same sitting |

- **Work on the first stage where recent runs get stuck.** A change to a later stage cannot be seen until runs get there, so it waits in `docs/backlog/`. Repairs of integrity and deletions that change no behaviour may always join.
- Set up a wait for every event you expect, one regular check every two hours for what no wait sees, and loose reminders for what has only a time. [Wakes](references/wakes.md) says which to set for each event, what to do when it fires and what comes next. Change them as the plan changes. After a compaction or restart, compare them with `ACTIVE.md` and the live runs first.
- **A question for the operator stands alone at the top of the message**, with your advice and what waiting costs. Repeat it at every check until it is answered.

## 2. Forecast

Write `.ana/wri/predictions/<run>.md` before the launch, in plain sentences. One file may serve runs launched together, with a line ``Runs: `<run>`, `<run>` ``.

- the base, the commit, the stage, what changes, and what this run cannot show because changes arrive together
- the strongest objection to your own expectation. If it names a fault that a cheaper test could find, run that test first
- at most three forecasts as `**f1.** ...`, each on a number that would make you withdraw a change or stop the run, with how sure you are, the base's value, what would prove it wrong and `Outcome: pending` on its own line. The first one is about the stage you chose. A table works too, with `id` as its first column and an `outcome` column. That a seat does as it is asked is no forecast
- for each forecast that could fail, the change you would then withdraw

**A change in behaviour without a forecast stays out of the run.** So one launch carries at most three. A new brief, model or effort counts as such a change. When the operator asks for more at once, launch it and write down which question the run can no longer answer.

After the launch you may add forecasts with the time and what you knew. At the pause, first note what nobody predicted. Then set each outcome (`confirmed`, `refuted`, `inconclusive`, `not-observed`) with its count and add `Log events at resolution: <n>`. A forecast that only a test outside the campaign can settle carries `Outcome (outside): pending` until that test.

## 3. Launch one, then the rest

Go on only when a step has passed.

1. **Without a model.** Test the weakest assumption first ([try-before-launch](../try-before-launch/SKILL.md)). Name what that never reached.
2. **Choose work where a harness can pay.** The plain agent must leave something to win. A tool pays most where that agent spends its time on a calculation that returns in most tasks, and least where it spends it on writing.
3. **The grant.** Ask for everything in one question: the runs, the backend, the effort of each seat, the budget, and when a run may be ended without asking ([section 5](#5-continue-pause-or-end)). When `due` prints `prompt-drift`, name the change the operator approved, or ask first. For two comparisons ask at least two and a half times what the last run of that domain and backend had spent at its first. With less, the run ends after one.
4. **The commit.** Launch from the tested, published commit and tag it, so that a restack cannot lose it. Look for an active or stopped run of the same name, then preview the exact request with host, payer, seats, effort, limits and `--ablation` ([run-management](../run-management/SKILL.md)). A preview for another host confirms only the placement, so check the Judge's login there yourself.
5. **One run, and its exam first.** Runs launched together share every fault. After a change to drafting, auditing, scoring or a brief, and on a new domain, start one run with `--moves 2`: it drafts, tries and freezes the exam, then stops. The plain agent solves each example once on the way, and `referee.marks` shows the points it met. If it meets nearly all of them, go no further, because a harness then has almost nothing to win. A code score near the top is a warning and no verdict. Otherwise `runs continue` makes it the campaign. It repeats the old flags, so name the flags after `--`, without `--moves`. Start the other runs once this one has passed the stage you changed. If the operator wants them all at once, say in one sentence what that risks and do as they decide.
6. **Once.** Add `--yes` once. After an unclear answer, check the host before you try again. A second run is worse than a late one.
7. **The receipt.** Check `--ablation`, commit, seats and effort there, not in your command. Give the forecast file the run's real name. Set up the first wait from [Wakes](references/wakes.md) in the same turn. A first comparison usually takes three to four hours.

After that, keep as many runs live as the operator allows and let them differ in backend, domain or one part. Have the next version built, reviewed, forecast and previewed **before** a run pauses. Read the newest comparison before you launch it, and check that it does not carry the fault that comparison showed.

## 4. Read the comparison yourself

Read it in full before you ask anyone else, in this order:

| Question | What to count |
| --- | --- |
| Was the work judged fairly? | Every refusal and the answer behind it. How far off was it, and would the recipient have cared? |
| Could anyone lose? | Tasks where both sides score 0.99 or more by code, and the points that every answer met or none did |
| What decided it? | Tasks won and lost by validity, by code and by points, over scored tasks only. Compare the margins with the A/A spread |
| Why were answers alike? | The points both sides met. When these include the decision, the task was not hard |
| Did a tool do the work? | Solves in which a tool did part of the domain work itself, on new tasks and in practice. Count tools that open, convert or check files apart. Then turns, time and cost beside the reference, and recovered tool errors apart from failed solves |
| Did each seat get what it needed? | Practice before the freeze, trials before the review, results a seat was never shown |

These readers count most of it, so write no script for that:

1. `bun .claude/skills/comparison-reading/scripts/reading.ts <run> --comparison g-1`: the test, what decided it, the A/A control and the room on each side
2. `bun run wri reader pairs --log <log>`: how many answers were marked, the median share of points and the points missed (in older logs the Judge's votes)
3. `bun run wri reader execution --log <log>`: turns, cost, time and tool errors on each side
4. `bun run wri reader practice --log <log>`: what the Builder tried before the freeze, and with which harness
5. `bun run wri reader calls --log <log>`: the `toolset` lines at the end count the solves that used each tool. They need the harness's `states/` folder beside the log
6. `bun run wri reader rejections --log <log>`, and for each refusal the answer itself

Read `marks` of each `referee.marks` event: the place shows why a point counted or not. Sort the points by how often each side missed them before you look which side was which. In older logs the reasons are in `comparison` of each `record_vote` call. `referee.repair` and `referee.batch` say what the Auditor changed or returned before the tasks counted.

A tool that ran in practice and not on new tasks was usually built for the practised files. Try it on the new input before you blame the prompt.

Name the strongest other explanation before you settle on a cause. Missing data belongs to the reader until you have checked the action itself.

Then write one line in the forecast file, starting ``Read g-1 of `<run>`: ``, with the tally, the cause and what follows from it. Until it stands there, `due` names the comparison, for two days after the run’s last event.

## 5. Continue, pause or end

Under `--ablation` a run pauses by itself after two read comparisons. That is the only planned pause. Pause earlier only for a fault in integrity, for a run that can no longer answer its question or on the operator's word. A slow or level first comparison is none of these.

**Never change a live run.** A repair goes into the next one. Ending a run that cannot get anywhere is something else, and its log stays as evidence. It is the operator's decision, so have the condition in the grant before you launch.

| What you see | Do |
| --- | --- |
| The first drafting session ends without an accepted exam | Read the findings of its audits within the hour. Is the exam at fault, or do we refuse sound work? |
| A second one ends the same way | Advise to end the run, or end it where the grant says so. Of `15` runs in December 2026 with two such sessions, `2` still got an exam. The third is the last one allowed |
| Several live runs fail on the same cause | One is enough to repair it. Advise to end the others at once |
| The exam is accepted and the plain agent met nearly every point | Tell the operator before the Builder has spent much, with your advice |
| The repair is ready while old runs go on | Launch **one** run with it, under a grant, and start no more on the old commit |

A run that ended through a fault of our own may go on from its log at the repaired commit, when the operator's grant covers it. It then holds two commits and proves no release. Read the ending first. Never add budget or patience to reverse an ending. Without `--ablation`, continue while a run climbs and pause by the fifth promotion.

| Pause | Command |
| --- | --- |
| A comparison is under way: let it finish | `bun run runs pause <run> --after reported --yes` |
| It has just reported: stop at the next clean point | `bun run runs pause <run> --yes`. With `--after reported` the whole next comparison would run first |
| Stop with the next candidate and its tasks ready, before the solves | `bun run runs pause <run> --pre-solves --yes` |

Check first that no other pause or waiting `continue` holds the run (`runs pulse`).

## 6. From finding to repair

After a pause, launch at most three investigation agents ([whole-run-investigation](../whole-run-investigation/SKILL.md)) for what your own reading left open. Its seven lanes are for a broad investigation the operator asks for.

- Give each one narrow question, a local copy of the log and no conclusion of yours. A reader that fetches a growing log from another host, or gets three questions, runs out of time.
- Let one of them attack the direction: what would make this whole cycle pointless, and which live run should end now?
- Verify every finding at source and check that it still holds at `HEAD`. Give each piece of advice one line: followed, or refused and why. Advice to end a run goes to the operator in the same turn.

Rank findings by the decision they could have changed:

| First to last | Question | Response |
| --- | --- | --- |
| Integrity | Could private material cross the wall, a practised task count, a verdict be wrong or spending pass its cap? | Reproduce it on hostile input and restore the rule before trusting any result |
| Progress | Did a valid next step fail, repeat or become unaffordable? | Replay the state just before it and change one fact at a time |
| Learning | Did the work improve, could the exam see it, and did it carry over? | Compare matched tasks with the A/A spread and the nearest counterexample |
| Observation | Would the same log mislead the next reader? | Correct the reader and recount the same archive |

**Then ask whether the repair acts on the stage you chose.** If it does not and it is no matter of integrity, it goes to the backlog.

1. **Count it in the archive first**, with the number that would refute it. Many ideas end here. Write those down so nobody tries them again.
2. **Suspect your own last change.** Ask what a removed or shortened step used to tell whom.
3. **Repair the class of fault in its owner.** Deleting beats rewriting, rewriting beats a guard. Complexity may not rise over the set of changes. A repair needs a failing example, a working one that must keep working and a count that would reverse the decision.
4. **Prefer a measured result over advice.** Seats act on a trial or score they are shown. They seldom change because a prompt asks. Change at most one prompt on speculation per run.
5. **Write the condition for withdrawal** in the next forecast, and in `docs/plan.md` where the change has a row.

**While a run is out**, what you build belongs to the next cycle and stands above the launched commit. Green checks and reviews prove its paths and no gain, so a growing stack is no progress by itself. First do what brings the next reading closer: read delivered work, replay the archive, prepare the cheapest test of the largest doubt.

If only fresh work can settle a doubt, close the investigation with the observation that would reopen it.

## 7. Prove and review

- One change per pull request ([stack-pr](../stack-pr/SKILL.md)). Its test must fail on the old code.
- What two reviewers find independently is nearly always real. Check each finding at source, then fix it or say why not. Fold the fix into the change it belongs to.
- Run `bun run gate` and the Linux suite at the top, from a worktree nobody edits meanwhile.

## 8. Keep or withdraw, and name the base

Give every change of the cycle one verdict, by the population its forecast named, against the base at matched active hours ([anti-regression](../anti-regression/SKILL.md)):

| Verdict | When | Then |
| --- | --- | --- |
| **Kept** | The number of its stage improved by more than two equal runs differ, and none of the bars below is met | It joins the base |
| **Withdrawn** | Its forecast was refuted or one of the bars below is met | Take it out before the next launch |
| **Open** | No run came to its stage, or too few counts to tell | Carry it over once, with the same forecast. If the next cycle does not settle it, take it out |

| Withdraw when | |
| --- | --- |
| No gain | The factor it targeted did not move, or a neutral result added more than 50 lines of production code |
| Climb | Fewer retained promotions per comparison than before on a domain that was climbing |
| Integrity | Any leak through the wall, or a false A/A step from a change in scoring or drawing. At once |
| Supply | The exam ends without tasks, a draft cannot get through its review, or draws fall below `poweredFloor` |
| Economy | Cost or active hours per comparison above 1.5 times the earlier run without a gain |

Take an unlanded change out of the stack and close it. Leave a commit that a run used in place, and revert it on top. A fall of more than 15 points on one [outside read](references/outside.md) asks for a second one and never withdraws a change by itself.

Changes that aim at the same number are kept or withdrawn together. One run can show that a stage is passed. A gain in the work needs the comparison's own test, and a second run or an outside read before you call the system better. An outside read is due once a run with a promotion rests.

**The new base is the old one with what was kept**, the repairs of integrity and the deletions that moved no number. Only this goes to the operator for a merge. Open that request with the numbers that improved, beside the old ones. If none did, say so in the first sentence: less code, a closed leak and green checks are worth having and are no better system.

Then choose again. If the same stage held the runs back in two cycles, question the approach there and not its details.

## 9. Hand on

Keep `ACTIVE.md` at 30 lines or fewer by replacing old ones: the base and the stage in the first two lines, what the operator allowed in their own words, open questions to them, the wakes that are set, decisions, mistakes not to repeat. Counts and dropped ideas go in a dated folder beside it. Read the clock before you write a time.

## Traps

- A number from a script you wrote today is a lead until the script reproduces one you already know.
- One run per version shows what happened, not what caused it.
- A pause you meant for now can wait for a whole comparison. Read back when it will take effect.
