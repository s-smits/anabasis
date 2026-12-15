import { AGENT_DIR } from "../meta/bundle-layout.ts";
import { mkdirSync } from "../meta/filesystem.ts";
import { join } from "../meta/path.ts";
import { CODING_TOOLS } from "../tools/coding.ts";

const HOST_ONLY_LINE = /(?:^|\r?\n)#{1,6}[ \t]+Validity and score[ \t]*(?:#+[ \t]*)?(?=\r?\n|$)/iu;

const CHECKER = "check-rota";

export const EXAMPLE = {
  spec: { presets: [...CODING_TOOLS], tools: [] },
  guide: `# Operating Guide

## Workflow
1. Read the task prompt and inspect every input file before choosing a method.
2. Check the installed CLI programs, library modules, and \`$ANA_HARNESS_DOCS\` references listed in \`<harness_capabilities>\` and use whichever fit the task before writing custom code from scratch.
3. Verify all deliverables against every stated constraint before calling \`submit\`.

## Using harness tools and docs
- Run \`${CHECKER} <rota.json> <limits.json>\` to check each person's assigned hours against their limit before submitting (it covers hours alone; check shift coverage separately).
- Read relevant notes under \`$ANA_HARNESS_DOCS\` (with \`read\` or \`bash\`) before handling unfamiliar domain edge cases.

## Domain invariants
- Count hours by each shift's stated length in the task, not by its clock timestamps.
- A rota that leaves any required shift unassigned is invalid.
`,
};

export const HARNESS_ACCOUNT = `# The Built Harness

A solver is a coding agent (${CODING_TOOLS.join(", ")}, plus \`submit\` and any enabled backend web search) behind a command wall. Everything you build lives under \`harness/\`. Whenever you install components in any group below, the host automatically injects a dedicated section for that group into every solve's \`<harness_capabilities>\` system prompt (omitting absent groups so bare harnesses carry zero overhead):

1. **\`agent/BUILT_AGENTS.md\` (Operating Guide):** Optional guide loaded into \`<project_context>\` on every solve (cannot override the task, tools, limits, or submission). Structure it for adherence: concise workflow, clear one-line map of when to reach for each tool, library module, or doc, recurring domain invariants and traps, and verification before submitting. Keep it lean—do not duplicate full CLI flag tables.
2. **\`.toolchain/bin/\` (CLI Programs; also nested \`bin\`/\`shims\`/\`sbin\`):** Placed first on \`PATH\` and surfaced under **CLI programs** once present. Support \`-h\`/\`--help\` with concise usage and examples, and take explicit workspace paths as arguments. Prefer portable scripts and vendored packages over host-compiled binaries so exported harnesses run on Linux too.
3. **\`.toolchain/\` libraries (e.g. \`lib/\`, \`src/\`, or any language layout) + \`.toolchain/env.sh\`:** Own library files are surfaced by directory under **Libraries and runtime environment** with \`$ANA_TOOLCHAIN\` set automatically, and \`.toolchain/env.sh\` is sourced via \`BASH_ENV\` before every bash command (derive all paths relative to \`\${BASH_SOURCE%/*}\`, never hardcoded home paths). Vendor dependencies into \`.toolchain/\` (for example via a relocatable \`.venv\`) instead of invoking \`uv run --with\`, \`uvx\`, or online \`pip install\` at solve time.
4. **\`.toolchain/docs/\` (On-Demand Reference Docs):** Surfaced under **Reference docs** with \`$ANA_HARNESS_DOCS\` set automatically (no \`env.sh\` needed). Use clear topic filenames so solvers open matching docs on demand (with \`read\` or \`bash\`) without bloating every turn.
5. **\`.toolchain/hooks/before_submit\` (Pre-Submit Verification Hook):** Optional executable script (30s cap, up to 2 nudges; runs in both campaign and exported solves) surfaced under **Pre-submit verification hook** once present. Locate deliverables dynamically without assuming flat \`./\` layout or auditing input/scratch files as outputs; exit non-zero with concise stdout feedback only when required outputs or invariants are missing.

## Workspace layout & portability

Campaign solves seed \`INSTRUCTION.md\` and task input files directly in \`./\`, and the solver writes deliverables in \`./\` and calls \`submit\` (which snapshots created, modified, and deleted files; legacy contracts with an \`answer_format\` also use \`answer.json\`). Exported workspaces run standalone on unseen domain tasks that define their own requested deliverable filenames, formats, and grading criteria—and may separate read-only input files and final deliverables into subdirectories under \`./\` (alongside scratch files in \`./\`) with a different instruction filename. Never hardcode this campaign's deliverable filenames, column schemas, or scoring weights/rubric items in \`BUILT_AGENTS.md\` or \`.toolchain/\` programs; defer to each task's own instructions for requested outputs.

Exported workspaces carry none of the campaign-only paths (\`INSTRUCTION.md\`, \`public/task.json\`, \`public/files/\`, \`public/resources/\`, \`answer-format.json\`, \`answer.json\`, \`publicInput\`). Practice and comparisons refuse any program, library, hook, or guide naming these paths literally (pass input and output paths as CLI arguments instead). Keep tools general, operating on plain workspace paths, and keep the guide lean.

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
}

export const writeStarter = writeBare;
