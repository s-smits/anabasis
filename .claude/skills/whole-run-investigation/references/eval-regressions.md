# External benchmark regressions (`wri check` & `wri regressions`)

Connects external benchmark outcomes and rubric-level failures directly back to the campaign log that built the harness, so regressions are fixed at their upstream campaign owner (exam grounding, task supply, Builder guide, or `.toolchain/bin` portability) rather than guessed from aggregate scores. Strictly read-only on campaign logs and benchmark stores; paid ablations require operator approval or standing cycle authority (`AGENTS.md` §3).

## Domain protocol

`bun run wri` requires no `.env` credentials and resolves each campaign's domain via `packOf` / `domainOf` (`tools/runs/registry.ts`) plus `EVAL_RUNNER` in `.env.runs` (`tools/runs/host-config.ts`):

- **External benchmarks (`EVAL_RUNNER`):** matches entries whose `packs` match the campaign's pack (`pack === p || pack.startsWith("${p}-")`) and reads the synced store (`data/bench/<bench>/`). Native `pi` reads (`runs bench`) pair `builtSolver` against `bareSolver` (`--arm pi:base`, labelled `base-<label>`); legacy `starter-<label>` (`baseStarter`) and Claude Code pairs stay in separate cohorts.
- **Minimum promotions (`minPromo`):** priority `--min-promo <N>` > `.wri/domains/<domain>/config.json` > `EVAL_RUNNER.minPromo` > `2` for `jobbench` (`1` otherwise). Runs below `minPromo` skip external regression scoring unless `--min-promo 0` or `--with-evals` is passed. An explicit `--arm <label>` renders a diagnostic view without discharging `ablationNeeded` for the campaign's promoted harness.
- **Gitignored per-domain extensions (`/.wri/domains/<domain>/`):** keeps private benchmarks and hidden rubrics local via optional `config.json` (`{"minPromo": 1, "bench": "<name>", "store": "<path>"}`) and `lanes.md` (lanes `21`–`99`; `Marks: standing` opens automatically on matching domains, `Marks: none` opens via `--lanes`).

## Procedure

```sh
bun run wri check --log <run-or-log> [--min-promo N] [--bench <name>]
bun run wri regressions --log <run-or-log> [--min-promo N] [--bench <name>] [--arm <label>]
```

1. **Check domain and `minPromo`:** confirm promotion count, matched benchmark store, paired arm (`builtSolver` vs `bareSolver`), and any local `/.wri/domains/<domain>/` lanes.
2. **Identify missing pairs.** If `promotions >= minPromo` and `check` / `regressions` exits `1` (`ablation-needed`), record the owed `bun run runs bench <run>` command for the operator ([outside.md](../../run-improvement-campaign/references/outside.md)). The primary records the outstanding read in the run's forecast file. Lanes can continue. For eligible jobstat campaigns, hold final synthesis until the pair is scored or the primary records an explicit skip or fault.
3. **Run the deterministic join (`wri regressions`):** inspect:
   - Internal starter confirmation (`overall` and `written-after`) beside external paired delta (`built - baseline`, W-L-T, spend, `CUT` counts).
   - Per-task regressions sorted worst-first with missed rubric indices, weights, and criteria counts (`R<n>(w<W>,<passed>/<total>)`).
   - Toolchain transfer matrix: each `.toolchain/bin` executable's observed invocation rate inside campaign solves (`ranUnder`) versus external trajectories. Inspect native calls and generated CLI use in the traces before concluding that a capability went unused.
   - Cross-OS port vs workspace coupling: confirm OS-port failures (Mach-O, host paths, permissions, `.toolchain/env.sh`) are zero and `ModuleNotFoundError` counts are symmetric before attributing deficits to workspace coupling or guide drag ([stack-contracts.md](../../run-improvement-campaign/references/stack-contracts.md) stages 4–8).
   - Cross-version cohort backtrack stratified by `(runtime, baselineTier)`.
4. **Automatic WRI synthesis join:** `wri start` writes `<out>/regressions.txt` automatically on benchmark-backed domains, and `wri synthesis` injects `{evalRegressions}` into `synthesis-prompt.md` under external benchmark regression analysis.
5. **Trace upstream without overfitting:** link recurring misses back to `d-N` exam grounding, `x-N` families, or `b-N` Builder edits (`states/<digest>/`). Apply [comparison-review](../../comparison-review/SKILL.md) discipline: propagate only domain-general shape cards, never quote external task text or hidden exam values, never show WRI outputs to any seat, and never fit queries to external benchmarks (`AGENTS.md` §1, §8 rules 2–3).
