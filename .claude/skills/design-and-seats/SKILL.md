---
name: design-and-seats
description: "Edit or audit `src/{builder,examiner,solver,audit,harness}/`, Rule 3 walls, Examiner difficulty calibration, and saved harness checkpoints (`harness-versions`, `seat-view`)."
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
| Examiner difficulty | [references/examiner-complexity.md](references/examiner-complexity.md) | Shared task guidance, blind difficulty estimates and recurring ways a brief or contract loses depth |
| Harness checkpoints | [references/harness-audit.md](references/harness-audit.md) | Saved checkpoint inventory/diff, pre-promotion & blind handover audit, contract owners |

## Core editing rules

- **Wall check:** any edit to Builder- or solver-visible files must depend on zero hidden state — run `seat-view.ts` and every wall test it names.
- **Freedom first:** prefer files edited in a seat's home (`bash`/`python`/`jq`) over wrapper tools or new seats; verify any new limit, refusal, or tool against `references/stance.md`.
- **Examiner calibration:** never hand-edit tasks/checks (rule 2) or expose numeric targets; calibrate via `draft.ts` and `prompt.ts` and validate with `live-seat.ts prompt` and paired controls ([references/examiner-complexity.md](references/examiner-complexity.md)).
- **Cross-family Pareto check:** keep seat prompts single-voice and model-neutral (zero provider-branched prompts); before shipping a prompt or seat-contract edit, check [docs/model-families.md](../../../docs/model-families.md) for Opus vs GPT asymmetries and state any Family-B backfire watch.

## Scripts

```sh
# Seat wall & saved harness checkpoint diffs
bun .claude/skills/design-and-seats/scripts/seat-view.ts [--base <rev>] [--file <path>]...
bun .claude/skills/design-and-seats/scripts/harness-versions.ts <log|dir|name> [--blind] [--json]
bun .claude/skills/design-and-seats/scripts/harness-versions.ts <log|dir|name> --diff <h> [--against <h>]
```

- `seat-view.ts`: lists changed files imported by each seat's owners, shortest import chain, and exact wall-test commands.
- `harness-versions.ts`: inventories saved digests under `states/`, provenance, `bin`/`lib`/`docs`/`guide` footprint (`src/harness/programs.ts:harnessInventory`), comparisons, and parent-child diffs ([references/harness-audit.md](references/harness-audit.md)).
- **Other diagnostics (covered by existing owners or ad-hoc ideas when needed):** inspect live seat openings via `live-seat.ts prompt`; inspect Examiner yield, family spread, and draft gates via `bun run wri reader aim` / `tasks` / `drafted`; for occasional blind reach-scale audits, grade public inputs blind on the [review scale](references/examiner-complexity.md) and cross-check against `solvesIn` pass rates and median turns.

## When to combine or hand off

| Scenario | Combine with / hand off to |
| --- | --- |
| Quick fleet-wide check of harness size (`bin`/`lib`/`docs`/`guide`) vs climb | [campaign-checkup](../campaign-checkup/SKILL.md) (`table.ts --rows harnesses`, `runs view`) |
| Testing any prompt, wall, or seat edit via paired counterfactual before spend | [try-before-launch](../try-before-launch/SKILL.md) (`live-seat.ts`, Seatbelt/Bubblewrap wall tests) |
| Editing Builder-led loop, log events, practice release, or endings | [campaign-mechanics](../campaign-mechanics/SKILL.md) |
| Auditing whether seat changes shifted unseen `after` transfer or A/A honesty | [comparison-reading](../comparison-reading/SKILL.md) + [whole-run-investigation](../whole-run-investigation/SKILL.md) |
| Running a read-only architectural review of seat boundaries | [system-audit](../system-audit/SKILL.md) |
| Shrinking touched seat/harness files or checking preflight rules before commit | [simplify](../simplify/SKILL.md) + [repository-practice](../repository-practice/SKILL.md) (`preflight.ts`) |
