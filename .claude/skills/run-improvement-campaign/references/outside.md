# The outside aim: Harness² on JobBench

External-transfer row of the v1.0 bar (`docs/plan.md`): tests Anabasis's core proposition—whether a `jobstat` harness built from a domain prompt alone, on self-constructed grounded tasks and OSS tooling, approaches Harness²'s `heldout` arm and beats `bareSolver` under JobBench's native judge (`studies/harness2/README.md`). Nothing from JobBench ever enters any seat, prompt, check, or query (`AGENTS.md` §1; rules 2, 3, 9), and external scores never gate promotions.

For OS-port, runtime-parity, and workspace-coupling diagnosis, see [eval-regressions.md](../../whole-run-investigation/references/eval-regressions.md) and [stack-contracts.md](stack-contracts.md) Stage 8.

## Trigger and ledger

At least one live slot stays on `jobstat` (unless its domain circuit breaker or unresolved prompt drift is active). Whenever a `jobstat` run rests or ends with `>= 1` retained promotion, run one native `pi-durable` `runs bench <run>` read per digest against `bareSolver` (`--arm pi:base`, never a second hand-started wrapper sitting):

```sh
bun run runs bench <campaign> [--as <label>] [--harness <digest>] [--login N] [--wait] --yes
bun run runs pause <campaign> --after reported --eval --yes
```

Zero-promotion runs need no external read and no ceremonial `outside-reads.md` row. For promoted runs, `wri regressions --log <run>` exits `1` (`ablation-needed`) until `data/bench/jobbench/scored/` holds the paired read, and `wri synthesis` holds until it lands so `{evalRegressions}` renders live counts. Record scored reads (or deliberate `skipped` / `owed` exceptions) in `outside-reads.md`:

```text
| run | digest | step: tally, measure | starter read: confirmed, written-after | fair five: built, base | first task & outside pair | scored, skipped or owed |
```

## Eight-task partitions and judge quirks

Always pass `--tasks` explicitly to `studies/harness2/score.ts`:

| Partition | Tasks | Purpose |
| --- | --- | --- |
| `fair five` | `biostatisticians/task2,statisticians/task2,statisticians/task3,social_science_research_assistants/task2,social_science_research_assistants/task3` | Built vs paired `bareSolver` and Harness² `heldout` (covers these five only) |
| `first task` | `statisticians/task1` | Reported separately |
| `outside pair` | `supply_chain_managers/task2,sociology_teachers_postsecondary/task2` | Out-of-query transfer (reported separately) |

- **Truncation & ceiling quirks:** The native judge truncates deliverables at `200,000` chars (`CUT <n>` in `score.ts table`) and reads workbooks as extracted text (charts count only where text names them). `sociology_teachers_postsecondary/task2` is a ceiling task (baseline takes full marks on `11/12` sittings). Always report both `fair` and `fair uncut` sums plus `score.ts spread`.
- **Noise floor & action bars:** Pool every full `bareSolver` roll in the same runtime/solver/judge stratum to compute the one-sided 10% prediction bound `mean - t(0.90, k - 1) * s * sqrt(1 + 1/k)`. One eight-task pair can flag a severe drop (`> 15` pts below baseline or below the pooled bound → trigger a second rollout, `comparison-review`, or operator decision; never an automatic revert on one rollout per `AGENTS.md` rule 6), never prove a gain (`>= 2` rollouts/arm or operator-approved 20-task read via `compare.ts`). Never key any repair to these eight tasks.
