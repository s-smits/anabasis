import { AGENT_DIR, GUIDE_FILE, TOOLS_SPEC_FILE } from "../meta/bundle-layout.ts";
import { mkdirSync, writeFileSync } from "../meta/filesystem.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { join } from "../meta/path.ts";
import { CODING_TOOLS } from "../tools/coding.ts";

const HOST_ONLY = "## Validity and score";
const HOST_ONLY_LINE = /(?:^|\r?\n)#{1,6}[ \t]+Validity and score[ \t]*(?:#+[ \t]*)?(?=\r?\n|$)/iu;

const STARTER = {
  spec: { presets: [...CODING_TOOLS], tools: [] },
  guide: `# Operating Guide

These are the starter instructions, the same in every domain.

## Programs and tools
None yet.

## Working with them
- A check you run shows only what it tests: the published requirements it does not cover are
  still open.
- A command that could not run has found no requirement broken: its exit code and its error say
  which happened.

## Domain notes
None yet.

${HOST_ONLY}
None yet.
`,
};

export const STARTER_GUIDE = STARTER.guide;

const CHECKER = "check-rota";

export const EXAMPLE = {
  spec: STARTER.spec,
  guide: `# Operating Guide

## Programs and tools
- Before submitting, run \`${CHECKER} <rota.json> <limits.json>\`: tests a rota file against each
  person's hour limit and prints one line a person (exit 0 met, 1 not met, 2 could not run). It tests
  the hour limits and no other rule.

## Working with them
A rota that ${CHECKER} passes has still to meet the rules it does not test.

## Domain notes
Hours count by the shift's length in the task, not by its clock times. A rota that leaves a shift
unassigned is not valid.
`,
};

export const HARNESS_ACCOUNT = `# The Built Harness

A solver is pi's coding agent behind a command wall. The host reads three paths under harness/:

- **agent/tools-spec.json**: \`${capturedJsonStringify(EXAMPLE.spec)}\` (selects from ${CODING_TOOLS.join(", ")}; keep \`tools: []\`).
- **.toolchain/**: executables in \`.toolchain/bin\` (or nested bin/shims/sbin) run by name first on PATH; campaign solves and exported harnesses carry the same files. Keep installed programs portable (scripts or Python packages, not host-compiled native binaries) so exports run on Linux. If \`.toolchain/env.sh\` exists, BASH_ENV sources it before every command; derive all paths relative to \`\${BASH_SOURCE%/*}\` (never hardcoded home paths) so exports stay self-contained.
- **agent/BUILT_AGENTS.md**: operating guide loaded into every solve's system prompt (cannot override task, tools, limits or submission).

## What every solver receives in campaign tasks

Home holds task input files directly in the working directory (\`./\`), matching exported workspaces, alongside \`public/task.json\`, \`public/resources/\`, and \`public/answer-format.json\`. The solver writes deliverables in the working directory (or under \`deliverables/\` if requested), writes \`answer.json\`, and calls \`submit\`.

## Designing tools that transfer (.toolchain/)

Install and wrap established open-source domain packages, engines, and parsers under \`.toolchain/\` rather than re-implementing approximations from scratch. Build small, general, verb-first CLIs in \`.toolchain/bin/\` (and reusable Python modules exposed on \`PYTHONPATH\` via \`.toolchain/env.sh\`) for three recurring jobs: profiling native workspace inputs, running standard domain computations and diagnostics, and independently reopening produced deliverables (spreadsheets, documents, databases, charts, scripts) to verify structure, values, and completeness. Each CLI takes relative workspace paths, supports \`--help\`, writes results to stdout and diagnostics to stderr, and uses exit codes 0/1/2—never reading campaign task or answer JSON. Practice and comparisons refuse a harness whose programs or guide name campaign files (\`public/task.json\`, \`public/files/\`, \`public/resources/\`, \`answer-format.json\`, \`answer.json\`, \`publicInput\`), since exported workspaces carry none of them. Prune executables or library modules that practice solves never invoke.

## Designing agent/BUILT_AGENTS.md

Campaigns start from the Starter guide:

\`\`\`markdown
${STARTER.guide.trimEnd()}
\`\`\`

- **Lean, portable, non-prescriptive**: campaign solves and exported workspaces read the exact same guide; every solver ignores text after a \`${HOST_ONLY}\` heading, so keep one clean portable guide with no host-only section. Put one-line situational triggers in \`BUILT_AGENTS.md\` (when to run each program or read an on-demand reference note under \`.toolchain/docs/\`; the host lists installed \`.toolchain/docs/\` paths directly in every solve's environment so solvers can open them with \`read\`) plus concise verification habits (check every stated task requirement against written files and reopen generated deliverables before submitting). Keep detailed domain notes under \`.toolchain/docs/\` for on-demand reading rather than bloating every solve's context or prescribing rigid report formats or brevity. Name no campaign paths, answer fields, or rule IDs.

Worked guide:

\`\`\`markdown
${EXAMPLE.guide.trimEnd()}
\`\`\`
`;

export function portableGuide(guide: string): string {
  const match = HOST_ONLY_LINE.exec(guide);
  return match === null ? guide : guide.slice(0, match.index);
}

export function writeBare(dir: string): void {
  mkdirSync(join(dir, AGENT_DIR), { recursive: true });
  writeFileSync(join(dir, TOOLS_SPEC_FILE), `${capturedJsonStringify(STARTER.spec, null, 2)}\n`);
}

export function writeStarter(dir: string): void {
  writeBare(dir);
  writeFileSync(join(dir, AGENT_DIR, GUIDE_FILE), STARTER.guide);
}
