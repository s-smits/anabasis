Read this reference to understand what a campaign launch authorises and how a harness is constructed.
It expands `AGENTS.md` section 3.

## 3. The seats

### What waits for the operator

Seven decisions remain with the operator because an external authority outside the optimisation loop
must fix the evaluation exam, authorise expenditure, and own irreversible actions; the operator
never authors the exam itself. Launching an unattended campaign pre-authorises four of these
decisions for that campaign so it can run to a typed ending: freezing a fault-free exam
(`accept.ts --freeze`), admitting checks computed by their author (`--admit-authored`), admitting
judged rubric items when a first-party reviewer is configured (`accept.ts --admit-judge`), and
promoting the harness selected by the promotion rule. These grants are
owned by `make` in `tools/campaign/harness-builder.ts` and `planOf` in `src/campaign/opening.ts`. Passing `--hitl` revokes these grants until `--no-hitl` is
passed. Any other fault, as well as continuing past the stop rule, requires explicit operator
approval on each occasion (`--despite`, a raised `--patience`). Approval covers only what it explicitly
names (`"keep going"` grants none; a cycle grant covers runs, pauses, and stack patches). Host
messages say `"a person"` only for these seven decisions.

### The harness

The Builder installs executables in `.toolchain/bin/` (on `PATH`, listed in `<harness_toolkit>` at zero per-turn schema cost) and importable libraries in `.toolchain/lib/` (via `.toolchain/env.sh`), backed by a lean `agent/BUILT_AGENTS.md`. Custom native tool declarations in `agent/tools-spec.json` (`tools: [...]`) are retired and refused by `openHarness`; `agent/tools-spec.json` (when present, with `"tools": []`) retains `presets` selection only, defaulting to the four coding tools. `HARNESS.md` shows a complete library, CLI, and guide example. The guide and spec must be regular files in `agent/`.
The harness digest excludes `__pycache__` and compiled bytecode
(`src/meta/bundle-layout.ts`); any other modification produces a distinct harness identity, so
solves recorded under a previous digest do not carry over. Two solver states exist: `bareSolver` === `baseStarter` (`src/harness/starter.ts`, `writeStarter`: the raw `pi-durable` agent with its four coding tools and no operating guide or programs; paired with Builder-only `HARNESS.md` it forms the Starter Pack), and `builtSolver` (promoted candidates). Inside a campaign each candidate meets the latest promoted harness (or the starter before any promotion, `opponentOf`). Outside, a harness is measured against `bareSolver`.

Increasing the per-solve compute budget narrows the measurable gap between a built harness and the
starter, because the solver under the starter has more turns to reconstruct domain tooling on its
own (section 7, "The budget").
