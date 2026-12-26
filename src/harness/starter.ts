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
    if unknown := args.keys() - spec["parameters"].keys():
        raise ValueError(f"unknown {', '.join(sorted(unknown))}")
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
except (OSError, ValueError, LookupError, TypeError, AttributeError) as error:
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

- \`plan-rota\` turns staff limits and shifts into the best rota in one call.
- When it says equally good rotas differ, find what in the request should decide and say so in the delivery.
- When the request adds a rule of its own, \`from rota import assess, plan\` and pass \`plan(limits, rule)\` your rule.
`,
};

export const HARNESS_ACCOUNT = `# The Built Harness

Everything under \`harness/\` is yours, and it is there on every task! Each solve starts fresh with the task, your harness and fixed host limits. The host supplies the solver model, \`submit\` and any enabled web search.

## A few powerful tools

Build few tools, each worth a whole stage that the solver would otherwise write, debug and wait for. Offer them: say what a tool does and when it helps, and leave the choice to the solver. Keep domain algorithms in an importable library under \`.toolchain/lib/\` and wrap them in a thin CLI that takes explicit paths and parameters and fails clearly on unexpected columns or units. Make a tool for what keeps coming back, and try it on several released tasks. If the solver still writes the same code, the tool is too small, too rigid or comes at the wrong moment.

A script that is part of a delivery must run without your harness, so let a tool write its functions into it. In a long calculation use \`$ANA_SOLVE_CPUS\` workers, and stop with what you have before a command would time out.

The example tool below rests on this library, \`.toolchain/lib/rota.py\`:

\`\`\`python
${EXAMPLE.libraries["rota.py"].trimEnd()}
\`\`\`

Test imports from a fresh workspace, including package dependencies. For this example, put \`${EXAMPLE.env}\` in \`.toolchain/env.sh\`.

## Registering a native tool

Work from \`harness/\`. Each entry in \`agent/tools-spec.json\` names an executable at \`.toolchain/bin/<name>\`. It receives one JSON argument in the solver's workspace under shell limits.

A program in \`.toolchain/bin/\` is on PATH and costs the solver only its name. Registering it as well makes it a native tool, whose description and parameters load on every turn of every solve, so keep both short. Related tools can share a launcher. Keep build scripts outside \`bin/\`.

Regenerate the manifest from the implementation’s schema or argument parser when it changes. Describe each tool’s output, units and defaults, and never tell the solver to call it first or last. The example emits its definition with \`--spec\`.

Save this adapter as \`.toolchain/bin/${PLANNER}\`.

\`\`\`python
${EXAMPLE.programs[PLANNER].trimEnd()}
\`\`\`

In one call it reads the limits, tries several rules, checks each rota, saves the best and names what is still open. Create the directories you use and make the file executable. The command below writes the manifest with the four coding presets and one tool. Try limits that no rota can meet and a draft with an unknown shift.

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

Run \`check_harness\` after changing the manifest, and remove fixtures before freezing.

Use distinct names of up to 45 letters, digits, underscores or hyphens, starting with a letter. A type alone (e.g. \`"path": "string"\`) is a required argument. Use the object form above for descriptions and optional arguments. For a fixed choice use \`{"type":"string","enum":["hours","days"],"description":"Time unit"}\`. Types are \`string\`, \`number\`, \`integer\`, \`boolean\` and \`string[]\`. For no arguments use \`{}\`. A native call refuses a wrong type or choice. A call from Bash reaches the program unchecked, so let the program refuse them too. Pass paths for large inputs. You can change the coding tools in \`presets\`. Without a spec the solver gets the four defaults.

## Other components

- Keep \`agent/BUILT_AGENTS.md\` short. Leave out what a tool already does by itself.
- Vendor libraries and portable dependencies under \`.toolchain/\` for offline use on Linux. Its \`bin/\` is on PATH. Resolve paths from \`$ANA_TOOLCHAIN\`. Bash sources \`.toolchain/env.sh\` automatically.
- Compile native dependencies with an executable \`.toolchain/setup\`. Write its outputs to \`$ANA_TOOLCHAIN_BUILD\`. They are cached per machine and read-only in solves, with \`$ANA_TOOLCHAIN_BUILD/bin\` on PATH. Keep \`.toolchain/\` itself free of compiled binaries. Your own shell has no build directory, so test programs that need it with \`check_harness\` and practice.

## Workspace layout & portability

Campaign solves seed \`INSTRUCTION.md\` and inputs in \`./\`; solvers write deliverables in \`./\` and call \`submit\` (created/modified/deleted files). Exported workspaces run standalone on unseen tasks with their own filenames, formats, instruction file, criteria, and subdirectories. Never hardcode campaign filenames, schemas, or rubric weights.

Practice and comparisons refuse any file naming campaign-only paths literally (\`INSTRUCTION.md\`, \`publicInput\`): pass paths as tool arguments.

Example guide

\`\`\`markdown
${EXAMPLE.guide.trimEnd()}
\`\`\`
`;

export function writeStarter(dir: string): void {
  mkdirSync(join(dir, AGENT_DIR), { recursive: true });
}
