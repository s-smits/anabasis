# Harness contract & saved checkpoint audit (`harness-versions.ts`)

Every frozen harness is stored by content digest under `states/` beside its campaign log (`tools/campaign/campaign.ts`), with provenance (`harness.version`, `harness.imported`, `harness.promoted`) folded by `campaignOf` (`src/campaign/summary.ts`). Inspection commands below are read-only; solve-executing commands are paid and require operator approval or bounded simulation scope ([try-before-launch](../../try-before-launch/SKILL.md)). Component attribution requires an ablation against `programs-of:<digest>` framed via [comparison-reading/references/attribution-and-proof.md](../../comparison-reading/references/attribution-and-proof.md).

## 1. Inventory & diff saved checkpoints

```sh
bun .claude/skills/design-and-seats/scripts/harness-versions.ts <log | dir | name> [--blind] [--json]
bun .claude/skills/design-and-seats/scripts/harness-versions.ts <log | dir | name> --diff <harness> [--against <harness>]
```

Addresses checkpoints via `resolveCheckpoint` (`starter`, `promoted`, `latest`, digest/prefix, or letter alias from `namesOf`). Reports digest integrity (noting remote copies omit installed packages), provenance, guide/tool structure, `.toolchain` size, and every participating session/comparison.

Line-level diffs inside `states/` (run both commands because `.toolchain` symlinks `tree-*`):

```sh
git diff --no-index <parent> <child> -- ':!.toolchain'
git diff --no-index <parent>/.toolchain/ <child>/.toolchain/ -- ':!*__pycache__*'
```

## 2. Try, promote & audit checkpoints

- **Single practice solve from handover** (paid): `bun tools/campaign/close.ts --name <campaign> --to <dir outside repo> --solve <task id>` logs to `handover/log.jsonl` outside campaign stats.
- **Paired comparison** (paid): `bun tools/campaign/checkpoint.ts --reference <a> --new <b>` ([run-management](../../run-management/SKILL.md)); use `programs-of:<harness>` to isolate installed programs.
- **Pre-promotion audit** (`--hitl` or manual promote): (1) dry-run `bun tools/campaign/promote.ts --name <campaign> --harness <digest>` without `--yes` (or `--despite "<why>"`), (2) verify digest integrity and lineage to starter, (3) run `--diff <digest> --against promoted`, and (4) inspect lane 5 (harness delta, tool use, portability, Builder practice) and lane 2 (exam/verdicts) of [whole-run-investigation](../../whole-run-investigation/SKILL.md).
- **Blind handover review:** export via `bun tools/campaign/close.ts --name <campaign> --to <dir>` and give an independent reviewer only `harness/` and `RULES.md` (withholding `REPORT.md` and the log) to check guide/program consistency, escaping symlinks, and task/answer leakage.
- **Component evaluation:** from `solve.call` events under that harness (WRI lane 5), classify each component as `enrich` | `add` | `consolidate` | `describe` | `remove` | `keep` to guide Builder prompt edits (ordinary engineering) or Starter changes (operator §3 decision). Check specifically whether `.toolchain/` installs and wraps real domain OSS engines/libraries used on ordinary workspace files rather than campaign-coupled scripts or guide bloat.

## 3. Harness contract owners

| Component | Owner | Test |
| --- | --- | --- |
| Harness loading & digest | `openHarness`, `src/harness/programs.ts` | `test/harness-open.test.ts` |
| Starter Built Harness & `HARNESS.md` | `writeStarter`, `HARNESS_ACCOUNT`, `src/harness/starter.ts`; `src/builder/session.ts` | `test/starter.test.ts` |
| Submission hook of a kept harness | `submitHook`, `hookText`, `src/tools/hooks.ts`; `hasSubmitHook`, `WITHDRAWN_HOOKS`, `src/harness/programs.ts` | `test/hooks.test.ts`, `test/solve-run.test.ts`, `test/solve-sandbox.test.ts` |
| Installed programs, inventory & `.toolchain/env.sh` | `installedPrograms`, `installedDocs`, `programsOf`, `harnessInventory`, `formatHarnessInventory`, `src/harness/programs.ts`; `checkToolTreeEnv`, `src/builder/store.ts`; `readHarnessFiles`, `src/harness/files.ts` | `test/programs.test.ts`, `test/builder.test.ts`, `test/solve-sandbox.test.ts`, `test/promotion-tuner-trend.test.ts` |
| Cross-OS portability & export | `foreignPrograms`, `src/harness/setup.ts`; `studies/shared/{bundle,foreign-python,pi-solve}.ts` ([stack-contracts.md](../../run-improvement-campaign/references/stack-contracts.md) stages 4–5, 8) | `test/studies-foreign-python.test.ts`, `test/studies-harness2.test.ts`, `test/runs-bench.test.ts` |
| Seat prompts | `src/builder/prompt.ts`, `src/solver/prompt.ts`, `src/examiner/prompt.ts`, `src/audit/auditor.ts` | `test/builder.test.ts`, `test/solver-prompt.test.ts`, `test/examiner.test.ts`, `test/review.test.ts` |
