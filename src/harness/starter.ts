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
1. Inspect the prompt and input files first.
2. Use matching tools, libraries, or \`$ANA_HARNESS_DOCS\` notes from \`<harness_capabilities>\` before custom code.
3. Verify all constraints before \`submit\`.

## Tools & docs
- Run \`${CHECKER} <rota.json> <limits.json>\` to check person hours (verify shift coverage separately).
- Open \`$ANA_HARNESS_DOCS\` notes on demand for edge cases.

## Invariants
- Count hours from stated shift lengths, not timestamps.
- Every required shift must be assigned.
`,
};

export const HARNESS_ACCOUNT = `# The Built Harness

A solver is a coding agent (${CODING_TOOLS.join(", ")}, \`submit\`, and enabled web search) behind a command wall. Build under \`harness/\`; non-empty groups inject into \`<harness_capabilities>\` (zero overhead when absent):

1. **\`agent/BUILT_AGENTS.md\` (Operating Guide):** Optional guide in \`<project_context>\` (cannot override task, tools, limits, or submission). Keep lean: workflow, one-line tool/library/doc map, invariants, pre-submit checks—no flag tables.
2. **\`.toolchain/bin/\` (CLI Programs; nested \`bin\`/\`shims\`/\`sbin\`):** First on \`PATH\`, under **CLI programs**. Support \`-h\`/\`--help\`, take explicit workspace paths, and prefer portable scripts/vendored packages over host binaries for Linux.
3. **\`.toolchain/\` libraries + \`.toolchain/env.sh\`:** Listed by directory under **Libraries and runtime environment** with \`$ANA_TOOLCHAIN\`; \`env.sh\` auto-sources via \`BASH_ENV\` (derive paths from \`\${BASH_SOURCE%/*}\`, never home paths). Vendor deps into \`.toolchain/\` (e.g. relocatable \`.venv\`)—never \`uv run --with\`, \`uvx\`, or online \`pip install\`.
4. **\`.toolchain/docs/\` (Reference Docs):** Under **Reference docs** with \`$ANA_HARNESS_DOCS\` (no \`env.sh\`). Use clear topic filenames read on demand.
5. **\`.toolchain/hooks/before_submit\` (Pre-Submit Hook):** Optional executable (30s cap, up to 2 nudges; campaign & exported solves), under **Pre-submit verification hook**. Find deliverables dynamically without assuming flat \`./\` layout or checking inputs/scratch; exit non-zero with concise stdout only on missing outputs or failed invariants.

## Workspace layout & portability

Campaign solves seed \`INSTRUCTION.md\` and inputs in \`./\`; solvers write deliverables in \`./\` and call \`submit\` (created/modified/deleted files; legacy \`answer_format\` uses \`answer.json\`). Exported workspaces run standalone on unseen tasks with their own filenames, formats, instruction file, criteria, and subdirectories. Never hardcode campaign filenames, schemas, or rubric weights.

Practice and comparisons refuse any file naming campaign-only paths literally (\`INSTRUCTION.md\`, \`public/task.json\`, \`public/files/\`, \`public/resources/\`, \`answer-format.json\`, \`answer.json\`, \`publicInput\`): pass paths as CLI arguments.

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
