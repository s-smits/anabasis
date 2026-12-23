---
name: run-management
description: "Operate fleet campaigns via `bun run runs` (`fresh`, `launch`, `continue`, `pause`, `keep`, `move`, `stop`, `bench`, `status`, `usage`, `sync`, `fetch`, `retire`)."
---

# Run management

Each campaign runs as one process writing one append-only log (`tools/campaign/harness-builder.ts`; [campaign-mechanics](../campaign-mechanics/SKILL.md)), controlled via `bun run runs` (`tools/runs/cli.ts`, `registry.ts`). Run `bun run runs` for the verb list and `<verb> --help` for flags. Mutating verbs dry-run by default and require `--yes`.

Named verbs route automatically to the holding host (refusing if missing or duplicated); read-only verbs refresh cached peer logs (`pulse` polls without copying). Lifecycle verbs refuse archived runs in `data/runs/<host>/<name>/` (`copy <name> --to <worktree>` first).

| Verb | Purpose | Owner |
| --- | --- | --- |
| `fresh <domain>... [--model opus\|sonnet\|gpt\|astra\|<p>/<id>[,×4]] [--effort hhmm] [--login N] [--logins <list>] [--budget 800] [--as <sfx>] [--at <c>] [--host <h>] [--ablation] [--yes] [-- <flags>]` | Create detached worktree at published commit and launch | `fresh.ts` |
| `launch <name> [--login N] [--yes] -- <flags>` | Start new campaign in current worktree | `manage.ts` |
| `continue <name> [--at <c>] [--login N] [--budget N] [--after <ev>] [--yes] [-- <flags>]` | Resume stopped run from log (or drain at `--after`) | `manage.ts` |
| `pause <name> [--after <ev> \| --pre-solves] [--eval] [--yes]` | Stop at clean boundary (`--eval` runs `runs bench --wait`; `--pre-solves` stops before the next comparison solves) | `manage.ts` |
| `keep <name> [--logins <list>] [--wait-hours 0.25] [--yes]` | Rotate logins before the Builder starts or resume an interrupted durable Builder | `keep.ts` |
| `copy <name> --to <worktree> [--yes]` | Move stopped local run to another worktree (source → `.ana/moved/`) | `move.ts` |
| `move <name> --to <h> [--from <h>] [--login N] [--after <ev>] [--hold] [--yes] [-- <flags>]` | Pause, rsync, and resume on another host at same commit | `move.ts` |
| `stop <name>... [--yes]` | Kill campaign process group + keeper and release scratch roots | `manage.ts` |
| `status [--all]`, `hosts [--all] [--health]`, `on <host> <verb...>` | Fleet summary, host health/load, and remote verb execution | `pulse.ts`, `snapshots.ts` |
| `usage [N...] [--json]`, `active` | 5h/weekly utilisation and active runs per login | `logins.ts` |
| `loadwatch [--once \| -s [-w 1m\|5m\|15m] \| --json \| --live [<sec>]]` | Fleet load per core for host placement; `--live` repaints CPU and load bars | `load.ts` |
| `pulse [<part>...] [--every 290] [--state <f>]`, `alerts [--state <f>]` | Incremental event/trouble deltas; one-line cron alerts | `pulse.ts`, `alerts.ts` |
| `view <name>`, `source <name> [--holds <c>]...` | State + `decide` recommendation; launch commits & ancestry | `view.ts`, `receipt.ts` |
| `bench [<run>] [--bench <n>] [--host <h>] [--store <d>] [--as <l>] [--harness <k>] [--login N] [--max-usd <n>] [--wait] [--yes]` | Export promoted reference and queue external benchmark read | `bench.ts` |
| `sync [--yes \| --check] [--force]`, `fetch [<name>] [--from <h>]`, `retire [--days 1] [--yes]` | Align `ANA_TOOLS`/`ANA_PYTHON`; sync peer logs/stores; archive/clean | `sync.ts`, `move.ts`, `retire.ts` |
| `replay`, `seed`, `rehearse` | Replay, seed & rehearse ([try-before-launch](../try-before-launch/SKILL.md)) | `view.ts`, `manage.ts`, `rehearse.ts` |

Linux `retire` keeps Git branches and worktrees. It checks the mutation worker cache alongside test scratch and runner slots. After seven idle days it previews clean workers with matching clones and baselines for the Trash. `--yes` moves them. A live lock, active process, changed checkout or unrecognised sibling keeps the group. `--days` applies to campaigns only.

## Start (`fresh` & `launch`)

```sh
bun --env-file=<file> run runs fresh <domain> --ablation [--model opus] [--login N] [--as <suffix>] [--host <host>] --yes
```

Follow [AGENTS.md §10](../../../AGENTS.md#10-runs-with-a-real-model) for our launches. The CLI leaves `--ablation` off unless supplied. Include it in both preview and dispatch, before the `--` separator. A remote preview only confirms placement. Check the actual receipt’s `flags` after launch. If missing, report the discrepancy and arrange the agreed pause on the existing campaign. Never start a duplicate.

`fresh` reads [domains.json](../../../tools/runs/domains.json) at the selected commit. Give each domain a `pack` for the run name and a `prompt` describing the work. The Examiner chooses the scoring rule. Change both fields together for a new revision. Preview without `--yes`. A stale pack or unknown domain stops the batch before dispatch. Host reservations cover domain revisions unless an exact pack is reserved.

Pin a published catalogue with `--at <commit>`. Use `launch` with `--prompt-file` for a custom brief or a revision from before the catalogue. Keep old files available to campaigns whose launch flags name them.

`fresh` defaults to Opus in every seat (`--effort hhmm` Opus/`gpt`, `mmll` `astra`, `xxhh` Sonnet/`agy`/`gemini`, `hhhh` else), `\$800` budget, and solve limits of `24` prompts, `50` model turns and `30` minutes (`LIMITS`, `tools/campaign/campaign.ts`) in detached worktree `anabasis-<name>` at `--at` (`HEAD`).
- **Seats:** `--model a,b,c,d` names Builder, Examiner, Auditor, solver in order. Seat strictly the backend the operator named.
- **Offline peers.** For a new campaign, `fresh` selects only hosts that answered the active-run check. Among eligible hosts it prefers the lowest one-minute load per core. Fewer active runs break ties. Missing samples rank last. A named host must also answer and have room. Shared login limits count responding hosts. The warning lists missing peers, which may still be running work. Resumes and moves retain their gathered-state checks.
- **Placement & env:** check `runs loadwatch --once` before `fresh`, `continue`, or `move`; launch sequentially. Pass `--env-file=<file>` (+ `--env-file=.env.runs` for `ANA_LOGINS`, `ANA_LOGIN_RUNS`, `ANA_LOGIN_SUBS`, `ANA_HOSTS`, `ANA_KEEP`); never print or copy env files.
- **Provenance:** after launch, tag `git tag -f run/<first-9-sha> <commit> && git push origin run/<first-9-sha>`.

## Continue, pause, keep, signals & status reporting

- **`continue`:** reuses latest receipt flags/login (`--budget` raises cap); refuses `--at` another commit while `openComparisons` is non-empty.
- **`pause` vs `stop`:** `pause` appends a `PAUSE` word immediately (`reported`, `promoted`, `examined`, `finished`, `compacted`, or `|`-joined; `reported` waits until a step that was read is promoted) and is followed by WRI. `--pre-solves` (`--after pre-solves`) lets an open comparison report and both seats act on it, then stops with the candidate frozen, its tasks written and the next comparison named in the log, before any of that comparison’s solves. Practice solves still run. With an Examiner seated, `continue` compares the same pair on those tasks under a new number. A run on source without the word refuses it. `stop --yes` kills in-flight processes immediately and belongs solely to the operator (`AGENTS.md` §3).
- **`keep` & signals:** `keep` rotates logins across waits (`ANA_KEEP=off` disables) and restarts after crashes (`<= 3` without a turn) until the campaign’s first `build.started`. After that it leaves the writer in place during waits. If the writer dies, `keep` can restart it only with an open durable Builder. A relaunch resumes that conversation and settles outstanding host work. `tools/campaign/signal.ts --name <name>` sends `--stop "<why>"`, `--budget N`, or `--tasks "<why>"` invisibly to seats. `sync` refuses solver-visible updates on busy hosts without `--force`.
- **Status reports:** always include per live run: phase/position, ETA from archived runs, armed pauses (`heldBy`), live smart hooks/waiters (and whether they survive session close), and sent signals.

## When to combine or hand off

| Scenario | Combine with / hand off to |
| --- | --- |
| Fast read-only mid-run health, harness size, climb, and A/A snapshot | [campaign-checkup](../campaign-checkup/SKILL.md) (`runs pulse`, `table.ts --rows harnesses`, `runs view`) |
| Deciding whether to continue or pause, and what the next run should test | [run-improvement-campaign](../run-improvement-campaign/SKILL.md) + [whole-run-investigation](../whole-run-investigation/SKILL.md) |
| Debugging why a campaign refused a move, hit a stop counter, or ended | [campaign-mechanics](../campaign-mechanics/SKILL.md) |
| Seeding or rehearsing a candidate fix before live fleet launch | [try-before-launch](../try-before-launch/SKILL.md) (`runs seed`, `runs rehearse`) |
| Exporting run zips, traces, or pasteable briefs for external review | [oracle-handover](../oracle-handover/SKILL.md) (`runs zip`, `grab-traces.ts`) |
