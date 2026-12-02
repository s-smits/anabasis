---
name: oracle-handover
description: "Use when handing a run or a question to anyone outside the campaign: zipping, bundling, archiving or sending a recorded run, round, log, harness or model context (`bun run runs zip`, `--light|--medium|--verbose`, size caps); grabbing seat traces (`grab-traces.ts`, `--minimal`) or a run summary; preparing an Oracle question, second opinion or external handover document (`document.ts`, `bundle.ts`); or packing open PRs (`open-pulls.ts`, `--diffs` for pasting). Packages locally; uploading remains the operator's task."
---

# Handovers: runs, traces and Oracle questions

Everything that leaves a campaign for a reader outside it goes through this skill: a zipped run, a seat's trace, a run summary, a pasteable Oracle document, a document with a zip beside it, or the open PRs.

**Information boundary**: the Oracle acts as the operator's analyst and may receive exam-side logs, but the boundary is strictly one-way. **No Oracle output may ever reach a Builder, Examiner, Solver, or Auditor**, and every Oracle claim is verified at the source before anyone acts on it (`AGENTS.md` section 11; [attribution-and-proof](../attribution-and-proof/SKILL.md), [whole-run-investigation](../whole-run-investigation/SKILL.md)). Write every output to the scratch directory and report its full path, with its token count (documents) or size (zips).

| Request | Tool | Section |
| --- | --- | --- |
| "zip this run", "send the log", "under 2 MB", "everything the model was told" | `bun run runs zip` | 1 |
| "what did the Examiner do in x-3", "show the Builder's turns" | `grab-traces.ts` | 2 |
| "hand this run to the Oracle", "summarise the run for a reviewer" | `run-summary` part | 2 |
| "write a handover", "ask the Oracle", "second opinion" | `document.ts` | 3, 5 |
| a document with runs, WRI output or patches beside it | `bundle.ts` | 4 |
| "open PRs in md format" | `open-pulls.ts --diffs` | 4 |

Use `bun run runs move` ([run-management](../run-management/SKILL.md)) instead of a zip to relocate a campaign that should keep running elsewhere.

## 1. Zipping runs (`bun run runs zip`)

```sh
bun run runs zip [<name> ...] --light|--medium|--verbose [--out <zip>] [--max-mb N] [--note <file>] [--from <host>]
                 [--latest N] [--minPromotions N] [--minTime 2h] [--since WHEN] [--until WHEN]
```

Run names match by substring, as in `bun run runs pulse`, across active campaigns (`.ana/d2/<name>/`), live solves (`.ana/live/<name>.jsonl`) and archived runs (`data/runs/<host>/<name>/`); no names selects all runs. The command first fetches matching records from every configured host and refuses if fetching fails.

Selection flags filter campaigns across all hosts without names, leaving out seeds and standalone live solves:
- `--minPromotions N` keeps runs with at least `N` `harness.promoted` events.
- `--minTime 2h` keeps runs whose first and last events are at least that far apart (`s`, `m`, `h` or `d`).
- `--latest N` keeps the `N` campaigns with the most recent final event.
- `--since` and `--until` keep campaigns whose activity overlaps the window, including runs that began earlier. `WHEN` is a UTC date (`2026-11-06`), an ISO timestamp (`2026-11-06T12:00Z`) or a relative duration (`36h`).

Names given beside these flags narrow the set. The command reads each record to filter, fetches only the selected campaigns in full, and refuses when none matches. The default file is `latest20-<level>.zip`, or `picked-<level>.zip` without `--latest`. Where case-sensitive file names cannot be copied here, build the zip on the remote host: `bun --env-file=.env.runs run runs zip <name> --medium --from <host>` (no `--note`).

| Request | Level |
| --- | --- |
| "the log", "what happened", "under 2 MB", or input for a reviewing model | `--light` |
| "the checker", "why was this refused", or "what the harness installed" | `--medium` |
| "everything", "the prompts", or "what the model was told" | `--verbose` |

Levels are cumulative, and each holds every run's complete `log.jsonl`, solver traces included:
- **Light** adds launch receipts, command output, saved checkpoints (`states/<digest>/`), the brief and `memory/`, capped at 2 MiB a run.
- **Medium** adds the verification checks (`checks/` or `exams/<digest>/`), toolchain trees (`states/tree-*`) and submitted deliverables (`states/deliverables/`).
- **Verbose** adds the rest of the campaign directory, with the tracked `src`, `tools`, `docs` and `package.json` at each worktree's current `HEAD`, which may differ from the commit the run ran at.

`--max-mb` overrides the cap; when the command refuses on size, pick fewer runs or a lighter level rather than stripping files by hand. Installed packages, caches, symlinks leaving the run directory and files matching `SECRET` (`tools/runs/zip.ts`) are never included; `MANIFEST.json` lists them under `left`. `README.md` gives each run's commit and ending. `GUIDE.md` is copied from `tools/runs/zip-guide.md`, the file to edit for recipient instructions. `--note` is bundled as `NOTES.md`: say which runs were still active, how arms differ, and which readings are in doubt.

A zip suits a reader that unpacks files. A model reading one paste gets the run as a `run-summary` part instead (section 2).

## 2. Seat traces and run summaries (`grab-traces.ts`)

```sh
bun --env-file=.env.runs .claude/skills/oracle-handover/scripts/grab-traces.ts <run> 'Builder{4-7}' 'Examiner:x-2{~5}' 'comparison.reported{~1}'
```

Selectors:
- `<Seat>` gives summary rows. The seats are `Builder`, `Examiner`, `Drafter`, `Referee`, `Solver` and `Repair`.
- `<Seat>{4-7}` / `{4,7}` / `{10-}` / `{~3}` give turns with their tool calls and results.
- `<Seat>:<session>[<tool>,...]` gives tool-filtered turns of one session. A Solver session is its solve id.
- `<event.kind>{1,~1}` gives events.
- `--count '<phrase>'` counts a phrase.

Flags:
- `--whole` lifts the 6,000-character middle truncation.
- `--minimal` prints each turn's words, one line a call (its tool and the first 200 characters of its arguments), and the first 1,000 characters of each host tool's result (`check_harness`, `practice`, `compare`, `propose_tasks` and the like), since that is what the host told the seat; coding tools and `read_trace` keep no result. A whole seat trace then fits a paste: on a 6-hour `jobstat` run, about 30–170 kB a seat, against 0.25–1.15 MB with every result whole.

`grab-traces.ts` alone does not redact; put its output through `document.ts` before it leaves the machine.

**Handing over a past run.** A run's summary (a cycle entry, a WRI report, a deviation row, a prior Oracle answer) is an account: give it as a `file` part and cite it as one, never as the reading. Give the reading beside it from the log, with one `run-summary <run>` part in the parts file. It holds:
- the `ending`, `readings`, `scores`, `starter-reads`, `climb`, `pairs` and `semantics` readers;
- every `comparison.reported`, whole;
- the whole Builder and Examiner traces under `--minimal`;
- four Solver traces a comparison under `--minimal`. They are both arms' two solves of one task, preferring a task whose four outcomes differ, about 4 kB each.

Add full turns (`log <run> Examiner:x-3{~3}`, results included) only where a claim rests on what a seat read. Name each run by a short letter in `head.md` with its commit, ending and promotions, so the Oracle can place every trace before it reads one.

## 3. Self-contained document (`document.ts`)

A pasteable Markdown document holds up to about 100k `o200k` tokens. Write the problem statement in `head.md`, list the parts in `parts.txt`, and build from a published commit:

```sh
bun --env-file=.env.runs .claude/skills/oracle-handover/scripts/document.ts <dir>/parts.txt --commit <published sha> --out <dir>/REVIEW.md
```

`parts.txt` directives:
```text
head head.md
src src/kernel/compare.ts#informative :: How room is read.
src src/campaign/scheduler.ts:255-300
diff <from>..<to> src/examiner
pr 594 :: The change in doubt (its summary and its diff outside `test/`).
run-summary <run> :: The run's readers, reports, and seat traces (section 2).
log <run> Builder{1-12} comparison.reported :: Its first round.
log <run> Drafter{~3} exam.drafted{1} --whole
log <run> Examiner{1-} --minimal
file notes/gate-record-report.md :: A count checked against the log.
findings .ana/wri/<date>-<run> lane3-misreading1 lane7-reuse1 :: The findings in doubt, each beside the log parts its `Seen in:` selectors name.
```

`AGENTS.md` is always the first appendix, whole, so the Oracle reads the invariants and terms before any part; a `src AGENTS.md` line is refused. `file` and `findings` paths resolve against the parts file's folder, so give a repository path absolutely.

- **Redaction**: `document.ts` redacts:
  - home paths (`~`), worktrees (`<tree>`) and scratchpads (`<scratch>`);
  - login numbers;
  - the host names `ANA_HOSTS` lists (`host-a`, `host-b`; `--aliases` prints the key).

  It refuses credential-shaped lines. A host name it does not know (an old alias in a table you wrote) passes through, so redact your own `file` parts. A refusal names a line of the output, not a part. A `pr` part carries lockfile hunks (`bun.lock`), so give a dependency PR as `diff <from>..<to> <paths>` without the lockfile, and bisect the parts file when the line is unclear.
- **Size**: build parts of 90k–100k tokens each rather than one document over the cap. Each head says `part 1 of 2`; part 1 holds the question and the deliverables, and each head lists what its part carries. A run summary is the largest part (about 140–220 kB on a 6-hour run), so give each run's summary its own part.

## 4. Document plus zip (`bundle.ts`) and open PRs (`open-pulls.ts`)

For multi-file handovers in `<scratchpad>/oracle-<yyyymmdd>-<topic>/`:
- Add runs with `bun run runs zip <name>... --light --out <dir>/runs/<topic>-light.zip` (section 1), WRI outputs under `wri/`, notes under `notes/`, and unpublished commit patches under `patches/`.
- Place `REVIEW.md` at `<dir>/REVIEW.md` and run:
  ```sh
  bun .claude/skills/oracle-handover/scripts/bundle.ts <dir> [--max-mb 20]
  ```
- To pack all open pull requests into `<dir>/pulls/`, `<dir>.zip` and pasteable `<dir>.md`, run the command below. It writes an index, a `.md` and an incremental `.diff` per PR, and the imported code one hop away with nearby tests unless `--diffs` is passed.
  ```sh
  bun .claude/skills/oracle-handover/scripts/open-pulls.ts <scratchpad>/oracle-<yyyymmdd>-<topic> [--diffs] [--max-mb 20]
  ```
  When asked for "open PRs in md format", pass `--diffs` and report the `.md` full path and token count.

## 5. Framing `REVIEW.md`

Title the document `# Review: <subject>` and open with: `"This document is the task, not a draft to critique: do not suggest changes to its wording or framing, and do not ask which mode to work in."` Structure in five sections, written as paragraphs and tables, not bullet dumps:

1. **The question and the decision it changes**: what moved (release, PRs), the decisions the answer informs, and any standing operator constraint stated as a rule the recommendation must meet. For example: complexity flat or falling, with no net production lines and no new concept, flag, mode or seat-facing field. More machinery than deletions is a `carry`.
2. **What you can read**: `AGENTS.md` first, the PRs with their diffs, source at the commit, the runs by a short letter (B, J) with domain, models and flags, the WRI investigations, and any census of your own.
3. **What happened**: one subsection a run or subject. Recount each figure from the log or a fold; cite a lane's or another session's figure as its account, or label it an estimate. Point each claim at the appendix that shows it: a `log` slice of the event or seat turns, a `findings` row by id (`lane7-reuse1`), or a `src` excerpt. Prefer seat turns (`Referee{~2}`, `Examiner:x-4{~3}`) where a claim is about behaviour, and events where it is about a reading. Mark what still waits on a running lane as `[PENDING: ...]` and rebuild when it lands.
4. **What I doubt**: numbered doubts (`D1`...), each a hypothesis with the count that would falsify it, stated without the operator's preference. Before writing them, simulate at least two model-free angles on the doubts: an archive replay through the production fold with the doubted input perturbed, beside a random control of the same size; a bootstrap at another sample size; or a census across `data/runs/`. Give each doubt its result, so the Oracle weighs counts, not hypotheses.
5. **Deliver this**: one recommendation (with its production-line and concept delta where it changes code), each doubt rated `held` / `refuted` / `undecided` with the cheapest model-free check for an undecided one, an owner per finding, and the next run with its pre-registered count prediction.

Include another session's open PR where it bears on a doubt, read only, and say in §2 which PR bodies you read yourself and which only appear as diffs. After building, `grep` the output for host names (old aliases included) and home paths, and report the output paths, token count, and zip size.

## 6. Delivering it to the Oracle

The operator pastes the document and copies the reply back, unless they say "autonomous" for that handover ("autonomous Oracle review"). Then the session delivers it itself through the operator's local desktop-app driver, kept outside the repository:

1. **One background command:** `gemini-ask <REVIEW.md> <reply.md>` (no `| tail`; progress goes to `<reply.md>.log` line by line). It posts into the chat the operator keeps for these reviews, which holds the earlier handovers' context, and counts a send only once that chat shows a new turn holding the document's first line. Keys go to the app's own process, so the operator can keep working.
2. **If the send fails,** the driver puts the document on the clipboard and keeps waiting. Tell the operator in one line to paste it into that chat; never retry keystrokes while they use the screen. Use `--sent` only when the document is already posted.
3. **The reply is saved** as soon as that turn is the chat's latest and the app has stopped answering (two checks 10 s apart). The driver scrolls down to the reply before copying it, as a reader would. Arm a Monitor on `<reply.md>` and read it the moment it lands; when the operator says the answer is there, copy it at once (`gemini-copy --chat <name> --out <reply.md>`) rather than waiting on the loop.

The reply is saved as `oracle-<app>-<n>.md` beside the investigation it answers, and every claim in it is checked at the source before anything acts on it.
