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

The host registers the same Pi tool with a different recipient list for the Practice Auditor.
It can inspect the operator’s brief, the public contract, the Builder’s own line on the last
comparison and released practice inputs, use the Builder’s `read_trace`
capability and run `bash`, `read`, `write` and `edit` in its own sandbox. It has no
access to Examiner deliberations, private rulings, checks or held-out traces. Only its explicit
handover can reach the Builder or Examiner. Treat it as advice, never as a ruling.

Hold message text and budget fixed in Rule 3 tests. Varying a hidden value, check, Judge criterion
or held-out winner must leave every Builder and Solver message byte-identical. The Solver receives
no direct hints. See `test/builder-led.test.ts`, `test/builder.test.ts` and `test/wall-practice.test.ts`.
