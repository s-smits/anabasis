# The outside aim: Harness² on JobBench

External-transfer row of the v1.0 bar (`system-audit`, `docs/plan.md`): tests whether a `jobstat` harness built blind to JobBench competes with the Starter and Harness²'s `heldout` arm under JobBench's native judge (`studies/harness2/README.md`). Nothing from JobBench ever enters any seat, prompt, check or query (`AGENTS.md` §1; rules 2, 3, 9), and external scores never gate promotions.

## Trigger and `outside-reads.md` ledger

At least one live slot stays on `jobstat`. Evaluate a `jobstat` run's newest promoted reference on the eight tasks below, through one `runs bench` read per digest (a wrapper sitting started by hand pays for the same read twice), at every rest or ending that holds a promotion, without waiting for operator approval or lane 8. `runs pause … --eval` queues it once the run rests (`evalOf`, `tools/runs/bench.ts`); a rest or ending without it shows as `ablation-needed` in `wri regressions`, and the session rolls it with `runs bench <run> --wait --yes`. With no promotion the row reads `skipped`.

Record every read in `<cycle>/outside-reads.md` (`scored`, `skipped` or `owed`; `wri2p2.ts next` enforces the `outside` gate before vetting). Even when `owed`, run the dry run immediately so the reference exports before `retire` archives the campaign:

```text
| run | digest | step: tally, measure that carried it | starter read: confirmed, written-after tally | audit: soundness, weight | fair five: reference, Starter beside it | first task and outside pair: reference, Starter | scored, skipped or owed |
```

## Outside lanes

Once the read scores, open the domain's outside lanes beside the standard ones (`wri lanes --out <dir> --lanes <n>,<m>`, one session each; on `jobstat`, lanes 22 and 23 in the gitignored `/.wri/domains/jobstat/lanes.md`). They read this read and the four before it in the same stratum, trajectories included, and answer five questions with denominators and the `bareSolver` spread as the noise floor:
1. Is the system improving outside the campaign, and is the trend decided at this n?
2. Is the harness cheaper at equal or better points (solve dollars, minutes, turns, guide and toolchain weight, build cost)?
3. Does the campaign's climb predict the outside delta, and which campaign-side signal diverges where it does not?
4. Where did each task move beyond the spread, and was the deciding behaviour blocked, overly eager, lazy, prompt-caused or plain capability?
5. Which toolchain programs ran outside, worked and were used, and is transferring tooling growing?

The eight tasks are a thermometer: no repair may be keyed to them, their files or their rubrics.

## Eight-task partitions and execution

Always pass `--tasks` explicitly to `score.ts score`:

| Partition | Tasks | Purpose |
| --- | --- | --- |
| `fair five` | `biostatisticians/task2,statisticians/task2,statisticians/task3,social_science_research_assistants/task2,social_science_research_assistants/task3` | Reference vs paired Starter and Harness² `heldout` (which covers these five only) |
| `first task` | `statisticians/task1` | Reference vs Starter (reported separately) |
| `outside pair` | `supply_chain_managers/task2,sociology_teachers_postsecondary/task2` | Out-of-query transfer vs Starter (reported separately) |

Because the judge truncates deliverables at 200,000 chars (`CUT <n>` in `score.ts table`), always roll a fresh Starter in the same sitting and report both `fair` and `fair uncut` sums plus `score.ts spread`. The judge also reads a workbook as extracted text, so an embedded chart counts only where the deliverable's text names it. `sociology_teachers_postsecondary/task2` is a ceiling task: the Starter took full marks there in 11 of 12 eight-task sittings, so a reference can only tie or lose on it.

1. **Pre-register** `jobbench-<label>-prediction.md` in the cycle dir from the dry run:
   ```sh
   bun run runs bench <campaign> [--bench <name>] [--as <label>] [--harness <kept>] [--login N] [--wait]   # --yes runs
   bun run runs pause <campaign> --after reported --eval --yes
   ```
   Manual exports and standalone `score.ts` flags are documented in `tools/runs/bench.ts` and `studies/harness2/score.ts`.
2. **Execute detached** (`--yes`, 1 rollout/task per arm under standing authorisation; larger sizes or `rejudge` need operator approval). Never run two processes on the same store concurrently.
3. **Analyse**: run `score.ts table --out <store> --tasks <partition>`, `score.ts spread`, `compare.ts levels` (pass frozen review ledger SHA-256 as `--salt` to seal half the tasks for a formal [comparison-review](../../comparison-review/SKILL.md)), and `promotion-tuner/scripts/trend.ts --bench <store> --bench-tasks <partition>`. Trash `hevo_ws_cc` temp workspaces once `judged/` records are written.

| Placement vs baseline spread | Action |
| --- | --- |
| Below baseline, beyond spread | Separate OS port (`studies/shared/foreign-python.ts`, `src/harness/place.ts`), runtime parity (native `runs bench` vs historical Claude Code rows), and workspace coupling before attributing the deficit |
| Inside baseline spread | Noise (rule 6); continue to next run's read |
| Above baseline, beyond spread | Directional signal; continue (unbiased claims require 20-task `compare.ts plan`/`read` with operator approval) |
| Above Harness² `heldout`, beyond spread | Request operator approval for 20-task evaluation |

## Cross-OS portability and propagation layers

Built harnesses are intentionally exported across OS and architecture boundaries (e.g. macOS `arm64` → isolated Linux `x86_64`) to test **copyability, self-contained extensibility, and cross-OS performance parity**, not merely local scores. `studies/shared/foreign-python.ts` and `src/harness/place.ts` replace foreign CPython prefixes and compiled wheels with matching target-platform builds via `uv`, and fail closed (`PlatformRefusal`) on unrebuildable native binaries or escaping symlinks rather than silently depressing external scores.

When diagnosing an external benchmark deficit, separate three propagation layers symmetrically across built and baseline trajectories before blaming either the port or the harness:

1. **OS / platform port:** check trajectories for binary-format errors (`Exec format error`, `Mach-O`), hardcoded host shebangs/paths, `command not found`, or permission errors, and compare `ModuleNotFoundError` counts across built and baseline arms (symmetric missing-module rates reflect the benchmark environment rather than harness porting).
2. **Runtime parity:** `runs bench` runs exclusively on native `pi-durable` (`builtSolver` via `--arm pi:<run>` paired against `bareSolver` via `--arm pi:base`, or optional `--baseline starter`) so runtime translation and `PATH` ordering never confound cross-OS and workspace transfer. Historical standalone Claude Code rows in `judged/` remain readable in `score.ts table` and `wri regressions`, and a digest previously read only under legacy Claude Code triggers a fresh native `pi-durable` sitting rather than skipping as duplicate.
3. **Workspace coupling:** compare `.toolchain/bin` invocation rates inside campaign solves against external tasks (`bun run wri regressions`), alongside always-on `BUILT_AGENTS.md` size, `.toolchain/env.sh` health, and turn/spend differences; attribute guide drag versus tool lift per [stack-contracts.md](stack-contracts.md) stages 4 and 8.
