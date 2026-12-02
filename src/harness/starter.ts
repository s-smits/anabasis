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

A practitioner's workbench holds many small programs, each doing one job a solve would otherwise redo by hand: inspecting native inputs, running the domain's standard computations end to end, bounded search, writing deliverables, independently reopening every produced file, diagnostics and sensitivity checks. Build each as a general, verb-first CLI in \`.toolchain/bin/\` (relative file paths, \`--help\`, results on stdout, diagnostics on stderr, exit 0/1/2) that works on ordinary workspaces outside this host, taking as arguments the input files and documents and the deliverables it checks, since exported workspaces state the request in prose and carry no task or answer JSON, as \`${CHECKER}\` does in the worked guide below. Practice and comparisons refuse a harness whose programs or guide name this campaign's task or answer files (\`public/task.json\`, \`public/files/\`, \`public/resources/\`, \`answer-format.json\`, \`answer.json\`, \`publicInput\`): exported harnesses meet workspaces without them. Where the domain's practitioners already have established open-source tooling, install it under \`.toolchain/\` and wrap it rather than writing around it. The guide gives each program one line and leaves the rest to \`--help\`. Sketches from other domains, as illustrations rather than plans:
- Sizing low-voltage feeders: a catalogue lookup, a load-flow run on an installed open-source solver, per-line ampacity and voltage-drop margins, a bounded conductor sizer, a cost tally, a one-line diagram, a report checker.
- Routing delivery vans: address and time-window extraction, a distance matrix, a routing solver wrapped from an installed library, per-route capacity and shift checks, a map, a schedule export.
- Analysing lab spectra: instrument-file readers, baseline correction and peak fitting on an installed scientific library, a calibration fit with residuals, unit conversion, plots, a check of the results table.
- Drafting a regulatory filing: source and citation extraction, a requirements-to-section map, a term-consistency check, a document builder from structured notes, a reader that reopens the built file against the requirements.

## Designing agent/BUILT_AGENTS.md

Campaigns start from the Starter guide:

\`\`\`markdown
${STARTER.guide.trimEnd()}
\`\`\`

- **One guide everywhere**: campaign solves and exported harnesses read the same guide, up to a \`${HOST_ONLY}\` heading (the starter's holds nothing): no solver reads the text after it. Keep it ultra-lean (concise tool usage and high-leverage domain verification habits, never a multi-page checklist—put detailed reference notes in \`.toolchain/\` to read on demand). The host gives every solver its task and answer format, so the guide gives each program a one-line trigger (when to run it, on which files) and names no campaign paths, answer fields or rule IDs.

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
