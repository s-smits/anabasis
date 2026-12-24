# Lifecycle policy, eviction & release proof bars

Operational thresholds distilled from [decision-record.md](decision-record.md); never expose numeric thresholds to any model seat (`AGENTS.md` §1). Use the [standard launch pause](../../../../AGENTS.md#10-runs-with-a-real-model) for our campaigns. For an earlier manual pause during a comparison, use `--after reported` so the comparison and any owed starter read finish first.

## Recovering prior decisions

Pause, fork, and keep decisions taken earlier in a session do not survive compaction or restart. Before proposing a lifecycle action, read:
- the run's `campaign.word` events carrying `PAUSE` (`rg '"campaign.word"' <log>`) and any live `runs pause` waiter,
- `.ana/wri/deviations.md` and `.ana/wri/ACTIVE.md`,
- `ana-sessions '<run short name>|pause|fork' --user --since <date>`.

Act on a recovered decision; ask only when none exists or two conflict. A clean boundary pause is not one of the seven reserved `AGENTS.md` §3 decisions: when the operator or an earlier recommendation in the session named the run, arm it. Stopping a live run (`runs stop`), any early stop outside the table below, and deciding to release without recommended proof runs remain exclusively the operator's (keep the run active while asking).

## Single-run lifecycle table

| Point | Default | Exceptions | Record (`decision-record.md`) |
| --- | --- | --- | --- |
| Pre-comparison 1 | Continue | None | Promo 1 median `7.8h` |
| No-step (`0` promos) | Review the `12h` and all-tied triggers; after `>= 2` consecutive `0`-promo runs (`>= 6` comps) trip domain circuit breaker | Abandon early only if superseded by a fix changing what it measures, or demonstrably broken/stalled | `0`-promo runs: median `9.2h`, 2 comps (`<=\$186`); `0/23` drought proved cross-run breaker needed |
| 1st promotion | Backtrack predictions: pause post-starter if key predictions settled; else continue to promo 2 | Patch proof or decisive early falsification pauses after starter confirmation | `21/67` manual stops at 1 promo |
| 4th candidate comparison or 2nd retained promotion, whichever first | The standard launch pauses after any owed starter read. Investigate before deciding on a repair or a separately authorised benchmark | Continue only for named predictions in `deviations.md` that a later epoch must settle | Every 2nd promo landed by comp 4; `1/7` stepped past it |
| 2nd promotion after an earlier pause or explicit waiver | Review predictions at the report boundary and run WRI. Seek separate approval for a benchmark or another campaign. | Continue up to 5 (log `"2 promotions"` in `deviations.md`) when load-bearing predictions require later epochs or run is the long run | Modal stop (median `14.3h`; `4.1h` post-promo 2) |
| 3rd–5th promotion | Backtrack at each promo; pause `--after reported` by promo 5 ceiling in routine cycles; bench unscored `jobstat` refs | Operator direction, designated `v1.0` graduation run (exempt from the 5-promo cap), minor-release bar, or confirmed climb within ~`8h` of 6 | `25/49` at 2 reached 3; `12/49` reached 4; `9/49` reached 5 |
| 6 confirmed | Sustained-depth milestone (`docs/plan.md`, `docs/backlog/v1-bar.md` section 2 item 4): run to natural ending | `v1.0` graduation enforces `4`-cell single-campaign replication (`>= 2` full-and-`post-promotion: gain` promotions/cell, `0` reverts in `release-proof.ts`) + sealed external transfer | `6` runs reached `>= 6` (`32–56h`) |
| Auto ending | Resume only on credit/session limits (rule 15) | Never top up budget or relax patience after `budget`/`stop` | `15/141` auto-ended |

## Multi-slot eviction & release proof bars

- **Long run** (older promoted run): may run up to **5** promotions while climbing or settling named predictions; ignores the 12h trigger while climbing or producing untied comparisons (log `| pause:<run> | <reason naming "<N> promotions"> |` in `deviations.md`).
- **Newest fork:** tests the latest verified head; once a new fix is proved and the current fork has run `> 1h` on an older commit, pause after any in-flight comparison and fork fresh.
- **Eviction order under caps:** (1) superseded by a stacked/landed fix; (2) stalled or broken; (3) middle performer. *Exempt:* newest fork on an unmeasured fix, sole live `jobstat` run (unless breaker or unresolved prompt drift is active), and any run mid-comparison.
- **Release proof bars** (`bun run land -- <top> --merge --tag vX.Y.Z [--proof <run>]...` and `snapshot.ts`: advisory on `0.x` tags, blocking on `major >= 1` tags unless met or `--waive-proof <reason>` is passed):
  - **Recommended dual-family coverage:** Fresh runs at `top.headRefOid` on `claude` and `openai-codex`, each with clean launch receipts (`dirty: false`), one recorded provider family, `0` A/A false steps, `0` reverts, and `0` unadmitted instruments.
  - *Patch (`0.x.y+1`):* `>= 1` confirmed promotion per family at `top` + 3 read-only landing reviewers.
  - *Minor (`0.x+1.0`):* `>= 2` confirmed promotions per family at `top` with mechanism events and a factor moving past inter-run spread + 3 read-only landing reviewers.
  - *Major (`1.0`):* explicit non-advisory graduation sign-off, designated graduation runs exempt from the 5-promo routine cap, meeting the `4`-cell single-campaign `climb` bar (`>= 2` retained full-and-`post-promotion: gain` promotions/cell across `{claude, openai-codex} x {jobstat, cold domain}`), `outside` sealed `pi:base` superiority + matched `4`-arm `Harness²` parity, and all `v1.0` rows in `docs/plan.md` and `docs/backlog/v1-bar.md`.
- When in doubt: keep running and ask; prefer `pause` over `stop`.
