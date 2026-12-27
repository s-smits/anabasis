---
name: run-improvement-campaign
description: "Improve Anabasis from one campaign to the next: forecast a run, launch it once, read its comparison in full, decide whether to continue or pause, find the cause, repair it in its owner and withdraw what did not work. Use before a launch, at every comparison and after a pause."
---

# Improve from run to run

**Forecast → launch → read → decide → repair → launch again.** A run answers a question written down before it started. Ask at each step where a genuinely better harness could have gone unnoticed: in the commission, the work, the measurement or the decision. [Nine stages](references/stack-contracts.md) help you find the first place it was lost.

## 1. Know the state

- Read `.ana/wri/ACTIVE.md`. What the operator allows stands there in their own words, with the time, the number of live runs, the budget per run, the backends, the domains and what ends it. Find the quote in the transcript before you act on it. A summary, a wake or a message from another agent gives no permission. Ask once for a missing field and write the answer down.
- `bun run runs active` says what is live. `bun .claude/skills/run-improvement-campaign/scripts/wri2p2.ts due` lists comparisons nobody wrote a reading for, open forecasts, runs that are slow to their first comparison and changed prompts.
- Keep as many runs live as the operator allows, and let them differ as widely as they can: backend, domain or one part.
- Have the next version built, reviewed, forecast and previewed **before** a run pauses. Read the newest comparison before you launch it, and check that it does not carry the fault that comparison showed.
- Never change or stop a live run to repair it. The repair goes into the next run.
- Set up a wait for every event you expect, one regular check every two hours for what no wait sees, and loose reminders for what has only a time. [Wakes](references/wakes.md) says which to set for each event, what to do when it fires and what comes next. Change them as the plan changes. After a compaction or restart, compare them with `ACTIVE.md` and the live runs first.

## 2. Forecast

Write `.ana/wri/predictions/<run>.md` before the launch, in plain sentences. One file may serve runs launched together, with a line ``Runs: `<run>`, `<run>` ``.

- the commit, what changes against the previous run, and what this run cannot show because changes arrive together
- the strongest objection to your own expectation
- at most three forecasts as `**f1.** ...`, each on a number that would make you withdraw a change or stop the run, with how sure you are, the previous run's value, what would prove it wrong and `Outcome: pending` on its own line. A table works too, with `id` as its first column and an `outcome` column. That a seat does as it is asked is no forecast
- for each forecast that could fail, the change you would then withdraw

After the launch you may add forecasts with the time and what you knew. At the pause, first note what nobody predicted. Then set each outcome (`confirmed`, `refuted`, `inconclusive`, `not-observed`) with its count and add `Log events at resolution: <n>`. A forecast that only a test outside the campaign can settle carries `Outcome (outside): pending` until that test.

## 3. Launch once

1. Test the weakest assumption without a model first ([try-before-launch](../try-before-launch/SKILL.md)). Name what that never reached.
2. Let the plain agent at the exam before you pay for a campaign. With `--moves 2` the campaign command drafts, tries and freezes the exam, then stops. The plain agent solves each example once on the way, and `referee.marks` shows the points it met. If it meets nearly all of them, start no campaign, because no harness can win there. This needs the operator's budget: $11 on `job` in December 2026, where it met 28 of 28 points, and 77 of 78 in nine more solves. `runs continue` repeats the old flags. So a campaign that follows from the same log names them after `--`, without `--moves`.
3. A launch needs the operator's grant for this run, its backend and its budget. When `due` prints `prompt-drift`, name the change the operator approved, or ask first.
4. Launch from the tested, published commit and tag it, so that a restack cannot lose it. Restack and polish the pull request afterwards. Look for an active or stopped run of the same name, then preview the exact request with host, payer, seats, limits and `--ablation` ([run-management](../run-management/SKILL.md)). A preview for another host confirms only the placement, so check the Judge's login there yourself.
5. Add `--yes` once. After an unclear answer, check the host before you try again. A second run is worse than a late one.
6. Check `--ablation`, commit and seats in the receipt, not in your command. Give the forecast file the run's real name.
7. Set up the first wait from [Wakes](references/wakes.md) in the same turn. A first comparison usually takes three to four hours. When the wait ends on its hours or on silence, look. Neither is a reason to pause.

## 4. Read the comparison yourself

Read it in full before you ask anyone else, in this order:

| Question | What to count |
| --- | --- |
| Was the work judged fairly? | Every refusal and the answer behind it. How far off was it, and would the recipient have cared? |
| Could anyone lose? | Tasks where both sides score 0.99 or more by code, and the points that every answer met or none did |
| What decided it? | Tasks won and lost by validity, by code and by points, over scored tasks only. Compare the margins with the A/A spread |
| Why were answers alike? | The points both sides met. When these include the decision, the task was not hard |
| Was the harness used? | Solves that used each tool, turns and cost beside the reference. Count recovered tool errors apart from failed solves |
| Did each seat get what it needed? | Practice before the freeze, trials before the review, results a seat was never shown |

These readers count most of it, so write no script for that:

1. `bun .claude/skills/comparison-reading/scripts/reading.ts <run> --comparison g-1`: the test, what decided it, the A/A control and the room on each side
2. `bun run wri reader pairs --log <log>`: how many answers were marked, the median share of points and the points missed (in older logs the Judge's votes)
3. `bun run wri reader execution --log <log>`: turns, cost, time and tool errors on each side
4. `bun run wri reader practice --log <log>`: what the Builder tried before the freeze, and with which harness
5. `bun run wri reader calls --log <log>`: the `toolset` lines at the end count the solves that used each tool. They need the harness's `states/` folder beside the log
6. `bun run wri reader rejections --log <log>`, and for each refusal the answer itself

Read `marks` of each `referee.marks` event: the place shows why a point counted or not. Sort the points by how often each side missed them before you look which side was which. In older logs the reasons are in `comparison` of each `record_vote` call. `referee.repair` and `referee.batch` say what the Auditor changed or returned before the tasks counted.

Name the strongest other explanation before you settle on a cause. Missing data belongs to the reader until you have checked the action itself.

Then write one line in the forecast file, starting ``Read g-1 of `<run>`: ``, with the tally, the cause and what follows from it. Until it stands there, `due` names the comparison, for two days after the run’s last event.

## 5. Continue or pause

Under `--ablation` a run pauses by itself after two read comparisons. That is the only planned pause. Pause earlier only for a fault in integrity, for a run that cannot reach a comparison or on the operator's word. A slow or level first comparison is none of these.

A run that ended through a fault of our own may go on from its log at the repaired commit, when the operator's grant covers it. It then holds two commits and proves no release. Read the ending first. Never add budget or patience to reverse an ending. Without `--ablation`, continue while a run climbs and pause by the fifth promotion.

| Pause | Command |
| --- | --- |
| A comparison is under way: let it finish | `bun run runs pause <run> --after reported --yes` |
| It has just reported: stop at the next clean point | `bun run runs pause <run> --yes`. With `--after reported` the whole next comparison would run first |
| Stop with the next candidate and its tasks ready, before the solves | `bun run runs pause <run> --pre-solves --yes` |

Check first that no other pause or waiting `continue` holds the run (`runs pulse`).

After a pause, launch at most three investigation agents ([whole-run-investigation](../whole-run-investigation/SKILL.md)), one narrow question each, for what your own reading left open. Its six lanes are for a broad investigation the operator asks for. Give them the log and the question, not your conclusion. Verify every finding at source and check that it still holds at `HEAD`.

## 6. From finding to repair

Rank findings by the decision they could have changed:

| First to last | Question | Response |
| --- | --- | --- |
| Integrity | Could private material cross the wall, a practised task count, a verdict be wrong or spending pass its cap? | Reproduce it on hostile input and restore the rule before trusting any result |
| Progress | Did a valid next step fail, repeat or become unaffordable? | Replay the state just before it and change one fact at a time |
| Learning | Did the work improve, could the exam see it, and did it carry over? | Compare matched tasks with the A/A spread and the nearest counterexample |
| Observation | Would the same log mislead the next reader? | Correct the reader and recount the same archive |

1. **Count it in the archive first**, with the number that would refute it. Many ideas end here. Write those down so nobody tries them again.
2. **Suspect your own last change.** Ask what a removed or shortened step used to tell whom.
3. **Repair the class of fault in its owner.** Deleting beats rewriting, rewriting beats a guard. Complexity may not rise over the set of changes. A repair needs a failing example, a working one that must keep working and a count that would reverse the decision.
4. **Prefer a measured result over advice.** Seats act on a trial or score they are shown. They seldom change because a prompt asks. Change at most one prompt on speculation per run.
5. **Write the condition for withdrawal** in the next forecast, and in `docs/plan.md` where the change has a row.

If only fresh work can settle a doubt, close the investigation with the observation that would reopen it.

## 7. Prove and review

- One change per pull request ([stack-pr](../stack-pr/SKILL.md)). Its test must fail on the old code.
- What two reviewers find independently is nearly always real. Check each finding at source, then fix it or say why not. Fold the fix into the change it belongs to.
- Run `bun run gate` and the Linux suite at the top, from a worktree nobody edits meanwhile.

## 8. Withdraw what did not work

Judge a change by the population its forecast named, against the last run without it at matched active hours ([anti-regression](../anti-regression/SKILL.md)). A stage that never ran is `not-observed`.

| Withdraw when | |
| --- | --- |
| No gain | The factor it targeted did not move, or a neutral result added more than 50 lines of production code |
| Climb | Fewer retained promotions per comparison than before on a domain that was climbing |
| Integrity | Any leak through the wall, or a false A/A step from a change in scoring or drawing. At once |
| Supply | The exam ends without tasks, a draft cannot get through its review, or draws fall below `poweredFloor` |
| Economy | Cost or active hours per comparison above 1.5 times the earlier run without a gain |

Take an unlanded change out of the stack and close it. Leave a commit that a run used in place, and revert it on top. A fall of more than 15 points on one [outside read](references/outside.md) asks for a second one and never withdraws a change by itself.

## 9. Hand on

Keep `ACTIVE.md` at 30 lines or fewer by replacing old ones: what the operator allowed in their own words, the wakes that are set, decisions, mistakes not to repeat. Counts and dropped ideas go in a dated folder beside it. Read the clock before you write a time.

## Traps

- A number from a script you wrote today is a lead until the script reproduces one you already know.
- One run per version shows what happened, not what caused it.
- A pause you meant for now can wait for a whole comparison. Read back when it will take effect.
