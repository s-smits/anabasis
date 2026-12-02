---
name: whole-run-investigation
description: "Use when auditing one or more campaign logs, diagnosing stalled climbs or unexpected failures, or questioning a comparison reading (step, no-step, not-scored). Investigates append-only logs across correctness, evaluation validity, wall leakage, task difficulty, promotions, compute time, and cost, producing findings with named owners. Read-only: starts no solve, session, or round and modifies no verdict."
---

# Whole-Run Investigation

Audits campaigns read-only from append-only logs across **6 orthogonal lanes (`1`–`6`)** and **8 pillar questions (`Q1`–`Q8`)**, producing a vetted synthesis with named owners ([references/lanes.md](references/lanes.md)).

## Quick reads needing no lanes

| Question | Command |
| --- | --- |
| Status / next move | `bun run runs pulse` · `bun run runs view <name>` |
| Overview (rows A–F & triggers) | `bun run wri read --log <log>` |
| Side-by-side climb / version backtrack | `bun run wri climb --log <log>,<log>` · `bun run wri backtrack --log <log>` |
| Progress by active hour | `bun run wri trajectory --log <log>,<log> [--hours 2,4,8]` |
| Served-model degradations | `bun tools/runs/alerts.ts <name>` |
| Cross-WRI index & recurring findings | `bun run wri index` · `bun run wri findings [--window 7]` |

## Procedure (`<dir>` = `.ana/wri/<date>-<campaign>/`)

Run via `bun run wri <verb>` (no `.env` credentials needed):

| Step | Command | Purpose |
| --- | --- | --- |
| -1. Eval check | `check --log <log>` / `regressions --log <log>` | Checks `minPromo`, paired external benchmark arms (`EVAL_RUNNER`), and rubric/tool transfer |
| 0. Read | `read --log <log>` | Prints rows A–F, triggers, and host-code digest |
| 1. Start | `start --log <log>[,...] --out <dir> [--snapshot]` | Writes `overview.md`, `shared-instructions.md` (`Q1`–`Q8`), `investigation.json`, and `data/derived/` |
| 2. Instruct | Edit `<dir>/shared-instructions.md` | Fill `## Orientation`, `## The moved variable and prior state`, and `## Already read by the primary` |
| 3. Build lanes | `lanes --out <dir> [--lanes 1-6] [--agents N]` | Builds prompts for lanes `1`–`6` (plus any custom domain lanes `21`–`99`) and `launch.json` |
| 4. Launch & record | Run `launch.json` (`wri-lane`) + `record --out <dir>` | Lanes write `lanes/NN-report.md` (guarded by `lane-guard.ts`) and check via `report --out <dir> --lanes <N>` |
| 5. Collect | `collect --out <dir>` | Validates reports, computes `Q1`–`Q8` scorecard, flags conflicts, writes `reports.md` |
| 6. Synthesise | `synthesis --out <dir>` | Renders `synthesis-prompt.md` (`{history}`, `{evalRegressions}`); synthesis writes `synthesis.md` |

Other verbs: `derive (--log <log>... | --all) [--verbose] [--force]`, `reader <name> --log <log>`, and `grade --log <log> (--solve <id> | --task <id> --answer <f> | --answers <dir>) [--set <path>=<json>]...`.

## Hard rules

- **Wall (no quotes):** never quote task text, answers, hidden values, check messages, prompt text (except lane 5), traces, or Auditor prose (`test/wri-walls.test.ts`). Never expose WRI outputs to any campaign agent.
- **Read-only & isolated:** never edit campaign logs/verdicts; never read another lane's prompt or report. Open every report with `# Lane <N>: <title>` and `Verdict: pending` before reading.

## Vetting (`<dir>/vetting.md`, validated by `vettingFaults`)

Recount confirmed synthesis claims directly against raw logs, `HEAD`, harnesses, and checks. Required columns: `id` (`vet-<n>`), `finding`, `lanes` (finding id or `primary`), `standing` ([references/standing-findings.md](references/standing-findings.md) key or `new`), `owner`, `importance` (`I0`–`I3` when confirmed), `verdict` (`confirmed` | `plausible` | `refuted`), `fate` (`repair` | `carry` | `operator` | `none` with reason).

## Related skills

- [run-improvement-campaign](../run-improvement-campaign/SKILL.md) · [regression-evals-analyzer](../regression-evals-analyzer/SKILL.md) · [comparison-review](../comparison-review/SKILL.md) · [harness-audit](../harness-audit/SKILL.md) · [oracle-handover](../oracle-handover/SKILL.md)
