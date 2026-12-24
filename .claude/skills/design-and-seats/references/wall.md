Read this reference before modifying what the Builder, solver, or Examiner can observe. It expands
"Two sides and the isolation boundary" in `AGENTS.md` section 1; `scripts/seat-view.ts` identifies the wall tests
required by any diff.

## 1. What Anabasis does

### Two sides and one wall

Practice families are permanently excluded from held-out evaluation. Their kind of work may return
in a new family with other data, sources and another decision. The Builder sees released
practice tasks, their outcomes and traces. The host gives it a coarse band against the author
and a paired sign or tally against the reference. Exact scores could allow reconstruction of
hidden values. Held-out feedback stays aggregate, so the host never names which tasks a candidate won.

The task-writing Examiner can send a free-form hint to the active Builder through `send_message`.
The host forwards only the explicit hint as a labelled steering input. The Builder has no reply
tool. Other Examiner messages, tool results and notes stay private. The Examiner sees private
evidence, so even general advice may influence later evaluations. This exception is deliberate.
Inspect the recorded hints when interpreting gains.

The host registers the same tool for the Practice Auditor, with one recipient per critic. Its
`read_trace` opens the listed solves on released tasks and leaves out the outcome of a compared
one. The comparison’s tally stays out as well: beside the delivered files it would show what the
Judge prefers. The Examiner’s critic sees the starter’s solves only, because a warning written with
the candidate in view could steer the tasks that measure it. It also gets the scorer, and for those
solves the delivered files, points and hidden values, which the Examiner already owns. The Builder’s
critic opens the delivered files too, with the Builder’s practice deliveries and its own tests, never
the scorer, points or hidden values. Neither reads
Examiner deliberations, private rulings or unreleased tasks. Treat a message as advice, never as a
ruling.

Hold message text and budget fixed in Rule 3 tests. Varying a hidden value, check, Judge criterion
or held-out winner must leave every Builder and Solver message byte-identical. The Solver receives
no direct hints. See `test/builder-led.test.ts`, `test/builder.test.ts` and `test/wall-practice.test.ts`.
