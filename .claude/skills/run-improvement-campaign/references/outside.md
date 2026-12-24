# The outside aim: Harness² on JobBench

External-transfer row of the v1.0 bar (`docs/plan.md`, `docs/backlog/v1-bar.md`): tests Anabasis's core proposition, whether a `jobstat` harness built from a `<= ~400`-word domain prompt alone on self-constructed tasks and OSS tooling beats same-sitting paired `bareSolver` and `Harness² held-out` (Rung 1) and reaches `Harness² k=1` parity at `1` rollout per task instead of `4` rollouts + `3` improver sessions (Rung 2) under JobBench's native judge (`studies/harness2/README.md`). Nothing from JobBench ever enters any seat, prompt, check, or query (`AGENTS.md` §1; rules 2, 3, 9), and external scores never gate promotions.

For OS-port, runtime-parity, and workspace-coupling diagnosis, see [eval-regressions.md](../../whole-run-investigation/references/eval-regressions.md) and [stack-contracts.md](stack-contracts.md) Stage 8.

## Trigger and ledger

At least one live slot stays on `jobstat` (unless its domain circuit breaker or unresolved prompt drift is active). Whenever a `jobstat` run settles at a pause or terminal ending with `>= 2` retained promotions (JobBench's default `minPromo`; other benchmarks default to `1` unless configured), run one native `pi-durable` `runs bench <run>` read per digest against `bareSolver` (`--arm pi:base`, matching the campaign's solver model/effort and bounded by `--max-usd 250`, a pre-dispatch and inter-turn admission ceiling with hard judge-call caps where an already-dispatched final solver turn bills on completion before halting further admission, rather than a second hand-started wrapper sitting):

```sh
bun run runs bench <campaign> [--as <label>] [--harness <digest>] [--login N] [--max-usd 250] [--wait] --yes
bun run runs pause <campaign> --after reported --eval --yes
```

Runs below `minPromo` need no external read and no ceremonial `outside-reads.md` row. For eligible promoted runs, `wri regressions --log <run>` exits `1` (`ablation-needed`) until the store holds a complete 8-task native `pi-durable` vs `bareSolver` paired read under the campaign's solver condition; `wri synthesis` renders the current `{evalRegressions}` status into `synthesis-prompt.md` so operators wait for the read (or log `skipped`/`owed`) before finalising synthesis. Record scored reads (or deliberate `skipped` / `owed` exceptions) in `outside-reads.md`:

```text
| run | digest | step: tally, measure | starter read: confirmed, written-after | fair five: built, base | first task & outside pair | scored, skipped or owed |
```

Every 3 days, at zero compute, run `studies/harness2/score.ts table --out <store> --tasks <the eight>` and `promotion-tuner/scripts/trend.ts --bench <store>`, tally `outside-reads.md` and append a dated section to the cycle's `cycle.md`. Before quoting a `docs/plan.md` snapshot, check it against `gh run list --workflow ci.yml --limit 5`, `promotion-tuner/scripts/table.ts`, `comparison-reading/scripts/starter-reads.ts` (older logs) and `score.ts table`.

## Eight-task partitions and judge quirks

Always pass `--tasks` explicitly to `studies/harness2/score.ts`:

| Partition | Tasks | Purpose |
| --- | --- | --- |
| `fair five` | `biostatisticians/task2,statisticians/task2,statisticians/task3,social_science_research_assistants/task2,social_science_research_assistants/task3` | Built vs paired `bareSolver` and Harness² `heldout` (covers these five only) |
| `first task` | `statisticians/task1` | Reported separately |
| `outside pair` | `supply_chain_managers/task2,sociology_teachers_postsecondary/task2` | Out-of-query transfer (reported separately) |

- **Workbook budgeting, chart extraction & ceiling quirks:** `studies/harness2/judge.ts` splits the `200,000`-char cap evenly across `.xlsx` worksheets whenever a workbook exceeds `200,000` chars (`Math.floor(cap / sheets.length)`, preserving late summary tabs) and extracts embedded workbook plots (`xl/media/*`) on visual rubrics, while still flagging `CUT <n>` in `score.ts table` whenever a deliverable is truncated. `sociology_teachers_postsecondary/task2` is a ceiling task (baseline takes full marks on `11/12` sittings). Always report `all 8`, `fair 5`, `fair uncut`, paired same-sitting baseline differences, and `score.ts spread`.
- **Noise floor, parity rungs & action bars:** Pair every `builtSolver` read with a same-sitting `bareSolver` (`--arm pi:base`) and, for attribution, `programs-of:<digest>`. Pool full `bareSolver` rolls in the same runtime/solver/judgeHash stratum for the one-sided 10% prediction bound `mean - t(0.90, k - 1) * s * sqrt(1 + 1/k)`. One eight-task pair steers and can flag a severe drop (`> 15` pts below paired baseline or below the pooled bound: trigger a second rollout, `programs-of` ablation, or `comparison-review`; never an automatic revert on one rollout per `AGENTS.md` rule 6), whereas graduation claims require `>= 2` rollouts/arm and a sealed unburned confirmation draw (`studies/harness2/compare.ts`). Never key any repair to these eight tasks.
