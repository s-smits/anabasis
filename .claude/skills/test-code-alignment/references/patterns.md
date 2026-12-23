# Shapes worth fixing, and shapes to leave

## Delete or simplify

| Shape | What to do |
| --- | --- |
| A guard whose removal no test notices | Look for the caller that already excludes the case, then delete the guard |
| A bound beside a fallback, such as `i < n` with `xs[i] ?? ""` | Keep one of the two |
| `?? default` that the callee also has, or `xs.length > 0 ? f(xs) : []` where `f([])` is `[]` | Delete it |
| Two nullable fields that are set together | One discriminated union |
| A counter that only answers "any?" | A boolean, or a direct `break` |
| A hand-made sort, list text, reverse loop or `-1` for "none" | `localeCompare`, `Intl.ListFormat`, `.toReversed()`, `number \| null` |
| The same helper or reader in neighbouring files | One owner |
| `for (...; i < n && going(); ...)`, where a fault hangs the loop | Bound in the header, `if (!going()) break` in the body, so a fault fails fast |
| A function no test enters and nothing calls | Delete it, or fold it into its caller |

## Repair or extend a test

- **A fixture that stops short.** A missing setting, a time computed before the retry, one task where two are needed, or text where bytes were meant: the branch under test never runs.
- **A command program.** One walk through all its steps, from the first command to the last report, with the refusals on the way. It covers the program, its files and its messages together.
- **A parser or classifier.** One table of input and result.
- **A decision with a limit.** The values at and beside the limit, from the shared constant.
- **A wall, a refusal or a recovery path.** Escaping paths, invalid names, a child that dies, throws, says nothing or runs out of time.
- **A new mode** that a later step does not know yet.

Settle a log that a fixture already built instead of writing another. Share one `runCase` between related checks.

## Leave

- Rewritten logic that only avoids an operator.
- Wording, headers and diagnostics, unless they carry a contract or the wall of `AGENTS.md` §8 rule 3.
- A fault that changes nothing on any input that can occur, once proved. Similar output, a small difference or an expensive fixture is no proof. Try a recorded limit, a fake host, a replayed provider or an injected clock before calling code `live-only`.
- Files outside the change and files already clean.
