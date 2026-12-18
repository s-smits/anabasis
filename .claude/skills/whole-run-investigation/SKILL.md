---
name: whole-run-investigation
description: "Audit campaign logs read-only via 6 lanes (`1`–`6`), `Q1`–`Q8` synthesis, vetting, and external benchmark regression joins (`bun run wri check|regressions|start|lanes|collect|synthesis`)."
---

# Whole-Run Investigation

Audits campaigns read-only from append-only logs across **6 lanes (`1`–`6`)**, **8 pillar questions (`Q1`–`Q8`)**, and external benchmark regression joins ([references/lanes.md](references/lanes.md), [references/eval-regressions.md](references/eval-regressions.md)). Starts no solve, session, or round and modifies no verdict.

Follow the same revision and decision across the six lanes. Ask whether the Builder had an opportunity to improve the work, whether the exam could detect that improvement and whether it survived independent evaluation. Keep those conclusions separate. [Questions](references/questions.md) assign each answer to one lane. The synthesis joins their evidence.

## Quick reads needing no lanes

| Question | Command |
| --- | --- |
| Status / next move | `bun run runs pulse` · `bun run runs view <name>` |
| Overview (rows A–F & triggers) | `bun run wri read --log <log>` |
| External eval readiness & regressions | `bun run wri check --log <log>` · `bun run wri regressions --log <log>` |
| Side-by-side climb / version backtrack | `bun run wri climb --log <log>,<log>` · `bun run wri backtrack --log <log>` |
| Progress by active hour | `bun run wri trajectory --log <log>,<log> [--hours 2,4,8]` |
| Could the Builder see the difference the Judge rewarded? | `bun run wri reader practice --log <log>` and `bun run wri reader pairs --log <log>` |
| Served-model degradations | `bun tools/runs/alerts.ts <name>` |
| Cross-WRI index & recurring findings | `bun run wri index` · `bun run wri findings [--window 7]` |

## Procedure (`<dir>` = `.ana/wri/<date>-<campaign>/`)

Run via `bun run wri <verb>` (standalone; no `.env` credentials needed):

| Step | Command | Purpose |
| --- | --- | --- |
| -1. Eval check | `check --log <log>` / `regressions --log <log>` | Checks `minPromo`, paired external arms (`runs bench`, `builtSolver` vs `bareSolver`), rubric misses, and `.toolchain/bin` transfer ([eval-regressions.md](references/eval-regressions.md)) |
| 0. Read | `read --log <log>` | Prints rows A–F, triggers, and host-code digest |
| 1. Start | `start --log <log>[,...] --out <dir> [--snapshot]` | Writes `overview.md`, `shared-instructions.md` (`Q1`–`Q8`), `investigation.json`, `regressions.txt` (when benchmark-backed), and `data/derived/` |
| 2. Instruct | Edit `<dir>/shared-instructions.md` | Fill `## Orientation`, `## The moved variable and prior state`, and `## Already read by the primary` |
| 3. Build lanes | `lanes --out <dir> [--lanes 1-6] [--agents N]` | Builds prompts for lanes `1`–`6` (plus any gitignored `/.wri/domains/<domain>/lanes.md` lanes `21`–`99`) and `launch.json` |
| 4. Launch & record | Run `launch.json` (`wri-lane`) + `record --out <dir>` | Lanes write `lanes/NN-report.md` (guarded by `lane-guard.ts`) and check via `report --out <dir> --lanes <N>` |
| 5. Collect | `collect --out <dir>` | Validates reports, computes `Q1`–`Q8` scorecard, flags conflicts, writes `reports.md` |
| 5b. Agent debrief (optional, paid) | `debrief --out <dir> [--roles all] [--model <m>] [--effort medium] [--question "..."] [--dry-run]` | Primary-only (requires operator approval on the named backend; `--dry-run` is `$0`): reconstructs each active agent's post-compaction context (`examiner-draft`, `examiner`, `builder`, plus any active `draft-judge`, `pairwise-judge`, `rejection-judge`, skipping inactive roles) and asks what blocked them and what to simplify (`0` log writes, writes `<dir>/debriefs/INDEX.md`) |
| 6. Synthesise | `synthesis --out <dir>` | Renders `synthesis-prompt.md` with history, external comparisons and debriefs; synthesis writes `synthesis.md` |

Other verbs: `derive (--log <log>... | --all) [--verbose] [--force]`, `reader <name> --log <log>`, and `grade --log <log> (--solve <id> | --task <id> --answer <f> | --answers <dir>) [--set <path>=<json>]...`.

## Hard rules

- **Wall (no quotes):** never quote task text, answers, hidden values, check messages, prompt text, traces, or Auditor prose (`test/wri-walls.test.ts`). Never expose WRI outputs to any campaign agent.
- **Read-only & isolated:** never edit campaign logs/verdicts; never read another lane's prompt or report. Open every report with `# Lane <N>: <title>` and `Verdict: pending` before reading.

## Vetting (`<dir>/vetting.md`, validated by `vettingFaults`)

Recount confirmed synthesis claims against raw logs, harnesses, checks and the source at the recorded commit. Verify that the cause persists at `HEAD` before proposing a repair. Required columns: `id` (`vet-<n>`), `finding`, `lanes` (finding id or `primary`), `standing` ([references/standing-findings.md](references/standing-findings.md) key or `new`), `owner`, `importance` (`I0`–`I3` when confirmed), `verdict` (`confirmed` | `plausible` | `refuted`), `fate` (`repair` | `carry` | `operator` | `none` with reason).

## When to combine or hand off

| Scenario | Combine with / hand off to |
| --- | --- |
| Fast mid-run pulse, harness-footprint table, or stage check without 6 lanes | [campaign-checkup](../campaign-checkup/SKILL.md) (`runs pulse`, `table.ts --rows harnesses`, `wri read`) |
| Turning vetted WRI findings into Keep-or-Revert + 1–2 compartment overhauls | [run-improvement-campaign](../run-improvement-campaign/SKILL.md) (`wri2p2.ts`, `plan.md`) |
| Checking unseen `after` starter splits or running a sealed external arm diagnosis | [comparison-reading](../comparison-reading/SKILL.md) + [comparison-review](../comparison-review/SKILL.md) |
| Inspecting checkpoint diffs, harness portability, or Rule 3 walls found in Lane 5/6 | [design-and-seats](../design-and-seats/SKILL.md) (`harness-versions.ts --diff`, `seat-view.ts`) |
| Single-seat simulation trace replay or custom-target debrief | [system-path-simulation](../system-path-simulation/SKILL.md) (`live-seat.ts debrief`) |
| Packaging vetted WRI findings & traces for an external analyst | [oracle-handover](../oracle-handover/SKILL.md) (`document.ts` with `findings` directive) |
