# Release proof

Never show these numbers to a model seat (`AGENTS.md` §2).

`bun run land -- <top> --merge --tag vX.Y.Z [--proof <run>]...` reads the proof runs (`tools/runtime/release-proof.ts`). It reports on `0.x` tags. From `1.0` it blocks, unless the bar is met or passed over with `--waive-proof <reason>`. This page is the only prose about that bar.

- **A proof run** is fresh and stands at the top commit. It has a clean receipt, one provider family, an exam frozen without faults and found sound, only admitted instruments and, once it promoted or read a full comparison, at least one powered A/A control.
- **A step in a control** is printed and spoils no run. It is expected at most about as often as the level. The rate is judged over the whole release (`table.ts --rows releases`), including the runs where the control stepped.
- **A promotion counts** when it was won on tasks written after the harness was frozen. In older logs it also needs its confirmation against the starter.
- **Every tag:** three read-only reviewers of the whole diff ([stack-pr](../../stack-pr/SKILL.md) §6), and a proof run on `claude` and one on `openai-codex`.
- **Patch on `0.x`:** at least 1 promotion per family.
- **Minor on `0.x`:** at least 2 per family, with the events of the changed mechanism, and a reported factor that moves past the spread between runs.
- **Every tag from `1.0`, patches too:** at least 2 promotions in one campaign for each of `{claude, openai-codex} x {two shared domains}`. The gate checks that much. For a major version come on top, by hand: the operator's own sign-off, `jobstat` and a cold domain as the two, and the outside results in `.claude/skills/system-audit/SKILL.md`. These runs are free of the pause at five ([SKILL.md](../SKILL.md) §5).
