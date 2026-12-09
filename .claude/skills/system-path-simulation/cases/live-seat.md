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
  [--login <N>] --model opus|gpt-6.2-sol --effort high -- tools/eval/examine.ts --session x-9 ...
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
- `prompt --tree <worktree> --name sim-<what> -- tools/eval/examine.ts|draft.ts|tools/campaign/harness-builder.ts|session.ts <its flags>`
  renders the exact system prompt, opening, tool descriptions, tool parameter schemas (`=== SCHEMA`),
  and nudges for Examiner, draft, Builder-led (`harness-builder.ts`, including `examine`, `compare`,
  `wait`, and `campaign_status`), or standalone Builder (`session.ts`) without launching a model or
  writing log events.
- `forks <run or log> [--role draft|exam|build|all] [--all]` scans real `claude-sessions/` and
  `log.jsonl` turns across `d-1`, persistent `x-*`, and Builder-led `b-1`, curating `friction`,
  `sink`, `pivot`, and `control` candidates with exact `--events` cuts and harness/home snapshot
  drift notes.
- `cut --from <run or dir> --tree <worktree> --name sim-<what> --session <id> --at-turn <k>` cuts
  an aligned seed immediately after turn `k` (validating the transcript fail-closed via
  `transcriptTurns` first) and prints the ready-to-run `live-seat.ts start` command.
- `trace (--seat <prefix> | --log <path> [--from <event>]) [--session <id>]` prints turn-by-turn
  tool calls, error streaks, slow shell calls (`>= 30s`, excluding wait/compare tools), and
  summarised thinking headlines; `trace <before> <after>` aligns two seats side-by-side and flags
  the first diverging post-cut turn.
- `compare <prefix>... [--gates N]`, `pairs <control>,<arm>...`, and `calls [--role exam|draft|build|referee|solve|all] <log or folder>...`
  aggregate paired arm rounds ([optimize](optimize.md)) and multi-seat call/slow-call censuses.

Two arms of an ablation use two seeds cut at the identical event (`sim-<what>-before` and
`sim-<what>-after`), either in separate worktrees differing by one commit or in one worktree
differing by a single CLI flag. Pass `--model` (`opus`, `sonnet`, `gpt`, `gpt-6.2-sol`,
`<provider>/<id>`, or four comma-separated models) and `--effort` (`low`, `medium`, `high`,
`xhigh`, or four `lmhx` letters) on `live-seat.ts start` or `prompt` to seat any of the five
commands (`harness-builder.ts`, `draft.ts`, `examine.ts`, `session.ts`, `checkpoint.ts`)
uniformly — or pass explicit seat flags after `--` (never both).

## Codex (`gpt-6.2-sol`) seats

The pi Codex backend (`openai-codex/gpt-6.2-sol`) runs through `live-seat.ts` with `--model gpt-6.2-sol`
(or `--model gpt`, defaulting to `xxhh`, or `--effort high` for `hhhh` across all seats):

- **Auth (no `--login`):** Omit `--login` (Claude-only). `live-seat.ts start` checks
  `codexAuthStatus()` fail-closed before spawning and refuses expired/missing `~/.codex/auth.json`.
- **Session-boundary cuts:** Codex writes no `claude-sessions/*.jsonl` transcripts and refuses
  `--fork-from`, so seed at session boundaries (`bun run runs seed --from <run> --name sim-<what> --before d-1|x-<n>|b-<n>|g-<n>`).
  `live-seat.ts forks <run>` falls back to listing those `log.jsonl` session boundaries with turn,
  error, and slow-call counts.
- **Solver matching:** Because `campaign.setting` locks the solver inside `log.jsonl`, cut Builder
  (`practice`) and Comparison angles from a Codex `gpt-6.2-sol` source run so every seat runs on
  Codex; `draft.ts` and `examine.ts` run all seats on `gpt-6.2-sol` on any seed cut.
- **Pacing:** `gpt-6.2-sol` at `high` takes longer per turn than Claude `medium`; size `--minutes`
  generously (`25–45m`) while keeping `--cap`, `--tries`, `--proposals`, or `--practice-solves` bounded.

## Mid-session forking (seed-only)

`tools/campaign/harness-builder.ts`, `tools/eval/examine.ts`, `tools/eval/draft.ts`, and
`tools/campaign/session.ts` take `--fork-from <session|path.jsonl> --at-turn <k> [--nudge <text>]`,
refused outside a `sim-<what>` seed and off a Claude seat. For the current Builder-led campaign
structure (`b-1`), prefer `harness-builder.ts --moves 1 --fork-from b-1 --at-turn <k>` over
standalone `session.ts` so `examine`, `compare`, `wait`, and `campaign_status` stay in the seat's
tool schema; `harness-builder.ts` validates the fork and checks that the next move opens Builder
(`build` or `examine`) before `endCut`, refuses `--moves 0` and non-Builder cuts, refuses to retry
unforked on crash, suppresses auto-starting a background Examiner on the forked turn, and consumes
the fork on the first conversation only. Examiner, draft, and Builder sessions save their
Claude Code transcripts after every turn as `<campaign>/claude-sessions/<session>.jsonl` (continued
sessions save under the conversation's first session; solves and Referee votes save none). A fork
reads the transcript from the seed or its source campaign, truncates the staged copy at the last
entry of complete assistant turn `k` (stripping pinned `prompt_snapshot` system prompts and any
later `compact_boundary`, so pre-compaction turns fork cleanly too), and resumes it with
`forkSession: true`. A turn with unanswered tool calls or split mid-turn by a compaction is refused.
The new worktree's system prompt and tools apply from turn `k + 1`, opening with `--nudge` (or
`"Continue from where you left off."`); inspect at `$0` with `live-seat.ts prompt`. Keep `--nudge`
out of ablations unless the nudge is the variable. `live-seat.ts forks` and `cut` report whether
`harness/` or `examiner-home` had uncheckpointed writes since the last snapshot (`states/` or
`examiner-homes/`).

**Paired failure-turn forks and positive controls.** When an archived run stalled, looped,
miscalibrated difficulty, or missed a defect at turn `k + 1` — and the tested change lives in the
system prompt or tool definitions — cutting with `live-seat.ts cut` and forking both `before` and
`after` at turn `k` runs only the next few turns (while still replaying the cached transcript prefix
through turn `k`). Require `before` to reproduce the failure first: if `before` escapes on its own,
mark the failure `unreached` rather than crediting `after`. Pair failure cuts with a matched
positive control where `before` behaved well so regressions on healthy seats are visible. One
matched pair is a lead (`AGENTS.md` rule 6); repeated pairs and A/A noise floors go through
[optimize](optimize.md).

## Post-run trace and artifact inspection

`live-seat.ts read` reports counts, not reasoning quality. Before writing the behavioural reading
for an angle, run `live-seat.ts trace` (or `trace <before> <after>` on paired arms) and inspect raw
records:

- **Thinking and retry traces:** `live-seat.ts trace` reads summarised thinking
  (`"thinking-display": "summarized"`, `src/agent/backends/claude.ts`) from
  `<seed>/claude-sessions/<first-session>.jsonl` for Claude Examiner, draft, and Builder seats, plus
  error streaks and turn-level tool errors across every seat (`log.jsonl` for solves, Auditor,
  judge, and non-Claude seats). Use `live-seat.ts calls --role <seat|all>` for failed-call kinds and
  slow shell calls across logs.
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
