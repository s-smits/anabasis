---
name: run-improvement-campaign
description: "Investigate the weakest part of an Anabasis campaign, test a repair or record what only a fresh run can settle. Use wri2p2.ts for stopped runs and the launch checks for a named full run or ablation."
---

# Run improvement campaign

Start with the decision that better evidence could change. **Where is the system most brittle or unnecessarily complex, and how could that prevent a genuinely better harness from being recognised?** Locate the first failure between the commission, the work, the measurement and the promotion. Check the strongest alternative explanation before changing its owner.

For a **pre-launch review**, start with the operator's scope, [the nine stages](references/stack-contracts.md) and §6. For a **rested run**, start with §3. Only a fresh campaign from the domain prompt at one unchanged published commit provides climb evidence. [Lifecycle policy](references/lifecycle-policy.md) and [historical counts](references/decision-record.md) inform the decision.

## 1. Recover the decision

Derive truth directly from `.ana/d2/*/log.jsonl`, `gh pr list`, `wri2p2.ts due`, and `data/bench/jobbench/scored/` rather than hand-maintained status logs. Use three files under `.ana/wri/`:

1. **`.ana/wri/ACTIVE.md`** (`<= 30` lines): dated operator grant, pack, mode, seats, payer, cap, deadline, concurrency and session claim. For a single launch keep these together in its private plan. Gate and pause overrides live strictly in `deviations.md` (`| pause:<run> | <reason> |`, `| <step> | <reason> |`), read by `wri2p2.ts`.
2. **`.ana/wri/predictions/<run>.md`**: name the commit, then say what this campaign should find out, what you expect and the strongest rival explanation. Use simple, complete sentences that someone can return to later. Choose the form that fits each question: a paragraph, two competing explanations, a comparison with an earlier run, a close reading of chosen tasks or a table of counts. Cover the work, the exam, the harness and what the Builder could learn, as well as the machinery that changed. Say what each likely ending would mean for the next decision. Write as many forecasts as that decision needs.
   - **Forecasts to settle later** need an id and what would prove them wrong. Use a table with `id` and `outcome` columns, or write `**f1.** ...` with `Outcome: pending` on a later line. Mark one that only an external benchmark can settle with the group `outside`, or `Outcome (outside): pending`.
   - **After the launch** you may still add forecasts. Give the time and what you had already seen.
   - **At the pause** first note what nobody predicted. Then set each outcome (`confirmed`, `refuted`, `inconclusive`, `not-observed`, or `pending` until an external result arrives) and record `Log events at resolution: <n>`.
3. **`.ana/wri/<YYYY-MM-DD>-<slug>/plan.md`** (beside `lanes/`, `synthesis.md`, and `vetting.md`): Baseline Lock, decision, up to two target compartments with simulation tier, `## Not done`, `## Intentionally opposed`, and `Pull request: #N` / `Pull requests: #A, #B` / `Pull request: none — <reason>`.

On a scheduled return, recover the original grant and deadline, current commit, existing run receipts and last unresolved question. A wake adds no authority. In the same private plan record one observation, its denominator, what could disprove it, the action taken and the next unresolved question. If the evidence is unchanged, choose a different test. Do not repeat an audit merely because the clock advanced.

## 2. Scope and cadence

Use the [standard campaign pause](../../../AGENTS.md#10-runs-with-a-real-model) even when the goal is a full campaign. The `--ablation` flag schedules a review point. Resuming or running an external benchmark requires separate approval under the [lifecycle policy](references/lifecycle-policy.md).

- **Domain circuit breaker & prompt-drift check:** when **`>= 2` consecutive finished or ablation-paused runs** (`>= 6` combined comparisons, excluding `environment`/`exam` aborts) finish at **`0` promotions** on one domain, `wri2p2.ts due` raises `breaker · <domain>` (and `prompt-drift · <domain>` whenever a domain's newest run prompt hash differs from its newest promoted run). **Halt further launches on that domain** until a fresh-context, unanchored audit of frozen inputs (prompt hash against transferring archive runs, drafted rubric shape, and external transfer) settles the cause and either a structural `commit-r` overhaul passes a bounded live micro-simulation or the operator decides a §3 change.
- **Frontier cadence & anti-regression canary ([anti-regression](../anti-regression/SKILL.md)):** optimise primarily for `jobstat` → JobBench transfer at a steady-state **`2:1` (`jobstat:buffer`)** planning cadence (`1:1` during shared scoring, supply, or scheduler overhauls; **`0:1`** whenever `breaker · jobstat` or unresolved `prompt-drift · jobstat` is active). Check a fresh, settled, measurement-valid `buffer` canary at the exact release head before tagging (advisory per solver family; reuse a qualifying release proof whenever it is `buffer`).
- **Outside reads (`jobstat`):** keep one slot on `jobstat` unless its breaker or unresolved prompt drift is active. Whenever a `jobstat` run rests with `>= 2` retained promotions and no scored file in `data/bench/jobbench/scored/`, queue `bun run runs bench <run>` ([references/outside.md](references/outside.md), [eval-regressions.md](../whole-run-investigation/references/eval-regressions.md), [anti-regression](../anti-regression/SKILL.md) §3).

## 3. WRI2P2 investigation & adversarial vetting

```sh
bun .claude/skills/run-improvement-campaign/scripts/wri2p2.ts due [--days 2]
bun .claude/skills/run-improvement-campaign/scripts/wri2p2.ts open <name>[,<peer>]
bun .claude/skills/run-improvement-campaign/scripts/wri2p2.ts next <dir>
bun .claude/skills/run-improvement-campaign/scripts/wri2p2.ts ledger <dir>
```

1. **Rest & resolve:** wait for the active comparison, then resolve `.ana/wri/predictions/<run>.md` in place at the stopped event count.
2. **6-lane WRI:** run `wri2p2.ts open <run>[,<peer>]` and execute [whole-run-investigation](../whole-run-investigation/SKILL.md) (lanes `1`–`6`, `wri record`, `wri debrief` (paid, once approved), `collect`, `synthesis.md`; on promoted `jobstat`, hold `synthesis` until `wri regressions --log <run>` exits `0` or `outside-reads.md` logs `skipped`/faulted).
3. **Adversarial vet (`vetting.md`, `vettingFaults === 0`):** backtrack every prediction ID first, then challenge every synthesis claim against `git log <run-commit>..HEAD`, the embedded A/A control and replicate variance, and subtraction before addition (`AGENTS.md` rule 13).

## 4. What did the intervention change?

Run [anti-regression](../anti-regression/SKILL.md) (`bun .claude/skills/anti-regression/scripts/snapshot.ts --log <run> --baseline <locked-baseline>`) before deciding whether to retain a change: reconcile the last 5 WRI syntheses, matched active-hour counts (`activeClockOf`), unseen `written-after` splits, release A/A honesty, and JobBench partitions, and account for every applicable regression in `plan.md`.

Lock a **Baseline** in `plan.md` (commit SHA, `git complexity` prod/test nonblank lines, matched-domain reference counts). Apply the pre-registered bars to the population they name. A failure to reach a required stage counts against a prediction that promised to reach it. Mark a downstream effect `not-observed` if that stage never ran. A budget refusal can refute an affordability prediction without telling us whether the Judge improved. Preserve any explicit unconditional revert commitment.

| Axis | Hard revert criteria for a tested change |
| --- | --- |
| **No upside / bloat** | No gain on the measured target factor, or neutral outcome with `> +50` net production lines |
| **Climb** | Drops retained `promos/comp` (after reverts) below baseline on a climbing domain, hits `0/4` where baseline climbs `>= 50%`, or `> 2x` slower to promo 1 with no transfer gain |
| **Transfer & wall** | `written-after` starter revert (`< 60%` win share) where baseline confirmed `>= 75%`, any Rule 3 wall leak, or powered A/A false step from a scoring/draw change |
| **Supply & draft** | `exam` abort (`0` freeze), draft-audit deadlock, `< poweredFloor` (`15`) draws from batch sizing, packaging break, or `firstComparisonDoa` rising `> +15 pp` |
| **Economy** | `$/comp` or active `h/comp` rising `> 1.5x` baseline |
| **External signal (no auto-revert)** | JobBench dropping `> 15` pts below baseline triggers a repeat rollout, `comparison-review`, or operator decision — never auto-revert on one 8-task pair (rule 6) |

**Reverting a tested change.** For a measured neutral or worse result, follow the applicable bar within the operator’s scope (unpinned top: `git rebase --onto <baseline>` + close PR; pinned top with `run/<sha>` tag: leave immutable, close as `reverted-by-ablation`, fork fresh from `<baseline>`; pinned mid-stack: atomic top-level `git revert --no-commit` PR). Patch forward only on a verified win with an isolated `< 30`-line edge bug inside one compartment. When evaluating across Claude and Codex (simultaneously when both have quota, or via propagation when one is capped), apply the dual-family triage and Keep-or-Revert parity rules in [docs/model-families.md](../../../docs/model-families.md). Keep open stacks `<= 12` PRs ([consolidate-stack](../consolidate-stack/SKILL.md)).

## 5. Choose the smallest useful intervention

Rank findings by the decision they could have changed. Count affected opportunities, including the cases that recovered. A missing measurement belongs to the reader until the underlying action has been checked independently.

| Priority | Question | Response |
| --- | --- | --- |
| U0 · integrity | Could private material cross outside Rule 3, a practised task count, a verdict change incorrectly or spend escape its cap? | Reproduce on a hostile input and restore the invariant before trusting the result. |
| U1 · progress | Did a valid next action fail, repeat or become unaffordable? | Replay the state immediately before the decision. Change one fact at a time and check the next action and its cost. |
| U2 · learning | Did the Solver improve the work, could the exam distinguish it, and did it transfer? | Match digests and families, examine the nearest counterexample and compare with A/A spread and independent evidence. |
| U3 · observation | Would the same events lead a reviewer to the wrong diagnosis? | Correct the reader and recount the same archive. Keep the behavioural question separate. |

Prefer removing a redundant step. A repair needs a failing example, a counterexample that must still work and a count that would reverse the decision. Two recurrences warrant inspecting the owner before changing another prompt. Default to one owner. Change two only if files, predictions and measured effects are disjoint, with at most one speculative prompt change.

If the remaining uncertainty needs fresh work, record `Pull request: none — <reason>` and the observation that would reopen the question. This closes the investigation. Any paid launch still needs its own grant.

## 6. Decide when to launch

1. **Test the weakest assumption.** Use [try-before-launch](../try-before-launch/SKILL.md). Recount reader fixes on unchanged inputs. For behaviour use an archived failure and a working control, rehearse the path and test the relevant walls. Use bounded model calls only within an explicit grant. Identify what the simulation never reached.
2. **Choose a tested revision.** Check the stack, relevant tests, `wri2p2.ts due` and the [regression snapshot](../anti-regression/SKILL.md). Resolve material flags at source. Keep a known good published revision available while newer changes are under review. Do not change the pinned revision of an active campaign.
3. **Separate uncertainty from a blocker.** If the next discriminating observation requires a fresh campaign, proceed within the grant. At an operator deadline stop optional repairs. Missing authority, an unresolved duplicate, an unsafe wall, corrupted measurement or an unavailable authorised backend requires a concrete resolution. Uncertain upside alone need not delay the run.
4. **Dry-run the exact request.** Follow [run-management](../run-management/SKILL.md). Pin the checked host with `--host` and payer with `--login` where applicable in both commands. Verify the named seats, limits, reviewer authentication, headroom and published commit. A remote dry run only previews placement. Check the flags separately and estimate affordability from comparable evidence using `sizeOf` in `src/campaign/admission.ts`, including Judge reserve. Mark unknown costs explicitly. Keep `forkedPR<N>` in the unique suffix for a PR measurement. Save predictions under a provisional name before spending.
5. **Launch once.** Serialise competing attempts. Check active and stopped runs and receipts for that suffix before adding `--yes`. The launcher may append a number to a reused name. After an ambiguous response reconcile the selected host before retrying. Verify the receipt (including `--ablation` unless explicitly waived) and writer. Rename the predictions to the actual run name without overwriting an existing file. Verify opening terms and served models as evidence arrives. Retire only the scheduled checks for this request once fulfilled. On the host writing the log use `bun .claude/skills/run-improvement-campaign/scripts/until.ts <run> --at comparison.reported:next` for the next report. A detached observer needs a live source or a refresh of remote state.

Report task supply, climb, A/A, audit accuracy and economy with the available denominators. Mark unobserved factors explicitly.

## When to combine or hand off

| Scenario | Combine with / hand off to |
| --- | --- |
| Fast mid-run health, harness-footprint, or stage-transition check before pausing | [campaign-checkup](../campaign-checkup/SKILL.md) (`runs pulse`, `table.ts --rows harnesses`, `runs view`) |
| Single-shot anti-regression overview (last 5 WRIs, `runs` population, matched active-hour delta, JobBench partitions, release proofs) | [anti-regression](../anti-regression/SKILL.md) (`snapshot.ts`) |
| Executing the 6-lane audit + `vetting.md` once an ablation pauses or ends | [whole-run-investigation](../whole-run-investigation/SKILL.md) (`wri2p2.ts open`) |
| Operating fleet launches, pauses, login rotations, or `runs bench` | [run-management](../run-management/SKILL.md) (`bun run runs fresh` with the approved mode) |
| Auditing unseen `after` starter reads and off-policy archive replays before Keep-or-Revert | [comparison-reading](../comparison-reading/SKILL.md) + [promotion-tuner](../promotion-tuner/SKILL.md) |
| Implementing a warranted repair | [commit-r](../commit-r/SKILL.md) → [try-before-launch](../try-before-launch/SKILL.md) (pre-launch evidence) |
| Publishing stacked overhaul PRs or keeping open stacks `<= 12` PRs | [stack-pr](../stack-pr/SKILL.md) + [consolidate-stack](../consolidate-stack/SKILL.md) |
