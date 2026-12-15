# Model families: Opus vs GPT synthesis and dual-family workflow

Anabasis keeps **one shared, model-neutral prompt and protocol surface** across model families (`Claude Opus 5.5` and `Codex GPT-6.2-sol`). Branching seat prompts per provider doubles prompt surface, decays whenever the next model generation arrives, and hides host contract defects behind provider-specific crutches.

The design target is **cross-family Pareto optimality**: every seat, prompt, or protocol edit should improve at least one family without regressing the other. Structural upstream fixes (clearer contracts, real OSS engine grounding, mechanical diagnostics, thread caps) usually achieve **zero loss** on both families; accept a small bounded trade-off (at most a few percent on one axis) only when a genuine regime conflict leaves no cleaner neutral mechanic.

## 1. Paired empirical baseline (`buffer`, `truss`, `jobstat`)

All counts below come directly from primary campaign logs (`data/runs/`) and paired `system-path-simulation` cuts across `#1388`–`#1415`. Every rate carries its denominator; `built` program adoption measures held-out solves calling at least one `.toolchain/bin/` executable.

| Domain & family (commit) | `baseStarter` valid | `builtSolver` valid | `g-1` reading (`val / obj` pts) | `g-1` `$/solve` (`old -> new`) | `g-1` turns (`old -> new`) | `g-1` A/A flips | Examiner wakes: tasks (`families`) | Builder practice & guide |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `buffer` Opus (`#1388`) | `108/157` (`69%`), `48` rej, `0` lim | `126/156` (`81%`), `30` rej | `17-0-1` `step` (`+7500 / +710`) | `$0.98 -> $0.16` (`-84%`) | `17 -> 4` (`-76%`) | `17%` | `20(7f)`, `27(10f)`, `27(9f)` | `26` solves, `$11.16`, `36–37L` |
| `buffer` Opus (`#1401`) | `70/81` (`86%`), `8` rej, `0` lim | `138/139` (`99%`), `0` rej | `14-0-2` `step` (`+3000 / +344`) | `$0.79 -> $0.17` (`-78%`) | `13 -> 6` (`-54%`) | `13%` | `14(5f)`, `18(3f)`, `21(3f)` | `10` solves, `$8.31`, `34–37L` |
| `buffer` GPT (`#1403`) | `46/47` (`98%`), `0` rej, `0` lim | `47/47` (`100%`), `0` rej | `1-0-14` `no-step` (`+500 / 0`, `14/15` DOA) | `$0.68 -> $0.55` (`-19%`) | `44 -> 35.5` (`-19%`) | `7%` | `6(6f)`, `7(7f)`, `4(4f)`, `4(4f)`, `2(2f)` | `3` solves, `$1.51`, `6L` |
| `buffer` GPT (`#1415` `g-1`) | `24/24` (`100%`), `0` rej, `0` lim | `24/24` (`100%`), `0` rej | `0-1-11` `no-step` (`0 / -3`, `draft:phreeqc` `4/4`) | `$0.66 -> $0.59` (`-11%`) | `39.3 -> 34` (`-13%`) | `0%` | `5(5f)`, `5(5f)` (`x-3` retired `11/12`) | `2` solves, `$0.68`, `6L` + `docs/` |
| `truss` Opus (`#1392`) | `37/51` (`73%`), `12` rej, `0` lim | `40/51` (`78%`), `9` rej | `14-4-0` `step` (`+2000 / +1634`) | `$1.79 -> $1.13` (`-37%`) | `31 -> 26` (`-16%`) | `44%` | `9(3f)`, `12(3f)`, `20(8f)` | `18` solves, `$11.22`, `45L` |
| `truss` GPT (`#1403`) | `33/34` (`97%`), `0` rej, `1` lim | `33/34` (`97%`), `0` rej, `1` lim | `10-2-0` `step` (`+500 / +910`, `p=0.0061`) | `$0.71 -> $0.55` (`-23%`) | `42 -> 34` (`-19%`) | `8%` | `6(6f)`, `4(4f)`, `6(6f)`, `4(4f)`, `2(2f)`, `3(3f)` | `4` solves, `$1.18`, `7L` |
| `jobstat` Opus (`#1388`) | `150/150` (`100%`), `0` rej | `142/150` (`95%`), `8` rej | `9-6-0` `no-step` (`-2000 / -4`) | `$0.33 -> $0.31` | `9 -> 8` | `0%` | `17(17f)`, `25(22f)`, `26(21f)` | `109` solves, `$12.79`, `47–53L` |
| `jobstat` GPT (`#1429`–`#1432`, `5` runs) | `96%–100%` (`34/37` rej = `check-defect`) | `96%–100%`, `28/28` (`100%`) CLI use | `0/5` promoted (`4` `exam`, `1` mid-`g-1`, ref `meanObj=0.731`) | `$1.32 -> $1.12` | `35 -> 30` | `0%` | `2–10` tasks/wake (`8/10` cloned in `v15`) | `2–4` solves, `$0.69–$1.50`, `5–7L` |
| `buffer` GPT (`#1432` `g-1` snapshot) | `24/26` (`92%`), `0` rej | `28/29` (`97%`) CLI use (`617` calls) | `1-0-13` interim (`0.697` vs `0.700`, `10/10` code ties) | `$1.10 -> $0.95` | `39 -> 34` | `0%` | `19` tasks (`14` families), `1` practice | `1` practice task, `$0.77`, `6L` |

Additional cross-family constants verified in the same logs:

- **Built CLI adoption is near-universal on both families:** Opus `138/139` (`99.3%`) on `buffer` `#1401`, `156/156` (`100%`) on `buffer` `#1388`, `50/51` (`98.0%`) on `truss` `#1392`; GPT `30/30` (`100%`) on `buffer` `#1403`, `21/21` (`100%`) on `buffer` `#1415`, `34/34` (`100%`) on `truss` `#1403`.
- **On-demand docs work cleanly when listed in the solver environment:** on `buffer` GPT `#1415`, solvers opened `.toolchain/docs/buffer-workbench.md` (`4.5 KB`) `23/23` times with `0` errors.
- **Economy per promotion diverges sharply by domain:** on `truss` `g-1`, GPT reached a confirmed-direction `10-2-0` (`p=0.0061`) promotion for `$40.33` (`8%` A/A flips) against Opus `$145.30` (`44%` A/A flips), while taking `~1.5–2×` longer wall clock per comparison due to `34–44` turn solves and `2–4` Examiner wakes per batch.

## 2. Behavioural differences by seat

### Draft (`d-1`)

- **Claude Opus 5.5:** fast single-session drafting (`20–25` turns, `$1.84–$2.51`). Strong at compact Python generator code; historically defaulted to self-written approximations unless OSS engine staging is explicit. Tripped on the undocumented `scores` record export shape in `jobstat` simulation (`2` tries wasted).
- **Codex GPT-6.2-sol:** cheaper and hyper-literal (`18–28` turns, `$0.59–$0.87`). Immediately discovers and stages real OSS engines under `.toolchain/bin/` (`PHREEQC 3.8.6` across `4/4` rows on `buffer` `#1415`; `OpenSees 3.8.0` across `7/7` checks in `truss` simulation). Exercises schema edges literally and exposes every ambiguous host contract (`from_file` `"text"`, `request.files` `base64`+`entries`, `runtime.tools.run({ files })`).

### Examiner (`x-*`)

- **Claude Opus 5.5:** writes parameterised multi-task generators yielding **`14–27` tasks/wake** (`2–7` tasks per family on `buffer`/`truss`). Clears `EXAMINE_BATCH = 20` and `poweredFloor = 15` in a single wake, but can collapse into narrow family concentration (`buffer` `#1401` `x-2`/`x-3`: `18` and `21` tasks across only `3` families).
- **Codex GPT-6.2-sol:** handcrafts bespoke single-instance families yielding **`2–7` tasks/wake** at **`1.0` tasks/family** (`100%` distinct families across every wake on `buffer` and `truss`) and lower cost per task (`$0.33–$0.58`). Needs `2–4` wakes per comparison and exposed `< poweredFloor` (`15`) admission friction when Builder triggered `compare` at `12` tasks.

### Builder (`b-*`)

- **Claude Opus 5.5:** iterates heavily (`10–109` practice solves, `$8.31–$12.79`), builds `2–7` CLIs, and writes structured **`32–53`-line** (`2.2–3.5 KB`) `BUILT_AGENTS.md` guides (`Programs`, `Workflow`, `Domain notes`). Failure mode: guide bloat (historical `150+` lines in `jobstat`) and prescriptive formatting rules.
- **Codex GPT-6.2-sol:** iterates sparsely (`2–4` practice solves, `$0.68–$1.51`), builds `2–3` focused CLIs, and writes terse **`5–7`-line** (`0.7–1.5 KB`) trigger-only `BUILT_AGENTS.md` guides while placing deep reference notes in `.toolchain/docs/*.md`. Failure mode: thin practice denominators (`< 2` solves/arm) that weaken paired practice readouts and can make unused-module warnings premature after `1` solve.

### Solver (`baseStarter` and `builtSolver`)

- **Claude Opus 5.5:** submits early (`6–17` turns on `buffer`/`jobstat`, `26–31` on `truss`), hits `0` turn-limit failures, and takes `rejected` failures when checks catch subtle slips (`69%–86%` starter validity on `buffer`/`truss`). Built harnesses deliver large validity jumps plus `54%–76%` turn reductions and `37%–84%` cost reductions — and Opus climbs on pure continuous objective once validity nears `100%` (`buffer` `#1401` `g-3`: `13-0-2`, `val=0 / obj=+930`).
- **Codex GPT-6.2-sol:** self-verifies exhaustively (`34–44` turns, `20–30 min`), writing ad-hoc compilers, MILPs, and local re-checkers from scratch. Achieves **`97%–100%` `baseStarter` validity** (`0` rejected across `214` held-out solves on `buffer` and `truss`, failing only on `turns-ended` near `50` turns) and **`0%–8%` A/A flips**. Built harnesses win cleanly when genuine combinatorial or nonlinear search headroom outruns 40-turn ad-hoc scripts (`truss` `#1403` `g-1`: `10-2-0`, `p=0.0061`), but tie when small tasks have an exact global optimum reachable in `40` turns (`buffer` `g-1`: `1-0-14` pre-`#1406`; `0-1-11` even on `PHREEQC`, where `x-3` immediately retired `11/12` saturated tasks).

### Auditor, Draft Audit, and simulation runtime

- **Mechanical host notes drive both families:** Opus followed `3/3` `[unprobed:*]` leads in `jobstat` simulation; GPT literally grepped `[(flat|unprobed|deliverable):` in `jobstat` and caught `5` `vacuous-pass` defects (`$0.27–$0.72` total referee spend per campaign).
- **Simulation seam asymmetry:** Claude supports mid-session `--fork-from <session> --at-turn <k>` and summarised thinking (`claude-sessions/`); Codex supports session-boundary `--before <session>` cuts (`live-seat.ts` refuses `--fork-from` on Codex) and tool traces without thinking blocks.

## 3. How the two families synthesise each other (design rules)

Each family catches a failure class the other masks:

1. **GPT stress-tests exam headroom for Opus.** Exams that rely on coding slips rather than genuine search/modelling difficulty look healthy on Opus `g-1` (`69%–86%` starter validity) yet collapse to `0-1-11` / `1-0-14` DOA ties on GPT — and then saturate Opus anyway on Promo 2 once Opus builds an LP/solver tool. Raising structural search scale (combinatorial, nonlinear, or multi-stage coupling like `truss`) lifts headroom for **GPT on `g-1` and Opus on Promotions `2–5`**.
2. **GPT fuzzes host contracts for Opus.** Literal schema interpretation on GPT exposes latent contract bugs (`#1406`, `#1415`) that otherwise cause silent retries or rare failures on Opus.
3. **Opus stress-tests harness safety and short-horizon clarity for GPT.** Early-submitting `6–17`-turn Opus solvers turn brittle CLIs, rounding hazards, or buried caveats directly into `rejected` answers (`jobstat` `#1388`: `8` built rejections vs `0` starter rejections) that a `40`-turn GPT solver quietly patches around in bash.
4. **Opus stress-tests family diversity; GPT stress-tests multi-wake pacing.** Keep `familyConcentration` diagnostics (catches Opus generator collapse) alongside clean multi-wake supply accumulation toward `poweredFloor` (supports GPT's `2–7` bespoke tasks/wake).

Resulting model-neutral guardrails for future edits:

- **Never tighten `turns` below `50`** based on Opus medians (`6–31` turns); GPT sits at `34–44` median turns and hits `turns-ended` near `50`.
- **Never judge exam headroom from binary validity alone.** Near-`100%` validity on GPT is healthy when continuous/combinatorial objective headroom stays alive (`truss` `10-2-0`); near-`100%` validity plus exact objective ties (`buffer` `g-1`) signals an undersized problem regime for both families.
- **Keep `BUILT_AGENTS.md` lean and trigger-driven, backed by `.toolchain/docs/`.** Critical failure-prevention invariants stay concise in `BUILT_AGENTS.md` (protecting short-horizon Opus solvers), while detailed specs live in host-listed `.toolchain/docs/` (matching GPT and curbing Opus guide bloat).
- **Prefer prebuilt wheels / `uv` / relocatable wrappers** (`$(dirname "$0")`) over compiling C/C++ from source inside `d-1`, keeping draft sessions fast on both families.
- **Never branch seat prompts by provider.** If a finding looks provider-specific, trace it upstream until it expresses a neutral contract, measurement, or grounding fix.
- **Keep Google and Pi OAuth clients separate.** Never reuse Pi's `google-ai-ultra` OAuth client (`PI_GOOGLE_AI_ULTRA_CLIENT` or `~/.pi/agent/auth.json`) inside Anabasis; run Google seats through unmodified `agy` or `GEMINI_API_KEY`.

## 4. Pareto audit and Opus predictions for `#1405`–`#1415`

Because `#1405`–`#1415` were simulated and first exercised live on `GPT-6.2-sol` while Claude quota was capped, every behavioural claim on Opus stays at `predicted` (`AGENTS.md` §9) until verified when Claude headroom reopens.

| PRs | Change | Pareto verdict | Predicted Opus behaviour & backfire watch | Falsifier (overturns zero-loss claim) |
| --- | --- | --- | --- | --- |
| `#1406` | `scores` export record shape; `.toolchain/bin/<engine>` OSS grounding; `draft:` provenance | **Pareto-positive** (`scores` already bit Opus in `jobstat` sim) | Opus exports `scores` on try `1` and stages real OSS packages (`uv`/wheels). **Watch:** compiling C/C++ engines from source inside `d-1` could burn extra turns or a retry on Opus's `20–25`-turn cadence. | Paired Opus `d-1` (`v0.15.0` vs `#1415`) fails to freeze, exceeds `2` audit passes, or exceeds `2×` draft spend vs `v0.15.0`. |
| `#1407` | OSS-wrapped Builder harness; lean non-prescriptive `BUILT_AGENTS.md`; unused `.toolchain/lib/` check | **Pareto-positive** (cuts Opus bloat; matches GPT) | Opus shrinks `BUILT_AGENTS.md` (`34–53L` -> `15–25L` + `.toolchain/docs/`). **Watch:** moving critical domain edge-case notes out of `BUILT_AGENTS.md` could raise rejections if `6–12`-turn Opus solvers skip `.toolchain/docs/`. Follow-up: fix `unusedLibModules` transitive-import false positives so neither Builder prunes helper modules imported only by `.toolchain/bin/*` or sibling lib files. | Opus `built` validity drops `< 95%` on `buffer` (baseline `99%`) or `< 75%` on `truss` (baseline `78%`) with `0` `.toolchain/docs/` reads in failing traces, or Builder deletes an active helper module solely from `unusedLibModules`. |
| `#1408` | `.toolchain/docs/` solver wiring; `check_harness` doc/failed-call usage; `Items vs reference:`; `failedCallPreviews`; `carried` | **Strictly Pareto-positive** (`0%` loss; pure observability) | Even higher leverage on Opus (`10–109` practice solves give rich denominators for `Items vs reference:` and unused-doc checks). | Any `.toolchain/docs/` `ENOENT`/sandbox read error. |
| `#1409` | Sandbox BLAS/OpenMP `*_NUM_THREADS=1`; `$0` `[deliverable:*]` Draft Auditor notes; `referenceTrace` deliverable counts | **Pareto-positive, partial on load** (`0%` loss; cuts single-solve BLAS contention `-11%` to `-22%`, but does not cap multi-process subshells / `ProcessPoolExecutor`) | Cuts Opus BLAS thread overhead without hurting single-solve speed. **Watch:** live `buffer` GPT `#1415` still peaked at `39.71/8` load from explicit subshell / `ProcessPoolExecutor` fan-out under `concurrency: 4`, so multi-process CPU containment remains a shared follow-up for both families. | Opus single-solve wall time rises `> 1.3×` baseline on `buffer`/`truss`. |
| `#1415` | Raw UTF-8 `from_file` `"text"`; explicit `request.files` (`base64`+`entries`) & `tools.run({ files })`; `delivered files: none` | **Strictly Pareto-positive** (`0%` loss; pure host bugfixes) | Eliminates silent `.xlsx`/`.docx` `entries` traps in `jobstat` drafts and wasted `read_trace(file="answer.json")` calls on JSON-only domains. | Any contract regression in `draft`, `verify`, or `builder` suites. |
| Overhaul C1–C6 | `TIE_BREAK_STEP = 0.002`, code-saturation truth, full-blocking reuse; one-shot opening practice return & `familyConcentration` (keeping `SIZE.tasks = 20`); machine-vs-judge format boundary, `+5%` jitter probe, `-3.5 KB` prompt diet; `$ANA_HARNESS_DOCS`, clean-`PYTHONPATH` CLI smoke, `lib/` coupling; Codex `360 s` stream timeout, post-tool `rest()` preserving Claude `--fork-from`; dual-family `runs bench` & WRI reader fixes | **Strictly Pareto-positive** (`0` provider branches; verified by Dec Opus + Codex wave replays) | Exposes Opus `jobstat` `0.99+` code saturation honestly; cures `3`-family generator collapse while keeping `20`-task power; protects `6–17`-turn Opus solvers via clean-`PYTHONPATH` smoke and concise failure-prevention `BUILT_AGENTS.md`; preserves Opus `[unprobed:*]` sensitivity leads and Claude `--fork-from` turn alignment. | Queued Mode B cut once Claude auth reopens: paired Opus `buffer` + `jobstat` shows `< 95%` built validity on `buffer` (`0` doc reads), `> 2` `d-1` audit passes, `> 2×` `b-1` spend, or any `trace-forks` regression. |

## 5. Dual-family testing, triage, and propagation workflow

Reuse existing owners (`design-and-seats`, `system-path-simulation`, `run-improvement-campaign`) with two operating modes and zero extra agents.

### Mode A: Simultaneous dual-family testing and triage (ideal)

Whenever both Claude and Codex have quota headroom, evaluate substantive seat, prompt, or campaign overhauls **on both families at the same commit**:

1. **Paired run or simulation:** Launch one Claude and one Codex `--ablation` (or paired `live-seat.ts` cuts) at the same commit on one shared domain (`buffer`, `truss`, or `jobstat`).
2. **Joint WRI triage:** Run `wri2p2.ts` across both logs and classify each finding before editing:
   - **Shared structural defect** (wall, contract, billing, scheduler, thread contention) -> fix upstream at the single owner.
   - **Single-family-exposed latent defect** (GPT schema/DOA trap; Opus fragile CLI or family collapse) -> fix structurally so both families benefit.
   - **Genuine behavioural divergence** (wake throughput vs generator density; turn horizon vs early submit) -> resolve via neutral host mechanics, never provider-branched prompts.
3. **Dual-family Keep-or-Revert parity and release advisory:** A PR keeps only if it improves at least one family on its target factor and trips no hard revert trigger (`run-improvement-campaign` §4) on the other family. Tagged releases (`bun run land -- <top> --merge --tag vX.Y.Z [--proof <run>]...`) print an advisory release-proof summary against the recommended dual-family bar (`claude` and `openai-codex`, `0` A/A false steps, `0` reverts, `0` unadmitted instruments; patch `>= 1` confirmed promo/family, minor `>= 2` confirmed promos/family) without blocking operator judgement.

### Mode B: Asymmetric propagation (intermediate draft PRs when one family is quota-capped)

When only Family A has active headroom during development (explicitly noting missing Family-B coverage before tagging):

1. **Neutrality gate before PR:** Confirm the edit introduces no provider branch or Family-A prompt crutch and fixes a structural contract, grounding, or diagnostic owner.
2. **Pre-registered Family-B prediction:** Record a short **Cross-family propagation** block in the simulation or run prediction ledger citing §2–§3 above: what transfers automatically, the strongest Family-B backfire risk, and the overturning count.
3. **Honest evidence rung (`AGENTS.md` §9):** State claims as `exercised live on <Family A>; predicted on <Family B>` — never as cross-family proved — until a bounded Family-B cut (`live-seat.ts` or fresh `--ablation`) runs once Family-B quota opens.
4. **Backtrack on reopen:** Run the queued Family-B verification cut first when quota returns, update §1 and §4 here with empirical outcomes, and apply Mode A Keep-or-Revert parity before a big release.
