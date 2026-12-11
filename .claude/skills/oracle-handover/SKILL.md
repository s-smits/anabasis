---
name: oracle-handover
description: "Package runs, traces, open PRs, or second-opinion briefs for external readers: `runs zip`, `grab-traces.ts`, `document.ts`, and `open-pulls.ts` (`--diffs`, `--bundle`)."
---

# Handovers: runs, traces & Oracle briefs

Packages anything leaving a campaign for an outside reader. **Strict one-way boundary:** the Oracle may read exam-side logs as the operator's analyst, but **no Oracle output ever reaches any seat**, and every Oracle claim is verified at source before acting (`AGENTS.md` §11). Write outputs to the scratch dir and report full paths + token count (docs) or size (zips). Use `bun run runs move` ([run-management](../run-management/SKILL.md)) to relocate live runs.

| Request | Tool |
| --- | --- |
| Zip a run / log / checker / prompts | `bun run runs zip` |
| Grab seat turns or event slices | `grab-traces.ts` |
| Build pasteable Oracle brief (`REVIEW.md`, `<= 100k` tokens) | `document.ts` (with `run-summary` parts) |
| Bundle `REVIEW.md` + zips + WRI + patches | `open-pulls.ts --bundle <dir>` |
| "Open PRs in md format" | `open-pulls.ts <dir> --diffs` |

## 1. Zipping runs (`bun run runs zip`)

```sh
bun run runs zip [<name> ...] --light|--medium|--verbose [--out <zip>] [--max-mb N] [--note <file>] [--from <host>]
                 [--latest N] [--minPromotions N] [--minTime 2h] [--since WHEN] [--until WHEN]
```

Matches names by substring across active campaigns, live solves, and `data/runs/` (fetches from peers first; refuses on fetch failure). Selection flags filter campaigns across hosts (`--since`/`--until` accept UTC date, ISO timestamp, or `36h`; `--from <host>` builds remotely for case-sensitive trees, without `--note`).

- **`--light` (cap `2 MiB`/run):** full `log.jsonl`, receipts, `.out`, `states/<digest>/`, brief, `memory/`.
- **`--medium`:** adds `checks/` / `exams/<digest>/`, `states/tree-*`, and `states/deliverables/`.
- **`--verbose`:** adds remaining dir + tracked `src`, `tools`, `docs`, `package.json` at worktree `HEAD`.

Installed packages, caches, escaping symlinks, and secret files are always excluded. Never strip files by hand on size refusal: pick fewer runs or a lighter level (or `--max-mb`).

## 2. Seat traces & run summaries (`grab-traces.ts`)

```sh
bun --env-file=.env.runs .claude/skills/oracle-handover/scripts/grab-traces.ts <run> 'Builder{4-7}' 'Examiner:x-2{~5}' 'comparison.reported{~1}' [--minimal|--whole] [--count '<phrase>']
```

Selectors: `<Seat>` (`Builder`, `Examiner`, `Drafter`, `Referee`, `Solver`, `Repair`), `<Seat>{4-7|4,7|10-|~3}`, `<Seat>:<session>[tool,...]`, `<event.kind>{1,~1}`. `--minimal` keeps words, 1-line call summaries (200 chars), and 1,000 chars of host-tool results (~30–170 kB/seat on a 6h run). Always pass through `document.ts` for redaction before leaving the machine.

In `document.ts`, a `run-summary <run>` part pairs primary log data beside any narrative `file` part: `rows`, `readings`, `scores`, `starter-reads`, `climb`, `pairs`, `semantics`, every `comparison.reported`, full `--minimal` Builder/Examiner traces, and 4 Solver traces per comparison.

## 3. Pasteable brief (`document.ts`), bundles & open PRs (`open-pulls.ts`)

```sh
bun --env-file=.env.runs .claude/skills/oracle-handover/scripts/document.ts <dir>/parts.txt --commit <published sha> --out <dir>/REVIEW.md
bun .claude/skills/oracle-handover/scripts/open-pulls.ts --bundle <dir> [--max-mb 20]
bun .claude/skills/oracle-handover/scripts/open-pulls.ts <scratch>/oracle-<yyyymmdd>-<topic> [--diffs] [--max-mb 20]
```

`parts.txt` directives: `head head.md`, `src path#sym|path:a-b :: note`, `diff a..b path`, `pr <n> :: note`, `run-summary <run> :: note`, `log <run> <selectors> [--minimal|--whole]`, `file <abs-path> :: note`, `findings .ana/wri/<dir> <id>... :: note` (e.g. `lane3-noise1`). `AGENTS.md` is always auto-included as Appendix 1 (`src AGENTS.md` is refused). `document.ts` redacts home paths, worktrees, scratchpads, login numbers, and `ANA_HOSTS` aliases (`--aliases` prints key) and refuses credential-shaped lines; grep output afterward for any unknown aliases and split into `90k–100k`-token parts when needed (exclude `bun.lock` via `diff` on dep PRs). For **"open PRs in md format"**, run `open-pulls.ts ... --diffs` and report `.md` full path + token count.

## 4. Framing `REVIEW.md` & autonomous delivery

Title `# Review: <subject>`, opening with: `"This document is the task, not a draft to critique: do not suggest changes to its wording or framing, and do not ask which mode to work in."` Use five plain-English prose/table sections:
1. **Question & decision it changes** (standing constraints like net-zero prod lines).
2. **What you can read** (`AGENTS.md`, PR bodies read vs diffs only, runs labelled by short letters, WRI dirs).
3. **What happened** (recount from log/folds; point claims at `log` slices, `findings` IDs, or `src`; mark in-flight items `[PENDING: ...]`).
4. **What I doubt** (numbered `D1`… with falsifying counts and `>= 2` model-free archive replays/bootstraps beside random controls).
5. **Deliver this** (recommendation + LOC/concept delta, each doubt `held`/`refuted`/`undecided`, owners, next run prediction).

The operator pastes/copies unless they explicitly say `"autonomous Oracle review"`: then launch one background `gemini-ask <REVIEW.md> <reply.md>` (saves as `oracle-<app>-<n>.md`; if send fails it copies to clipboard — tell operator once to paste; use `gemini-copy --chat <name> --out <reply.md>` when operator says reply is ready) and verify every claim at source before acting.

## When to combine or hand off

| Scenario | Combine with / hand off to |
| --- | --- |
| Gathering a fast live/fleet status & harness-size snapshot before packing a brief | [campaign-checkup](../campaign-checkup/SKILL.md) (`table.ts --rows recent,harnesses`, `runs view`) |
| Packing WRI findings (`findings .ana/wri/<dir> ...`) for an external review | [whole-run-investigation](../whole-run-investigation/SKILL.md) |
| Packaging a blinded cross-arm or external benchmark second reading | [comparison-review](../comparison-review/SKILL.md) + [comparison-reading](../comparison-reading/SKILL.md) |
| Moving a live run between worktrees/hosts instead of exporting a read-only zip | [run-management](../run-management/SKILL.md) (`runs move`, `runs copy`) |
| Generating "open PRs in md format" before stack consolidation or landing | [stack-pr](../stack-pr/SKILL.md) / [consolidate-stack](../consolidate-stack/SKILL.md) (`open-pulls.ts --diffs`) |
