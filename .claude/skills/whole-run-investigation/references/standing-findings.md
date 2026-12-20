# Standing findings

A standing finding is a recurring structural issue that repeated investigations encounter, re-verify, and leave unresolved. This register records each such issue once. The synthesis session receives the register keys and tags every merged row with either a matching key or `new`; during vetting, the primary records that key in the `standing` column, recounts the current run's figures, and checks whether the mechanism still applies. A familiar key does not establish a cause. Individual lanes are never shown this register, because priming a reviewer with expected findings biases discovery.

The register stores no counts. Instead, `bun tools/wri/wri.ts findings` aggregates the vetting tables across investigations, comparing how many investigations in the latest week reported each key against the preceding week, and flags any key reported more than once without an associated repair. A flagged key is escalated to the operator once, accompanied by those ledger counts, as a decision row in the plan, and is not raised again while that decision stands.

A finding enters this register once a third investigation within fourteen days confirms it and no intervening plan has repaired its owner; the plan for that third investigation adds the row in its own pull request. A row is retired once a change repairs its owner and two subsequent fresh runs no longer exhibit it.

| key | finding | owner | on record |
| --- | --- | --- | --- |
| validity-saturated | Both arms usually pass. Determine whether code, qualitative judgement or neither still separates the work. | frozen exam | §1, validity and headroom |
| narrow-step | A step depends on a few tasks, one family or one writing session. Check sensitivity to their removal. | `src/kernel/compare.ts` | §7, paired differences |
| confirmation-on-choosing-tasks | The apparent gain weakens on work written after promotion. Separate a reversal from a smaller, inconclusive split. | `src/campaign/climb.ts` | §1, unseen transfer |
| floor-and-power | Too few nonzero differences remain for even unanimous wins to pass at the registered level. Separate draw size from ties and exclusions. | `src/kernel/compare.ts`, `src/kernel/compare.ts` | §1, task supply |
| limits-never-bind | Neither arm reached a resource limit. Check the nearest margins and report any difference in cost or time separately. | campaign setting | §3, operator decisions |
| aa-reads-nothing | Every A/A task tied. Check whether valid work was repeated, votes were available and the control had power. | `src/campaign/climb.ts` | §1, false-positive rate |
| step-inside-noise | The observed advantage is comparable to variation between repeats of the same harness. Identify the affected tasks and scoring route. | `src/kernel/compare.ts` | §7, A/A |
| qualitative-feedback | Held-out judgement distinguished passing answers. Did released practice, the Practice Auditor or an Examiner hint reveal a comparable distinction early enough to test? | `src/audit/practice.ts`, `src/builder/tools.ts` | §§3–4, feedback |
| practice-and-release | Practice reached the Builder too late, covered too little work or failed to transfer. Distinguish the three by revision and family. | `src/campaign/scheduler.ts`, `src/builder/tools.ts` | §§4–6, practice |
| instrument-authored | A check shares its author's assumptions. Verify admission separately from evidence that the check can catch an independent mistake. | Examiner and operator | Rule 10 |
| examiner-reads-reference | Later tasks reflect earlier outcomes. Examine the direction of adaptation and any hints before attributing independent transfer. | `src/examiner/record.ts`, `src/examiner/session.ts` | §1, isolation boundary |
| conditions-differ | Differences in model, runtime, inputs or load confound the intended comparison. Identify which pairs remain comparable. | `src/kernel/condition.ts` | §9, evidence |
