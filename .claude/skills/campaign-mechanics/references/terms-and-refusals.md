Expands `AGENTS.md` §6 (recorded terms, practice release, refusals, defaults). Commands live in `campaign-command.md`.

## Recorded conditions

- **Opening (`campaign.opened`)**: stores project (`--project`, dashboard-only, or derived via `projectOf`), total budget, reserve, `--patience`, seat models, `--hitl` (`attended`), domain prompt, solver, and latest move terms (`TERMS` in `src/campaign/opening.ts`: `level`, `minutes`, `turns`, `practice`, `promotions`). Subsequent calls inherit unless overridden; once a comparison starts, `--level` locks (rule 4); once an exam drafts, `--prompt` locks.
- **Setting (`campaign.setting`, `tools/campaign/campaign.ts`)**: locks experimental conditions once (`startSetting`, `settingOf`) for solver model/effort/window/limits (`--solver`, `--solver-effort`, `--solver-window`, `--solve-minutes`, `--solve-model-turns`), `--target` and `--solves`. Conflicting flags are refused. Legacy logs bind to their last test-side solves (`firstRecord`, `campaignFor`). Default `--solver-window` is 300k tokens (`SETTING_OPTIONS`), refusing 200k-context models.

## Practice release

New Examiner campaigns record `freshIncumbent` at opening. A comparison counts only tasks written
after its freeze, so the host releases all opening examples at once (`tools/campaign/prepare.ts`).
After a comparison the host releases the family in which the reference lost the most credit, and further families only if it lost credit there too and they fit `--practice` (`freshPractice`, `src/kernel/reports.ts`). It reads only that comparison's reference, even after a promotion. The other families stay open for the next exam. The Examiner can release more via `update_taskset`. Naming one held task releases its whole family permanently. Only public inputs
become practice. The Builder can inspect its own practice solves. Held-out traces remain private.
An open comparison locks the task set.

Older openings and static packs retain the host selection in `practiceDue` and `releaseOrder`.

## Move refusals

`admission` (`src/campaign/admission.ts`) runs before a comparison logs its first event and refuses on: no held-out tasks; fewer than `comparisonFloor` frontier tasks (`held-short`: step floor + 2 buffer); missing `--cap`; unvalidated checker; cap below estimated test cost from historical bills (`cap-short`, ending on `budget` if no comparison is open); or a campaign stopped by patience (relaunch with a higher `--patience`, recorded in `campaign.opened`). `admitSession` requires cap, validated checker, passing stop rule, and non-spent `--session` (`spent`, `src/builder/session.ts`). Already-started moves resume without re-checking; rehearsals are exempt. Check order: admission → terms → setting.

## Defaults & Examiner finish

- `--target`/`--solves`: `SIZE` (`src/kernel/compare.ts`); `TIE_TOLERANCE` is shared across tally, admission, frontier and `headroomStatus`; `--defects` applies to manual comparisons only.
- `--reserve`: sits above observed single-solve bills (gates launch; never interrupts running solves; inspect with `runs view` before changing).
- Selectors default to `--parent latest`, `--reference promoted`.
- Campaign practice draws on the remaining budget. Standalone Builder sessions default to 24 `--practice-solves`, subject to their own cap (`practiceLeft`, `src/builder/tools.ts`).
- The Examiner chooses when to call `finish` within 240 minutes, 200 turns and 36 proposals per request (`tools/eval/examine.ts`). After promotion the host can request further work until the fresh pool reaches the powered floor or patience runs out.
