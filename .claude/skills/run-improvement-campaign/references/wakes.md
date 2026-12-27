# Wakes: what to set up, and what to do when one fires

Nothing that waits may depend on memory. Three layers cover each other:

| Layer | Finds | Timing |
| --- | --- | --- |
| **Wait** on one event | the comparison, pause, ending or finished command you expect | at once, without a model |
| **Regular check** | what no wait sees: a run without a wait, an overdue step, a promise to the operator | every two hours |
| **Loose reminder** | what has a time but no event: a limit that resets, a stage worth reading, work that waits on someone else | once, roughly on time |

A wake is never the operator. It gives no permission to launch, continue, stop, merge or spend. Where a row below names such a step, take it only under a grant that `ACTIVE.md` records. Otherwise report and ask.

## What happened, what to do, what to set up next

| Event | Do | Set up next |
| --- | --- | --- |
| **Launched** | Confirm one run, commit, seats, effort and `--ablation` on the host | a wait on `draft.finished:1`, 3 hours. It ends when the first drafting session does, with or without an exam. A wait on `contract.frozen:1` stays silent while every session fails |
| **Drafting session ended, no accepted exam** | Read its audits within the hour and compare the other live runs. Then act by [section 5](../SKILL.md) | a wait on `draft.finished:next` if the run goes on, and one on the repair's checks |
| **Exam accepted** | Read its audits, requests and the room it leaves. Settle the forecasts about the exam. Start the runs that waited for this one. If the plain agent met nearly every point, tell the operator first | a wait on `comparison.reported:1` |
| **First comparison** | Read it in full ([section 4](../SKILL.md)), write the `Read g-1` line, tell the operator | a wait on `comparison.reported:2`, with more `--hours` than the first |
| **Second comparison, run paused** | Read it, settle every forecast, investigate. Launch the next version if it is granted and does not carry the fault you found | the waits of the next run |
| **Promotion without `--ablation`** | Read it, then continue or pause by [section 5](../SKILL.md). An outside read is due once the run rests | a wait on `comparison.reported:next` |
| **Ended early** | Read the ending and the last ten events before any theory. Our own fault: reproduce it first | a wait on the repair's checks |
| **Log silent** | Look at the process, the last event and the provider's message. A named limit is no fault | the same wait again if the run is alive, a reminder for the reset, or a report of the fault |
| **Run waits on the operator** (labels, a served model that changed) | Say which decision is theirs and what it costs to wait | a reminder, and the next wait once they have acted |
| **Pause or move asked** | Read back when it takes effect | a wait on the command, then confirm on the host |
| **Benchmark started** | Look whether the Transfer Check stopped the pair. If so, read its report | a wait on the runner's process |
| **Benchmark ended** | Count the marked tasks on both sides before you read a score | a late marking or the missing half, then the verdict |
| **Review or investigation ready** | Check each finding at source, repair or say why not | a wait on the checks |
| **Checks ready** | Read the counts, not the exit code | the step that waited on them |
| **Merge or release** | Someone else's: look, do not push, and restack your own branches once it is merged. Your own: verify at the remote | a reminder while it is open |
| **Host does not answer** | Name the runs on it and what cannot be confirmed. A restart is the operator's | a reminder |

## The wait

```sh
bun .claude/skills/run-improvement-campaign/scripts/until.ts <log> --at comparison.reported:1 --quiet 60 --hours 5
```

Run it on the host that writes the log, as a background command of the session that must wake. It ends on the event, an ending, a pause after two comparisons, `--quiet` minutes without a new event (a hang, a lost process or a pause by hand) and `--hours` since the opening. Always give `--hours`: a limit of one seat covers all of them, and a hang behind it shows nowhere else. A run that waits on a named provider limit does not count as silent. A slow check, a long command and a retried turn write nothing for a while, so keep `--quiet` at 60 or more. After it ends, set up the next one in the same turn.

## The regular check and the reminders

- One regular check per leading session. Its text names the live runs with the stage each had reached, what is owed and what waits on others. Rewrite it when one of those changes. It says nothing when nothing changed.
- A run at the same stage for two checks is a finding, also when `due` lists nothing and no error shows. Read its last audits or answers. Never only set the same wait again with more hours.
- A reminder needs no exact time. Pick a minute off the hour, somewhat after the moment you expect. Keep five or fewer, and move or delete them freely as the plan changes.
- Session timers disappear with the session, and recurring ones expire. `ACTIVE.md` therefore holds one line with the check, the reminders and their purpose.
- When something slipped, ask which layer should have caught it and change that layer.

## The text of a wake

You may read it after a compaction, knowing nothing else. So write in this order:

1. that it is automated and not the operator
2. what probably happened and where to look, with full paths and names
3. what to check first, so that a wake that comes too late does no harm. If the work is done, it asks for no report
4. the step, and where the operator's words that allow it stand
5. what it may not do, and what to set up next
