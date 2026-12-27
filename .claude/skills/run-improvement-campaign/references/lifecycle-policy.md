# Release proof

Never show these numbers to a model seat (`AGENTS.md` §2).

`bun run land -- <top> --merge --tag vX.Y.Z [--proof <run>]...` reports these bars on `0.x` tags. From `1.0` they block, unless met or passed over with `--waive-proof <reason>`.

- **Every tag.** Three read-only landing reviewers, and fresh runs at the top commit on `claude` and `openai-codex`, each with a clean receipt, one provider family, 0 false A/A steps, 0 reverts and 0 unadmitted instruments.
- **Patch:** at least 1 confirmed promotion per family.
- **Minor:** at least 2 per family, with the events of the changed mechanism, and a reported factor that moves past the spread between runs.
- **Major:** the operator's own sign-off, at least 2 confirmed promotions in one campaign for each of `{claude, openai-codex} x {jobstat, a cold domain}`, and the outside results in `docs/backlog/v1-bar.md`. These runs are free of the pause at five ([SKILL.md](../SKILL.md) §5).
