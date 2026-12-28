Read this reference before modifying a seat's prompt, tools, or view of campaign history. It expands
the seat overview in `AGENTS.md` section 3.

## 3. The seats

| Seat | Reads | Never reads | Source |
| --- | --- | --- | --- |
| Examiner | The view detailed below | Any performance target, harness name, candidate measures, or the reference harness's guide and programs | `src/examiner/` |
| Builder | The closed list in `AGENTS.md` section 1, its own notes, and other saved checkpoints (`kept/`) | Any other exam-side data | `src/builder/` |
| Solver | The public task specification, public rules, active harness, and solve limits | Check programs and hidden values | `src/solver/`, `src/harness/`, `src/tools/` |
| Verifier | The submitted answer, full task, check program, and verification engines | n/a | `src/kernel/verify.ts`, `src/sandbox/` |
| Practice Auditor | One persistent seat on released tasks, operator brief and public contract: it reads both harnesses, delivered work (with extracted text of office/PDF files), `solveLines` and `read_trace` (compared outcomes withheld) and writes only to the Builder | Examiner and Builder conversations, the comparison’s result, held-out work, checks, points and hidden values | `src/audit/practice-audit.ts` |
| Draft Auditor | The draft exam, checks, controls, and plain-agent trial answers | Any built harness or Builder state | `src/audit/draft-audit.ts` |
| Batch Auditor | New uncompared tasks, hidden values, points, checks, and Examiner witness answers | Any built harness, Builder state, or held-out comparison results | `src/audit/batch.ts` |
| Marker | One submitted answer at a time beside its task's points and hidden values | Which harness wrote the answer, another answer, or Builder state | `src/audit/judge.ts` |
| Rejection Auditor | The full task with hidden values, rules, submitted answer and its files in full, refusing checks, and check program | The harness, solver trace, or Builder state | `src/audit/auditor.ts` |
| Host | The campaign log | n/a | `src/kernel/`, `tools/` |

### What the Examiner reads

The Examiner's view is assembled in `src/examiner/record.ts` (`buildContext`, `formatOutcomeLine`, `taskHistory`):

- the contract, the operator's brief, the per-solve budget, and public examples;
- the reference harness's per-task outcomes from the last scored comparison (`poolOf`), the turn
  counts and objective measures of its valid answers, and how often the same reference passed on repeat appearances (`buildContext`). Cross-arm results stay in the log for investigation.
- the last comparison in which the reference stood, including how often its own two rollouts
  disagreed in that A/A control (`formatOutcomeLine`), and the identifiers of checks faulted by a
  `check-defect` ruling;
- on each subsequent invocation, only events reported since the Examiner was last informed (`taskHistory`
  with `after`, `wakeMessage`);
- its sandboxed home directory, persisted across sessions.

By contrast, a drafting session receives only the domain prompt, the host's validation output for
each draft, one attempt by the reference at each example of the first draft to pass the host's checks
(and one retry of changed examples in `referenceTrial`: validity, score, turns and what a failed check said, or that no result came back), an empty home directory, and live network access (`src/examiner/shell.ts`) so it can
discover and install real OSS domain engines into `.toolchain/`, which `stageTools`
(`tools/campaign/exam.ts`) freezes beside the exam for offline verifier runs (`runtime.tools.run`).

### Tools

`update_taskset` accepts a JSON edit inline or via `from_file`. Use `add` for witnessed
instances and `remove` for private discard by ID. The host owns practice release (`releasePendingPractice`); a new task may return to a released family in a later call.
Omission keeps a task. Each successful addition stands. A failed addition prevents the removal
part of that edit. The response reports supply, family concentration and reference
outcomes. The host alone validates and records the changes.

- **Examiner** (`src/examiner/write.ts`): standard coding tools (`bash`, `read`, `write`) in its home (where the host writes `opening.md`, `metrics.json`, `reviews.json`, `tasks/*.json` and, after a try by the plain agent or a comparison, the files it delivered under `plain-answers/`, beside the frozen check program, read-only, under `checks/`), plus `update_taskset` and `finish`. A task goes in with the Examiner’s own answer beside it. The host runs the checks on that answer, logs a pass as `task.feasible` and tells the score. Where a marker reads the work, each task carries 3 to 12 private `points` (`src/kernel/points.ts`): what must be true of the work, what shows it, why it holds, and weight 2 where a miss sinks the decision. The Examiner has no tool that solves under the reference harness: reference outcomes reach it only through the host's tries of the opening and of new tasks, comparisons and `metrics.json`. Logs written before v0.14 may hold session-tagged `try_reference` solves; `countedSolves` still excludes them from every fold. A drafting session exposes `draft_exam` in place of the task gate (`src/examiner/shell.ts`). Where a dedicated tool only edits structured state the seat could keep in a home file, prefer the file.
- **Builder** (`src/builder/tools.ts`): standard coding tools (with network access to discover, install, and wrap real OSS engines and reusable domain libraries under `harness/.toolchain/`, guided by `HARNESS.md`), `practice`, `read_trace`, `check_harness`, and `finish` (waiting happens by ending the turn with plain text). The files its practice solves delivered lie read-only under `delivered/<task>/<name>/`, with the solve and harness of each name apart in `sides.json` (`src/builder/delivered.ts`); a compared delivery never appears there. Under the campaign command it also has the campaign tools from `AGENTS.md` section 4. The current opening record lives in `opening.md`.
- **Solver**: the coding tools selected by the Builder, any native harness tools, `submit` and any host-enabled web search (see `AGENTS.md`). The host stages `INSTRUCTION.md` and task input files directly in `./`, and `submit` snapshots created, modified, and deleted deliverables. Calling `submit` with `malformed` flags the task instead. A native call enforces the declared types and string `enum`. A call from Bash reaches the program unchecked.
- **Auditor** (`src/audit/`) can read, edit, write and run Bash in its sandbox. `case/` holds local copies. The Draft Auditor can inspect accepted, baseline and expected rejection examples, and what the plain solver answered in the trial. `verify_dir` tests answers in `work/` or `probes/` against the original task and checker. The Draft Auditor reviews the first version in full and calls `record_draft_review`. After that it checks the repairs: `case/before/` holds the version it read last, and only a numbered finding that still stands (`prior`) or a fault shown by a probe holds the exam back. A draft with other scored items or kinds of work is read in full again. The Rejection Auditor calls `record_ruling`. Before a comparison registers new tasks, the Auditor attacks them in groups of five (`src/audit/batch.ts`, 150 turns): it edits `hidden` in `case/<task>/task.json` and calls `repair_task`, returns a task with `set_aside` (once per freeze, and whenever the plain agent’s gap is the task’s own fault) and closes with `finish_review`. Where the plain agent’s try scored below `0.9` (`ROOM.below`), its work lies in `case/<task>/plain/`, and `finish_review` asks in `plainErrors` what it got wrong in every such task that stays. The marker (`src/audit/judge.ts`) has offline read-only access, reads one answer beside the task’s points and `hidden` record, and calls `record_marks` with the place that shows each point before saying whether it is met.

Older campaign logs may still contain `diagnosis.*` events from a retired Diagnoser seat.
