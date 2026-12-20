import { AGENT_DIR } from "../meta/bundle-layout.ts";
import { mkdirSync } from "../meta/filesystem.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { join } from "../meta/path.ts";
import { CODING_TOOLS } from "../tools/coding.ts";

const HOST_ONLY_LINE = /(?:^|\r?\n)#{1,6}[ \t]+Validity and score[ \t]*(?:#+[ \t]*)?(?=\r?\n|$)/iu;

const CHECKER = "check-rota";

const TOOL = {
  name: CHECKER,
  description: "Check shift coverage and individual hour limits. Report hours and any excess per person.",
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
  env: 'export PYTHONPATH="$ANA_TOOLCHAIN/lib${PYTHONPATH:+:$PYTHONPATH}"',
  libraries: {
    "rota.py": `from collections import Counter

def assess(rota, limits):
    hours = {s["id"]: s["hours"] for s in limits["shifts"]}
    caps = {p["id"]: p["maxHours"] for p in limits["staff"]}
    used, uncovered = Counter(), set(hours)
    for row in rota["assignments"]:
        person, shift = row["staff"], row["shift"]
        if person not in caps:
            raise ValueError(f"unknown staff member {person}")
        used[person] += hours[shift]
        uncovered.discard(shift)
    if uncovered:
        raise ValueError(f"uncovered shifts: {sorted(uncovered)}")
    return {p: (used[p], cap) for p, cap in caps.items()}
`,
  },
  programs: {
    [CHECKER]: `#!/usr/bin/env python3
import json, sys
from decimal import Decimal
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from rota import assess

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
    results = assess(rota, limits)
except (OSError, ValueError, KeyError, TypeError) as error:
    print(f"Invalid rota or limits: {error}", file=sys.stderr)
    sys.exit(2)

for person, (hours, cap) in results.items():
    over = hours - cap
    if violations and over <= 0:
        continue
    state = f"over by {over}" if over > 0 else "ok"
    print(f"{person}: {hours} of {cap} hours, {state}")
sys.exit(any(hours > cap for hours, cap in results.values()))
`,
  },
  guide: `# Operating Guide

For repeated comparisons, \`from rota import assess\` gives you each person’s hours and limit from parsed rota and limits objects. Count hours from the stated shift lengths. A rota can meet every individual limit and still leave a required shift uncovered. Check both conditions on the final assignments.
`,
};

export const HARNESS_ACCOUNT = `# The Built Harness

You own everything under \`harness/\`. Each solve starts fresh with the task, your harness and fixed host limits. The host supplies the solver model, \`submit\` and any enabled web search.

## Designing a domain toolkit

Choose the interface that saves work. A script comparing rotas needs the hours for each person. A solver checking a finished rota needs a clear explanation of any violation. Both can call the same function. Keep results usable in memory. When writing to a supplied path, test a new subdirectory and report write failures before claiming success.

For example, save this as \`.toolchain/lib/rota.py\`. The inputs are parsed objects and the return value can feed a report or the next calculation.

\`\`\`python
${EXAMPLE.libraries["rota.py"].trimEnd()}
\`\`\`

Test imports from a fresh workspace, including package dependencies. For this example, put \`${EXAMPLE.env}\` in \`.toolchain/env.sh\`. If a module is useful directly, give a short working import in the guide or docs. Internal files need no registration.

## Registering a native tool

Work from \`harness/\`. Each entry in \`agent/tools-spec.json\` names an executable at \`.toolchain/bin/<name>\`. It receives one JSON argument in the solver's workspace under shell limits.

Each registered interface takes context on every solve. Related tools can share a launcher. Keep build scripts outside \`bin/\`.

Regenerate the manifest from the implementation’s schema or argument parser when it changes. Describe when to use each tool, its output, units and defaults. The example emits its definition with \`--spec\`.

With Bash enabled, Anabasis generates \`ana-tool NAME --field value\` and help from the same parameters. Implement only the JSON entry point. For example, \`startDate\` becomes \`--start-date\`. Check \`--help\` for numbered flags when names collide. A boolean flag alone means true, or pass \`true\` or \`false\` explicitly. For a string list use one flag followed by several values. Omitted optional fields stay absent.

Save this adapter as \`.toolchain/bin/${CHECKER}\`. It reopens the finished files independently of the generator.

\`\`\`python
${EXAMPLE.programs[CHECKER].trimEnd()}
\`\`\`

Create the directories you use and make the file executable. Generate the manifest from your tools, listing each executable once in the command below. This example keeps the four coding presets and registers one tool. Try it with local fixtures, including an over-limit rota and an unknown shift.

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

Use distinct names of up to 45 letters, digits, underscores or hyphens, starting with a letter. A type alone (e.g. \`"path": "string"\`) is a required argument. Use the object form above for descriptions and optional arguments. For a fixed choice use \`{"type":"string","enum":["hours","days"],"description":"Time unit"}\`. The native call and CLI reject other values. Check the same choices in the library for direct imports. Apply defaults only to omitted options. Use \`string\`, \`number\`, \`integer\`, \`boolean\` or \`string[]\`. For no arguments use \`{}\`. Check valid, misspelt and omitted options against known results, including combinations that take different code paths. Pass paths for large inputs. You can change the coding tools in \`presets\`. Without a spec the solver gets the four defaults.

## Other components

- \`agent/BUILT_AGENTS.md\` is an optional operating guide. Keep it lean (guides and registered tool schemas tax every turn): explain domain decisions and non-obvious entry points, and let the current task determine deliverables, formats and how much analysis is useful.
- Vendor libraries and portable dependencies under \`.toolchain/\` for offline use on Linux. Its \`bin/\` is on PATH. Resolve paths from \`$ANA_TOOLCHAIN\`. Bash sources \`.toolchain/env.sh\` automatically.
- Compile native dependencies with an executable \`.toolchain/setup\`. Write its outputs to \`$ANA_TOOLCHAIN_BUILD\`. They are cached per machine and read-only in solves, with \`$ANA_TOOLCHAIN_BUILD/bin\` on PATH. Keep \`.toolchain/\` itself free of compiled binaries. Your own shell has no build directory, so test programs that need it with \`check_harness\` and practice.
- Place reference notes in \`.toolchain/docs/\`. The solver can read them on demand via \`$ANA_HARNESS_DOCS\`.

## Checking the delivery

An optional executable \`.toolchain/hooks/before_submit\` can pause submission for up to two distinct warnings (30 s per check). Reuse the explicit tool’s checks. Identify requested outputs without assuming flat \`./\` layout. Sandboxed hooks can read \`$ANA_INPUTS\`, a read-only JSON file mapping initial workspace paths to SHA-256 hex digests. Compare content, never timestamps. If the variable is absent, inputs are unknown. A new or modified file can still be scratch work. Open each supported file with a reader for its format. Check what the recipient needs, such as a working formula or agreement between a table and its source.

Exit nonzero only for a specific defect you can explain and the solver can fix. Leave ambiguous targets, downloads and scratch files alone. A format you cannot read is unverified. Test an immediate write, a damaged required file and an unrelated file. If no file was checked, say so.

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
