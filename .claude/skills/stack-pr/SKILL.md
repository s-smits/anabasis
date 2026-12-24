---
name: stack-pr
description: "Place, commit, push, restack, sanitize, or land pull requests (`stack.ts`, `republish.ts`, `bun run land`, PR titles/bodies/labels, release notes)."
---

# Stack a pull request

Open PRs form linear stacks on `main` landing as one unit (`AGENTS.md` §11). **Top** = tip of the active chain (or `origin/main` for a new stack). Whole-stack regrouping and deep simplification live in [consolidate-stack](../consolidate-stack/SKILL.md).

## 1. Read the stack first

```sh
git fetch origin --quiet
bun .claude/skills/stack-pr/scripts/stack.ts [--branch <branch>]
```

Re-run immediately before `git worktree add`, `gh pr create`, and any branch-rewriting push. Compare the PR base chain with GitHub’s linked count and Git ancestry. A child missing its parent needs replay even when GitHub shows the expected base.

## 2. Place the change

- **Extend the owning open PR** when fixing, simplifying, completing, or superseding its own code (shared file alone != ownership). Fold into its commit if childless; otherwise append, restack above via `bun run land -- <top> --sanitize` (or `git rebase --onto` for your own branches), and push with `--force-with-lease`.
- **Otherwise stack a new draft PR on the cycle's top** (`gh pr create --draft --base <top>`). Never base mid-stack; a parallel stack on `main` requires operator approval.
- **Never edit another session's PR** without operator approval (replaying its commits unchanged during restack is allowed).

## 3. Worktrees & commits

One worktree per PR from pinned top SHA, with `bun install --frozen-lockfile`:
```sh
git worktree add -b claude/<topic> ../anabasis-<topic> <top-head-sha>
```
Never branch inside a live-run worktree (`bun run runs pulse`) or use `git stash` (salvage via `git diff --binary HEAD > <scratch>/work.patch` + `git apply --3way`). Every commit must pass checks independently (`--fixup` + `--autosquash`). Keep hooks enabled (`bun run hooks:install`) and run `/simplify` before pushing source diffs.

## 4. Run what CI runs

`.github/workflows/ci.yml` runs only when dispatched by `land --merge` (or `ci-fixes` on test-only failure): **darwin** (`typecheck`, `lint -- --strict`, `format:check`, `secrets`, `test`), **darwin-ui** (`ui:build`, `test -- packages/ui/test`), and **linux** (Bubblewrap `test`, `ANA_CLIMB=1 test -- test/climb.test.ts`).

`bun run gate` runs both Darwin jobs locally + `tools/loc/source-policy.ts` + `simplify -- --gate` (`-- --static` limits tests to adjacent hops). Run it at the top before `--merge` so the single `ci.yml` dispatch passes first time ([repository-practice/references/local-checks.md](../repository-practice/references/local-checks.md)).

## 5. Publish, title & describe

```sh
git push origin <sha>:refs/heads/<branch>
git push --force-with-lease=refs/heads/<branch>:<old-sha> origin <sha>:refs/heads/<branch>
gh pr create --draft --base <parent> --head <branch> --title "<title>" --body-file <file> --label importance:I<n> --label <category>
bun .claude/skills/stack-pr/scripts/republish.ts --link <new-pr> --yes
```

Once GitHub shows the new head, `--link` extends the uppermost native stack or creates one if none exists. It preserves splits, edits no bases and pushes no commits. A fully linked chain needs no writes. A single PR can stand alone.

Standard push runs `git diff --check` + secrets (`ANA_PUSH_VERIFY=1` adds `gate -- --static`); commits stay unproved until `bun run land -- <top> --sanitize` (`ANA_GATE_FRESH=1` bypasses tree-hash cache). Every PR opens as draft with one `importance:I0`–`I3` label and `>= 1` category (`CATEGORIES`, `tools/runtime/land.ts`).
- **Title:** imperative `<= 10` words in canonical nouns (no colon, rationale, or prefix like `Ix:`, `stackN:`, `area(scope):`; keep operator titles verbatim).
- **Body:** open with `Stacked on #<n>.`, summary paragraph, **Problem and method** (counts/denominators, owner, related PRs, archive replay diffs), **Validation and limits** (commands, host, pass/skip/fail, evidence rung §9, untested surfaces). Update title/body on every push.
- **Dependency upgrade:** read changelog and export diff first; list adopted and declined deletions of superseded code.

## 6. Restack, land & release notes

Preview first. For a missing link use `--link`. For an approved replay use `--onto-main` with the top PR. Add `--append` once per separate chain to join, in bottom-to-top order. Each number names the top of a whole chain.

```sh
bun .claude/skills/stack-pr/scripts/republish.ts --link <top>
bun .claude/skills/stack-pr/scripts/republish.ts --onto-main <top> [--append <other-top>] ...
bun .claude/skills/stack-pr/scripts/republish.ts --resume [--yes]
```

Add `--yes` to apply. Replay keeps unchanged heads, retargets changed bases before the atomic leased push, then links and checks the result on GitHub. Only one publisher runs per clone. If publication stops, inspect `--resume` in the same clone. It checks GitHub again before repeating a write. If the trunk or a branch has moved outside the plan, inspect the remote changes and replan. Resolve forks, overlapping history and conflicting commits first. Native stacks must cover the chain from the bottom in order, without gaps or overlaps. Use [consolidate-stack](../consolidate-stack/SKILL.md) for reordering or absorbing PRs.

Before a manual rewrite, check `gh pr list --base <branch>` and retarget dependants first so GitHub keeps them open. Confirm GitHub shows the pushed head before `--sanitize`.

Merging, tagging, and skipping lower-stack proofs with `--from <pr>` require explicit operator approval:
```sh
bun run land -- <top> [--watch] [--sanitize [--from <pr>] | --merge [--alone] [--tag vX.Y.Z [--proof <run>]...]]
bun run split -- <pr> --yes   # split stack prefix (operator approval)
```

Before `--merge --tag vX.Y.Z`: (1) `land.ts` checks `--proof` logs at `top` (clean receipts, one recorded provider family, `0` A/A false steps, `0` reverts, `0` unadmitted instruments: advisory on `0.x` tags — patch `>= 1` confirmed promo/family, minor `>= 2` confirmed promos/family plus a reported factor moving past inter-run spread — and **blocking** on `major >= 1` tags unless the `4`-cell single-campaign bar `>= 2` confirmed promos across `{claude, openai-codex} x {>= 2 domains}` passes or `--waive-proof <reason>` is passed, [lifecycle-policy.md](../run-improvement-campaign/references/lifecycle-policy.md)) paired with a pre-tag settled `buffer` canary check ([anti-regression](../anti-regression/SKILL.md)); (2) three read-only reviewers over `origin/main..<top>`: **Measurement** (`seat-view.ts --base origin/main`, wall tests, `runs replay`, rungs), **Run's life** (kill/stop/limit recovery, locks, dry runs), **Owner & shape** (`git complexity origin/main <top>`, rules 12–13, hostile tests, `"Not done"`); (3) optional fluid pre-proof alignment pass once at stack top after `--sanitize` and before launching proof runs or dispatching `ci.yml` ([test-code-alignment](../test-code-alignment/SKILL.md): full-diff `reach.ts --diff origin/main` + changed-line mutation across the same configured sources, stacking any alignment-fix PR before proof receipts pin `headSha`).

Release notes (`gh release edit vX.Y.Z --notes-file <file>`): 550–800 words — opening sentences (what changed, small vs big release, proof run), `Includes **N PRs from #a to #b**, merged at \`<sha>\`.`, 3–4 subject groups with counts/PRs, and **Validation and limits** (zero host/login/account names). Open every stack status report with PR number/base/head, bodies read (`n of N`), proof status, ETA, armed hooks, and net prod lines for consolidations.

## When to combine or hand off

| Scenario | Combine with / hand off to |
| --- | --- |
| Folding or shrinking a multi-PR open stack before release | [consolidate-stack](../consolidate-stack/SKILL.md) (`analyze.ts`, `republish.ts`) |
| Cleaning your working diff (`H1`–`H11`) or rewriting a compartment before push | [simplify](../simplify/SKILL.md) or [commit-r](../commit-r/SKILL.md) |
| Checking preflight obligations, CI budget, and check placement | [repository-practice](../repository-practice/SKILL.md) (`preflight.ts`, `local-checks.md`) |
| Running the optional pre-proof stack reach and mutation alignment pass | [test-code-alignment](../test-code-alignment/SKILL.md) (`reach.ts` and `mutate.ts sweep`, both with `--diff origin/main`) |
| Verifying dual-family `--proof` runs, unseen `after` reads, and A/A bar before `--merge --tag` | [campaign-checkup](../campaign-checkup/SKILL.md) + [comparison-reading](../comparison-reading/SKILL.md) + [run-improvement-campaign](../run-improvement-campaign/SKILL.md) |
| Exporting "open PRs in md format" for an external review | [oracle-handover](../oracle-handover/SKILL.md) (`open-pulls.ts --diffs`) |
