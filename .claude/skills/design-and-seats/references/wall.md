Read this reference before modifying what the Builder, solver, or Examiner can observe. It expands
"Two sides and the isolation boundary" in `AGENTS.md` section 1; `scripts/seat-view.ts` identifies the wall tests
required by any diff.

## 1. What Anabasis does

### Two sides and one wall

A released task never counts again. Its family may return in a task written after the release, with
other files and results of its own (`computePool`, `src/kernel/reports.ts`). The Builder sees released
practice tasks, their outcomes and traces. The host gives it a paired sign or tally against the
reference, and a coarse band against the author only where code alone scores. Where a marker reads the
work, that band would teach one author's taste. Exact scores could allow reconstruction of
hidden values. Held-out feedback stays one tally, never which tasks a candidate won. The split
into practised and new kinds is for the operator, because it changes with the task that was won.

The Examiner has no channel to the Builder. Older versions offered one, and the five campaigns read
for this on 24 December 2026 never used it. The Practice Auditor has `send_message` and one
conversation in two parts. In the first it may write to the Builder, the Examiner or both. It opens
both harnesses, the listed solves on released tasks with their delivered files, the Builder’s practice
deliveries and its own tests, never the scorer, points or hidden values. `read_trace` leaves out the
outcome of a compared solve. The comparison’s tally stays out as well: beside the delivered files it
would show what the Judge prefers.

In the second part the exam opens, and every message goes to the Examiner. It sees the starter’s
solves only, with the scorer, points and hidden values, which the Examiner already owns. This part
continues in a copy under `auditor/exam`. The next review goes on from `auditor/work`, which was saved
before the exam opened, so no hidden value can return to a part that may write to the Builder. Neither
part reads Examiner deliberations, private rulings or unreleased tasks. The Examiner may get advice
from an Auditor that has seen the harness, so the text forbids saying what a harness holds or lacks:
its tasks have to measure every harness alike. Treat a message as advice, never as a ruling.

Hold message text and budget fixed in Rule 3 tests. Varying a hidden value, check, Judge criterion
or held-out winner must leave every Builder and Solver message byte-identical. The Solver receives
no direct hints. See `test/builder-led.test.ts`, `test/builder.test.ts` and `test/wall-practice.test.ts`.
