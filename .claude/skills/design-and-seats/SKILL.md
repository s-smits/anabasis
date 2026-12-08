---
name: design-and-seats
description: "Edit or audit `src/{builder,examiner,solver,audit,harness}/`, Rule 3 walls, Examiner difficulty calibration (`grades`/`exams`/`ambition`), and saved harness checkpoints (`harness-versions`, `seat-view`)."
---

# Design, seats, Examiner calibration & harness audit

Expands `AGENTS.md` §1–3 and owns all seat surfaces (`src/{builder,examiner,solver,audit,harness}/`), the Rule 3 isolation wall, Examiner reach-scale calibration, and Built Harness checkpoint audits. Source code is authoritative; update diverging references in the same change.

| Area | Reference | Covers |
| --- | --- | --- |
| 1. Factors & v1 vocabulary | [references/question-and-factors.md](references/question-and-factors.md) | Evaluation question, Supply + four factors |
| 1. Two sides & Rule 3 wall | [references/wall.md](references/wall.md) | What crosses to build vs stays exam-side |
| 2. Stance | [references/stance.md](references/stance.md) | Code owns conditions, models own content; freedom over guards |
| 3. Seats & tools | [references/seats.md](references/seats.md) | Each seat's view, tools, and home files |
| 3. Operator & harness | [references/operator-and-harness.md](references/operator-and-harness.md) | Seven §3 operator decisions; `bareSolver` / `baseStarter` / `builtSolver` |
| Examiner difficulty | [references/examiner-complexity.md](references/examiner-complexity.md) | Reach scale (`difficulty.ts`), drafting/writing calibration, blind rung grading |
| Harness checkpoints | [references/harness-audit.md](references/harness-audit.md) | Saved checkpoint inventory/diff, pre-promotion & blind handover audit, contract owners |

## Core editing rules

- **Wall check:** any edit to Builder- or solver-visible files must depend on zero hidden state — run `seat-view.ts` and every wall test it names.
- **Freedom first:** prefer files edited in a seat's home (`bash`/`python`/`jq`) over wrapper tools or new seats; verify any new limit, refusal, or tool against `references/stance.md`.
- **Examiner calibration:** never hand-edit tasks/checks (rule 2) or expose numeric targets; calibrate via `difficulty.ts`, `draft.ts`, and `prompt.ts` and validate with `live-seat.ts prompt` and paired controls ([references/examiner-complexity.md](references/examiner-complexity.md)).

## Scripts

```sh
# Seat wall & opening views
bun .claude/skills/design-and-seats/scripts/seat-view.ts [--base <rev>] [--file <path>]...
bun .claude/skills/design-and-seats/scripts/examiner-view.ts <log.jsonl | campaign name>
bun .claude/skills/design-and-seats/scripts/builder-view.ts <log.jsonl | campaign name> [--parent <digest>]

# Examiner difficulty & supply diagnostics
bun .claude/skills/design-and-seats/scripts/grades.ts <grades.tsv> <campaign dir>...
bun .claude/skills/design-and-seats/scripts/grades.ts rungs packet|compare ...
bun .claude/skills/design-and-seats/scripts/exams.ts [--every] <campaign dir>...
bun .claude/skills/design-and-seats/scripts/answers.ts [--why] <campaign dir>...
bun .claude/skills/design-and-seats/scripts/ambition.ts <control dir> <arm dir>

# Saved harness checkpoint inventory & diffs
bun .claude/skills/design-and-seats/scripts/harness-versions.ts <log|dir|name> [--blind] [--json]
bun .claude/skills/design-and-seats/scripts/harness-versions.ts <log|dir|name> --diff <h> [--against <h>]
```

- `seat-view.ts`: lists changed files imported by each seat's owners, shortest import chain, and exact wall-test commands.
- `examiner-view.ts` / `builder-view.ts`: inspects next session opening counts (`heard`) and build-side history (`past.ts`; any held-out task, check, or Auditor ruling appearing in `builder-view.ts` is a Rule 3 leak).
- `grades.ts` / `exams.ts` / `answers.ts` / `ambition.ts`: measure task reach grades, family yield, acceptance-probe answers, and time-to-first-comparison across arms.
- `harness-versions.ts`: inventories saved digests under `states/`, provenance, structure, comparisons, and parent-child diffs ([references/harness-audit.md](references/harness-audit.md)).

## Related skills

- [campaign-mechanics](../campaign-mechanics/SKILL.md) · [comparison-reading](../comparison-reading/SKILL.md) · [whole-run-investigation](../whole-run-investigation/SKILL.md) · [system-path-simulation](../system-path-simulation/SKILL.md) · [system-audit](../system-audit/SKILL.md) · [simplify](../simplify/SKILL.md) · [repository-practice](../repository-practice/SKILL.md)
