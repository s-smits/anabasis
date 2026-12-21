# Live seat

Put one real model in one seat, starting from a recorded campaign state or a fresh seed. Use it when the answer depends on what a model does or on a real provider and sandbox.

## Start one

```sh
SEAT=.claude/skills/try-before-launch/scripts/live-seat.ts
bun run runs seed --from <campaign folder> --name sim-<what> --before d-1

bun [--env-file=<file>] $SEAT start --tree <worktree> --name sim-<what> --out <prefix> \
  --cap 10 --minutes 60 [--login <N>] --model opus --effort hhmm \
  [--debrief "<what this trial is meant to show>"] -- tools/eval/draft.ts --session d-1
```

The operator approves the spend and names the model. Run at most two seats at once unless they allow more. Start each one in the background, look at it after three minutes, then wait for it to end.

- **Claude** needs its token in the environment, so name the main checkout's existing file with `--env-file` and the account with `--login`. `start` refuses at once when the token is missing.
- **Codex** takes neither. `start` checks its sign-in first.
- **Efforts** are one word, or four letters for Builder, Examiner, reviewer and solver. A seed locks its solver's model and effort, and `start` says which letters match.

## What `start` guarantees

- It runs only on a `sim-` seed with a `seed.json`. A prefix holds one seat, so an earlier record is never overwritten.
- It warns about uncommitted edits, a busy host and a seed that already ran past its cut. Use a new seed for each version.
- The starter owns the seat. If the starter is interrupted or hits an error, the seat ends too. After `kill -9` on the starter nothing enforces the limits, so run `stop`.
- It prints the exit code and the last lines of `<prefix>.err` when the command fails.
- `--cap` counts what the log has billed, checked every five seconds, so work in flight can pass it. A debrief is billed on top. Leave room for both inside an approved budget.

`<prefix>.json` records the commit, command and first event. `<prefix>.stopped` holds the reason when something ended the seat. `<prefix>.out` and `<prefix>.err` hold its output.

## Read it

- `read` gives counts, including the reference's solves on a draft exam. `trace` lists each turn, its tools and errors. Given two prefixes, `trace` shows where they part and `compare` sets their counts side by side.
- Then open the exam, tasks or harness itself. Read both versions without looking at which is which.
- `debrief` shows the trace to the same model family in one turn without tools, and writes `<prefix>.debrief.md`. That model does not remember the session, so check each claim against the trace. Use `--dry-run` to see the text without a call. A seat you stopped yourself gets no automatic debrief.

## Start right before the moment you want to test

To test one decision, such as what the Examiner tells the Builder, do not pay for its research again. `cut` copies a recorded run and resumes the real conversation just before that decision. The seat keeps everything it read and did, under the prompts and tools of the chosen worktree.

```sh
bun $SEAT cut --from <run> --tree <worktree> --name sim-<what> --before send_message \
  --nudge "Keep this context. Our task is now to tell the Builder what its last harness still gets wrong."
```

It prints the `start` command. Cutting calls no model.

- **The moment** is any tool the Examiner calls: `draft_exam`, `send_message`, `try_answer` or `finish`. The turn is found by the id of its tool call. `cut` refuses `update_taskset` after a `try_answer`, because a resumed seat forgets the references that tool returned. The last use counts unless you name another (`draft_exam#1`) or a session (`--session x-2`). For an exact turn use `--session <id> --at-turn <k>`. `forks <run>` lists the sessions Claude can resume.
- **The steering prompt** is optional and becomes the next message. Keep it short, because it changes what you measure. Make the same cut without `--nudge` as the control, and report which seats were steered.
- **The files** come close to that turn. When nothing changed after the cut, `cut` restores the folder saved at the session's end. Otherwise it runs the session's recorded commands again in the Examiner's sandbox. It refuses when a command that worked then fails now, for example because it read an earlier session's temporary files. It names every turn whose output changed: read those before you trust the result. `.venv`, build folders and `$TMPDIR` are not kept, and `metrics.json`, `reviews.json` and `tasks/` are those of the earlier session while commands run again. Proposal and audit counts start afresh. Try another moment or run. The folder has a new path, so a seat that repeats an old absolute path has to find its files again.
- **One cut at a time.** Rebuilding costs the machine what the original commands did, including any parallel Python. `cut` refuses a second rebuild on the same machine and stops when macOS reports memory pressure. Run no gate or second seat beside it.
- **A short tail.** Add `--turns <n>` to the seat's command when only the next few turns matter.

A message from a resumed Examiner passes the campaign's leak check and appears in `trace`. No Builder receives it, and the campaign checks it once more before delivery, against tasks admitted later. To see a Builder start from a finished exam, cut `--before b-1`. A resumed draft does not remember that an earlier draft stood, so test freezing before the last `draft_exam`, not before `finish`.

Only Claude keeps a conversation that can be resumed, and only as Examiner. The Builder and every other model start at a session boundary (`--before d-1`, `x-<n>`, `b-<n>` or `g-<n>`) or from a fresh domain prompt. Codex at `high` effort usually reaches the time limit before a $10 cap. When only one family can run, write down what you expect of the other ([model families](../../../../docs/model-families.md)).

Apart from a steering prompt, give the seat the production prompt unchanged. Never say that it is a trial.
