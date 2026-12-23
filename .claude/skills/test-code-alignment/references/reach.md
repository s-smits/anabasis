# Function reachability

```sh
R=.claude/skills/test-code-alignment/scripts/reach.ts
bun $R <tree> [paths...] [--config <file>] [--diff <base>] [--suites <file>]... [--suites-map] [--unentered] [--json] [--timeout s]
bun $R <tree> --orphan-tests [--json]
bun $R <tree> --reverse [--json] [--timeout s]
bun $R <tree> --save-entered <scratch>/mac.json
bun $R <tree> [--entered <scratch>/mac.json]...
```

`reach.ts` takes its folders, exclusions and tests from `reach-config.json` (or `--config`, or the paths given). It collects every named function from the syntax tree and puts one call at the start of each in a private copy. That call notes the function and the test that led to it, also from a program the test started. Functions inside objects count as well. A program that cannot be traced counts for the tests running at that moment. Nothing is noted from a browser or from the sandbox of a check. Then the tests run once, and the functions nobody noted are listed, largest group first. Anonymous inline callbacks are left out. Exit `0` is clean, `1` means open or stale rows, `2` means the command or a test failed. After a failed test the list is still saved.

| Class | Meaning |
| --- | --- |
| `entered` | The function was called during a test |
| `answered` | Listed in `answered-reach.tsv` with a reason |
| `unentered` | No test called it, and it lies in a `strict` folder of the configuration or in a file no test enters. Delete it, repair the fixture that stops short, or widen an existing test |
| `listed` | No test called it, but tests do enter its file, and that file lies outside the `strict` folders. It counts in the share of its component and fails nothing |

**`answered-reach.tsv`** holds `path`, `name`, `kind`, `reason`. It is for the core, and for a file no test enters at all. The kind is `spawn-boundary` (runs where it can note nothing, such as the sandbox of `check-child.ts`; name the test that checks it), `live-only` (a real provider, network or terminal, `AGENTS.md` §10) or `os-only`. A duplicate, stale or no longer needed row fails, and `test/reach.test.ts` checks this on every gate. Never excuse dead code or an untested pure function here.

**Two systems.** Save the list on macOS and on Linux and pass both with `--entered`, so code for one system's wall is judged where it runs. Run `bun run ui:deps` in both checkouts.

## Tests that test nothing

`--orphan-tests` follows imports and started programs from every test. It fails on a test connected to no production code, and on a helper no connected test uses. `tooling` (reaches only tools or skills) and `outside` (reaches only excluded files) are for information. Read `blocks` at the lines given. Computed paths and framework hooks can escape the scan.

`--reverse` counts the functions each test enters and those only that test enters, from the same single run. Before pruning a test without functions of its own, name what it protects and the test that would catch the same failure, and check with the faults concerned. Sharing a function says nothing about how strict a test is. Keep independent wall, property, boundary and regression checks.
