# Per-machine `.toolchain/setup` build cache and `foreign-python.ts` retirement

Status (updated 15 December 2026): `.toolchain/env.sh` sourced via `BASH_ENV` in walled seat shells and on the native `pi-durable` bench (`src/builder/store.ts`, `src/builder/tools.ts`, `src/sandbox/isolation.ts`) is exercised live. Only per-machine `.toolchain/setup` materialisation and retiring `studies/shared/foreign-python.ts` remain planned (historical November archive counts live at `c999c9fe4:docs/backlog/toolchain.md`).

## Remaining planned changes

1. **Per-machine `.toolchain/setup` build cache (planned).**
   - Allow Builder to write an executable `.toolchain/setup` (`uv sync --frozen`, `cmake && make`, `cargo build`, `R CMD INSTALL`, `npm ci`) while keeping `.toolchain/bin/`, `.toolchain/lib/`, sources, `env.sh`, and `setup` inside the content-addressed harness digest and excluding machine-specific build outputs (`.venv/`, compiled native binaries).
   - On first open on a target machine (`src/harness/open.ts` and `studies/shared/bundle.ts`), run `setup` once inside a walled shell with Builder network/time limits against one writable cache directory keyed by `(platform, pinned Python, tree digest)`, mounted read-only into subsequent solves and referenced from `env.sh`.
   - Log `setup` exit status, duration, and output digest; require `setup` to pass at `store.ts` freeze on the Builder's host.
   - Falsifier before landing: freeze a macOS `arm64` harness containing C source, a Python lock, `setup`, and `env.sh`; open it on the Linux `x86_64` runner and execute `--help` across all programs with `0` failures and identical source tree digests before and after build.
2. **Retire Python-specific cross-OS rebuild shims (after step 1).**
   - Once no active benchmark target predates step 1, delete `studies/shared/foreign-python.ts`, `UV_VENV_RELOCATABLE` / `PIP_BREAK_SYSTEM_PACKAGES` shell workarounds, and the Python-specific half of bench portability checks while keeping `foreignFiles` (`src/harness/place.ts`) to reject stray machine binaries committed inside the source tree (`~250` to `300` fewer production lines).
