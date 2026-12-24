Read this reference before modifying a seat's prompt, tools, or view of campaign history. It expands
the seat overview in `AGENTS.md` section 3.

## 3. The seats

| Seat | Reads | Never reads | Source |
| --- | --- | --- | --- |
| Examiner | The view detailed below | Any performance target, harness name, candidate measures, or the reference harness's guide and programs | `src/examiner/` |
| Builder | The closed list in `AGENTS.md` section 1, its own notes, and other saved checkpoints (`kept/`) | Any other exam-side data | `src/builder/` |
| Solver | The public task specification, public rules, active harness, and solve limits | Check programs and hidden values | `src/solver/`, `src/harness/`, `src/tools/` |
| Verifier | The submitted answer, full task, check program, and verification engines | n/a | `src/kernel/verify.ts`, `src/sandbox/` |
| Practice Auditor | Operator brief, public contract, released tasks, practice outcomes and traces, the work delivered on released comparison tasks without its outcome, its own workspace and earlier messages. The Builder’s critic also reads the reference and candidate harness, the deliveries of its listed solves and the Builder’s `tests/`. The Examiner’s critic reads the starter’s work only, with the scorer, its points and the hidden values of those tasks | Examiner and Builder conversations, the comparison’s result, held-out work. For the Builder’s critic also checks, points and hidden values | `src/audit/draft-audit.ts` |
| Rejection Auditor | The full task with hidden values, rules, submitted answer and its files in full, refusing checks, and check program | The harness, solver trace, or Builder state | `src/audit/auditor.ts` |
| Host | The campaign log | n/a | `src/kernel/`, `tools/` |

### What the Examiner reads

The Examiner's view is assembled in `src/examiner/record.ts` (`buildContext`, `formatOutcomeLine`, `taskHistory`):

- the contract, the operator's brief, the per-solve budget, and public examples;
- the reference harness's per-task outcomes from the last scored comparison (`poolOf`), the turn
  counts and objective measures of its valid answers, and how often the same reference passed on repeat appearances (`buildContext`). Cross-arm results stay in the log for investigation.
- the last comparison in which the reference stood, including how often its own two rollouts
  disagreed in that A/A control (`formatOutcomeLine`), and the identifiers of checks faulted by a
  `check-defect` ruling (`faultedOf`);
- on each subsequent invocation, only events reported since the Examiner was last informed (`taskHistory`
  with `after`, `wakeMessage`);
- its sandboxed home directory, persisted across sessions.

By contrast, a drafting session receives only the domain prompt, the host's validation output for
each draft, one attempt by the reference at each example of the first draft to pass the host's checks
(`referenceTrial`: validity, score, turns and what a failed check said, or that no result came back), an empty home directory, and live network access (`src/examiner/shell.ts`) so it can
discover and install real OSS domain engines into `.toolchain/`, which `stageTools`
(`tools/campaign/exam.ts`) freezes beside the exam for offline verifier runs (`runtime.tools.run`).

### Tools

`update_taskset` accepts a JSON edit inline or via `from_file`. Use `add` for witnessed
instances, `remove` for private discard by ID and `practice` for whole-family release by ID.
Omission keeps a task. Each successful addition stands. A failed addition prevents the removal
and release parts of that edit. The response reports supply, family concentration and reference
outcomes. The host alone validates and records the changes.

- **Examiner** (`src/examiner/write.ts`): standard coding tools (`bash`, `read`, `write`) in its home (where the host writes `opening.md`, `metrics.json`, `reviews.json`, `tasks/*.json` and, after a comparison, the starter’s delivered files under `plain-answers/`), plus `update_taskset`, `finish`, and `try_answer`, which runs the checks against the Examiner's own answer (a pass on a held-out task is logged as `task.feasible`). Each task carries 6 to 16 private `points` (`src/kernel/points.ts`): what must be true of the work, what shows it, why it holds, and weight 2 where a miss sinks the decision. The Examiner has no tool that solves under the reference harness: reference outcomes reach it only through the host's trials of the opening and of each new checker, comparisons and `metrics.json`. Logs written before v0.14 may hold session-tagged `try_reference` solves; `countedSolves` still excludes them from every fold. A drafting session exposes `draft_exam` in place of the task gate (`src/examiner/shell.ts`). Where a dedicated tool only edits structured state the seat could keep in a home file, prefer the file.
- **Builder** (`src/builder/tools.ts`): standard coding tools (with network access to discover, install, and wrap real OSS engines and reusable domain libraries under `harness/.toolchain/`, guided by `HARNESS.md`), `practice`, `read_trace`, `check_harness`, and `finish` (waiting happens by ending the turn with plain text). The files its practice solves delivered lie read-only under `delivered/<task>/<name>/`, with the solve and harness of each name apart in `sides.json` (`src/builder/delivered.ts`); a compared delivery never appears there. Under the campaign command it also has the campaign tools from `AGENTS.md` section 4. The current opening record lives in `opening.md`.
- **Solver**: the coding tools selected by the Builder, any native harness tools, `submit` and any host-enabled web search (see `AGENTS.md`). Plain-workspace contracts stage `INSTRUCTION.md` and task input files directly in `./`, and `submit` snapshots created, modified, and deleted deliverables (a harness may hold up to three hooks in `.toolchain/hooks/`, which `src/tools/hooks.ts` runs inside the Solver’s wall: `start` before the first turn, `after_command` after a successful tool call that changed files, and `before_submit`, which can pause a submission once; a time-out shows nothing, and `solve.finished.hooks` counts how often each ran, spoke and failed); legacy contracts with `answer_format` also read `answer.json`. Calling `submit` with `malformed` flags the task instead. The native tool and its CLI enforce the same declared string `enum`. A sandboxed submission hook can read `$ANA_INPUTS` for the public inputs’ initial SHA-256 hashes. Standalone and legacy workspaces omit the map if a complete inventory is unavailable within the file and byte limits.
- **Auditor** (`src/audit/`) can read, edit, write and run Bash in its sandbox. `case/` holds local copies. The Draft Auditor can inspect accepted, baseline and expected rejection examples, and what the plain solver answered in the trial. `verify_dir` tests answers in `work/` or `probes/` against the original task and checker. The Draft Auditor calls `record_draft_review` and the Rejection Auditor calls `record_ruling`. Before a comparison registers new tasks, the Auditor attacks them in groups of five (`src/audit/batch.ts`, 150 turns): it edits `hidden` in `case/<task>/task.json` and calls `repair_task`, returns a task with `set_aside` (once per freeze) and closes with `finish_review`. The marker (`src/audit/judge.ts`) has offline read-only access, reads one answer beside the task’s points and `hidden` record, and calls `record_marks` with the place that shows each point before saying whether it is met.

Older campaign logs may still contain `diagnosis.*` events from a retired Diagnoser seat.
