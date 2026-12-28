Read this reference before modifying what the Builder, solver, or Examiner can observe. It expands
"Two sides and the isolation boundary" in `AGENTS.md` section 1; `scripts/seat-view.ts` identifies the wall tests
required by any diff.

## 1. What Anabasis does

### Two sides and one wall

A released task never counts again. Its family may return in a task written after the release, with
other files and results of its own (`computePool`, `src/kernel/reports.ts`). The Builder sees released
practice tasks, their outcomes and traces. The host gives it a paired sign or tally against the
reference, and a coarse band against the author only where code alone scores. Exact scores there could
allow reconstruction of hidden values. Where a marker reads the work, the host marks each valid practice
answer as a comparison would (`markPractice`), and the Builder reads the score, every point, whether it
was met and why. Nothing is left to protect in that kind of work, so it closes: `update_taskset` refuses
another task of it, and a waiting one leaves the pool (`shownFamiliesOf`). A `fresh` reading marks sealed tasks too and gives the tally
alone. Held-out feedback stays one tally, never which tasks a candidate won. The split
into practised and new kinds is for the operator, because it changes with the task that was won.

The Examiner has no channel to the Builder. Older versions offered one, and the five campaigns read
for this on 24 December 2026 never used it. The Practice Auditor has `send_message` to the
Builder alone. It opens both harnesses, the listed solves on released tasks with their delivered
files, and `read_trace` (with compared solve outcomes withheld), never the scorer, points or hidden
values. The comparison’s tally stays out as well: beside the delivered files it would show what the
Judge prefers. It reads no Examiner deliberations, private rulings or unreleased tasks. The Auditor
that reviews new tasks sees their keys and writes to the Examiner alone. `practiceAdvice` keeps the
messages of an older campaign’s exam part from the Builder.
Treat a message as advice, never as a ruling.

Hold message text and budget fixed in Rule 3 tests. Varying a hidden value, check, Judge criterion
or held-out winner must leave every Builder and Solver message byte-identical, apart from the points and
marks of open practice that the Builder solved and the tally of a `fresh` reading. The Solver receives
no direct hints. See `test/builder-led.test.ts`, `test/builder.test.ts` and `test/wall-practice.test.ts`.
