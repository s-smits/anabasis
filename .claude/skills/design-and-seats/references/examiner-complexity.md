# Examiner difficulty calibration (`src/examiner/{difficulty,draft,prompt}.ts`)

A paired comparison has power only on tasks the reference harness solves inconsistently. While Examiner authors every task (`AGENTS.md` §2), these scripts calibrate its reach scale, worked examples from non-campaign fields, and factual performance observations without hand-editing tasks or checks (rule 2) or exposing numeric targets. Paired live-seat rounds follow [system-path-simulation](../../system-path-simulation/cases/optimize.md); the reach scale aligns with [whole-run-investigation/references/lanes.md](../../whole-run-investigation/references/lanes.md) (lane 5).

## 1. Diagnose where solvers stop

A blind grader seeing only public input and rules writes `task<TAB>grade` on `GRADES` (`src/examiner/difficulty.ts`):

```sh
bun .claude/skills/design-and-seats/scripts/grades.ts <grades.tsv> <campaign folder>...
bun .claude/skills/design-and-seats/scripts/exams.ts [--every] <campaign folder>... > exams.csv
bun .claude/skills/design-and-seats/scripts/answers.ts [--why] <campaign folder>...
```

- `grades.ts`: per-grade valid solves, universally valid tasks, and median turns (locates the ceiling grade new tasks must clear).
- `exams.ts`: one row per task family and session (`--every` per draft: held, refused, `noroom`, unanswered, proved, input length, title) separating structural difficulty movement from verbosity or supply starvation.
- `answers.ts`: tallies `checker.read` acceptance findings by key (`unbound`, `hidden`, `files`, `contents`, `fields`, `plateau`, `rewarded`, `collapsed`, `widened`, `flat`, `binary`; `unkeyed` for older runs) and Examiner answers in `answers.tsv` (`--why`). Each run starts with no answers, and the reading logs the final draft only (findings mended on refused drafts do not appear). A probe answered in most runs is misreading sound exams: narrow or delete it in `src/kernel/acceptance.ts`, never by lowering the bar for one run.

## 2. Edit owners & blind-grade worked examples

| Responsibility | Owner |
| --- | --- |
| Reach scale, worked examples, three difficulty mechanisms | `src/examiner/difficulty.ts` (`GRADES`, `FIELDS`, `SOLVER`; `DIFFICULTY_SCALE`, `REACH`) |
| Exam difficulty bounds & rule framing | `src/examiner/draft.ts` |
| Writing tasks above reference grade | `src/examiner/prompt.ts` ("How hard") |

`test/examiner-ladder.test.ts` enforces alignment with `lanes.md`, excludes examined campaign domains from worked examples, and verifies both drafting and writing prompts carry the scale. Revise worked examples only via blind re-ratings by `>= 2` independent graders (`id<TAB>grade<TAB>place`):

```sh
bun .claude/skills/design-and-seats/scripts/grades.ts rungs packet > <packet.md>
bun .claude/skills/design-and-seats/scripts/grades.ts rungs compare <rungs.tsv>...
```

Rewrite rungs flagged `below`, `flat`, or undecidable by the stated engine alone, then re-grade fresh.

## 3. Validate via prompt diff, paired seats & fresh campaigns

Inspect exact prompt diffs via `live-seat.ts prompt` before any operator-approved paired live seats (`system-path-simulation/cases/optimize.md`; `pairs` at equal admission counts with matching `--reviewer` and `--reviewer-effort`). To compare power zones and supply on a fresh control/treatment campaign pair (`runs fresh ... --at <commit>` on the same domain, login, and host class):

```sh
bun .claude/skills/comparison-reading/scripts/reading.ts --zone <log or campaign name>...
bun .claude/skills/design-and-seats/scripts/ambition.ts <control folder> <arm folder>
```

Claim "the exam is harder" only when blind `grades.ts` distributions exceed control; claim "supply rose" only when held-task share rises and time to first comparison falls across fresh campaigns replicated in a second domain.
