# Before and after (model-free & hostile floor)

Run identical input at `before` and `after` so the commit is the single variable (`AGENTS.md` §8 rule 5): `<sha>~1` vs `<sha>` for one commit, parent PR head vs PR head for a PR, or `runs source <name>` vs fix commit. Multi-PR pairs confound individual effects — state the confound or split.

## 1. Paired worktrees and `$0` layers

```sh
git worktree add --detach ../anabasis-before-<what> <before>   # bun install --frozen-lockfile in each
git worktree add --detach ../anabasis-after-<what> <after>
```

Cut matching seeds with distinct names `sim-<what>-before` / `sim-<what>-after` from the same run and cut event (outside any open Examiner session so diverging `task.state`/`campaign.waited` counts do not confound the pair).

| Layer | Run in both arms | Read |
| --- | --- | --- |
| Hostile test | Identical test (`git show <after>:<test>`) in both | Fails before (not from missing import), passes after |
| Log & fold parity | `bun run runs replay`, `runs view`, `wri.ts read --log`, `close.ts` | Schema errors and changed reader lines across `N` logs |
| Archive flips | `bun .claude/skills/promotion-tuner/scripts/replay.ts --tree <abs> --logs data/runs` | Comparison reading or promotion flips (`k/N`) |
| Prompt & schema | `live-seat.ts prompt --tree <arm> --name sim-<what>-<arm> -- <cmd>` | Exact diff of system prompt, opening, tools, and schemas |
| Blinded actor | `live-seat.ts actor --tree <arm> --name sim-<what>-<arm> -- <cmd>` | Paired blinded subagent roleplay + debrief ([actor-sim](actor-sim.md)) |
| Decision & path | `harness-builder.ts --dry-run` and `bun run runs rehearse` | Decision row, readings, endings, event counts ([rehearsal](rehearsal.md)) |
| Sandbox wall | `bun run test -- test/solve-sandbox.test.ts test/darwin-seatbelt.test.ts` (and `test/linux-bwrap.test.ts` on Linux) | `0` failures across Seatbelt and Linux Bubblewrap |
| Cross-OS & verifier | `ANA_CHECK_HOST=<linux-runner> ANA_RUNNER_SPARE_HELD=1 bun test test/plain-workspace-and-hooks.test.ts test/verify.test.ts test/draft.test.ts test/review.test.ts test/judge.test.ts test/round.test.ts` | `0` failures across both macOS Seatbelt and Linux Bubblewrap |

Ignore the host-code digest line when diffing readers (solve-path edits change `host` while keeping `sandbox` unchanged). Pre-register intended effect, null effect, strongest objection, and side-effect checks before running (`AGENTS.md` §8 rule 4); unmentioned shifts are findings and unchanged expected lines are `unreached`.

## 2. Hostile boundary checklist (verifier, plain workspaces, hooks, judge)

Run before spending live compute whenever touching `src/kernel/{check-child,verify,extract}.ts`, `src/tools/answer.ts`, `src/audit/{judge,auditor,draft-audit,probe}.ts`, or `src/examiner/`:

- **Verifier cell & Python bridge (`test/plain-workspace-and-hooks.test.ts`, `test/verify.test.ts`):** Pre-import-captured stdout sentinel resists noisy `print(...)` and monkey-patched `json.dumps`; NumPy/Pandas scalars serialize; keyword-only defaults bind; killed/timed-out/missing external tools classify as `non-result` (never solver `fail`); `extract.py` and `pdftotext` honour `EXTRACT.maxChars` and `PY_MAX_BUFFER`.
- **Plain workspaces, hooks & concurrent sandboxes (`test/plain-workspace-and-hooks.test.ts`, `test/review.test.ts`):** File-only `submit` omits `answer.json`, tracks `deleted[]`, ignores `HOST_DOTFILES`, and enforces symlink/byte caps; non-executable `before_submit` hooks are ignored at solve time and flagged by `check_harness`; concurrent sandboxed audits sharing an ID isolate via unique roots without `EEXIST`.
- **Pairwise judge & scoring (`test/judge.test.ts`, `test/judge-rubric.test.ts`, `test/round.test.ts`, `promotion-tuner/scripts/simulate-scoring.ts`):** Swapped AB/BA cancels positional bias; pass-1 failure or call-1 `neither` short-circuits pass 2 (`swap: "skipped"`); mixed `code` + `kind: "judge"` (`tieBreak: true`) rubrics schedule `judgePair` when `roundedCodePoints === 0` while code-only lane refuses `kind: "judge"` items; null A/A false-step rate stays `<= level`.

## 3. Before landing

When simulating the top-risk unproved PRs on a stack, prioritise seat visibility/actions > scoring/refusals > readers/tooling. Run each `after` arm in a detached worktree at that PR's head, fix defects in the introducing commit, restack (`stack-pr`), and trash scratch worktrees (`/usr/bin/trash ../anabasis-{before,after}-<what> && git worktree prune`).
