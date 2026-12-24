# Which functions a test enters

Reach asks the cheap question before the sweep asks the dear one. A function no test enters cannot have a fault noticed in it, so settle reach first.

```sh
R=.claude/skills/test-code-alignment/scripts/reach.ts
bun $R <tree> [path]... [--diff <base>] [--json] [--exclude <host>]...
bun $R <tree> --orphan-tests [--json]
bun $R <tree> --reverse [--json]
```

| Question | Command | When |
| --- | --- | --- |
| Which functions does no test enter? | `reach.ts <tree>`, with `--diff <base>` for changed lines | On every change to code, before a sweep and once per stack before a release |
| Which tests reach no production code? | `--orphan-tests` (runs nothing) | After removing or moving code or tests |
| How much does each test enter, and what does it enter alone? | `--reverse`, which includes `--orphan-tests` | Before removing or replacing a test |

## Read and settle

Every function has one class. Exit `0` means nothing is left to settle.

| Class | Meaning | Next |
| --- | --- | --- |
| `entered` | A test called it, itself or through a program the test started | Nothing. The sweep says whether the test would notice a fault |
| `allowed` | No test called it, but a test enters its file and the file lies outside the core | Nothing. Read its component's share, not the single function |
| `open` | No test called it, and it lies in the core or in a file no test enters | Settle it, in the order below |
| `answered` | `answered-reach.tsv` says why no test here can enter it | Nothing |

The core is `strict` in `reach-config.json`: there each function counts. Elsewhere the file counts.

Settle an `open` function in this order:

1. **Delete** it when nothing live calls it, or fold it into its one caller.
2. **Repair the fixture** that stops short of it.
3. **Widen a test** that already goes through its entry point. Never call a function only to enter it: the test must check what the function decides.
4. **Answer** it, only when it runs where no mark can be made.

A row in `answered-reach.tsv` is `path`, `name`, `kind`, `reason`:

| `kind` | It runs | `reason` names |
| --- | --- | --- |
| `spawn-boundary` | In a browser or inside the sandbox of a check | The test that checks it there |
| `live-only` | Only against a real provider, network or terminal (`AGENTS.md` §10) | What it talks to |
| `os-only` | On another operating system | The test that checks it there |

A function has at most one row. Remove the row once its function is gone, `entered` or `allowed`. Dead code and a pure function never get one.

## Before you remove a test

A function entered by two tests may be checked by only one, so reach alone never proves that a test can go.

1. `--reverse` counts what only this test enters, and `--reverse --json` names it.
2. Name what the test protects, and the test that fails in its place.
3. Compare `--json` before and after. A function that moved to `open` or `allowed` lost its last test.
4. Sweep the owner before and after, and explain every `lost` fault ([SKILL.md](../SKILL.md), "Replacing tests").

Keep independent checks of walls, properties, limits and past defects, also when they enter nothing alone.

## How it works

`reach.ts` puts a call at the start of every named function in a private copy, runs the tests and notes which test led to each function. Anonymous inline callbacks are left out. `mutate.ts` reads the same marks, so a test runs again only when it, or something it can reach, changed. A test that fails gives no marks, and the command stops and names it.

`--orphan-tests` follows imports and the programs a test names. It fails on `disconnected` (a test that reaches no production code) and on `helpers` (a helper no connected test uses). The rest is for information: `tooling` reaches only tools or skills, `outside` only files left out of the configuration, and `blocks` are single tests connected to nothing. A path computed at run time can escape it.
