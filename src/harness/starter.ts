import { AGENT_DIR, CODING_TOOLS } from "../meta/bundle-layout.ts";
import { mkdirSync } from "../meta/filesystem.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { join } from "../meta/path.ts";

const PLANNER = "plan-rota";

const TOOL = {
  name: PLANNER,
  description:
    "Plan a rota within staff hour caps, save it as JSON, and report its overtime beside the least any rota can have.",
  parameters: {
    limits: { type: "string", description: "Path to JSON staff limits and shift lengths in hours." },
    out: { type: "string", description: "Path for the saved rota JSON." },
  },
};

export const EXAMPLE = {
  spec: { presets: [...CODING_TOOLS], tools: [TOOL] },
  env: 'export PYTHONPATH="$ANA_TOOLCHAIN/lib${PYTHONPATH:+:$PYTHONPATH}"\n',
  libraries: {
    "rota.py": `"""Plan staff shift rotas and count their hours against the caps."""
from collections import Counter
from decimal import Decimal
import json
from pathlib import Path

def load(path):
    return json.loads(Path(path).read_text(), parse_float=Decimal)

def plan(limits, key=lambda shift: -shift["hours"]):
    spare = {p["id"]: p["maxHours"] for p in limits["staff"]}
    rows = []
    for shift in sorted(limits["shifts"], key=key):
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
        if shift not in uncovered:
            raise ValueError(f"duplicate or unknown shift {shift}")
        used[person] += hours[shift]
        uncovered.remove(shift)
    if uncovered:
        raise ValueError(f"uncovered shifts: {sorted(uncovered)}")
    return {p: (used[p], cap) for p, cap in caps.items()}

def overtime(rota, limits):
    """Hours over the caps, and the least that any rota can have."""
    table = assess(rota, limits)
    over = sum((max(Decimal(0), used - cap) for used, cap in table.values()), Decimal(0))
    return over, max(Decimal(0), sum((used - cap for used, cap in table.values()), Decimal(0)))
`,
  },
  programs: {
    [PLANNER]: `#!/usr/bin/env python3
"""plan-rota: plan a rota within hour caps; saves it and reports overtime beside the least possible."""
import json, sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from rota import assess, load, overtime, plan

spec = json.loads(r'''${capturedJsonStringify(TOOL, null, 2)}''')

if sys.argv[1:] == ["--tool-spec"]:
    print(json.dumps(spec))
    sys.exit(0)

try:
    if len(sys.argv) == 2 and sys.argv[1].startswith("{"):
        args = json.loads(sys.argv[1])
    else:
        import argparse
        parser = argparse.ArgumentParser()
        for name in spec["parameters"]:
            parser.add_argument(f"--{name}", required=True)
        args = vars(parser.parse_args())
    if unknown := args.keys() - spec["parameters"].keys():
        raise ValueError(f"unknown {', '.join(sorted(unknown))}")
    if missing := spec["parameters"].keys() - args.keys():
        raise ValueError(f"missing {', '.join(sorted(missing))}")
    limits = load(args["limits"])
    rota = plan(limits)
    hours, (over, lower) = assess(rota, limits), overtime(rota, limits)
    out = Path(args["out"])
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(rota))
except KeyError as error:
    print(f"No rota saved: missing field {error} (expected staff[id, maxHours] and shifts[id, hours])", file=sys.stderr)
    sys.exit(2)
except (OSError, ValueError, LookupError, TypeError, AttributeError) as error:
    print(f"No rota saved: {error}", file=sys.stderr)
    sys.exit(2)

listed = ", ".join(f"{p} {used} of {cap}" for p, (used, cap) in hours.items())
note = "Matches lower bound." if over == lower else f"Lower bound {lower} hours over; a better schedule may exist."
print(f"Saved rota to {out}: {over} hours over the limits ({listed}). {note}")
`,
  },
  guide: `# How a rota is done well

- Before the first shift is filled, add up the hours asked for and the hours the contracts allow. Where they do not fit, no rota will: say so first, with the gap in hours, and only then show the least bad one.
- Staff lists and contract hours often come from different months. Compare names and hours in both before you plan with either, and name who is missing.
- A rota that looks full can count one shift twice. Once it stands, count every person's hours again from the saved file: \`rota.overtime\` puts that count beside the least overtime any rota can have.
- Someone gets the worst week, and that is the manager's decision. Name the person and the one shift that would have to move.
`,
};

export const HARNESS_ACCOUNT = `# The Built Harness

Everything under \`harness/\` is yours, and it is there on every task! Each solve starts fresh with the task, your harness and fixed host limits. The host supplies the solver model, \`submit\` and, where the model has one, a web search: the Solver can look up a standard, method or published figure during a solve, and so can you while you build.

## What the Solver reads before it starts

1. One sentence from the host, that it is a coding assistant, and where the request lies, how to submit and how long it has.
2. \`agent/BUILT_AGENTS.md\`, in full, on every task. This is its base prompt, and it is empty until you write it.
3. One line for each program and library in \`.toolchain/\`, the first of its docstring. The Solver decides from that line whether to open it.
4. The limits of its shell, and then the request.

Only the second says how this work is done well, and only the second is sure to be read.

## The base prompt

Write it from what the reference delivered. The Solver knows the field and knows what good work looks like. What it does not know is where it goes wrong. So give each line three things: the moment in the work, what goes wrong there, and what to do that shows it in time. Add the reason where the Solver needs it to see that a line does not apply. A line that would suit any task in any trade changes nothing.

Here is one for rotas. Its form is the example, its content belongs to rotas:

\`\`\`markdown
${EXAMPLE.guide.trimEnd()}
\`\`\`

Every line is read on every task and takes attention from the others, so keep it to one page. Try each version on work where the usual method was right as well as where it went wrong, and take out a line that changed nothing.

## The tools behind it

A line can ask for work that the Solver gets wrong even when told, or writes again on every task. Put that work in \`.toolchain/lib/\` as importable functions with explicit inputs, with a thin program in \`.toolchain/bin/\` in front of the ones worth a command, and name it in the line it serves. Say in the first line of the docstring what goes in, what comes out and what it saves. Put \`export PYTHONPATH="$ANA_TOOLCHAIN/lib\${PYTHONPATH:+:$PYTHONPATH}"\` in \`.toolchain/env.sh\` so the Solver can run the program or import the functions and combine them its own way.

When a later task needs a variation, widen the existing function before you add another. State whether a tool searches exhaustively or uses a heuristic, and leave the choice to the Solver. Keep scratch scripts in \`$TMPDIR\` (never submitted); where a request asks for standalone delivered code, tell the Solver to copy the needed package folder cleanly beside it rather than importing from \`$ANA_TOOLCHAIN\`. In a long calculation use \`$ANA_SOLVE_CPUS\` workers, and stop with what you have before a command would time out.

The third line of the example rests on \`.toolchain/env.sh\` and \`.toolchain/lib/rota.py\`:

\`\`\`sh
${EXAMPLE.env.trimEnd()}
\`\`\`

\`\`\`python
${EXAMPLE.libraries["rota.py"].trimEnd()}
\`\`\`

Test imports from a fresh workspace with \`check_harness\`, including package dependencies. For this example, save the thin CLI as \`.toolchain/bin/${PLANNER}\` and run \`chmod +x .toolchain/bin/${PLANNER}\`.

\`\`\`python
${EXAMPLE.programs[PLANNER].trimEnd()}
\`\`\`

## Optional native registration

Programs in \`.toolchain/bin/\` are already on PATH and listed in \`<harness_toolkit>\` at zero per-turn schema cost. Add \`agent/tools-spec.json\` (\`presets\` from \`${capturedJsonStringify(CODING_TOOLS)}\`, plus \`tools\`) only when a program benefits from native tool registration; each entry runs \`.toolchain/bin/<name>\` with one JSON object in \`argv[1]\`, and its schema loads on every turn, so keep it short and run \`check_harness\` after editing. Tool names take up to 45 letters, digits, underscores or hyphens starting with a letter; parameter types are \`string\`, \`number\`, \`integer\`, \`boolean\` and \`string[]\` (plus \`optional\` or \`enum\`). Without a spec the solver gets the four defaults.

## Dependencies

- Vendor libraries and portable dependencies under \`.toolchain/\` for offline use on Linux. Its \`bin/\` is on PATH. Resolve paths from \`$ANA_TOOLCHAIN\`. Bash sources \`.toolchain/env.sh\` automatically.
- Compile native dependencies with an executable \`.toolchain/setup\`. Write its outputs to \`$ANA_TOOLCHAIN_BUILD\`. They are cached per machine and read-only in solves, with \`$ANA_TOOLCHAIN_BUILD/bin\` on PATH. Keep \`.toolchain/\` itself free of compiled binaries. Your own shell has no build directory, so test programs that need it with \`check_harness\` and practice.

## Workspace layout & portability

Campaign solves seed \`INSTRUCTION.md\` and inputs in \`./\`; solvers write deliverables in \`./\` and call \`submit\` (created/modified/deleted files). Exported workspaces run standalone on unseen tasks with their own filenames, formats, instruction file, criteria, and subdirectories. Never hardcode campaign filenames, schemas, or rubric weights.

Practice and comparisons refuse any file naming campaign-only paths literally (\`INSTRUCTION.md\`, \`publicInput\`): pass paths as tool arguments.
`;

export function writeStarter(dir: string): void {
  mkdirSync(join(dir, AGENT_DIR), { recursive: true });
}
