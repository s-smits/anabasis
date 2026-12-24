import { AGENT_DIR, CODING_TOOLS } from "../meta/bundle-layout.ts";
import { mkdirSync } from "../meta/filesystem.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { join } from "../meta/path.ts";

const PLANNER = "plan-rota";

const TOOL = {
  name: PLANNER,
  description:
    "Go from staff limits and shifts to a saved rota. Tries several rules, checks each against the hour limits, saves the best and names the shifts on which equally good rotas differ.",
  parameters: {
    limits: { type: "string", description: "Path to JSON staff limits and shift lengths in hours." },
    out: { type: "string", description: "Path for the best rota, as JSON assignments of staff to shifts." },
    draft: {
      type: "string",
      description: "Path to a rota of your own to compare with the others.",
      optional: true,
    },
  },
};

export const EXAMPLE = {
  spec: { presets: [...CODING_TOOLS], tools: [TOOL] },
  env: 'export PYTHONPATH="$ANA_TOOLCHAIN/lib${PYTHONPATH:+:$PYTHONPATH}"',
  libraries: {
    "rota.py": `from collections import Counter

RULES = {"as listed": lambda shift: 0, "longest first": lambda shift: -shift["hours"]}

def plan(limits, rule):
    spare = {p["id"]: p["maxHours"] for p in limits["staff"]}
    rows = []
    for shift in sorted(limits["shifts"], key=rule):
        person = max(spare, key=spare.get)
        spare[person] -= shift["hours"]
        rows.append({"staff": person, "shift": shift["id"]})
    return {"assignments": rows}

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
    [PLANNER]: `#!/usr/bin/env python3
import json, sys
from decimal import Decimal
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from rota import RULES, assess, plan

spec = json.loads(r'''${capturedJsonStringify(TOOL, null, 2)}''')

if sys.argv[1:] == ["--spec"]:
    print(json.dumps(spec))
    sys.exit(0)

try:
    args = json.loads(sys.argv[1])
    limits = json.loads(Path(args["limits"]).read_text(), parse_float=Decimal)
    rotas = {name: plan(limits, rule) for name, rule in RULES.items()}
    if "draft" in args:
        rotas["your draft"] = json.loads(Path(args["draft"]).read_text())
    over = {}
    for name, rota in rotas.items():
        hours = assess(rota, limits)
        over[name] = sum(max(0, used - cap) for used, cap in hours.values())
        listed = ", ".join(f"{p} {used} of {cap}" for p, (used, cap) in hours.items())
        print(f"{name}: {over[name]} hours over the limits ({listed})")
    best = min(over, key=over.get)
    out = Path(args["out"])
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(rotas[best]))
except (OSError, ValueError, LookupError, TypeError) as error:
    print(f"No rota saved: {error}", file=sys.stderr)
    sys.exit(2)

owners = {}
for name, rota in rotas.items():
    if over[name] == over[best]:
        for row in rota["assignments"]:
            owners.setdefault(row["shift"], set()).add(row["staff"])
undecided = sorted(shift for shift, people in owners.items() if len(people) > 1)
print(f"Saved '{best}' to {out}. Equally good rotas differ on: {', '.join(undecided) or 'nothing'}.")
sys.exit(over[best] > 0)
`,
  },
  guide: `# Operating Guide

\`plan-rota\` goes from the limits file to a saved rota. Where equally good rotas differ, find what in the request should decide it and say so. After \`from rota import assess, plan\`, \`plan(limits, rule)\` tries a rule of your own and \`assess(rota, limits)\` refuses an uncovered shift and gives each person’s hours beside their limit.
`,
};

export const HARNESS_ACCOUNT = `# The Built Harness

You own everything under \`harness/\`. Each solve starts fresh with the task, your harness and fixed host limits. The host supplies the solver model, \`submit\` and any enabled web search.

## Designing a domain toolkit

Be ambitious about how much work a tool takes over. Aim for a whole stage that the solver would otherwise write, debug and wait for on each task. One call should run every function that applies and say what it left out, since functions on a menu are seldom chosen. One tool might link the sources and report what does not reconcile. Another might take the solver’s own calculation as a function, rerun it with other sound choices and values, and report where the decision turns and which choice the evidence supports. Let it time a small run first, use \`$ANA_SOLVE_CPUS\` workers and stop with what it has before a command would time out. The solver already does one subject’s calculation well, and a tool with fixed inputs for it rarely fits the next task. Let a tool write its functions into the solver’s script, so that the delivery also runs without your harness. Register only what serves most kinds of task and try it on several released ones. Compare traces with and without the tool. If the solver still writes the same code, the tool is too small, too rigid or hard to discover.

In the example below one call reads the limits, tries several rules, checks each rota, saves the best and names what is still open. It covers one kind of task to stay short, but \`plan\` takes any rule the solver writes. Keep results usable in memory. When writing to a supplied path, test a new subdirectory and report write failures before claiming success.

For example, save this as \`.toolchain/lib/rota.py\`. The inputs are parsed objects and the return value can feed a report or the next calculation.

\`\`\`python
${EXAMPLE.libraries["rota.py"].trimEnd()}
\`\`\`

Test imports from a fresh workspace, including package dependencies. For this example, put \`${EXAMPLE.env}\` in \`.toolchain/env.sh\`. If a module is useful directly, give a short working import in the guide or docs. Internal files need no registration.

## Registering a native tool

Work from \`harness/\`. Each entry in \`agent/tools-spec.json\` names an executable at \`.toolchain/bin/<name>\`. It receives one JSON argument in the solver's workspace under shell limits.

Every tool’s description and parameters load in every solve, so keep both short. Related tools can share a launcher. Keep build scripts outside \`bin/\`.

Regenerate the manifest from the implementation’s schema or argument parser when it changes. Describe when to use each tool, its output, units and defaults. A check should find what the solver misses, such as a figure in the report that its own files contradict. One that also fires on sound work is soon ignored. The example emits its definition with \`--spec\`.

With Bash enabled, Anabasis generates \`ana-tool NAME --field value\` and help from the same parameters. Implement only the JSON entry point. For example, \`startDate\` becomes \`--start-date\`. Check \`--help\` for numbered flags when names collide. A boolean flag alone means true, or pass \`true\` or \`false\` explicitly. For a string list use one flag followed by several values. Omitted optional fields stay absent.

Save this adapter as \`.toolchain/bin/${PLANNER}\`.

\`\`\`python
${EXAMPLE.programs[PLANNER].trimEnd()}
\`\`\`

Create the directories you use and make the file executable. Generate the manifest from your tools, listing each executable once in the command below. This example keeps the four coding presets and registers one tool. Try it with local fixtures, including limits that no rota can meet and a draft with an unknown shift.

\`\`\`sh
chmod +x .toolchain/bin/${PLANNER}
python3 - .toolchain/bin/${PLANNER} <<'PY'
import json, subprocess, sys
tools = [json.loads(subprocess.check_output([p, "--spec"])) for p in sys.argv[1:]]
with open("agent/tools-spec.json", "w") as out:
    json.dump({"presets": ${capturedJsonStringify(CODING_TOOLS)}, "tools": tools}, out)
PY
.toolchain/bin/${PLANNER} '{"limits":"data/limits.json","out":"results/rota.json"}'
\`\`\`

Run \`check_harness\` after changing the manifest to enable the CLI in your shell. Try \`ana-tool --help\`, \`ana-tool ${PLANNER} --help\` and \`ana-tool ${PLANNER} --limits data/limits.json --out results/rota.json --draft draft.json\` from the fixture directory. Remove fixtures before freezing.

Use distinct names of up to 45 letters, digits, underscores or hyphens, starting with a letter. A type alone (e.g. \`"path": "string"\`) is a required argument. Use the object form above for descriptions and optional arguments. For a fixed choice use \`{"type":"string","enum":["hours","days"],"description":"Time unit"}\`. The native call and CLI reject other values. Check the same choices in the library for direct imports. Apply defaults only to omitted options. Use \`string\`, \`number\`, \`integer\`, \`boolean\` or \`string[]\`. For no arguments use \`{}\`. Check valid, misspelt and omitted options against known results, including combinations that take different code paths. Pass paths for large inputs. You can change the coding tools in \`presets\`. Without a spec the solver gets the four defaults.

## Other components

- Use the optional \`agent/BUILT_AGENTS.md\` for decisions and entry points the Solver might miss. Let the task determine deliverables and depth.
- Keep only verified, reusable notes in \`.toolchain/docs/\`. Name each file for what it covers. The Solver sees the filenames under \`$ANA_HARNESS_DOCS\`.
- Vendor libraries and portable dependencies under \`.toolchain/\` for offline use on Linux. Its \`bin/\` is on PATH. Resolve paths from \`$ANA_TOOLCHAIN\`. Bash sources \`.toolchain/env.sh\` automatically.
- Compile native dependencies with an executable \`.toolchain/setup\`. Write its outputs to \`$ANA_TOOLCHAIN_BUILD\`. They are cached per machine and read-only in solves, with \`$ANA_TOOLCHAIN_BUILD/bin\` on PATH. Keep \`.toolchain/\` itself free of compiled binaries. Your own shell has no build directory, so test programs that need it with \`check_harness\` and practice.

## Checking the delivery

A tool that checks a delivery opens each supported file with a reader for its format and looks at what the recipient needs, such as a working formula or agreement between a table and its source. It identifies requested outputs without assuming flat \`./\` layout.

Report only a specific defect you can explain and the solver can fix. Never hold a task to a format seen only in practice, since a value that is wrong there can be requested in another task. Leave ambiguous targets, downloads and scratch files alone. A format you cannot read is unverified. If no file was checked, say so.

## Workspace layout & portability

Campaign solves seed \`INSTRUCTION.md\` and inputs in \`./\`; solvers write deliverables in \`./\` and call \`submit\` (created/modified/deleted files; legacy \`answer_format\` uses \`answer.json\`). Exported workspaces run standalone on unseen tasks with their own filenames, formats, instruction file, criteria, and subdirectories. Never hardcode campaign filenames, schemas, or rubric weights.

Practice and comparisons refuse any file naming campaign-only paths literally (\`INSTRUCTION.md\`, \`public/task.json\`, \`public/files/\`, \`public/resources/\`, \`answer-format.json\`, \`answer.json\`, \`publicInput\`): pass paths as tool arguments.

Example guide

\`\`\`markdown
${EXAMPLE.guide.trimEnd()}
\`\`\`
`;

export function writeBare(dir: string): void {
  mkdirSync(join(dir, AGENT_DIR), { recursive: true });
}

export const writeStarter = writeBare;
