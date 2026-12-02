import { AGENT_DIR, GUIDE_FILE, TOOL_HOST_DIR, TOOLS_SPEC_FILE } from "../meta/bundle-layout.ts";
import { mkdirSync, writeFileSync } from "../meta/filesystem.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { join } from "../meta/path.ts";
import { CODING_TOOLS } from "../tools/coding.ts";

export const HOST_ONLY = "## Validity and score";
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
const HOST_CHECKER = "check-task-rota";

export const EXAMPLE = {
  spec: STARTER.spec,
  guide: `# Operating Guide

## Programs and tools
- ${CHECKER} <rota.json> <limits.json>: tests a rota file against each person's hour limit and prints
  one line a person. Exit 0 when every limit is met, 1 when one is not, 2 when it could not run. It
  tests the hour limits and no other rule.

## Working with them
A rota that ${CHECKER} passes has still to meet the rules it does not test.

## Domain notes
Hours count by the shift's length in the task, not by its clock times.

${HOST_ONLY}
- Run \`${HOST_CHECKER} answer.json public/task.json\` to check an answer against the task's limits.
- A rota that leaves a shift of the task unassigned is not valid.
`,
};

export const HARNESS_ACCOUNT = `# The Built Harness

A solver is pi's coding agent behind a command wall. The host reads three paths under harness/:

- **agent/tools-spec.json**: \`${capturedJsonStringify(EXAMPLE.spec)}\` (selects from ${CODING_TOOLS.join(", ")}; keep \`tools: []\`).
- **.toolchain/**: executables in \`.toolchain/bin\` (or nested bin/shims/sbin) run by name first on PATH and stay in exported harnesses. Put campaign-only adapters that read \`public/task.json\`, \`public/answer-format.json\`, or \`answer.json\` in \`.toolchain/${TOOL_HOST_DIR}/\` (on PATH in campaign solves, stripped on export). If \`.toolchain/env.sh\` exists, BASH_ENV sources it before every command; derive all paths relative to \`\${BASH_SOURCE%/*}\` (never hardcoded home paths) so exports stay self-contained.
- **agent/BUILT_AGENTS.md**: operating guide loaded into every solve's system prompt (cannot override task, tools, limits or submission).

## What every solver receives in campaign tasks

Home contains \`public/task.json\`, \`public/files/\`, \`public/resources/\`, and \`public/answer-format.json\`. The solver writes \`answer.json\` (and any requested \`deliverables/\`) and calls \`submit\`.

## Designing tools that transfer (.toolchain/)

A practitioner's workbench holds many small programs, each doing one job a solve would otherwise redo by hand: inspecting native inputs, running the domain's standard computations end to end, bounded search, writing deliverables, independently reopening every produced file, diagnostics and sensitivity checks. Build each as a general, verb-first CLI in \`.toolchain/bin/\` (relative file paths, \`--help\`, results on stdout, diagnostics on stderr, exit 0/1/2) that works on ordinary workspaces outside this host, taking the task's own data and documents named on its command line. A program that needs this campaign's answer layout or task file is a campaign adapter in \`.toolchain/${TOOL_HOST_DIR}/\`, as \`${HOST_CHECKER}\` wraps \`${CHECKER}\` in the worked guide below. Where the domain's practitioners already have established open-source tooling, install it under \`.toolchain/\` and wrap it rather than writing around it. The guide gives each program one line and leaves the rest to \`--help\`. Sketches from other domains, as illustrations rather than plans:
- Sizing low-voltage feeders: a catalogue lookup, a load-flow run on an installed open-source solver, per-line ampacity and voltage-drop margins, a bounded conductor sizer, a cost tally, a one-line diagram, a report checker.
- Routing delivery vans: address and time-window extraction, a distance matrix, a routing solver wrapped from an installed library, per-route capacity and shift checks, a map, a schedule export.
- Analysing lab spectra: instrument-file readers, baseline correction and peak fitting on an installed scientific library, a calibration fit with residuals, unit conversion, plots, a check of the results table.
- Drafting a regulatory filing: source and citation extraction, a requirements-to-section map, a term-consistency check, a document builder from structured notes, a reader that reopens the built file against the requirements.

## Designing agent/BUILT_AGENTS.md

Campaigns start from the Starter guide:

\`\`\`markdown
${STARTER.guide.trimEnd()}
\`\`\`

- **Portable boundary**: external exports keep ONLY text above \`${HOST_ONLY}\` and strip everything below it, along with \`.toolchain/${TOOL_HOST_DIR}/\`. Keep the portable section ultra-lean (concise tool usage and high-leverage domain verification habits, never a multi-page checklist—put detailed reference notes in \`.toolchain/\` to read on demand). Put all campaign paths, answer fields, rule IDs, scoring notes and campaign wrappers strictly below \`${HOST_ONLY}\`.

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
