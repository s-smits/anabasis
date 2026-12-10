---
name: codex-gpt-swarm
description: "Use only when the operator names Codex or GPT (`gpt-6-luna`, `gpt-6.1-sol`, Codex swarm/subagent): owns `gpt-sessions.ts` manifests, detached launch, draining, and retries."
---

# Codex GPT swarm

Runs independent Codex sessions in parallel from one manifest (`scripts/gpt-sessions.ts` header lists all flags; never loads `.env` so credentials never leak). Parallel work on another backend does not trigger this skill.

```sh
bun .claude/skills/codex-gpt-swarm/scripts/gpt-sessions.ts --manifest <json> --output-dir <new dir> [options]
bun .claude/skills/codex-gpt-swarm/scripts/gpt-sessions.ts --drain <output dir>
bun .claude/skills/codex-gpt-swarm/scripts/gpt-sessions.ts --retry <output dir> [--max-active N] [--start-interval-ms N]
```

## Model, effort & execution receipts

Verify `summary.json` before trusting any report; a failed session is missing work. Credit exhaustion is a typed non-result (`AGENTS.md` rule 15).

| Independent questions | Default model & effort (operator overrides) |
| --- | --- |
| `2–5` | `--model gpt-6.1-sol --reasoning-effort medium` |
| `>= 6` | `--model gpt-6-luna --reasoning-effort xhigh` (one launch) |

Always pass explicit flags (launcher defaults to `gpt-6-luna` at `max`). Supported `MODELS`: `gpt-6-luna` (`high`|`xhigh`|`max`) and `gpt-6.1-sol` (`low`|`medium`|`high`|`xhigh`), on `priority` tier (`SERVICE_TIER`). Return once `gpt_sessions.started` logs for "launch"/"spawn" requests; drain and synthesise for "wait"/"collect" requests.

## Manifest & shared instructions

Place shared context (pinned commit, evidence rules, scope limits, report format, inspection commands) in `instructionsFile`; give each row one bounded question, scope, pointers, authority, and deliverable. Causal questions test `>= 3` hypotheses (including an innocent one). Default sandbox is `read-only`; `workspace-write` rows must declare `ownedPaths` and spawn no children. Respect wall boundaries (`AGENTS.md` §1, §3), omit private host/account info, and verify every report at source (§11).

Row fields: `name` (`^[a-z][a-z0-9_]{0,47}$`), distinct `task`, `workdir`, `sandbox`, `ownedPaths` (required for `workspace-write`), `effort` (persisted for `--retry`), `search` (`false` when reading campaign logs; enabled sessions query public concepts only and cite URLs).

## Launch, drain & retry

Launch detached into a fresh dir outside any campaign folder:

```sh
nohup bun .claude/skills/codex-gpt-swarm/scripts/gpt-sessions.ts \
  --manifest <scratch>/manifest.json --output-dir <scratch>/gpt \
  --model gpt-6.1-sol --reasoning-effort medium [--max-active 12] [--start-interval-ms 1000] \
  > <scratch>/gpt.log 2>&1 &
```

Drain incrementally with `--drain` (`reports.md` persists if launcher exits); after `gpt_sessions.completed`, inspect `summary.json` (`failureKind`: `spawn` | `rate-limit` | `null`; `--retries` default `1`, max `5`). If every session fails immediately with `rate-limit` and `$0` spend, stop scheduling Codex, state that in one line, and wait for the operator to name the backend instead of switching yourself. For sporadic limits, retry incomplete rows via `--retry <output dir> --max-active 4 --start-interval-ms 5000`.

## When to combine or hand off

| Scenario | Combine with / hand off to |
| --- | --- |
| Running Codex WRI lanes or blind diagnosis batches | [whole-run-investigation](../whole-run-investigation/SKILL.md) or [comparison-review](../comparison-review/SKILL.md) |
| Running multi-lens read-only system audits on Codex | [system-audit](../system-audit/SKILL.md) (`rethink`, `flaws`, `delete`, `fault-tolerance`) |
| Reviewing consolidated PR groups on Codex before republishing | [consolidate-stack](../consolidate-stack/SKILL.md) + [stack-pr](../stack-pr/SKILL.md) |
| Checking seat/wall invariants after Codex-reviewed edits | [design-and-seats](../design-and-seats/SKILL.md) (`seat-view.ts`) |
