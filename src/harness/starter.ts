import { AGENT_DIR } from "../meta/bundle-layout.ts";
import { mkdirSync } from "../meta/filesystem.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { join } from "../meta/path.ts";
import { CODING_TOOLS } from "../tools/coding.ts";

const HOST_ONLY_LINE = /(?:^|\r?\n)#{1,6}[ \t]+Validity and score[ \t]*(?:#+[ \t]*)?(?=\r?\n|$)/iu;

const CHECKER = "check-rota";

const TOOL = {
  name: CHECKER,
  description: "Check scheduled hours against individual limits. Report hours and any excess per person.",
  parameters: {
    rota: { type: "string", description: "Path to JSON assignments with staff and shift IDs." },
    limits: { type: "string", description: "Path to JSON staff limits and shift lengths in hours." },
    violations: {
      type: "boolean",
      description: "Only show people over their limit. Defaults to false.",
      optional: true,
    },
  },
};

export const EXAMPLE = {
  spec: { presets: [...CODING_TOOLS], tools: [TOOL] },
  programs: {
    [CHECKER]: `#!/usr/bin/env python3
import json, sys
from collections import Counter
from decimal import Decimal
from pathlib import Path

spec = json.loads(r'''${capturedJsonStringify(TOOL, null, 2)}''')

if sys.argv[1:] == ["--spec"]:
    print(json.dumps(spec))
    sys.exit(0)

try:
    args = json.loads(sys.argv[1])
    violations = args.get("violations", False)
    if not isinstance(violations, bool):
        raise ValueError("violations must be true or false")
    limits = json.loads(Path(args["limits"]).read_text(), parse_float=Decimal)
    rota = json.loads(Path(args["rota"]).read_text())
    hours = {s["id"]: s["hours"] for s in limits["shifts"]}
    caps = {p["id"]: p["maxHours"] for p in limits["staff"]}
    used = Counter()
    for row in rota["assignments"]:
        person = row["staff"]
        if person not in caps:
            raise ValueError(f"unknown staff member {person}")
        used[person] += hours[row["shift"]]
except (OSError, ValueError, KeyError, TypeError) as error:
    print(f"Invalid rota or limits: {error}", file=sys.stderr)
    sys.exit(2)

for person, cap in caps.items():
    over = used[person] - cap
    if violations and over <= 0:
        continue
    state = f"over by {over}" if over > 0 else "ok"
    print(f"{person}: {used[person]} of {cap} hours, {state}")
sys.exit(any(used[p] > cap for p, cap in caps.items()))
`,
  },
  guide: `# Operating Guide

Call tools directly or combine them in shell scripts. For instance, \`ana-tool ${CHECKER} --rota draft.json --limits data/limits.json --violations\` lists only excess hours. Count hours from stated shift lengths. After each revision, call \`${CHECKER}\` and verify shift coverage separately. Every required shift must be assigned.
`,
};

export const HARNESS_ACCOUNT = `# The Built Harness

You own everything under \`harness/\`. Each solve starts fresh with the task, your harness and fixed host limits. The host supplies the solver model, \`submit\` and any enabled web search.

## Designing a domain toolkit

Look for operations that survive a change of task. For example, a scheduling solver might repeatedly join staff and shift files, construct a feasible rota, compare staffing costs and repair constraint violations. One tool could generate and check several alternatives in a batch. A separate checker would also help the solver revise a hand-edited rota. Share the input readers, and check the actual output file independently of the generator.

Keep common operations directly callable. Let the solver combine them in scripts for unusual cases. Filter and aggregate intermediate data in code. Choose the output around what the solver needs to decide next. Return a compact comparison, the failing rows or the constraint and amount by which it was missed. Write bulky results to a caller-supplied path. If discovery is easy but the solver keeps writing the same analysis script, turn that analysis into a tool. Use the guide for when to combine tools and what still needs judgement.

## Registering a native tool

Work from \`harness/\`. Anabasis automatically registers each entry in \`agent/tools-spec.json\`. For each tool create an executable \`.toolchain/bin/<name>\`. It receives one JSON argument and runs in the solver's workspace under the same limits as a shell command.

Keep the interface beside the implementation. If a library already defines options, derive the interface from its schema or argument parser. Give each tool a short description saying when to use it and what it returns. Explain the parameters, units and defaults. One option is to emit the definition as JSON with \`--spec\` so you can regenerate the registration whenever the interface changes.

With the Bash preset enabled the solver can also use \`ana-tool NAME --field value\` in scripts. Anabasis generates these flags and help from the registered parameters. For example, \`startDate\` becomes \`--start-date\`. For names that collide, check \`--help\` for the numbered flags. You only need to handle JSON. A boolean flag alone means true, or pass \`true\` or \`false\` explicitly. For a string list use one flag followed by several values. Omitted optional fields stay absent. You can wrap existing programs written in any language, keep their original CLI on PATH and add script-only helpers.

For example, write \`.toolchain/bin/${CHECKER}\` as follows.

\`\`\`python
${EXAMPLE.programs[CHECKER].trimEnd()}
\`\`\`

Make the file executable. Generate the manifest from your tools, listing each executable once in the command below. This example keeps the four coding presets and registers one tool. Try it with local fixtures, including an over-limit rota and an unknown shift.

\`\`\`sh
chmod +x .toolchain/bin/${CHECKER}
python3 - .toolchain/bin/${CHECKER} <<'PY'
import json, subprocess, sys
tools = [json.loads(subprocess.check_output([p, "--spec"])) for p in sys.argv[1:]]
with open("agent/tools-spec.json", "w") as out:
    json.dump({"presets": ${capturedJsonStringify(CODING_TOOLS)}, "tools": tools}, out)
PY
.toolchain/bin/${CHECKER} '{"rota":"draft.json","limits":"data/limits.json"}'
\`\`\`

Run \`check_harness\` after changing the manifest. This also makes the generated CLI available in your own shell. Run \`ana-tool --help\`, \`ana-tool ${CHECKER} --help\` and \`ana-tool ${CHECKER} --rota draft.json --limits data/limits.json --violations\` from the fixture directory. Remove local fixtures before freezing. Inspect a practice trace. Could the solver choose the right tool from its description alone, supply the arguments and act on the result?

Use distinct names of up to 64 letters, digits, underscores or hyphens, starting with a letter. A type alone (e.g. \`"path": "string"\`) is a required argument. Use the object form above for descriptions and optional arguments. Implement defaults in the executable. Use \`string\`, \`number\`, \`integer\`, \`boolean\` or \`string[]\`. For no arguments use \`{}\`. Pass paths for large inputs. You can change the coding tools in \`presets\`. Without a spec the solver gets the four defaults.

## Other components

- \`agent/BUILT_AGENTS.md\` is an optional operating guide. Use it for workflow and domain invariants. The solver already sees tool descriptions and parameters.
- Vendor libraries and portable dependencies under \`.toolchain/\` for offline use on Linux. Its \`bin/\` is on PATH. Resolve paths from \`$ANA_TOOLCHAIN\`. Bash sources \`.toolchain/env.sh\` automatically.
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
