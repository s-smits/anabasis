---
name: run-improvement-campaign
description: "Run autonomous Super Loop cycles (`wri2p2.ts`): `--ablation` cadence, lifecycle/eviction/proof bars, domain circuit breaker, keep-or-revert, 1–2 compartment overhauls, and fresh forks."
---

# Run improvement campaign (the Super Loop)

Autonomous cycle turning every completed ablation into either a **clean revert** or **1 to 2 urgent compartment overhauls**, proved before spend and evaluated on a fresh `--ablation` fork:

```text
ablation rests (2 promos or 4 comps) → 6-lane WRI & vet → keep-or-revert verdict
  → pick 1–2 urgent compartments → commit-r overhaul(s) + simulate → stacked PR(s)
  → lock baseline & predictions → fork fresh --ablation → repeat (stop only at AGENTS.md §3)
```

Only a fresh campaign opened from a prompt at one unchanged commit is valid climb evidence (`AGENTS.md` §10). Detailed lifecycle thresholds, eviction order, decision-recovery commands, and release proof bars live in [references/lifecycle-policy.md](references/lifecycle-policy.md) and [references/decision-record.md](references/decision-record.md).

## 1. Shared stateless state (Claude Code and Antigravity parity)

Derive truth directly from `.ana/d2/*/log.jsonl`, `gh pr list`, `wri2p2.ts due`, and `data/bench/jobbench/scored/` rather than hand-maintained status logs. Both backends share three small files under `.ana/wri/`:

1. **`.ana/wri/ACTIVE.md`** (`<= 30` lines): verbatim operator authorisation + date, active concurrency cap, and current session claim. Gate and pause overrides live strictly in `deviations.md` (`| pause:<run> | <reason> |`, `| <step> | <reason> |`), read by `wri2p2.ts`.
2. **`.ana/wri/predictions/<run>.md`**: `6–12` count-based rows (`| id | PR | group | claim | refuted if | outcome |`) plus `Log events at resolution: <n>` at the bottom. Update `outcome` in place on pause or end (`confirmed` | `refuted` | `not-observed` | `pending`; resolve every non-`outside` `pending` row once stopped).
3. **`.ana/wri/<YYYY-MM-DD>-<slug>/plan.md`** (beside `lanes/`, `synthesis.md`, and `vetting.md`): Baseline Lock, Keep-or-Revert verdict, `1` or `2` target compartments with simulation tier, `## Not done`, `## Intentionally opposed`, and `Pull request: #N` / `Pull requests: #A, #B` / `Pull request: none — <reason>`.

**Detached wakes:** start stateless from disk (read `ACTIVE.md` + `wri2p2.ts due`, execute one authorised non-§3 step, update the ledger, exit). Stop strictly at `AGENTS.md` §3 (landing, tagging, mid-flight stops, unnamed paid runs, blind labels, solver inputs, or new cycles).

## 2. Cadence, lifecycle policy & domain circuit breaker

- **Default launch cadence (`--ablation`):**
  ```sh
  bun run runs fresh <pack> --ablation --at <commit> --as forkedPR<N> --yes
  ```
  Auto-pauses cleanly (`after: "ablation"`) after **2 confirmed promotions** (once the owed starter read settles) or **4 comparisons**, whichever comes first, waking `until.ts` and surfacing in `wri2p2.ts due`. Continuing past the cadence (e.g. a **long run** up to 5 promotions) requires named prediction IDs in `deviations.md` and `runs continue <name> --yes` ([lifecycle-policy.md](references/lifecycle-policy.md)).
- **Domain circuit breaker & prompt-drift check:** when **`>= 2` consecutive finished or ablation-paused runs** (`>= 6` combined comparisons, excluding `environment`/`exam` aborts) finish at **`0` promotions** on one domain, `wri2p2.ts due` raises `breaker · <domain>` (and `prompt-drift · <domain>` whenever a domain's newest run prompt hash differs from its newest promoted run). **Halt further launches on that domain** until a fresh-context, unanchored audit of frozen inputs (prompt hash against transferring archive runs, drafted rubric shape, and external transfer) settles the cause and either a structural `commit-r` overhaul passes a bounded live micro-simulation or the operator decides a §3 change.
- **Frontier cadence & anti-regression canary ([anti-regression](../anti-regression/SKILL.md)):** optimise primarily for `jobstat` → JobBench transfer at a steady-state **`2:1` (`jobstat:buffer`)** planning cadence (`1:1` during shared scoring, supply, or scheduler overhauls; **`0:1`** whenever `breaker · jobstat` or unresolved `prompt-drift · jobstat` is active). Require a fresh, settled, measurement-valid `buffer` canary at the exact release head before every version tag (reported per solver family; reuse a qualifying release proof whenever it is `buffer`).
- **Outside reads (`jobstat`):** keep one slot on `jobstat` unless its breaker or unresolved prompt drift is active. Whenever a `jobstat` run rests with `>= 1` retained promotion and no scored file in `data/bench/jobbench/scored/`, queue `bun run runs bench <run>` ([references/outside.md](references/outside.md), [eval-regressions.md](../whole-run-investigation/references/eval-regressions.md), [anti-regression](../anti-regression/SKILL.md) §3).

## 3. WRI2P2 investigation & adversarial vetting

```sh
bun .claude/skills/run-improvement-campaign/scripts/wri2p2.ts due [--days 2]
bun .claude/skills/run-improvement-campaign/scripts/wri2p2.ts open <name>[,<peer>]
bun .claude/skills/run-improvement-campaign/scripts/wri2p2.ts next <dir>
bun .claude/skills/run-improvement-campaign/scripts/wri2p2.ts ledger <dir>
```

1. **Rest & resolve:** wait for the active comparison or owed starter read, then resolve `.ana/wri/predictions/<run>.md` in place at the stopped event count.
2. **6-lane WRI:** run `wri2p2.ts open <run>[,<peer>]` and execute [whole-run-investigation](../whole-run-investigation/SKILL.md) (lanes `1`–`6`, `wri record`, `collect`, `synthesis.md`; on promoted `jobstat`, hold `synthesis` until `wri regressions --log <run>` exits `0` or `outside-reads.md` logs `skipped`/faulted).
3. **Adversarial vet (`vetting.md`, `vettingFaults === 0`):** backtrack every prediction ID first, then challenge every synthesis claim against `git log <run-commit>..HEAD`, the embedded A/A control and replicate variance, and subtraction before addition (`AGENTS.md` rule 13).

## 4. Fearless Keep-or-Revert protocol (run BEFORE planning new work)

Run [anti-regression](../anti-regression/SKILL.md) (`bun .claude/skills/anti-regression/scripts/snapshot.ts --log <run> --baseline <locked-baseline>`) before deciding Keep-or-Revert: reconcile the last 5 WRI syntheses, matched active-hour counts (`activeClockOf`), unseen `written-after` splits, release A/A honesty, and JobBench partitions, and account for every applicable regression in `plan.md`.

Lock a **Baseline** in `plan.md` (commit SHA, `git complexity` prod/test nonblank lines, matched-domain reference counts). Before writing new code, test each overhaul PR against precondition-free revert bars (unmet precondition = **FAIL / REVERT**):

| Axis | Hard **REVERT** trigger on the tested PR |
| --- | --- |
| **No upside / bloat** | No measured gain on target factor, OR neutral outcome with `> +50` net prod lines |
| **Climb** | Drops retained `promos/comp` (after reverts) below baseline on a climbing domain, hits `0/4` where baseline climbs `>= 50%`, or `> 2x` slower to promo 1 with no transfer gain |
| **Transfer & wall** | `written-after` starter revert (`< 60%` win share) where baseline confirmed `>= 75%`, any Rule 3 wall leak, or powered A/A false step from a scoring/draw change |
| **Supply & draft** | `exam` abort (`0` freeze), draft-audit deadlock, `< poweredFloor` (`15`) draws from batch sizing, packaging break, or `firstComparisonDoa` rising `> +15 pp` |
| **Economy** | `$/comp` or active `h/comp` rising `> 1.5x` baseline |
| **External signal (no auto-revert)** | JobBench dropping `> 15` pts below baseline triggers a repeat rollout, `comparison-review`, or operator decision — never auto-revert on one 8-task pair (rule 6) |

**Revert vs patch-forward:** neutral or worse -> **REVERT CLEANLY** (unpinned top: `git rebase --onto <baseline>` + close PR; pinned top with `run/<sha>` tag: leave immutable, close as `reverted-by-ablation`, fork fresh from `<baseline>`; pinned mid-stack: atomic top-level `git revert --no-commit` PR). Patch forward only on a verified win with an isolated `< 30`-line edge bug inside one compartment. When evaluating across Claude and Codex (simultaneously when both have quota, or via propagation when one is capped), apply the dual-family triage and Keep-or-Revert parity rules in [docs/model-families.md](../../../docs/model-families.md). Keep open stacks `<= 12` PRs ([consolidate-stack](../consolidate-stack/SKILL.md)).

## 5. Urgency triage: 1 to 2 compartment overhauls per ablation

Rank confirmed non-§3 findings from `vetting.md` by owning compartment and tier (tie-break by dollars or active hours lost/promotion):

| Tier | Failure class | Signal | Action |
| --- | --- | --- | --- |
| **U0 — Measurement / Wall** | Rule 3 leak, practised scoring, verifier/judge corruption, packaging overflow, billing error `> 2%` | Any `I0` finding or reading flip | Fix immediately (`commit-r`) |
| **U1 — Blocking Slop & Deadlocks** | Loops, deadlocks, split/zero-yield wakes, `> 2` draft audits, compare bounces, sticky model drift | `>= 15%` wasted wall/spend or abort | Strip slop / rewrite owner (`commit-r`) |
| **U2 — Climb / Supply / Transfer** | Ungrounded synthetic exam (`0` OSS engine when one exists), post-promo DOA `> 30%`, saturated redraws `> 10%`, validity saturation `> 95%`, `written-after` collapse, non-transferring exam-coupled tools or `runs bench` drag | Highest `$/promo` or untied/transfer loss | Overhaul binding compartment (`commit-r`) |
| **U3 — Hygiene / Readers** | Non-blocking CLI or WRI reader bugs | `I2`/`I3` non-blocking | Separate small PR; never bundle in `U0`–`U2` |

**Recurrence escalation:** `>= 2` consecutive fresh runs failing the same finding/prediction forbids another local prompt tweak; run a full `commit-r` rewrite, revert, or escalate a §3 bound.

**1 vs 2 compartment rule (hard cap = 2):** default to **1** top compartment; ship **2** stacked PRs (`PR #A`, `PR #B`) before one ablation only when production files are disjoint, observables/bars are disjoint (`#A` vs `#B`), and at most **1** is a speculative seat-prompt experiment. Walk [references/stack-contracts.md](references/stack-contracts.md) before locking `plan.md`.

## 6. Pre-ablation simulation gate & fresh launch

Prove every behavioural change via [system-path-simulation](../system-path-simulation/SKILL.md) before launching a full `--ablation` campaign (`U3`: replays + `gate`; `U0`/`U1`: real-input archive oracle + counterfactual replay + `rehearse` + wall tests + `mutate.ts` + walkthrough; iterative model loops: add `live-seat.ts prompt` diff + operator-approved bounded seeded sims `<= \$15–\$50`).

After passing simulation: run `bun run land -- <top> --sanitize`, reread [anti-regression](../anti-regression/SKILL.md) (`snapshot.ts`) alongside `wri2p2.ts due` to confirm breakers, cadence (`0:1`, `1:1`, or `2:1`), and carried findings, dry-run `runs fresh <pack> --ablation --as forkedPR<top>`, write `.ana/wri/predictions/<run>.md` with the regression falsifier, launch with `--ablation --yes` under operator authority, and arm an event-driven wake (`until.ts` + smart hook). Report Supply plus the four factors (`AGENTS.md` §1) at pass open and close.

## When to combine or hand off

| Scenario | Combine with / hand off to |
| --- | --- |
| Fast mid-run health, harness-footprint, or stage-transition check before pausing | [campaign-checkup](../campaign-checkup/SKILL.md) (`runs pulse`, `table.ts --rows harnesses`, `runs view`) |
| Single-shot anti-regression overview (last 5 WRIs, `runs` population, matched active-hour delta, JobBench partitions, release proofs) | [anti-regression](../anti-regression/SKILL.md) (`snapshot.ts`) |
| Executing the 6-lane audit + `vetting.md` once an ablation pauses or ends | [whole-run-investigation](../whole-run-investigation/SKILL.md) (`wri2p2.ts open`) |
| Operating fleet launches, pauses, login rotations, or `runs bench` | [run-management](../run-management/SKILL.md) (`bun run runs fresh --ablation`) |
| Auditing unseen `after` starter reads and off-policy archive replays before Keep-or-Revert | [comparison-reading](../comparison-reading/SKILL.md) + [promotion-tuner](../promotion-tuner/SKILL.md) |
| Implementing the 1–2 urgent compartment overhauls cleanly | [commit-r](../commit-r/SKILL.md) → [system-path-simulation](../system-path-simulation/SKILL.md) (pre-ablation proof) |
| Publishing stacked overhaul PRs or keeping open stacks `<= 12` PRs | [stack-pr](../stack-pr/SKILL.md) + [consolidate-stack](../consolidate-stack/SKILL.md) |
