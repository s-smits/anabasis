# When to continue, pause and release

Never show these numbers to a model seat (`AGENTS.md` §2).

## Odds from earlier runs

Counted on 23 December 2026 over 231 campaigns with at least one comparison, controls left out.

| Question | All | Since 1 December |
| --- | --- | --- |
| First promotion at the first comparison | 88 of 231 | 13 of 51 |
| None at the first, went on, promoted at the second | 27 of 83 | 3 of 21 |
| None at the first, went on, promoted later still | 18 of 83 | 2 of 21 |

All 7 stops regretted by 15 November came too early or followed an unchecked restart. None was a run left on too long.

## Continue or pause

| Point | Default | Otherwise |
| --- | --- | --- |
| Before the first comparison | Continue | Pause only a run that is broken or cannot reach a comparison |
| First comparison, no promotion | Apply the decision rule from the forecast | Pause when a waiting repair changes what the second would measure |
| Second comparison | `--ablation` pauses here. Read it, then decide | Going on needs the operator's word and a forecast that only a later round can settle |
| Each promotion | Settle the forecasts it can settle and continue while the run climbs | Pause by the fifth in routine work |
| Sixth promotion | Milestone in `docs/backlog/v1-bar.md`: let it run to its own ending | |
| Its own ending | Resume only after a credit or session limit (rule 15) | Never add budget or patience to reverse an ending |

A pause at a clean point may be armed on the run the operator named (commands in [SKILL.md](../SKILL.md) §5). `runs stop`, a launch and a release without its proof runs need the operator's word. When in doubt keep the run going and ask.

To free a place, pause in this order: a run that a repair has overtaken, one that is stalled or broken, then the one that teaches least. Never cut a comparison short, and spare the newest run on an unmeasured repair.

## Release proof

`bun run land -- <top> --merge --tag vX.Y.Z [--proof <run>]...` reports these bars on `0.x` tags. From `1.0` they block, unless met or passed over with `--waive-proof <reason>`.

- **Every tag.** Three read-only landing reviewers, and fresh runs at the top commit on `claude` and `openai-codex`, each with a clean receipt, one provider family, 0 false A/A steps, 0 reverts and 0 unadmitted instruments.
- **Patch:** at least 1 confirmed promotion per family.
- **Minor:** at least 2 per family, with the events of the changed mechanism, and a reported factor that moves past the spread between runs.
- **Major:** the operator's own sign-off, at least 2 confirmed promotions in one campaign for each of `{claude, openai-codex} x {jobstat, a cold domain}`, and the outside results in `docs/backlog/v1-bar.md`. These runs are free of the pause at five.
