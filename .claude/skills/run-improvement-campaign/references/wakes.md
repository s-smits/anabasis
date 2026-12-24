# Wakes: what to set up, and what to do when one fires

Nothing that waits may depend on memory. Three layers cover each other:

| Layer | Finds | Timing |
| --- | --- | --- |
| **Wait** on one event | the comparison, pause, ending or finished command you expect | at once, without a model |
| **Regular check** | what no wait sees: a run without a wait, an overdue step, a promise to the operator | every two hours |
| **Loose reminder** | what has a time but no event: a limit that resets, a stage worth reading, work that waits on someone else | once, roughly on time |

A wake is never the operator. It gives no permission to launch, continue, stop, merge or spend.

## What happened, what to do, what to set up next

| Event | Do | Set up next |
| --- | --- | --- |
| **Launched** | Confirm one run, commit, seats and `--ablation` on the host | a wait on `build.started:1`, which means the exam was accepted |
| **Exam accepted** | Read its audits, requests and the room it leaves. Settle the forecasts about the exam | a wait on `comparison.reported:1` |
| **First comparison** | Read it in full ([section 4](../SKILL.md)), write the `Read g-1` line, tell the operator | a wait on `comparison.reported:2` |
| **Second comparison, run paused** | Read it, settle every forecast, investigate, fill the free place | the waits of the next run |
| **Ended early** | Read the ending and the last ten events before any theory. Our own fault: reproduce it first | a wait on the repair's checks |
| **Log silent** | Look at the process, the last event and the provider's message. A named limit is no fault | a reminder shortly after the reset. Otherwise act on what you found |
| **Benchmark ended** | Count the marked tasks on both sides before you read a score | a late marking or the missing half, then the verdict |
| **Review ready** | Check each finding at source, repair or say why not | a wait on the checks |
| **Checks ready** | Read the counts, not the exit code | the step that waited on them |
| **Merge or release by someone else** | Look, do not push. Once merged, restack your own branches | a reminder while it is still open |
| **Host does not answer** | Name the runs on it and what cannot be confirmed | a reminder. A restart is the operator's |
| **Question to the operator** | Go on with what does not depend on it | nothing extra. Repeat it once in the next report |
| **Compaction or restart** | List timers and waits, compare them with `ACTIVE.md` and the live runs | whatever is missing |

## The wait

```sh
bun .claude/skills/run-improvement-campaign/scripts/until.ts <run> --at comparison.reported:1 --quiet 60 --hours 5
```

Run it on the host that writes the log, as a background command of the session that must wake. It fires on the event, an ending, a pause after two comparisons, `--quiet` minutes without a new event (a hang, a lost process or a pause by hand) and `--hours` since the opening. A Solver or Judge can work for minutes without a line, so keep `--quiet` at 45 or more. After it fires, set up the next one in the same turn.

## The regular check and the reminders

- One regular check per leading session. Its text names the live runs, what is owed and what waits on others. Rewrite it when one of those changes.
- A reminder needs no exact time. Pick a minute off the hour, somewhat after the moment you expect. Keep five or fewer, and move or delete them freely as the plan changes.
- Session timers disappear with the session, and recurring ones expire. `ACTIVE.md` therefore holds one line with the check, the reminders and their purpose.
- If the work is already done when a reminder fires, stay silent and delete what is left of it.

## The text of a wake

You may read it after a compaction, knowing nothing else. So write in this order:

1. that it is automated and not the operator
2. what probably happened and where to look, with full paths and names
3. what to check first, so that a wake that comes too late does no harm
4. the step, and the operator's words that allow it
5. what it may not do, and what to set up next

## Improve it

When something slipped, ask which layer should have caught it. Change that layer and note it in `ACTIVE.md`. A wake that fired three times without leading to an action goes.
