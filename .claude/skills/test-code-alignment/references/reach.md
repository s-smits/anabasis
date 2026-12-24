# Which functions a test enters

```sh
R=.claude/skills/test-code-alignment/scripts/reach.ts
bun $R <tree> [path]... [--diff <base>] [--json] [--exclude <host>]...
bun $R <tree> --reverse [--json]
bun $R <tree> --orphan-tests [--json]
```

`reach.ts` puts a call at the start of every named function in a private copy, runs the tests, and notes which test led to each function, also through a program the test started. Anonymous inline callbacks are left out. Nothing is noted in a browser or inside the sandbox of a check. `mutate.ts` reads the same marks, so a test runs again only when it, or something it can reach, changed. Exit `0` is clean and `1` means an open function, a wrong row or a failed test.

| Class | Meaning |
| --- | --- |
| `entered` | A test called the function |
| `answered` | It stands in `answered-reach.tsv` with a reason |
| `unentered` | No test called it, and it lies in a `strict` folder of `reach-config.json` or in a file no test enters. Delete it, repair the fixture that stops short, or widen a test |
| `listed` | No test called it, but tests do enter its file, outside the `strict` folders. It counts in the share of its component and fails nothing |

The core is `strict`: every function counts. Elsewhere the file counts, and its component is the unit to look at.

**`answered-reach.tsv`** (`path`, `name`, `kind`, `reason`) takes `spawn-boundary` (it runs where nothing can be noted; name the test that checks it), `live-only` (a real provider, network or terminal, `AGENTS.md` §10) or `os-only`. A double, stale or no longer needed row fails. Never excuse dead code or an untested pure function here.

## Tests that test nothing

`--orphan-tests` follows imports and the programs a test names, and runs nothing. It fails on a test connected to no production code and on a helper no connected test uses. `tooling` (reaches only tools or skills), `outside` (reaches only files left out of the configuration) and `blocks` (single tests connected to nothing, at the lines given) are for information. A path computed at run time can escape it.

`--reverse` counts the functions each test enters and those it enters alone. Before removing a test that enters nothing alone, name what it protects and the test that would fail in its place, and sweep the owner before and after. Two tests that enter one function can check very different things. Keep independent checks of walls, properties, limits and past defects.
