import { AGENT_DIR } from "../meta/bundle-layout.ts";
import { mkdirSync } from "../meta/filesystem.ts";
import { join } from "../meta/path.ts";
import { CODING_TOOLS } from "../tools/coding.ts";

const HOST_ONLY_LINE = /(?:^|\r?\n)#{1,6}[ \t]+Validity and score[ \t]*(?:#+[ \t]*)?(?=\r?\n|$)/iu;

const CHECKER = "check-rota";

export const EXAMPLE = {
  spec: { presets: [...CODING_TOOLS], tools: [] },
  guide: `# Operating Guide

## Programs
- Before submitting, run \`${CHECKER} <rota.json> <limits.json>\`: checks each person's hour limit and prints one line per person. It tests hour limits and no other rule.

## Domain notes
Hours count by the shift's length in the task, not by its clock times. A rota that leaves a shift unassigned is not valid.
`,
};

export const HARNESS_ACCOUNT = `# The Built Harness

A solver is pi's coding agent (${CODING_TOOLS.join(", ")}) behind a command wall. The host reads two paths under \`harness/\`:

- **\`.toolchain/\`**: executables in \`.toolchain/bin\` (or nested \`bin\`/\`shims\`/\`sbin\`) run by name first on \`PATH\`; organize supporting modules, packages, data, and docs however suits the domain. If \`.toolchain/env.sh\` exists, \`BASH_ENV\` sources it before every command—derive all paths relative to \`\${BASH_SOURCE%/*}\` (never hardcoded home paths). Prefer portable scripts and packages over host-compiled binaries so exported harnesses run on Linux too.
- **\`agent/BUILT_AGENTS.md\`**: optional operating guide loaded into every solve's system prompt (cannot override task, tools, limits, or submission). Put on-demand reference notes under \`.toolchain/docs/\`; the host lists them in every solve's environment so solvers can open them with \`read\` without bloating every turn.

## Workspace layout & portability

Campaign solves seed task input files directly in \`./\` (matching exported workspaces) alongside \`public/task.json\`, \`public/resources/\`, and \`public/answer-format.json\`. The solver writes deliverables in \`./\` (or \`deliverables/\` if asked), writes \`answer.json\`, and calls \`submit\`.

Exported workspaces carry none of the campaign-only paths (\`public/task.json\`, \`public/files/\`, \`public/resources/\`, \`answer-format.json\`, \`answer.json\`, \`publicInput\`). Practice and comparisons refuse a harness whose programs or guide reference them. Keep tools general, operating on workspace file paths, and keep the guide lean.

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
