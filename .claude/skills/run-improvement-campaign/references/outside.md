# The outside aim: JobBench

Does a harness built from a domain prompt alone beat the plain solver, and match Harness² with one rollout per task (`docs/plan.md`, `docs/backlog/v1-bar.md`, `studies/harness2/README.md`)? Nothing from JobBench may enter a seat, prompt, check or query (rules 2, 3 and 9), and its scores never decide a promotion. Never key a repair to its tasks.

## When to run it

A `jobstat` campaign that rests with a retained promotion (`minPromo`) earns one read per harness against the plain solver of the same sitting. It is paid and needs the operator's word:

```sh
bun run runs bench <campaign> [--harness <digest>] [--login N] [--max-usd 250] [--wait] --yes
bun run runs pause <campaign> --after reported --eval --yes
```

`bun run wri regressions --log <log>` exits `1` while an eligible run has no complete paired read. Below `minPromo` nothing is owed.

## The Transfer Check comes first

A harness is built on one machine and read on another. Before the pair, `runs bench` therefore starts one solve on the benchmark's machine that asks the Solver itself: your tools were moved here, do they all work? It tries every tool, stage and option on small data of its own, sees no benchmark task and reports in `<store>/exercised/<digest>/report.md`. This is the Transfer Check. It costs about one solve.

- The pair starts only when every harness executable ran without an error at least once, every library was tested, and the report opens with `Broken by the move: none`.
- Repair a fault of the move in its owner: the export (`score.ts tree`), the provisioning or the machine. The new export is tried again.
- A fault the tool has on every machine belongs to the harness. The kept harness stays as it was built: name the fault beside its score.
- When the operator asks for a repair, make it in a copy with its own name. Test it on sound work as well as on the faults, and have somebody else try to break it. The copy may earn a reading of its own, which says what its tools can do and nothing about what Anabasis builds.
- Running `runs bench` again after reading the report goes on as it stands.

## When a task fails

One failed task does not end the pair. The plain solver still gets its half once at least one task was marked, unless someone stopped the first half, the cap is reached or the cost of a failed task is unknown. Work that was delivered but not marked is marked later from the kept files, without solving again. The judge's reader shares its Python with the solver, so add nothing to it between the two halves. Give the late marking its own copy of that Python with the missing library, and say so beside the score.

## The eight tasks

Together they are the 8-query benchmark. Pass `--tasks` explicitly to `studies/harness2/score.ts`.

| Group | Tasks | Use |
| --- | --- | --- |
| `fair five` | `biostatisticians/task2`, `statisticians/task2`, `statisticians/task3`, `social_science_research_assistants/task2`, `social_science_research_assistants/task3` | Built harness beside the plain solver and Harness² `heldout`, which covers only these five |
| `first task` | `statisticians/task1` | Reported apart |
| `outside pair` | `supply_chain_managers/task2`, `sociology_teachers_postsecondary/task2` | Work outside the prompt, reported apart |

## How to read it

- Report all eight, the fair five, the fair uncut and the spread (`score.ts spread`), each as a difference from the plain solver of the same sitting. Add `programs-of:<digest>` to credit the tools.
- `sociology_teachers_postsecondary/task2` cannot show a gain: the plain solver has full marks in 11 of 12 sittings.
- The judge reads at most 200,000 characters of a file, and a workbook shares them among its sheets. `score.ts table` marks a cut file with `CUT <n>`.
- One pair of eight tasks steers. A fall of more than 15 points, or below the pooled 10% bound of the plain solver, asks for a second rollout or `programs-of`. It never withdraws a change by itself (rule 6).
- A claim over the plain solver needs at least 2 rollouts per side and a confirmation on unread tasks (`studies/harness2/compare.ts`). Parity with Harness² also needs its own arms in the same sitting (`docs/backlog/v1-bar.md`).
- To find out why two sides differ, seal half of the tasks before you read any (`studies/harness2/compare.ts levels --dataset <dir> --of <arm> --of <arm> --salt <sha256>`). Read wins and losses of the open half alike and write at least three explanations, noise and a faulty instrument among them, each with a count for the sealed half. Then open it once. A second reader gets neutral names, logs and open questions, never your explanation. A task read closely proves nothing afterwards. Carry a lesson on without the benchmark's names, scores or direction, and count it in our own campaigns first.
- For portability and coupling to the workspace see [eval-regressions.md](../../whole-run-investigation/references/eval-regressions.md).
