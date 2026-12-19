# Blinded seat-acting simulation (model-free)

Run a real behavioural walkthrough at `$0` campaign spend when static prompt diffs or scripted rehearsals cannot tell how a seat will actually read new prompts, home files, tool schemas, or error messages. A fresh subagent inhabits the exact seat under its real information wall (`AGENTS.md` §1) before seeing any diff or intent, then steps out of character to debrief against your custom target.

## 1. Render the blinded actor packet (`$0`, zero log writes)

```sh
bun .claude/skills/system-path-simulation/scripts/live-seat.ts actor \
  --tree <worktree> --name sim-<what> [--model <m> --effort <e>] -- <command> <its flags>
```

The packet shows a fresh opening at the selected cut, including pending practice advice for that recipient. It cannot reconstruct a persistent conversation or its next wake. Check those in a live session.

Supported commands: `tools/eval/draft.ts`, `tools/eval/examine.ts`, `tools/campaign/harness-builder.ts`, and `tools/campaign/session.ts`. `actor` prints:

- `=== ACTOR SIMULATION BRIEF`: in-character operating contract (emit concrete JSON tool calls matching `=== SCHEMA`; stay in role until debriefed).
- `=== HOME SNAPSHOT`: read-only factual view of the seat's own home at the cut (for Builder: parent `harnessInventory`, `BUILT_AGENTS.md`, `kept/`, and released `shared/practice/` task IDs/public inputs only — never held-out tasks or hidden values; for Draft and Examiner: `$HOME` files — including synced `metrics.json`/`reviews.json`/`tasks/` on Examiner — and `seeds/` when `--seed-dir` is set).
- Exact verbatim `=== SYSTEM`, `=== OPENING`, `=== TOOL`/`=== SCHEMA` (including `bash`/`read`/`write`/`finish` and `from_file` on Draft and Examiner), `=== NUDGE`, and `=== FINISH`.

For a `before` vs `after` comparison, render two independent packets from the `before` and `after` worktrees on matching `sim-<what>-before` / `sim-<what>-after` seeds and spawn two separate blinded subagents in parallel.

## 2. Phase 1 — Blinded roleplay (3–6 simulated turns)

Spawn a fresh read-only subagent (`research` or read-only `self`) given **only** the `live-seat.ts actor` output — never the PR diff, commit message, hypothesis, or repository source (`P1`, `P6`):

- Instruct it to act strictly as the seat for Turn 1: write its reasoning and emit concrete JSON tool call(s) matching `=== SCHEMA`.
- Supply realistic host tool results back via `send_message` (computed read-only from the staged seed/home, verifier, or schema validator — never coaching the seat), stepping 3–6 turns or until it calls `finish` / `compare` / `draft_exam` / `update_taskset`.
- Record concrete behavioural signals: schema errors on Turn 1, missed home files, unnecessary polling/retries, tool-loop traps, or incentive pulls toward shortcuts.

## 3. Phase 2 — Unblinded in-context debrief (1 turn, same subagent)

Once Phase 1 ends, send one final `send_message` to that **same** subagent while its in-character experience is still live:

> Step out of role. Our custom target for this simulation was: `<custom target>`. Based strictly on what you just experienced inside the seat (system prompt, opening, home snapshot, tool schemas, and tool outputs): (1) what steered you cleanly toward the target, (2) where did you hit ambiguity, friction, wasted turns, or conflicting incentives, and (3) what single structural change (deletion, schema fix, home-file layout, or prompt edit) would improve the seat most?

Treat self-reported explanations as friction leads (`P2`), verified against the actual Phase 1 tool calls. Escalate to `swarm-simulation-agentic-system` only when redesigning interactions across 3+ seats simultaneously.
