# Anabasis against Harness² on JobBench

**Core claim.** Under a fixed build budget and a single `<= ~400`-word domain prompt, Anabasis builds and freezes a portable domain harness (`builtSolver`: `.toolchain/` programs, libraries, docs, hooks, and `BUILT_AGENTS.md`) that beats `bareSolver` and `Harness² held-out` (Rung 1) and reaches parity with test-task-adapting `Harness² k=1` at one rollout per task (Rung 2) on independently authored JobBench tasks it never saw during build.

Historical pilot notes stay in `jobbench-pilot.md` and `jobbench-prompt-original.md`; threshold rationales and the `Q* * M` parity equation live in `docs/backlog/v1-bar.md`; live status lives in `docs/plan.md` (row `X1` and `outside`). Legacy WorkBuddy-Bench Harbor containers and standalone `claude -p` export shims were retired once evaluation standardised on native `pi-durable` JobBench (`tools/runs/bench.ts`).

## Read every result against the exposure asymmetry

An external comparison requires an independent benchmark and grader that neither system authored. JobBench is the setting Harness² was built for, and the five arms below carry sharply different task exposure:

| Arm | Benchmark tasks seen during build | Benchmark rubrics or grades seen | Adapts on the scored test task | Frozen before scoring | Serving sessions per scored task |
| --- | --- | --- | --- | --- | --- |
| `bareSolver` (`pi:base`) | none | none | no | yes | `1` rollout |
| `baseStarter` (`pi:starter`) | none | none | no | yes | `1` rollout |
| `Anabasis builtSolver` (`pi:<campaign>`) | **none** (`<= ~400`-word prompt, `<= 30%` added/removed & `<= 30%` replaced vs `jobbench-prompt-original.md`) | **none** (self-constructed exam + `judgePair`) | **no** | **yes** | **`1` rollout** |
| `Harness² held-out` | **sibling tasks `1..N-1` of the same profession** | none (`assert_no_grader_verdicts`) | no | yes (after task `N-1`) | `1` rollout (`4(N-1)` build rollouts upstream) |
| `Harness² k=1` (`k=5`) | **the scored test task itself** (plus tasks `1..N-1`) | none (`assert_no_grader_verdicts`) | **yes** (`4k` rollouts + `3k` improvers) | **no** | **`7` sessions** (`36` at `k=5`) |

Two structural trade-offs govern the comparison:

1. **Harness² sees the real test workspace; Anabasis never does.** At `k=1`, Harness² runs `4` rollouts and `3` editor sessions directly on the scored task's files and `TASK_INSTRUCTIONS.txt` before delivering. Even in `Harness² held-out`, its library was built on sibling JobBench tasks of the same profession. Anabasis builds solely on stand-in tasks and checks authored by its own Examiner behind the Rule 3 isolation boundary.
2. **Anabasis has ground-truth verification and statistical selection; Harness² adapts blind on `N = 1`.** Because Harness² sees no grade during adaptation, an editor inspecting four rollouts on one open-ended task cannot verify subtle denominator rules, exposure windows, formula caches, or statistical model choices, and single-task prose edits overfit (`Harness² held-out` scored `146/296` and `166/296` on `fair 5` in the November sittings against `168/296` and `192/296` for `Starter`). Once Anabasis's self-constructed queries clear the structural isomorphism floor (`Q*`: dependent multi-stage commissions delivering coupled multi-sheet `.xlsx` workbooks, figures, and memos over local annexes), its known-truth per-task `task.hidden` verification targets (`evaluator.py`), blinded `AB`/`BA` `judgePair` (offline read-only sandbox with native `read`/`bash`), portable `.toolchain/` + `before_submit` verification hooks, `20x2` paired Wilcoxon (`alpha = 0.02`), and `post-promotion` starter confirmation select generalising tools and workflows without needing benchmark-scale row counts or live external URLs during training.

## Two parity rungs (`v1.0` `outside` gate)

All arms run under one identical native `pi-durable` runtime (`studies/shared/pi-solve.ts --sandbox --deny`), one solver model and effort (`ConditionLock` in `.condition.json`), and one cached native JobBench judge (`studies/harness2/judge.ts`, `judgeHash`-pinned, redistributing the `200,000`-char `.xlsx` budget fairly across worksheets via `fairCapLengths` and extracting embedded `xl/media/*` PNG charts):

1. **Rung 1 (Mandatory product transfer gate, superiority over contemporary `pi:base`):** Verify post-export `.toolchain/` and `before_submit` hook survival (`src/harness/files.ts`), run a `3`-arm developmental ablation (`pi:base`, `builtSolver`, `programs-of:<digest>`, `n = 2` repeats on the steering `8`), and prove frozen `builtSolver` beats matched contemporary `pi:base` (`bareSolver`) on a **predeclared, sufficiently powered sealed unburned draw** (`compare.ts`, `n >= 2` rollouts/arm, pre-registered `minGain > 0`, `alpha = 0.02`, binding solver/effort/judge/web-search in preregistered terms and reporting leave-one-profession-out sensitivity).
2. **Rung 2 (Explicit `Harness²` parity claim, contemporary matched `4`-arm non-inferiority):** Because the current `data/bench/jobbench` store holds no modern raw Harness² arms (`da370b0f5:studies/harness2/h2/` was retired, and December `pi:base` `214/296` already exceeds historical November `Harness² k=1` `194/296` and `held-out` `146` and `166/296`), parity is never inferred across November `claude-code` totals. Claiming `Harness²` parity requires a contemporary matched `4`-arm sitting (stock executor/`pi:base`, frozen `1`-rollout `builtSolver`, pinned upstream `google-research/harness2` `held-out`, and `k=1` / optional `k=5`, run on the Claude Agent SDK where supported) under one judge and environment, clearing superiority over `Harness² held-out` and a pre-registered lower confidence bound above `-delta` (`non-inferiority`) against `Harness² k=1`, reported beside total `N`-task serving cost (`build_usd + N * solve_usd`) and passed criteria (`criteria_passed / 225`).

## Task partitions and statistical protocol

- **Canonical 8 steering tasks (`518` points, `tools/runs/bench-contract.ts`):**
  - `fair 5` (`296` points, tasks with a prior task in their profession so `Harness² held-out` is defined): `biostatisticians/task2` (`58`), `statisticians/task2` (`66`), `statisticians/task3` (`54`), `social_science_research_assistants/task2` (`68`), `social_science_research_assistants/task3` (`50`).
  - `first task` (`116` points): `statisticians/task1`.
  - `outside pair` (`106` points, out-of-prompt profession transfer): `supply_chain_managers/task2` (`40`), `sociology_teachers_postsecondary/task2` (`66`).
- **`20`-task closest-profession confirmation pool (`31%` of JobBench's `65` tasks):** combines the `3` core professions (`biostatisticians` `2`, `statisticians` `3`, `social_science_research_assistants` `3`) with the `5` closest multi-task professions ranked pre-rollout (`supply_chain_managers` `2`, `sociology_teachers_postsecondary` `3`, `computer_and_information_research_scientists` `2`, `computer_user_support_specialists` `2`, `management_analysts` `3`). Whole-profession burn of the `5` steering professions leaves `7` untouched tasks across the last `3` professions; per-task burn leaves `12` untouched tasks.
- **Steering vs confirmation (`P1`):** Because the canonical `8` tasks have been inspected to diagnose historical runtime and judge-truncation defects, they steer and flag regressions (`> 15` points below paired `bareSolver` or below the pooled 10% Student-t prediction bound) while final graduation claims rest on `compare.ts` sealed unburned draws (`n >= 2` rollouts/arm, paired one-sided signed-rank test via `testOf` in `src/kernel/compare.ts` and `levels.ts` at `0.02`, with mirrored `bareSolver` `A/A` spread reported alongside). Optional `K1` upper-bound study arms (supplying unlabelled train-split task instructions to Examiner via `--prompt-file` without host flags, excluded from `climb` milestones) remain a zero-code diagnostic recipe if Rung 1 ever stalls.
- **Network & store isolation:** Rollouts run with `--sandbox --deny` hiding the bench store, rubrics, checkouts, and credentials, paired with trajectory leakage checks (`huggingface.co`, `hf.co`, `google-research/harness2`, `model_output`, `RUBRICS.json`). Provider errors retry as non-results (`AGENTS.md` rule 7); turn or dollar-cap endings stand as the arm's own result.

## Modules

Native `pi-durable` JobBench evaluations run through six modules in this directory plus `tools/runs/bench-contract.ts`, `tools/runs/bench-store.ts`, and `tools/runs/bench.ts`:

- `runner.ts`: isolated rollout execution (`inGroup`, `rollout`) separating provider faults from terminal solver outcomes, plus cross-OS Linux `x86_64` wheel/environment provisioning.
- `judge.ts`: native JobBench rubric judge wired directly into Anabasis backends (`prepareImage`, `sessionMeter`, `claudeLedger`) with 5-minute prompt caching (`cacheTtl: "5m"`), even per-sheet `.xlsx` character-cap splitting (`Math.floor(cap / sheets.length)` above cap), embedded `xl/media/*` chart extraction on visual rubrics, `judgeHash`-bound cache reuse, and `--max-usd` caps.
- `score.ts`: runs native `pi:*` (`pi:base`, `pi:starter`, `pi:<campaign>[@harness]`, `pi:tree:<dir>`) and `again:<side>` rejudgements, enforcing `.condition.json` locks and provenance digests (`rubricHash`, `judgeHash`, `outputHash`, `cut`, `peeked`).
- `score-table.ts`: renders `table` and `spread` summaries across `all 8`, `fair 5`, and `fair uncut` while withholding sealed confirmation sides.
- `compare.ts`: pre-registers blinded confirmation terms (`terms.sha256`, `sealed-professions.json`), executes randomised task/side blocks, gates `--unblind` on completion, and runs rubric rejudging and agreement checks.
- `levels.ts`: compares task, rubric, criterion, and `.toolchain/` program-invocation distributions across paired arms.
