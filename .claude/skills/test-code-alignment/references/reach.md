# Function reachability

```sh
R=.claude/skills/test-code-alignment/scripts/reach.ts
bun $R <tree> [paths...] [--config <file>] [--diff <base>] [--suites <file>]... [--suites-map] [--unentered] [--json] [--timeout s]
bun $R <tree> --orphan-tests [--json]
bun $R <tree> --reverse [--json] [--timeout s]
bun $R <tree> --save-lcov <scratch>/mac.lcov
bun $R <tree> [--lcov <scratch>/mac.lcov]...
```

`reach.ts` takes its folders, exclusions and tests from `reach-config.json` (or `--config`, or the paths given). It collects every named function from the syntax tree, runs Bun's own coverage in a private folder, and lists functions no test enters, largest group first. Anonymous inline callbacks are left out. Exit `0` is clean, `1` means open or stale rows, `2` means the command or a test failed.

| Class | Meaning |
| --- | --- |
| `entered` | A line inside the body ran, not only the signature. A single-line arrow counts when one capture hit every function of its file |
| `answered` | Listed in `answered-reach.tsv` with a reason |
| `unentered` | No body line ran. Delete it, repair the fixture that stops short, or widen an existing test |
| `spawn-only` | No function of the file ran in the test process, but a program started by a test reaches it within its own folder. Keep the logic testable in-process where you can |
| `inline-arrow` | A one-line function that Bun's file totals cannot settle. Listed for inspection |

**`answered-reach.tsv`** holds `path`, `name`, `kind`, `reason`. The kind is `spawn-boundary` (runs in a child process; name the test that checks it), `live-only` (a real provider, network or terminal, `AGENTS.md` §10) or `os-only`. A duplicate, stale or no longer needed row fails, and `test/reach.test.ts` checks this on every gate. Never excuse dead code or an untested pure function here.

**Two systems.** Save the coverage on macOS and on Linux and pass both with `--lcov`, so code for one system's wall is judged where it runs. Run `bun run ui:deps` in both checkouts.

## Tests that test nothing

`--orphan-tests` follows imports and started programs from every test. It fails on a test connected to no production code, and on a helper no connected test uses. `tooling` (reaches only tools or skills) and `outside` (reaches only excluded files) are for information. Read `blocks` at the lines given. Computed paths and framework hooks can escape the scan.

`--reverse` also measures each test alone and counts the production lines only that test runs. Before pruning a test without lines of its own, name what it protects and the test that would catch the same failure, and check with the faults concerned. Shared lines say nothing about how strict a test is. Keep independent wall, property, boundary and regression checks.
