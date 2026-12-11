# Live seat & post-simulation debrief

A live seat places a real model in a single seat starting from a recorded campaign state (or fresh custom-domain seed) when the question depends on live model behaviour or real provider/sandbox integration. Sizing, portfolio mix, and cut-point tables live in [SKILL.md](../SKILL.md).

## 1. Commands (`scripts/live-seat.ts`)

```sh
bun --env-file=<env> .claude/skills/system-path-simulation/scripts/live-seat.ts start \
  --tree <worktree> --name sim-<what> --out <scratch>/arm-a --cap 10 --minutes 45 \
  [--login <N>] --model opus|gpt-6.2-sol|astra --effort high \
  [--debrief "Verify Builder adopts plain workspace without JSON boilerplate"] \
  -- tools/eval/draft.ts --session d-1 ...

bun .claude/skills/system-path-simulation/scripts/live-seat.ts read --seat <scratch>/arm-a
bun .claude/skills/system-path-simulation/scripts/live-seat.ts trace --seat <scratch>/arm-a
bun .claude/skills/system-path-simulation/scripts/live-seat.ts debrief --seat <scratch>/arm-a \
  --target "Verify Builder adopts plain workspace without JSON boilerplate" [--dry-run]
```

- `start` validates the `sim-<what>` seed (`seed.json`, no dangling symlinks), checks locked `campaign.setting` solver model/effort for solver-bearing commands, auto-forwards `--cap` to `session.ts`/`checkpoint.ts`, checks `codexAuthStatus()` fail-closed, runs under `nice` in its own process group, enforces `--cap` / `--minutes`, releases leftover sandboxes, prints `read` on exit, and—when `--debrief "<target>"` is set—runs an automatic post-simulation debrief writing `<out>.debrief.md` regardless of whether the seat stopped itself or hit `--cap` / `--minutes`.
- `debrief` runs the post-simulation self-review standalone on any finished `--seat <prefix>` (or `--log <path> --from <event>`), reusing saved `debriefTarget` from `<seat>.json` unless overridden by `--target`. Pass `--dry-run` to inspect the exact debrief mode, model, and prompt packet at `$0`.
- `read`, `stop`, `compare <prefix>...`, `calls`, `forks`, `cut`, `trace` (single seat or `trace <before> <after>` diff), `prompt`, and `actor` cover the full lifecycle without touching `log.jsonl`.

## 2. How post-simulation debrief works

Debrief runs **strictly after** the simulation stops, writes **zero events** to `log.jsonl`, uses **zero tools** (`tools: []`, 1 turn), and never mutates `claude-sessions/` or `states/`:

- **Claude seats with a clean saved transcript (`forked-session`):** Stages an isolated temporary copy of `<campaign>/claude-sessions/<root>.jsonl` at the target session's completed final turn via `backends({ claude: { fork } })` and runs 1 tool-less turn (`forkSession: true`) in an ephemeral scratch directory on the exact Claude model while its full lived session context is intact.
- **Codex (`gpt-6.2-sol` / `gpt-6.2-astra`), Antigravity, Gemini, comparisons, or mid-tool interrupted seats (`trace-replay`):** Builds a bounded first-person packet from the exact run reading, `artifactSummary`, and turn-by-turn tool calls/errors/outputs (tail-retained so recent turns stay intact), and runs 1 tool-less turn on the same model family (`--model`/`--effort` overridable; defaults to `medium` effort). Manual `live-seat.ts stop` skips automatic debrief so teardown never races a live debrief; run `live-seat.ts debrief --seat <prefix>` afterward if wanted.
- **Epistemic guard (`P2`):** Treat the model's debrief strictly as a friction lead (like `environment_notes`), cross-checked against `live-seat.ts trace` and actual produced artifacts rather than accepted unverified.

## 3. Model-family notes (Codex vs Claude)

- **Codex (`gpt-6.2-sol` / `gpt-6.2-astra`):** Omit `--login`; auth checks `~/.codex/auth.json` fail-closed. Because Codex writes no `claude-sessions/*.jsonl`, combine: (1) older-mechanics session-boundary cuts (`--before d-1|x-<n>|b-<n>|g-<n>`), (2) unseen custom-domain/`--seed-dir` seeds, and (3) concurrent multi-arm waves. Check `live-seat.ts forks <run>` first for locked solver effort (`hhmm` locks `solver=medium`, so pass `--effort hhhm` when cutting `b-*`/`g-*`). Size `--minutes 45`–`60` on `high` (wall time, not `--cap 10`, binds). Record a Mode B Opus prediction/falsifier in `predictions.md` (`docs/model-families.md`).
- **Claude mid-session forks (`cut` + `--fork-from`):** Prefer `harness-builder.ts --moves 1 --fork-from b-1 --at-turn <k>` over standalone `session.ts` so `compare` and campaign supply stay active. Mid-session forks start from the last checkpointed `states/` or `examiner-homes/` snapshot; require `before` to reproduce the failure before reading an `after` escape as a lead, and pair with a positive control where `before` already succeeded.

## 4. Rules of this case

- **Use the production prompt verbatim during the simulation.** Never tell the model it is in a simulation or hint at the target until *after* the simulation ends (inside `debrief` alone).
- **Keep live runs bounded and operator-approved.** Launch in background, check health at +3 min (`read` + `<out>.err` tail), wait reactively on exit/smart hook, and inspect `trace` + `<out>.debrief.md` + raw artifacts blind to arm before writing verdicts.
- **A seam never reached is `unreached`, not `held`.** Single live runs establish `exercised live` plumbing plus concrete friction/behavioural leads (`AGENTS.md` §9), never statistical gain. Trash throwaway seeds (`/usr/bin/trash .ana/d2/sim-<what>`) once recorded.
