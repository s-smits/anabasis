# Local checks, fleet routing & GitHub Actions budget

GitHub Actions runs `ci.yml` exclusively (dispatched by `bun run land -- <top> --merge`) for clean-machine proofs (macOS Seatbelt/disk-image, Linux Bubblewrap, UI browser tests). Every other check runs locally or across the fleet and posts a commit status via API.

| Check | Where | GitHub status |
| --- | --- | --- |
| `git diff --check`, secrets | pre-push hook | none |
| Static checks & nearby tests | pre-push (`ANA_PUSH_VERIFY=1`) | none |
| Reset pushed head & child PRs | pre-push (`mark`) | `mergeable` pending |
| Doubled-commit detection | `stack.ts`, refused by `land` (`pulls.ts`) | none |
| Per-commit proof & top gate | `bun run land -- <top> --sanitize` | `ana/commit`, `mergeable` |
| Clean-machine suite (+ `ci-fixes` on test failure) | `ci.yml` via `land --merge` | `ci.yml` |
| Final stack gate | `land --merge` | `ana/stack-gate` (required on `main`) |

`--no-verify` bypasses the pre-push hook and its pending reset.

**Actions budget: one `ci.yml` run per stack landing, under \$100/month.** `land --merge` reuses a run already on the top's head and reruns only untaken jobs. Run `bun run gate` at the top first, inspect flaky failures before re-dispatching, and never restack a proved top between `ci.yml` and `--merge`. A manual `gh workflow run ci.yml` is only for a Linux-only surface or on operator request. Measure before and after any check-relocation PR:

```sh
gh run list --limit 40
```

## Fleet check routing (`tools/runtime/router/`: `router/install.ts` installs the `bun` starter once, which runs the router of the worktree it is called in)

- `bun run test|typecheck|lint|secrets|gate` and `bun test`: unset `ANA_CHECK_HOST` (`auto`) probes 1m load/core across the `ANA_CHECK_HOSTS` pool (default `all`: local + `ANA_HOSTS`, `tools/runs/load.ts`, 5s timeout `ANA_RUNNER_PICK_WAIT`) and picks the least-loaded free slot (falling back to local). `ANA_CHECK_HOST=here` forces local; naming a host targets it directly, overriding `ANA_CHECK_HOSTS`. `ANA_CHECK_HOST=linux` takes a Linux host from `ANA_CHECK_HOSTS` under `0.5` load/core, else one of `ANA_REMOTE_HOSTS`, else a busy one. `ANA_CHECK_HOST=all` splits `test` into balanced chunks via `test/.test-timings.json` over hosts under `0.5` load/core.
- `bun run land` with unset `ANA_CHECK_HOST` (`checkPlaces`, `tools/runs/host-config.ts`) fans per-commit passes across `ANA_CHECK_HOSTS` up to each host's `checks` limit (default `2`) via `spread`, retrying no-verdict exits (`255`/`75`/`69` = `NO_VERDICT`) elsewhere. `test-code-alignment`'s `mutate.ts` runs in disposable copies across `ANA_CHECK_HOSTS` plus `ANA_REMOTE_HOSTS`, sharing these slots and leaving one free.
- Transfers working tree (including uncommitted edits) as one synthetic commit; slots reinstall only on lockfile or Bun pin changes; `runs retire` trashes slots idle `>= 7` days (`trashIdleSlots`).

## Placing a new check

1. Needs an independent clean machine? Add a step to `ci.yml` (no second workflow).
2. Should block push? Fast -> pre-push hook; slower -> `ANA_PUSH_VERIFY=1`.
3. Should block landing? Add to `bun run land`.
4. Read-only stack check? Add to `stack.ts`.

Publish local statuses via `gh api -X POST repos/{owner}/{repo}/statuses/<sha> -f state=... -f context=<name>` (declare context once in `tools/runtime/pulls.ts` or `land.ts`).
