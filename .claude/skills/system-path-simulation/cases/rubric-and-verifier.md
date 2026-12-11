# Verifier, plain workspaces, rubrics, and the pairwise judge

Exams run offline verification inside OS sandboxes (Seatbelt on macOS, Bubblewrap on Linux) via either Bun TypeScript (`evaluator.ts`) or native Python (`evaluator.py`, `PY_BRIDGE` in `src/kernel/check-child.ts`), over either **plain `$HOME` workspaces** (`answerFormat === undefined`, `INSTRUCTION.md` + real files, file-only `submit`) or explicit `answerFormat` JSON contracts. A contract's objective may carry deterministic `code` rubric items and, when a first-party reviewer is seated (`FIRST_PARTY_VENDORS`), optional `judge` focus items evaluated by the stateless swapped pairwise judge (`src/audit/judge.ts`). With no first-party reviewer (`rubricLaneOf` = `"code-only"`), `draft_exam` refuses `judge` items before audit.

## What each tier can settle

| Question | Tier | Command or owner | Cleared when |
| --- | --- | --- | --- |
| Do unjudged readings change? | 1 | `bun run runs replay` at both commits; promotion-tuner `replay.ts --tree <abs> --from data/runs` | Output identical but for tree/HEAD line (`0` flips) |
| Do Python evaluators, plain workspaces, `before_submit` hooks, and concurrent audit sandboxes hold under hostile inputs on both OSes? | 1 | `bun test test/plain-workspace-and-hooks.test.ts test/verify.test.ts test/draft.test.ts test/review.test.ts` on macOS **and** the Linux Bubblewrap runner (`ANA_CHECK_HOST=<linux-runner> ANA_RUNNER_SPARE_HELD=1`) | `0` failures across both Seatbelt and Bubblewrap |
| Does the judged score detect a gain and hold its A/A floor? | 1 | `bun .claude/skills/promotion-tuner/scripts/simulate-scoring.ts` | Null A/A <= level within Monte Carlo spread; real gain >= 99%; bloat and scale attacks ~0 |
| Does a judged comparison lock terms, judge every valid pair (main and A/A), resume after a fault, and read a step on votes alone? | 1–2 | `test/round.test.ts` "a judged comparison", `test/judge.test.ts` | Pass through the real `checkpoint` writer and readers |
| Does an unjudged or plain-workspace campaign stay clean end-to-end? | 2 | `bun run runs rehearse --name sim-<what> --id g-sim --new latest --held none:pass` | Same reading at both commits; `0` `referee.pair` events on unjudged exams |
| Do real models adopt plain workspaces, `evaluator.py`, hooks, and swapped judging cleanly? | 3 | Bounded live seat ([live-seat](live-seat.md)) | `0` bridge/capture/sandbox faults; swap-disagreement and A/A rates within watchlist |

## Hostile cases to keep (verifier, Python bridge, workspaces, and hooks)

Run these `$0` checks before spending live compute whenever touching `src/kernel/check-child.ts`, `src/kernel/verify.ts`, `src/tools/answer.ts`, `src/solver/prompt.ts`, `src/examiner/draft.ts`, `src/examiner/write.ts`, or `src/audit/probe.ts`:

- **Tamper-resistant Python sentinel transport:** Noisy `print(...)` stdout and evaluator code that monkey-patches `json.dumps` must never corrupt or forge the pre-import-captured FD sentinel (`check-child.ts`).
- **Python scalar normalization & signatures:** NumPy/Pandas scalars (`.item()`) in `bool`/`float`/`{ pass, detail }` returns must serialize cleanly; keyword-only default parameters (`def check_a(req, *, tol=1e-6):`) must not raise `TypeError` in `call_fn`; invalid Python syntax must fail closed in `pythonEvaluatorFaults` before booting a cell.
- **Killed or missing external tools:** SIGKILLed (`p.returncode < 0`), timed-out, or missing (`OSError`) external binaries under `runtime.tools.run` must classify as `non-result` (never solver `fail`); non-finite `timeoutMs` must fault cleanly.
- **Plain workspace capture & `deleted[]` integrity:** File-only `submit` must omit `answer.json`, track created/modified files and `deleted[]` seeded files (keys aligned via `seededPath`), ignore `HOST_DOTFILES` (including shell/REPL histories), and enforce file-count/byte/symlink bounds; `verify_dir` and `replayProbeRow` must preserve original `deleted[]`; plain-workspace `try_answer` must not poison `desk.planted` when `hidden` holds `{ files: [...] }`.
- **Hooks & concurrent sandboxes:** Non-executable `.toolchain/hooks/before_submit` must be ignored at solve time and flagged by `check_harness` (`plainBins`); failing hooks nudge retry without burning submission; concurrent sandboxed `inAuditWorkspace` calls sharing an ID (e.g. `draft-d-1-1` across parallel campaigns) must isolate via unique roots without `EEXIST`; uncaught host errors in `terms.reading` must not burn `draft_exam` tries.

## Hostile cases to keep (pairwise judge)

- **Order bias:** A judge that always prefers the first answer must read no step: every pair is judged in both orders, and the passes cancel (`test/judge.test.ts`).
- **Missing vote:** A pair without a vote stops the comparison before its report; resuming judges only what is left (`judgingLeft`).
- **Cap during judging:** A cap reached between pairs marks the comparison capped and reads `not-scored` rather than scoring a partial set.
- **No first-party reviewer:** On the code-only lane, `draft_exam` refuses `kind: "judge"` items inside the session before audit (`draftFaults`), and a paid judged comparison refuses a missing or unknown-vendor reviewer.
- **Hidden values & pool closure:** Each swapped `record_vote` pass sees public input, hidden values, criteria, and `holistic` prompt on the exam side; under a judge, no task closes as easy on code saturation (`poolOf`).

Report each case as `cleared`, `blocking`, or `accepted-risk` with its owner, as [SKILL.md](../SKILL.md) asks.
