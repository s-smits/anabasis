---
name: harness-audit
description: "Use when inspecting saved checkpoints, checking which harness is current, diffing Builder changes against a parent, preparing pre-promotion or handover reviews, assessing whether components earn their keep, or testing a saved checkpoint on a released task. Inventories versions and provenance and locates harness contract owners. Full-run analysis belongs to `whole-run-investigation`; claim wording belongs to `attribution-and-proof`."
---

# Harness audit

A campaign stores every frozen harness by content digest under `states/` alongside its log (`tools/campaign/campaign.ts`), while the log records provenance (`harness.version`, `harness.imported`, `harness.promoted`) and evaluation history (`campaignOf`, `src/campaign/summary.ts`). Inspection commands below are read-only; commands that execute solves are paid: run them as bounded simulation angles ([system-path-simulation](../system-path-simulation/SKILL.md)) or on the operator's word. Component attribution requires an ablation against `programs-of:<digest>` framed via [attribution-and-proof](../attribution-and-proof/SKILL.md).

## 1. Inventory and diff saved checkpoints

```sh
bun .claude/skills/harness-audit/scripts/harness-versions.ts <log | campaign folder | name> [--blind] [--json]
bun .claude/skills/harness-audit/scripts/harness-versions.ts <log | campaign folder | name> --diff <harness> [--against <harness>]
```

Harnesses are addressed via `resolveCheckpoint` (`starter`, `promoted`, `latest`, a digest/prefix, or a letter alias from `namesOf`). The listing reports digest integrity (remote copies omit installed packages, which `--diff` notes while inspecting files in place), provenance (session/parent digest, import, starter, or unlogged sweep parent / `programs-of` control), structure (guide and `agent/tools.ts` line counts, declared tools, `.toolchain` size excluding caches), and every session and comparison in which the version participated.

To inspect line-level changes from within `states/` (using both commands because `.toolchain` is a symlink to `tree-*`):

```sh
git diff --no-index <parent> <child> -- ':!.toolchain'
git diff --no-index <parent>/.toolchain/ <child>/.toolchain/ -- ':!*__pycache__*'
```

## 2. Try, promote, or hand over a saved checkpoint

- **Single practice solve from a handover** (runs a solve): `bun tools/campaign/close.ts --name <campaign> --to <folder outside repo> --solve <task id>` logs to `handover/log.jsonl` outside campaign statistics.
- **Paired comparison** (runs solves): `bun tools/campaign/checkpoint.ts --reference <a> --new <b>` ([run-management](../run-management/SKILL.md)); use `programs-of:<harness>` to isolate installed programs.
- **Pre-promotion audit** (when `--hitl` is set or promoting manually): (1) dry-run `bun tools/campaign/promote.ts --name <campaign> --harness <digest>` without `--yes` (or `--despite "<why>"`), (2) verify digest integrity and lineage back to the starter, (3) run `--diff <digest> --against promoted`, and (4) check lanes 7, 9, and 16 of [whole-run-investigation](../whole-run-investigation/SKILL.md).
- **Blind handover review**: export via `bun tools/campaign/close.ts --name <campaign> --to <folder>` and give an independent reviewer ([codex-gpt-swarm](../codex-gpt-swarm/SKILL.md)) only `harness/` and `RULES.md` (withholding `REPORT.md` and the log) to audit structure, guide/program consistency, escaping symlinks, and task/answer leakage (`src/builder/prompt.ts`).
- **Component evaluation**: from `solve.call` events under that harness (lane 9), classify each component as `enrich`, `add`, `consolidate`, `describe`, `remove`, or `keep` to inform Builder guidance changes (ordinary engineering) or Starter changes (a solver input, so an operator decision).

## 3. Owners of the harness contract

| Component | Owner | Test |
| --- | --- | --- |
| Harness loading and digest | `openHarness`, `src/harness/open.ts` | `test/harness-open.test.ts` |
| Starter Built Harness and `HARNESS.md` | `writeStarter`, `HARNESS_ACCOUNT`, `src/harness/starter.ts`; `src/builder/session.ts` | `test/starter.test.ts` |
| Installed programs & `.toolchain/env.sh` | `installedPrograms`, `programsOf`, `src/harness/programs.ts`; `checkToolTreeEnv`, `src/builder/store.ts`; `readHarnessFiles`, `src/harness/files.ts` | `test/programs.test.ts`, `test/builder.test.ts`, `test/solve-sandbox.test.ts` |
| Cross-OS portability and export | `foreignPrograms`, `src/harness/place.ts`; `studies/shared/{bundle,foreign-python,pi-solve}.ts` ([stack-contracts.md](../run-improvement-campaign/references/stack-contracts.md) stages 4–5, 8) | `test/studies-foreign-python.test.ts`, `test/studies-harness2.test.ts`, `test/runs-bench.test.ts` |
| Builder, Solver, Examiner, Auditor prompts | `src/builder/prompt.ts`, `src/solver/prompt.ts`, `src/examiner/prompt.ts`, `src/audit/auditor.ts` | `test/builder.test.ts`, `test/solver-prompt.test.ts`, `test/examiner.test.ts`, `test/review.test.ts` |
