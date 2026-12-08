# Live seat

A live seat places a real model in a single seat starting from a recorded campaign state when the
question depends on model behaviour or real provider/sandbox integration rather than deterministic
runtime logic. Seat types and cut-point commands live in [SKILL.md](../SKILL.md#commands-and-live-targets);
sizing, portfolio mix, and concurrency rules live in
[Proposing and launching bounded live angles](../SKILL.md#proposing-and-launching-bounded-live-angles). Re-running a comparison round cut with
`--before g-<n>` compares without rebuilding the harness, seating only the comparison solves and
any triggered Auditor or pairwise judge.

## The script

```sh
bun --env-file=<env> .claude/skills/system-path-simulation/scripts/live-seat.ts start \
  --tree <worktree> --name sim-<what> --out <scratch>/arm-a --cap 6 --minutes 30 \
  --login <N> -- tools/eval/examine.ts --session x-9 --examiner <model> ...
bun .claude/skills/system-path-simulation/scripts/live-seat.ts read --seat <scratch>/arm-a
```

- `start` refuses any campaign that is not a seed (`sim-<what>` with `seed.json`) or that holds a
  dangling symlink (`rsync -a` leaves them; seed directly on the target host or copy with
  `rsync -aL`). It checks host 1-minute load (warning when overloaded), records the start event
  index, commit SHA, and command in `<out>.json`, executes the command under `nice` in its own
  process group on the named login, polls log growth every 5 s, stops the process tree and
  releases any leftover sandboxes (`tools/runs/manage.ts:release`) upon reaching `--cap` dollars
  billed or `--minutes` elapsed (in-flight API calls may still bill slightly past `--cap`),
  streams each event (`newsOf`) as it lands, and prints the summary reading on exit. Launch as one
  background command, run one manual health check 3 minutes after launch (inspect `read` / log tail
  to confirm seats are advancing on the target seam rather than stalling or looping, stopping early
  with `stop` if broken), and otherwise wait for completion rather than tight-loop polling.
- `read` reports elapsed minutes, billed dollars (`billedBetween`), sessions, tool calls, and
  `--mention` counts without quoting task or answer text, adapting its output to the active seat
  kinds:
  - **Draft:** `exam.drafted`, `referee.draft` verdicts, `contract.frozen`
  - **Builder:** `build.checkpoint`, practice solves (`finished/started`), promotions, reverts
  - **Comparison:** `comparison.started`/`reported`, comparison solves, `referee.finding` rulings
  - **Examiner:** `task.proposed`, `task.gate` outcomes, held count
  - **Campaign endings:** `campaign.ended`
  On a seed log, `read` starts at the seed cut; `--log` accepts an absolute path and requires
  `--from <event>` outside a seed.
- `stop <prefix>...` terminates active seats' full process trees, releases their leftover
  sandboxes, and marks unstarted prefixes closed so waiting launch scripts do not start them. On
  remote hosts, prefer `stop` over `pkill -f` over SSH.
- `prompt --tree <worktree> --name sim-<what> -- tools/eval/examine.ts|draft.ts <its flags>`
  renders the exact system prompt, opening, tool descriptions, tool parameter schemas (`=== SCHEMA`),
  and nudges without launching a model or writing log events.
- `compare <prefix>... [--gates N]`, `pairs <control>,<arm>...`, and `calls <log or folder>...`
  aggregate paired arm rounds ([optimize](optimize.md)).

Two arms of an ablation use two seeds cut at the identical event (`sim-<what>-before` and
`sim-<what>-after`), either in separate worktrees differing by one commit or in one worktree
differing by a single CLI flag. Use `--reviewer` / `--reviewer-effort` on `tools/eval/draft.ts` to
override a seed's recorded draft reviewer explicitly.

## Mid-session forking (seed-only)

`tools/eval/examine.ts`, `tools/eval/draft.ts`, and `tools/campaign/session.ts` take
`--fork-from <session|path.jsonl> --at-turn <k> [--nudge <text>]`, refused outside a `sim-<what>` seed
and off a Claude seat. Examiner, draft and Builder sessions save their Claude Code transcripts after
every turn as `<campaign>/claude-sessions/<session>.jsonl` (a session continuing a conversation saves
under the conversation's first session; solves and Referee votes save none). A fork reads the
transcript from the seed or, failing that, its source campaign, stages it under the seat's
`CLAUDE_CONFIG_DIR` (`CLAUDE_CODE_PROJECT_DIR_NAME=seat`) and resumes it with `forkSession: true` at
the last entry of assistant turn `k` (1-based within the named session, its `tool_result` entries
included). A turn with unanswered tool calls, or one before the transcript's last compaction, is
refused, since Claude Code cannot resume there. The new worktree's system prompt and tools apply
from turn `k + 1`, which opens with `--nudge` (or `"Continue from where you left off."`); inspect it
at `$0` with `live-seat.ts prompt`. Keep `--nudge` out of ablations unless the nudge is the variable.
The Examiner's home is snapshotted per session under `examiner-homes/` (content-deduped by SHA-256),
so `--before x-2` restores the home `x-1` left; edits made inside turns `1..k` of `x-2` are not.

**Paired failure-turn forks and positive controls.** When an archived run stalled, looped,
miscalibrated difficulty, or missed a defect at turn `k + 1` — and the tested change lives in the
system prompt or tool definitions after the last compaction — forking both `before` and `after` at
turn `k` runs only the next few turns (while still replaying the cached transcript prefix through
turn `k`). Require `before` to reproduce the failure first: if `before` escapes on its own, mark
the failure `unreached` rather than crediting `after`. Pair failure cuts with a matched positive
control where `before` behaved well so regressions on healthy seats are visible. One matched pair is
a lead (`AGENTS.md` rule 6); repeated pairs and A/A noise floors go through [optimize](optimize.md).

## Post-run trace and artifact inspection

`live-seat.ts read` reports counts, not reasoning quality. Before writing the behavioural reading
for an angle, inspect the raw records produced by the seated role:

- **Thinking and retry traces:** For Claude Examiner, draft, and Builder seats, inspect summarised
  thinking (`"thinking-display": "summarized"`, `src/agent/backends/claude.ts`) and tool-error
  retries in `<seed>/claude-sessions/<first-session>.jsonl` (continued and forked sessions append to
  the conversation's first session file). Use `live-seat.ts calls` for Examiner failed-call kinds.
  For solves, Auditor rulings, pairwise judge votes, and non-Claude seats (which write no
  `claude-sessions/` transcript), inspect `log.jsonl` events and turn/call traces.
- **Time and spend sinks:** Check long-running shell calls and turn-level cost across both arms.
  Attribute a cap hit (`unreached`) from a compute or generation loop to the change only when the
  matched `before` arm at the same cut does not hit it (`AGENTS.md` §10).
- **Artifact substance:** Read the actual drafted rubric and checks, proposed tasks, frozen harness
  diff, or Auditor findings blind to arm against domain reality, separating genuine capability or
  exam headroom from surface box-ticking.

## Probing smaller than a solve

A backend can be probed outside any campaign directly through its provider (`claudeProvider`,
`src/agent/backends/claude.ts`) using a scratch script; any confirmed behaviour belongs in
`test/claude-backend.test.ts`.

## Rules of this case

- **Use the production prompt verbatim.** Nothing may inform the model that it is in a simulation
  or hint at the desired outcome. When testing a prompt edit, that edit is the sole experimental
  variable and the seed holds every other condition constant.
- **Keep live runs bounded and operator-approved.** Follow the angle sizing, concurrency cap, and
  approval rules in [SKILL.md](../SKILL.md#proposing-and-launching-bounded-live-angles). Bound each
  angle with `--proposals` / `--turns` / `--tries` (Examiner/draft), `--moves 1 --turns` /
  `--practice-solves` (Builder), or `--cap` (comparisons), and replay rare (<5%) archived events
  model-free instead of spending \$15 to \$40 on a single draw.
- **A seam the angle never reached is `unreached`, not `held`.** Report it with the reason (cap,
  login, seam absent after the cut, `before` escaping on its own, or an intervening seat stall) and
  re-cut closer to the seam rather than counting it.

Respect `AGENTS.md` §9 evidence rungs: a single live seat or pair is never a statistical claim of
model gain (`AGENTS.md` rule 6; use [optimize](optimize.md) or a measured campaign for that). What
it *does* establish is `exercised live` plumbing plus concrete qualitative findings — interface
friction, second-order overreactions, gaming loopholes, stall-escape behaviour, or artifact-quality
flaws that model-free checks cannot see. Report those upfront rather than reducing the run to
pass/fail. Nothing produced by a seed enters a production campaign.
