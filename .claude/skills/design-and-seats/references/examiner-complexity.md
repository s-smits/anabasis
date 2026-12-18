# Examiner difficulty calibration (`src/examiner/{difficulty,draft,prompt}.ts`)

A consistent reference can still leave room to improve. Inspect validity, code and any qualitative decisions separately, then compare the paired differences with variation across repeats. While Examiner authors every task (`AGENTS.md` §2), durable headroom rests on realistic multi-file datasets and real domain OSS engines installed into drafting `.toolchain/` (`src/examiner/draft.ts`, `tools/campaign/exam.ts:stageTools`) rather than simplified synthetic formulas. These scripts calibrate Examiner's reach scale, worked examples from non-campaign fields, and factual performance observations without hand-editing tasks or checks (rule 2) or exposing numeric targets. Paired live-seat rounds follow [system-path-simulation](../../system-path-simulation/cases/live-seat.md); [WRI lane 4](../../whole-run-investigation/references/lanes.md) checks blind estimates against observed decisions.

## 1. Diagnose where solvers stop

Use `bun run wri reader aim <run>` and `bun .claude/skills/comparison-reading/scripts/reading.ts --zone <run>` to inspect task validity room, median turns, and saturation per session. When an occasional deeper blind grading or acceptance-answer sweep is needed, grade tasks blind on `GRADES` (`src/examiner/difficulty.ts`, seeing only public input and rules) or inspect `checker.read` findings directly in `log.jsonl` (if a probe is answered away in most runs, narrow or delete it in `src/kernel/acceptance.ts`, never by lowering the bar for one run).

## 2. Edit owners & blind-grade worked examples

| Responsibility | Owner |
| --- | --- |
| Reach scale & three difficulty mechanisms | `src/examiner/difficulty.ts` (`GRADES`, `SOLVER`; `DIFFICULTY_SCALE`) |
| Exam difficulty bounds & rule framing | `src/examiner/draft.ts` |
| Writing tasks above reference grade | `src/examiner/prompt.ts` ("How hard") |

`test/draft.test.ts` enforces alignment with `lanes.md`, excludes examined campaign domains from worked examples, and verifies both drafting and writing prompts carry the scale. Revise worked examples only via blind re-ratings by `>= 2` independent graders (`id<TAB>grade<TAB>place`), rewriting rungs rated below target, flat, or undecidable by the stated engine alone before re-grading fresh.

## 3. Validate via prompt diff, paired seats & fresh campaigns

Inspect exact prompt diffs via `live-seat.ts prompt` and run a blinded actor walkthrough (`live-seat.ts actor`) before any operator-approved paired live seats (`system-path-simulation/cases/live-seat.md`; `compare` at matched cuts with matching `--reviewer` and `--reviewer-effort`). To compare power zones and supply on a fresh control/treatment campaign pair (`runs fresh ... --at <commit>` on the same domain, login, and host class):

```sh
bun .claude/skills/comparison-reading/scripts/reading.ts --zone <log or campaign name>...
bun run wri reader aim <campaign folder>
```

Claim "the exam is harder" only when blind difficulty distributions or fresh comparison headroom exceed control; claim "supply rose" only when held-task share rises and time to first comparison falls across fresh campaigns replicated in a second domain.
