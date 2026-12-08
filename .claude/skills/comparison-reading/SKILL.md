---
name: comparison-reading
description: "Edit or interpret scoring, task draws, A/A controls, `scheduler.ts`, `starter-reads.ts`, and frame empirical claims transfer-first (`AGENTS.md` §7–9)."
---

# Comparison reading & attribution

Expands `AGENTS.md` §7–9: how solves become a comparison reading, what move follows, why each rule holds, and how to frame empirical claims without overstating proxy gains. Source code is authoritative; update any diverging reference in the same change.

| Area | Reference | Covers |
| --- | --- | --- |
| 7. Draw & solves | [references/draw-and-solves.md](references/draw-and-solves.md) | Pre-logged terms, `poolOf`, `scoredSet`, arm mirroring, solve outcomes |
| 7. Tally & test | [references/tally-and-test.md](references/tally-and-test.md) | `pointsOf`, `GAP_FLOOR`, `wilcoxonP`, `isSignificant`, A/A, reading kinds |
| 7. Limits & room | [references/limits-and-room.md](references/limits-and-room.md) | Auditor rulings, budget/cap, `evalHeadroom`, `stopRule`, promotion |
| 7. Move table | [references/move-table.md](references/move-table.md) | Rows of `nextAction` (`scheduler.ts`), supply patience (`supplyRun`) |
| 8. Rules | [references/rules.md](references/rules.md) | Rationale & edge cases per evaluation rule |
| 9. Claims & proof | [references/attribution-and-proof.md](references/attribution-and-proof.md) | Transfer-first bar, what a `step` omits, `runs source --holds`, structured evidence report |

## Scripts (call production folds; support `--help`, `--host <name>`, cross-host names)

```sh
bun .claude/skills/comparison-reading/scripts/size.ts [--level <n>] [--untied <n>] [--scores <s,...> [--unbilled <s,...>]]
bun .claude/skills/comparison-reading/scripts/reading.ts <log|dir|name> [--comparison <id>] [--level <n>]
bun .claude/skills/comparison-reading/scripts/reading.ts --zone <log|name>...
bun .claude/skills/comparison-reading/scripts/draw.ts <log|name> [--target <n>] [--level <n>]
bun .claude/skills/comparison-reading/scripts/starter-reads.ts <log|dir|name>... | --log <log>... | --all [--since <date>] [--name <part>] [--tasks]
```

- `size.ts`: power analysis — min scored set, admission floor, clearing tallies (`6-0`, `8-1`, `10-2` at level `0.02`), MDE, nominal false-positive rate.
- `reading.ts`: prints every comparison's reading, tally, scored sets, both A/A directions, headroom, exclusions, disagreement with current `isSignificant`, and `--zone` TSV (for per-task family shares run `bun run wri reader pairs --log <name>`).
- `draw.ts`: predicts the next draw's partitions, overlap, epoch frontier breakdown, admission floor/refusals (`held-short`), and power lines.
- `starter-reads.ts` (`starterReads`, `src/campaign/climb.ts`): splits starter confirmations into selection (`chosen`) vs unseen post-promotion (`after`) tasks (`--tasks` lists per-task rows). Always quote the unseen post-promotion split first.

`size`, `reading`, and `draw` never print task identities, answers, objective values, or check code.

## Transfer-first claim bar (before claiming any gain or fix)

Never claim a harness, model, or patch improved on an in-loop `step` alone. Report in order (and state plainly what is missing; full checklist and report template in [references/attribution-and-proof.md](references/attribution-and-proof.md)):
1. **Post-promotion split:** `starter-reads.ts <run> --tasks` (unseen `after` tasks alone, free of selection bias).
2. **External transfer vs `bareSolver`:** native `pi` benchmark (`bun run runs bench --store <dir>` at `$0`; rolling a new read requires approval).
3. **Carrying component & worst case:** `carriedBy` (validity vs code objective vs `JUDGE_STEP`), A/A `noise`, worst-case tally counting quarantined/unruled tasks against the candidate, and `bun run runs source <name> --holds <fix>` confirming the mechanism ran live.

## Related skills

- [promotion-tuner](../promotion-tuner/SKILL.md) · [comparison-review](../comparison-review/SKILL.md) · [whole-run-investigation](../whole-run-investigation/SKILL.md) · [campaign-mechanics](../campaign-mechanics/SKILL.md) · [run-improvement-campaign](../run-improvement-campaign/SKILL.md)
