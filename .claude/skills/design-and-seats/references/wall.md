Read this reference before modifying what the Builder, solver, or Examiner can observe. It expands
"Two sides and the isolation boundary" in `AGENTS.md` section 1; `scripts/seat-view.ts` identifies the wall tests
required by any diff.

## 1. What Anabasis does

### Two sides and one wall

The information wall is what ensures that a promoted step reflects out-of-sample generalisation.
Practice tasks form the Builder's training set and are exposed in full except for the verifier's
objective measures, which may depend on hidden values: a valid answer's measure is reported only as a
coarse band of the gain a comparison would read over the author's best recorded answer (`bandOf`,
`src/builder/tools.ts`) and as a zero-raw-value paired sign/tally against the reference harness's
practice solves (`pairedSummary`), because exact four-digit measures allowed a Builder to solve for a
task's hidden values and fit its harness to them. Two answers crafted to straddle a band boundary can
still
bracket a hidden value, at one solve each and only through a harness that names the task, which
`AGENTS.md` section 2 (Builder's content ban) forbids. Held-out tasks form the evaluation test set. If the Builder
could observe any detail of a held-out task, even which task its candidate won, it could overfit the
test set and subsequent steps would measure memorisation rather than generalisation.

The wall is asymmetric. The Examiner observes reference outcomes and each task's winning harness,
which creates a mild feedback risk that new tasks drift towards the latest harness. Admission
mitigates this by requiring unresolved frontier tasks on the reference harness, and the operator
explicitly accepts the residual risk. Only the closed list in `AGENTS.md` section 1 crosses to the
build side. Rule 3 is a perturbation invariant: changing a hidden value, check, `judge` criterion
or held-out winner leaves every Builder and solver message byte-identical except the budget
(`builder.test.ts`, `wall-practice.test.ts`, `judge-rubric.test.ts`). It constrains what may
depend on hidden state, not the wording of what a seat already sees. Rewording a seat prompt, tool
description or tool result that depends on no hidden state keeps the invariant; it is an ordinary
engineering change, tested with `seat-view.ts` and its wall tests and judged by held-out
comparisons, and needs no operator approval (only solver inputs and limits do, `AGENTS.md` §3).
