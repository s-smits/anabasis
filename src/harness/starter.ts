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
- \`${CHECKER} <rota.json> <limits.json>\` reports hours against each person's limit. It covers hours alone.

## Domain notes
Hours count by the shift's length in the task, not by its clock times. A rota that leaves a shift unassigned is not valid.
`,
};

export const HARNESS_ACCOUNT = `# The Built Harness

A solver is a coding agent (${CODING_TOOLS.join(", ")}, plus \`submit\` and any enabled backend web search) behind a command wall. The host reads two paths under \`harness/\`:

- **\`.toolchain/\`**: executables in \`.toolchain/bin\` (or nested \`bin\`/\`shims\`/\`sbin\`) run by name first on \`PATH\`; organize supporting modules, packages, data, and docs however suits the domain. If \`.toolchain/env.sh\` exists, \`BASH_ENV\` sources it before every command—derive all paths relative to \`\${BASH_SOURCE%/*}\` (never hardcoded home paths). Prefer portable scripts and packages over host-compiled binaries so exported harnesses run on Linux too.
- **\`agent/BUILT_AGENTS.md\`**: optional operating guide loaded into every solve's system prompt (cannot override task, tools, limits, or submission). Put on-demand reference notes under \`.toolchain/docs/\`; the host lists them and sets \`$ANA_HARNESS_DOCS\` automatically in every solve's sandbox (no \`env.sh\` needed) so solvers can open them with \`read\` without bloating every turn.

## Workspace layout & portability

Campaign solves seed \`INSTRUCTION.md\` and task input files directly in \`./\`, and the solver writes deliverables in \`./\` and calls \`submit\` (which snapshots created, modified, and deleted files; legacy contracts with an \`answer_format\` also use \`answer.json\`). Exported workspaces run standalone on unseen domain tasks that define their own requested deliverable filenames, formats, and grading criteria—and may separate read-only input files and final deliverables into subdirectories under \`./\` (alongside scratch files in \`./\`) with a different instruction filename. Never hardcode this campaign's deliverable filenames, column schemas, or scoring weights/rubric items in \`BUILT_AGENTS.md\` or \`.toolchain/\` programs; keep CLI tools taking explicit paths, defer to each task's own instructions for requested outputs, and have any optional executable \`.toolchain/hooks/before_submit\` (30s cap, up to 2 nudges; runs in both campaign and exported solves) locate deliverables without assuming flat \`./\` layout or auditing input/scratch files as outputs; exit non-zero with concise stdout feedback only when required outputs or invariants are missing.

Exported workspaces carry none of the campaign-only paths (\`INSTRUCTION.md\`, \`public/task.json\`, \`public/files/\`, \`public/resources/\`, \`answer-format.json\`, \`answer.json\`, \`publicInput\`). Practice and comparisons refuse any program or guide naming these paths literally (pass input and output paths as CLI arguments instead of naming campaign task or answer files in tools, hooks, or \`BUILT_AGENTS.md\`). Keep tools general, operating on workspace file paths, and keep the guide lean.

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
