---
name: run-improvement-campaign
description: "Use when running autonomous improvement cycles (the Super Loop), choosing 1 to 2 urgent compartment overhauls before each ablation, reverting regressions cleanly, interpreting promotions or stalled runs, or planning the next fork. Owns the backend-agnostic autonomous state machine (shared by Claude Code and Antigravity), pre-ablation baseline locking, hard keep-or-revert and domain circuit-breaker bars, urgency-ranked 1 to 2 compartment overhauls (`commit-r` + `system-path-simulation`), `--ablation` launch cadence, and `scripts/wri2p2.ts`. `AGENTS.md` section 3 owns operator decisions."
---

# Run improvement campaign (the Super Loop)

Autonomous cycle that turns every completed ablation into either a **clean revert** or **1 to 2 urgent compartment overhauls**, proved before spend and evaluated on a fresh `--ablation` fork:

```text
ablation rests (2 promos or 4 comps) → 6-lane WRI & vet → keep-or-revert verdict
  → pick 1–2 urgent compartments → commit-r overhaul(s) + simulate → stacked PR(s)
  → lock baseline & predictions → fork fresh --ablation → repeat (stop only at AGENTS.md §3)
```

Only a fresh campaign opened from a prompt at one unchanged commit is valid climb evidence (`AGENTS.md` §10).

## 1. Shared stateless state (Claude Code and Antigravity parity)

Never copy live run counts, open PRs, or external scores into a hand-maintained narrative file (`cycle.md` and `run-queue.md` are retired). Derive truth directly from `.ana/d2/*/log.jsonl`, `gh pr list`, `wri2p2.ts due`, and `data/bench/jobbench/scored/`.

Both Claude Code and Antigravity (interactive or headless detached wakes) share three small files under `.ana/wri/`:

1. **`.ana/wri/ACTIVE.md`** (`<= 30` lines): verbatim operator authorisation + date, active concurrency cap, and current session claim so Claude Code and Antigravity sessions hand off without copy-paste. Gate and pause overrides live strictly in `deviations.md` (`| pause:<run> | <reason> |`, `| <step> | <reason> |`), the single owner read by `wri2p2.ts`.
2. **`.ana/wri/predictions/<run>.md`**: one file per run (`6–12` count-based rows: `| id | PR | group | claim | refuted if | outcome |`). Record `Log events at resolution: <n>` at the bottom and update the `outcome` column in place on pause or end (`confirmed` | `refuted` | `not-observed` | `pending`; resolve every non-`outside` `pending` row once stopped). Legacy `outcomes-<run>.md` remains readable.
3. **`.ana/wri/<YYYY-MM-DD>-<slug>/plan.md`** (beside `lanes/`, `synthesis.md`, and `vetting.md`): Baseline Lock, Keep-or-Revert verdict on prior PR(s), `1` or `2` target compartments with simulation tier, `## Not done`, `## Intentionally opposed`, and `Pull request: #N` / `Pull requests: #A, #B` / `Pull request: none — <reason>`.

**Detached wakes:** Any wake that must survive session close starts **stateless from disk** (reads `.ana/wri/ACTIVE.md` + `wri2p2.ts due`, executes one authorised non-§3 step, updates the ledger, and exits). Never rely on resuming a desktop UI chat UUID from a detached hook, never poll on wall-clock intervals (`30m`/`90m`/`2h`), and never set a short print timeout that kills synthesis mid-run. Stop strictly at `AGENTS.md` §3 (landing, tagging, mid-flight stops, unnamed paid runs, blind labels, solver inputs, or new cycles require fresh operator authorisation — write a short decision block in `.ana/wri/ACTIVE.md` and notify the operator).

## 2. Cadence, triggers, and the domain circuit breaker

- **Default launch cadence (`--ablation`):** Always launch fresh evaluation runs with `--ablation`:
  ```sh
  bun run runs fresh <pack> --ablation --at <commit> --as forkedPR<N> --yes
  ```
  The campaign controller enforces the pause internally (surviving SSH drops, session closes, and keeper restarts): it writes a clean `pause` (`after: "ablation"`) after **2 confirmed promotions** (once the owed starter read settles) or **4 comparisons**, whichever comes first (across 14 `jobstat` campaigns, every second promotion landed by comparison 4 and only `1/7` stepped at comparisons 5–7), waking `until.ts` and surfacing immediately in `wri2p2.ts due` (`step: open · ablation pause`). Continuing past the cadence requires named prediction ids recorded in `deviations.md` (resume with `runs continue <name> --yes`). See [decision-points](../decision-points/SKILL.md) for long-run exceptions and release proof bars.
- **Domain circuit breaker (stop burning compute on dead domains):** When **`>= 2` consecutive finished or ablation-paused runs** (ordered by opening time, excluding `environment`/`exam` aborts) with **`>= 6` combined comparisons** finish at **`0` promotions** on the same domain, `wri2p2.ts due` raises `breaker · <domain>` (counterfactual archive check: halting `jobstat` after two `0`-promo runs would have saved `~$1,170` and `37` active hours during a `0/23` streak). **Halt further launches on that domain.** Forbid incremental host patches until either (a) a structural compartment overhaul (`commit-r`) targeting the verified binding constraint passes a bounded live micro-simulation first, or (b) the operator decides a §3 pack, prompt, or evaluator change.
- **Outside reads (`jobstat`):** Keep at least one slot on `jobstat` unless its domain circuit breaker is tripped. Whenever a `jobstat` run rests with `>= 1` retained promotion and no scored file in `data/bench/jobbench/scored/`, queue one native `runs bench <run>` read immediately ([references/outside.md](references/outside.md), [regression-evals-analyzer](../regression-evals-analyzer/SKILL.md)). Zero-promotion runs require no `outside-reads.md` row.

## 3. WRI2P2 investigation and adversarial vetting

```sh
bun .claude/skills/run-improvement-campaign/scripts/wri2p2.ts due [--days 2]
bun .claude/skills/run-improvement-campaign/scripts/wri2p2.ts open <name>[,<peer>]
bun .claude/skills/run-improvement-campaign/scripts/wri2p2.ts next <dir>
bun .claude/skills/run-improvement-campaign/scripts/wri2p2.ts ledger <dir>
```

1. **Rest and resolve:** Wait for the active comparison or owed starter read to finish, then resolve `.ana/wri/predictions/<run>.md` in place at the stopped log's event count.
2. **6-lane WRI:** Run `wri2p2.ts open <run>[,<peer>]` (opening paired ablation arms as equals) and follow [whole-run-investigation](../whole-run-investigation/SKILL.md) through the **6 orthogonal lanes**, `wri.ts record` (cross-run backtrack, trends, tables, starter reads, findings ledger), `collect`, and `synthesis.md`. On promoted `jobstat` runs, hold `synthesis` until `wri regressions --log <run>` exits `0` (or `outside-reads.md` records `skipped`/faulted).
3. **Adversarial vet (`vetting.md`, `vettingFaults === 0`):** Backtrack every prediction id first, then try to refute every synthesis claim against `git log <run-commit>..HEAD`, the A/A and single-rollout noise floor, and subtraction before addition (`AGENTS.md` rule 13).

## 4. Fearless Keep-or-Revert protocol (run BEFORE planning new work)

Every ablation wave starts with a **Baseline Lock** in `plan.md`: baseline commit SHA, `measure.py` prod/test nonblank lines, and matched-domain reference counts (`promos/comp`, `written-after` confirmation and win share, `firstComparisonDoa`, validity room, draft wall/audits, powered A/A, `$/comp`, active `h/promo`, and JobBench `bareSolver` delta).

Before writing a single line of new code after an ablation WRI, evaluate each tested overhaul PR against **precondition-free hard revert bars** (unmet adoption precondition = **FAIL / REVERT**, never an exemption via `not-observed`):

| Axis | Hard **REVERT** trigger on the tested PR |
| --- | --- |
| **No upside / bloat** | No measured gain on its target factor, OR neutral outcome with `> +50` net production lines added. |
| **Climb** | Drops `promos/comp` below baseline on a climbing domain, hits `0/4` where baseline climbs `>= 50%`, or `> 2x` slower to promotion 1 with no transfer gain. |
| **Transfer & wall** | `written-after` starter revert (`< 60%` win share) where baseline confirmed `>= 75%`, any Rule 3 wall leak, or a powered A/A false step caused by a scoring/draw change. |
| **Supply & draft** | `exam` abort (`0` freeze), draft-audit deadlock, `< poweredFloor` (`15`) draws caused by batch sizing, `publicInput` packaging break, or `firstComparisonDoa` rising `> +15 pp`. |
| **Economy** | `$/comp` or active `h/comp` rising `> 1.5x` baseline (e.g. a packaging regression that drove `4–6x` spend/comparison). |
| **External signal (no auto-revert)** | JobBench dropping `> 15` pts below baseline or below the pooled one-sided 10% `bareSolver` prediction bound triggers a second rollout, `comparison-review`, or operator decision — never an automatic revert on a single eight-task pair (`AGENTS.md` rule 6). |

**Revert vs patch-forward rule:**
- **No primary-metric win (neutral or worse):** **REVERT CLEANLY.** Patching forward on a mechanism that failed to prove upside is forbidden.
- **Verified win + isolated `< 30`-line edge bug inside one compartment:** patch forward on that compartment PR and re-verify model-free.
- **Orthogonal pre-existing host bug** (e.g. provider model pin): fix on the baseline first, then re-evaluate the overhaul cleanly.

**Stack-safe revert mechanics (keep open stacks `<= 12` PRs; consolidate and request operator landing before starting the next wave; never edit another session's PR or merge without operator approval per `AGENTS.md` §11):**
1. **Unpinned top** (no `run/<sha>` tag, e.g. caught by pre-launch simulation): `git rebase --onto <baseline>` and close your failed draft PR with the refuting receipt.
2. **Pinned top** (`run/<sha>` tag exists, `0` PRs above it): leave the tagged commit immutable on its closed branch, close your failed draft PR as `reverted-by-ablation`, and fork the next cycle directly from `<baseline>`. Never stack repairs on a failed pinned top PR.
3. **Pinned mid-stack** (`>= 1` valid PRs stacked above it): open one atomic top-level revert draft PR (`git revert --no-commit <bad-sha>`, verifying net production lines return `<= 0` and `bun run gate` + `land --sanitize` pass); `consolidate-stack` annihilates the pair cleanly before operator merge.

## 5. Urgency triage: 1 to 2 compartment overhauls before each ablation

Assign every confirmed non-§3 finding from `vetting.md` to its owning compartment (`Examiner/Supply`, `Draft Audit`, `Scheduler/Draw`, `Builder/Practice`, `Verifier/Sandbox`, `Auditor/Judge`, `Runs/Fleet`, `WRI`) and rank by highest tier present (tie-break by measured dollars or active hours lost per promotion):

| Tier | Failure class | Concrete signal | Action |
| --- | --- | --- | --- |
| **U0 — Measurement / Wall** | Rule 3 leak, practised scoring, verifier/judge corruption, packaging overflow, billing error `> 2%` | Any `I0` finding or reading flip | Fix immediately (`commit-r`) |
| **U1 — Blocking Slop & Deadlocks** | Loops, deadlocks, split/zero-yield wakes, `> 2` draft audits, compare bounces, sticky model drift | `>= 15%` wasted wall/spend or `exam`/`environment` abort | Strip slop / rewrite owner (`commit-r`, prefer net-negative LOC) |
| **U2 — Climb / Supply / Transfer** | Post-promo DOA `> 30%`, saturated redraws `> 10%`, validity saturation `> 95%`, `written-after` collapse, `runs bench` drag | Highest `$/promo` or untied loss in `synthesis.md` | Overhaul binding compartment (`commit-r`) |
| **U3 — Hygiene / Readers** | Non-blocking CLI or WRI reader bugs | `I2`/`I3` non-blocking | Separate small PR; never bundle inside a `U0`–`U2` overhaul commit |

**Recurrence escalation:** If the same finding or prediction fails across **`>= 2` consecutive fresh runs**, forbid another local prompt tweak; run a full compartment rewrite via [commit-r](../commit-r/SKILL.md), revert the offending component, or escalate a §3 bound.

**1 vs 2 compartment rule (hard cap = 2; never 3–4 entangled compartments in one PR):**
- Default to **1** top-ranked compartment overhaul (`commit-r` for structural rewrites; surgical edit + `/simplify` for `< 30`-line fixes).
- Ship **2** compartment overhauls before one ablation ONLY when all three hold:
  1. **Disjoint production files** (zero merge or revert entanglement).
  2. **Disjoint observable metrics and keep-or-revert bars**, tagged `#A` vs `#B` in `.ana/wri/predictions/<run>.md`.
  3. **At most 1 speculative seat-prompt experiment** (pair 1–2 structural/slop overhauls, or 1 structural overhaul + 1 speculative seat lever; never 2 speculative seat-prompt experiments in one ablation).
- **One stacked PR per compartment** (`PR #A`, then `PR #B`), named in `plan.md` as `Pull requests: #A, #B`. If `#B` fails its keep-bar while `#A` wins, `#B` reverts cleanly at the stack top without touching `#A`.

Walk [references/stack-contracts.md](references/stack-contracts.md) before locking `plan.md` so cross-seam breaks are repaired at their earliest owning boundary. If `U0`–`U2` are empty, close cleanly with `Pull request: none — <reason>` rather than inventing churn.

## 6. Pre-ablation simulation gate and fresh launch

Prove every behavioural change via [system-path-simulation](../system-path-simulation/SKILL.md) before launching a full `$150+` `--ablation` campaign:

| Change class | Mandatory `$0` model-free gate | Adversarial walkthrough | Bounded live-seed sim (operator-approved) |
| --- | --- | --- | --- |
| **`U3` reader / refold** | `runs replay`, `promotion-tuner` replay, `bun run gate` | Skip | Skip |
| **`U0`/`U1` host / scheduler / packaging** | Real-input archive oracle (`data/runs/`), counterfactual failing-log replay, `runs rehearse`, wall tests, `mutation-testing/scripts/mutate.ts` | Mandatory for multi-file overhauls | Optional |
| **Iterative / adversarial model loop (`draft-audit`, `examiner`, `builder`)** | All of the above + `live-seat.ts prompt` diff | Mandatory | **Recommend 1–2 seeded angles (`--before d-1` / `--before x-2`, `<= $15–$50`) before full campaign spend** |

After passing simulation, run `bun run land -- <top> --sanitize`, dry-run `runs fresh <pack> --ablation --as forkedPR<top>`, write `.ana/wri/predictions/<run>.md` with precondition-free keep-or-revert rows (`#A`, `#B`), launch with `--ablation --yes` (only under explicit operator cycle or per-run approval per `AGENTS.md` §3, §10), and arm an event-driven wake (`until.ts` + detached smart hook).

## 7. Reporting and milestone walk

Report Supply plus the four factors (`AGENTS.md` §1) at pass open and close: **Climb** (`runs view`, `close.ts` "Promotions"), **Honesty** (`noise`, `close.ts` false-promotion risk), **Supply** (`task.gate`, `comparisonFloor`), **Verdicts** (`settle.ts`), and **Economy** (`close.ts` "Work and spend", `promotionCosts`). On stalls (spend without milestone progress M0 `campaign.opened` → M1 `contract.frozen` → M2 `task.gate` → M3 `comparison.reported` → M4 `step` → M5 `harness.promoted` → M6 `written-after` confirmation → M7 `campaign.ended`), walk [references/stack-contracts.md](references/stack-contracts.md) and fix the earliest broken seam.

## Related skills

- Lifecycle policy, long runs, eviction, and release proof bars: [decision-points](../decision-points/SKILL.md)
- Host lifecycle commands (`fresh`, `pause`, `stop`, `bench`): [run-management](../run-management/SKILL.md)
- 6-lane WRI procedure, vetting, and synthesis: [whole-run-investigation](../whole-run-investigation/SKILL.md)
- External benchmark regressions and `runs bench`: [regression-evals-analyzer](../regression-evals-analyzer/SKILL.md)
- Compartment rewrites and mutation oracles: [commit-r](../commit-r/SKILL.md)
- Pre-spend replays, walkthroughs, and live-seed sims: [system-path-simulation](../system-path-simulation/SKILL.md)
- Stacking, consolidating, and landing PRs: [stack-pr](../stack-pr/SKILL.md), [consolidate-stack](../consolidate-stack/SKILL.md)
- Cohort tables, replays, and claims: [promotion-tuner](../promotion-tuner/SKILL.md), [attribution-and-proof](../attribution-and-proof/SKILL.md)
