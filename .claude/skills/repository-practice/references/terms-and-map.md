# 14. Terms and map

Expands `AGENTS.md` §14 (held-out task, practice task, valid answer, reference harness, round).

## Terms

| Term | Meaning |
| --- | --- |
| Campaign | Full run for one domain query: domain, contract, check program, log |
| Contract / Check / Instrument | Public numbered rules & answer format / hidden rule checker / external pinned domain tool (rule 10) |
| Control / Known valid answer | Ground-truth validation answer (minimal valid answer is one per task) / any logged valid answer incl. `task.feasible` |
| Rejection / Task admission | Failed check(s): `solver-fail` vs `check-defect` / host gate decision (`task.gate`) |
| Embedded A/A control / Replicate variance | Reference harness vs itself across time-mirrored halves (empirical Type I false-positive check; persisted under JSON key `noise`) / disagreement across repeat solves of the same harness on one task (`flips`, replicate spread) |
| Starter read / Programs ablation | Starter vs reference harness on new tasks, in older logs only (`starterReads`) / Starter + candidate programs (`programs-of:<digest>`) |
| Answer probe / OS sandbox | Auditor check replay on perturbed answer (`src/audit/`; logs retain historical `referee.*` event kinds for archive compatibility) / OS sandbox (`src/sandbox/`) & startup `probeSandbox` |
| Deadline / Patience | Wall-clock timeout (`wallSeconds`) / comparisons without a step (`stopRule`) & Examiner sessions without a usable task (`idleSessions`) in a row |
| Hand label | Human label: rejection (`solver-fail` / `check-defect` / `unclear`) or pass (`sound`/`wrong`/`unclear`) |
| Built Harness / Checkpoint | Builder-edited directory (`harness/`); frozen snapshot in `src/builder/store.ts` logged as `build.checkpoint` (`resolveCheckpoint`) |
| System | Two states of the solver (§3): `baseStarter` === `bareSolver` (`src/harness/starter.ts`: raw `pi-durable` with its coding tools, no guide and no programs; with the Builder's `HARNESS.md` it is the Starter Pack), and `builtSolver` (the Builder's harness, promoted when it beats the reference harness) |
| Comparison / Significant (`step`) | Paired held-out evaluation (standalone = no Builder session) / clearing the registered one-sided test, sign or signed ranks (`isSignificant`) |
| Setting / Condition / Trace | Fixed run parameters (§6) / content-addressed full solve parameters (§5) / logged agent turns & calls |

**Sed**: copy upstream source verbatim (preserving identifiers/messages), cite path & commit, change only what repo rules strictly require, and document every local edit.

## Source map

```text
src/meta/       runtime wrappers (HABITS.md 12.8)
src/kernel/     log, verifier (`verify.ts`, `check-child.py`), scoring (`compare.ts`), points, folds
src/sandbox/    OS sandboxing (Seatbelt on macOS, Bubblewrap on Linux, sandbox-root)
src/agent/      agent session runner (`runAgent`, `AgentSpec`, `AgentRun`) and backends
src/audit/      Auditor (`auditor.ts`, `batch.ts`, `draft-audit.ts`, `practice-audit.ts`, `judge.ts`, `agreement.ts`, `probe.ts`)
src/tools/      command (`runSandboxed`), coding (pi tools), answer (submit)
src/harness/    starter harness, open, shim
src/solver/     Solver prompt and one solve (`run.ts`)
src/builder/    Builder session, tools, checkpoint `store.ts`
src/examiner/   draft, `prompt.ts`, `record.ts` (`taskHistory`), shell (sandboxed Examiner home)
src/campaign/   `scheduler.ts` (`nextAction`), `opening.ts`, `round.ts`, `comparison.ts`, `admission.ts`, `climb.ts`, `summary.ts`
tools/eval/     accept, examine, draft
tools/campaign/ campaign commands, solve queue (host)
tools/runs/     registry, `summary.ts`, receipts, logins, hosts
tools/runtime/  test, lint, commit check, gate, pre-push, land, moments
tools/wri/      investigation readers, lanes, debrief
tools/oxlint/   lint plugin, simplify census, HABITS.md
tools/loc/      size and layer policy
tools/secrets/  secret scan
vendor/         upstream copies with provenance
packages/ui/    loopback fold server (src/server), four panes (src/views); DESIGN.md
studies/        standalone studies (studies/README.md)
.claude/skills/ procedures & scripts; main/ = shared library (cli, logs, runs, stats)
```
