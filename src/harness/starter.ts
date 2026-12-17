import { AGENT_DIR } from "../meta/bundle-layout.ts";
import { mkdirSync } from "../meta/filesystem.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { join } from "../meta/path.ts";
import { CODING_TOOLS } from "../tools/coding.ts";

const HOST_ONLY_LINE = /(?:^|\r?\n)#{1,6}[ \t]+Validity and score[ \t]*(?:#+[ \t]*)?(?=\r?\n|$)/iu;

const CHECKER = "check-rota";

export const EXAMPLE = {
  spec: {
    presets: [...CODING_TOOLS],
    tools: [
      {
        name: CHECKER,
        description:
          "Check each person's scheduled hours against their limit. Both arguments are JSON file paths.",
        parameters: { rota: "string", limits: "string" },
      },
    ],
  },
  guide: `# Operating Guide

Count hours from stated shift lengths. After each revision, call \`${CHECKER}\` and verify shift coverage separately. Every required shift must be assigned.
`,
};

export const HARNESS_ACCOUNT = `# The Built Harness

You own everything under \`harness/\`. Each solve starts fresh with the task, your harness and fixed host limits. The host supplies the solver model, \`submit\` and any enabled web search.

## Native tools

Add as many tools as you like. Give each a short description saying when to use it and what it returns. Anabasis registers every entry in \`agent/tools-spec.json\` for the solver automatically. For example, to keep all four default coding tools and add one domain tool, write

\`\`\`json
${capturedJsonStringify(EXAMPLE.spec, null, 2)}
\`\`\`

For each name, create an executable \`.toolchain/bin/<name>\`. It runs in the solver's workspace under the same limits as a shell command. It receives one JSON argument, e.g. \`{"rota":"draft.json","limits":"data/limits.json"}\`. In Python use \`args = json.loads(sys.argv[1])\`. Print a concise result and exit nonzero on failure. The same executable works from shell pipelines and scripts. Test it locally with a quoted JSON argument, then use \`check_harness\` and practice to check discovery and results.

Use distinct names of up to 64 letters, digits, underscores or hyphens, starting with a letter. All parameters are required. Use \`string\`, \`number\`, \`integer\`, \`boolean\` or \`string[]\`, and \`{}\` for no arguments. Pass paths for large inputs. You can change the coding tools in \`presets\`. Without a spec the solver gets the four defaults.

## Other components

- \`agent/BUILT_AGENTS.md\` is an optional operating guide. Use it for workflow and domain invariants. The solver already sees tool descriptions and parameters.
- Vendor libraries and portable dependencies under \`.toolchain/\` for offline use on Linux. Its \`bin/\` is first on PATH. Resolve paths from \`$ANA_TOOLCHAIN\`. Bash sources \`.toolchain/env.sh\` automatically.
- Place reference notes in \`.toolchain/docs/\`. The solver can read them on demand via \`$ANA_HARNESS_DOCS\`.
- An executable \`.toolchain/hooks/before_submit\` can check deliverables before submission (30 s, up to two nudges). Find outputs without assuming flat \`./\` layout. On failure, print a concise correction and exit nonzero.

## Workspace layout & portability

Campaign solves seed \`INSTRUCTION.md\` and inputs in \`./\`; solvers write deliverables in \`./\` and call \`submit\` (created/modified/deleted files; legacy \`answer_format\` uses \`answer.json\`). Exported workspaces run standalone on unseen tasks with their own filenames, formats, instruction file, criteria, and subdirectories. Never hardcode campaign filenames, schemas, or rubric weights.

Practice and comparisons refuse any file naming campaign-only paths literally (\`INSTRUCTION.md\`, \`public/task.json\`, \`public/files/\`, \`public/resources/\`, \`answer-format.json\`, \`answer.json\`, \`publicInput\`): pass paths as tool arguments.

Example guide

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
