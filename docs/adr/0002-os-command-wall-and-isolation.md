# ADR 0002: OS command wall, Seatbelt/Bubblewrap isolation, and seat roots

## Status

Accepted

## Context

Confined seats (Solver, Builder, Examiner) need host toolchains and optional package-index access while remaining unable to read evaluation secrets (the repository, sibling worktrees, stored packs, host `$HOME`, other seats' roots, or verifier cells) or mutate host state outside their seat root.

## Decisions

1. **Allow-read-by-default with explicit secret denials (`src/sandbox/isolation.ts`)**
   Because seats invoke host compilers, interpreters, and system libraries, the wall permits reads by default and denies secret subtrees: the repository, every sibling worktree (preventing cross-worktree `.ana` log reads), stored pack roots, host `$HOME` (rejecting relative `HOME` values in `closedHome`), and `SCRATCH_ROOTS` (`ana-built-bash` and `ana-host`). Runtime prefixes (`nodeRuntimeReadRoots`, `darwinToolchainInstallRoots`, `pinnedPythonDir`) are reopened read-only, with ancestor `file-read-metadata` rules (`traversalMetadataRules`) so `realpath` succeeds without making parent directories listable.

2. **Darwin Seatbelt base, path aliasing, and ancestor relocation (`src/sandbox/darwin-seatbelt.ts`, `src/sandbox/toolchain.ts`)**
   - Adapted from `@anthropic-ai/sandbox-runtime` (Apache-2.0, commits `f7a0f19fd2` and `295f0e1af832131efe40db22f2c65a57f461d849`).
   - Deliberate departures from upstream: removed per-session random `(with message ...)` log tags so identical policies hash to deterministic profile bytes; omitted unused AppleEvents/MachLookup branches; mapped `network` to `trustd` and `TrustEvaluationAgent` for Go and `/usr/bin/curl` TLS validation; permitted `(allow sysctl*)` for JS/Java runtimes while keeping `(deny process-info* (target others))`; restricted move-blocking rules to canonicalised literal paths rather than globs.
   - macOS Seatbelt does not mediate `sysctl(KERN_PROCARGS2)` for same-UID processes, even under `(deny default)`. Command lines and environments of sibling and ancestor same-UID processes (including campaign/benchmark host processes such as `harness-builder.ts` and `pi-solve.ts`) therefore remain readable on macOS (strict Rule 3 cross-seat command hiding requires Linux PID namespaces). To keep credentials out of `claude` child and `caffeinate` `KERN_PROCARGS2`, the Claude backend delivers OAuth tokens and API keys over pipe file descriptor 3 (`CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR` / `CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR`) rather than child environments, and `caffeinate` spawns with an empty environment.
   - Because Seatbelt matches path strings rather than inodes, `canonicalForms` expands both lexical and canonical paths (e.g. `/var` and `/private/var`), and `moveBlockingRules` blocks `file-write-unlink` and `file-write-create` on every ancestor (excluding `/`) so a confined process cannot rename an ancestor directory out from under a denial rule.
   - `userTempRules` denies Darwin's shared `DARWIN_USER_TEMP_DIR` as a whole (which `mktemp` and `/usr/bin` shims reset `TMPDIR` to) and permits only entries matching `mktemp` (`*.XXXXXXXXXX`), Python `tempfile` (`tmpXXXXXXXX`), and `xcrun` shim cache (`xcrun_db`, `xcrun_db-XXXXXXXX`) patterns, blocking arbitrary non-pattern host files in that directory. Character classes are repeated explicitly because Seatbelt regex syntax lacks counted quantifiers.
   - Active developer tool directories precede `/usr/bin` on `PATH` to bypass `xcrun` shims that reset `TMPDIR`.
   - `PIP_BREAK_SYSTEM_PACKAGES` and `UV_VENV_RELOCATABLE` (`src/sandbox/isolation.ts`) let confined seats install into their private `HOME` under PEP 668 while keeping frozen `.toolchain/` venvs relocatable.

3. **Linux Bubblewrap posture (`src/sandbox/linux-bwrap.ts`)**
   - Binds host `/` read-only with unprivileged user, IPC, UTS, cgroup, and PID namespaces, dropping all capabilities and mounting fresh `/proc` and `/dev`. Protected directories are overmounted with empty `tmpfs` and protected files (including symlink targets outside denied paths) with read-only `/dev/null`.
   - `--disable-userns` is mandatory and never dropped on older `bwrap` (<0.8.0) because it prevents confined children from nesting user namespaces.
   - Both Darwin and Linux fail closed when an outer sandbox is detected (`surroundingSandbox`), refusing to nest or claim external isolation.
   - When `/etc/resolv.conf` resolves outside standard system roots (e.g. `/run` under `systemd-resolved`), only the resolved file is bound rather than its enclosing directory.

   - The sandbox exposes a writable `.toolchain` only for the current attempt. The two calling conventions use one executable path. On Linux a Bubblewrap overlay uses a frozen lower tree and private upper and work directories outside the visible root. File workers close before another mount uses the same upper directory. On macOS `clonefile` shares APFS blocks until modified and requires a common volume. Neither failure path falls back to copying the tree or editing the source. Comparisons keep the digests they opened. Registered names and schemas remain fixed.

4. **Stable policy hashing and network-reach pinning (`src/sandbox/isolation.ts`, `src/tools/command.ts`)**
   - `policyHash` includes `network` only when `false` so existing seat policy hashes remain stable.
   - `probeSandbox` uses POSIX `true` rather than `:` because special builtins abort POSIX shells such as `dash` when redirection fails.
   - `probeReach` runs without the harness `.toolchain/` on `PATH` so a candidate cannot contaminate `REACH` or `COMPARISON_REACH`. For comparisons, reach is pinned per `(comparison, policyHash)` so both arms observe identical installer prompt text even if an `unreached` reading expires mid-comparison.

5. **Walled upstream `ExecutionEnv` worker (`src/tools/env.ts`, `src/tools/command.ts`)**
   Every seat file and shell tool executes upstream `pi-durable`'s `NodeExecutionEnv` inside a small worker staged under read-only `kept`, rather than reimplementing filesystem semantics on the host. Commands that bring staged files copy them inside the wall from `kept` into a fresh `TMPDIR` directory so the host never writes into a seat-writable directory susceptible to symlink races. All operations on a seat share a queue because `runSandboxed` reuses one `command.sb` and `leader` file per seat.

6. **Process-owned seat roots and Darwin holder teardown (`src/sandbox/policy.ts`, `src/meta/subprocess.ts`)**
   - Seat roots carry a sibling `.owner` symlink whose target encodes `<pid> <host> <start>` (start time in UTC). `claimRoot`, `releaseLeft` and `runs` releases take the claim of a left root before they end its processes or delete its files, so a late caller cannot delete a live winner's root. Records are replaced by a rename under `flock` on the parent directory. A holder on this host counts as live when `ps` fails. `claimRoot` moves the left root aside first, so a file inside it that cannot be deleted does not block its path. It refuses an unclaimed root before writing a record, since a record left by a crash would mark that root for deletion.
   - `endHolders` is Darwin's equivalent of PID-namespace teardown: it queries `libproc` (`processTable`) and sends `SIGKILL` to every process whose cwd or executable is inside the canonical root, plus group members and descendants, looping until two consecutive listings find no holders (closing the fork race) or 1 second elapses.
