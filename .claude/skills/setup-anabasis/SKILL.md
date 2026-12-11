---
name: setup-anabasis
description: "Bootstrap or verify a local Anabasis checkout (`bun run setup`, `--apply`, `--token`) without touching secrets or spending credits."
disable-model-invocation: true
---

# Set up Anabasis

`bun run setup` (`tools/runtime/setup.ts`) owns prerequisite checks, local installation, and interactive token setup. Three boundaries hold throughout:
1. **Zero paid spend:** starts no campaign, invokes no model seat, and never passes `--yes` to remote host commands.
2. **No root or browser flows inside the session:** print `sudo` commands and `bun run setup --token` for the user's own terminal.
3. **Secret isolation (`AGENTS.md` §10–11):** never open, print, or edit `.env`, `.env.runs`, `~/.claude`, `~/.codex`, or keychains (`bun run setup` checks presence without printing values), and never edit tracked files, shell profiles, or SSH configs.

## Procedure

1. **Check:** run `bun run setup` (read-only, zero network). If `bun` is missing in non-interactive shell, check `zsh -lc 'command -v bun'` (`bash -lc` on Linux); if missing or mismatched against `package.json`, show the pinned install command from `README.md`. On Linux, print any required `sudo` commands (`bubblewrap`, `kernel.apparmor_restrict_unprivileged_userns=0`).
2. **Apply once:** show status and ask once to run `bun run setup --apply` (frozen deps, `.githooks`, mode `0600` `.env`, and `test/walled-env.test.ts`).
3. **Seat credentials:** if any provider is ready, report it. For Claude OAuth (`claude/<model>`), instruct the user to run `bun run setup --token` in their own terminal (saves `CLAUDE_CODE_OAUTH_TOKEN` to `.env` mode `0600` and verifies via `bun run runs usage`). For API keys or Codex, point to `.env` (`ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`) or `codex login` (`~/.codex/auth.json`). Skip multi-host setup unless asked (`.env.runs.example`).
4. **Finish:** re-run `bun run setup` (and `bun run runs usage` if Claude OAuth is set) and point to `README.md` ("Run it") for a `--dry-run` campaign in a dedicated worktree.

## When to combine or hand off

| Scenario | Combine with / hand off to |
| --- | --- |
| Verifying repo rules, hooks, or fleet check routing after local setup | [repository-practice](../repository-practice/SKILL.md) (`preflight.ts`, `bun run gate`) |
| Launching a `--dry-run` or live campaign once credentials pass `runs usage` | [run-management](../run-management/SKILL.md) → [campaign-checkup](../campaign-checkup/SKILL.md) |
