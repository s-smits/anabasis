# ADR 0001: Evaluation wall and cross-wall information channels

## Status

Accepted

## Context

Anabasis separates the exam side (held-out tasks, hidden values, check source, Referee rationale) from the build side (Builder, Solver, Built Harness). Even when raw held-out tasks are withheld, indirect signals such as high-precision practice scores, candidate-dependent practice release pools, or backend auto-loaded files can leak hidden values or held-out outcomes across the wall.

## Decisions

1. **Coarse gain bands for practice objective feedback (`src/builder/tools.ts`, `bandOf`, `BAND_EDGES`)**
   Where code alone scores, valid practice answers are reported to the Builder only as coarse relative-gain bands against the author's recorded answer (`TIE_TOLERANCE`, 3%, 6%, 12%, 25%, 50%, 90%), and per rubric item in the same bands, never as raw objective values. A numeric objective can depend on hidden task values; four significant digits across several practice solves provide ~13 bits per answer and permit solving for hidden parameters directly. Coarse bands reduce leakage to ~4 bits while still showing whether an edit closed on the author's answer. Full numeric precision remains in `log.jsonl`. Where a marker reads the work the Builder gets no band, because closeness to one author's answer is then a matter of judgement. It reads the points and marks of its open practice instead, and `update_taskset` refuses another task of that kind of work (`shownFamiliesOf`), so nothing it has read can decide a comparison.

2. **Reference-only practice pools and feasibility (`src/kernel/reports.ts`, `poolOf`)**
   `frontier` and `awaitingReview` depend strictly on reference solves and author answers, never on candidate solves. After a comparison that was read, `freshPractice` releases every task of it. Candidate outcomes therefore cannot change which tasks enter practice or how many tasks are released.

3. **Reference-only disputes during comparisons (`src/campaign/round.ts`, `floor`)**
   When a check fails to run during a comparison, only the reference arm's solve may dispute the task. Allowing a candidate solve to dispute a task would let candidate behaviour alter task counts observable on the build side.

4. **Wall-safe practice leakage diagnostics (`src/harness/files.ts`, `LEAK_IDENTIFIER`, `QUOTE_WORDS`, `RARE_TASKS`)**
   Builder `check_harness` reads only the harness, the public contract, released practice tasks and the Builder's own practice solves. Matching of identifiers (`LEAK_IDENTIFIER`, at least `LEAK_MIN_TOKEN = 6` characters) and of verbatim spans (`QUOTE_WORDS = 6`, ignoring spans shared by more than `RARE_TASKS = 2` practice tasks) flags a harness that has memorised practice tasks and leaves generic domain prose alone.

5. **Retained `read_trace` access for disputed practice tasks (`src/builder/tools.ts`, `traceTool`)**
   A practice task disputed after a check defect leaves active `bench.tasks`, yet its prior practice solves remain readable through `read_trace` because they were already released to the build side.

6. **Guide named `BUILT_AGENTS.md` rather than `AGENTS.md` (`src/meta/bundle-layout.ts`, `GUIDE_FILE`)**
   Naming the Built Harness guide `BUILT_AGENTS.md` prevents agent backends from auto-loading an `AGENTS.md` file out of band alongside the host-constructed system prompt.

7. **Wall-safe public task file seeding (`src/kernel/task.ts`, `taskFiles`, `opened`, `packageGate`)**
   Entries in `publicInput.files` are written at their own path in the workspace and replaced in the opening message by their path and byte size so large inputs are not duplicated as escaped JSON in turn 1. A new task with an invalid or overlapping path is refused.
