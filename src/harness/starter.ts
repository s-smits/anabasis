import { AGENT_DIR, CODING_TOOLS } from "../meta/bundle-layout.ts";
import { mkdirSync } from "../meta/filesystem.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { join } from "../meta/path.ts";

const PLANNER = "plan-rota";

const TOOL = {
  name: PLANNER,
  description:
    "Search for a rota within staff hour caps, save it as JSON, and report overtime with a lower bound.",
  parameters: {
    limits: { type: "string", description: "Path to JSON staff limits and shift lengths in hours." },
    out: { type: "string", description: "Path for the saved rota JSON." },
  },
};

export const EXAMPLE = {
  spec: { presets: [...CODING_TOOLS], tools: [TOOL] },
  env: 'export PYTHONPATH="$ANA_TOOLCHAIN/lib${PYTHONPATH:+:$PYTHONPATH}"\n',
  libraries: {
    "rota.py": `"""Read, score and improve staff shift rotas against hour caps."""
from collections import Counter
from decimal import Decimal
import json
from pathlib import Path
import time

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

def improve(limits, start=None, seconds=0.5):
    rota = start if start is not None else plan(limits)
    hours = {s["id"]: s["hours"] for s in limits["shifts"]}
    caps = {p["id"]: p["maxHours"] for p in limits["staff"]}
    over_of = lambda r: sum(max(Decimal(0), u - c) for u, c in assess(r, limits).values())
    best, best_over = rota, over_of(rota)
    lower = max(Decimal(0), sum(hours.values(), Decimal(0)) - sum(caps.values(), Decimal(0)))
    deadline = time.monotonic() + seconds
    while best_over > lower and time.monotonic() < deadline:
        improved = False
        rows = best["assignments"]
        for i, row in enumerate(rows):
            for staff in caps:
                if staff == row["staff"]:
                    continue
                cand = {"assignments": [*rows[:i], {"staff": staff, "shift": row["shift"]}, *rows[i + 1:]]}
                cand_over = over_of(cand)
                if cand_over < best_over:
                    best, best_over, improved = cand, cand_over, True
                    break
            if improved:
                break
        if not improved:
            break
    return {"rota": best, "over": best_over, "lower_bound": lower}
`,
  },
  programs: {
    [PLANNER]: `#!/usr/bin/env python3
"""plan-rota: search for a rota within hour caps; saves it with overtime and lower bound."""
import json, sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from rota import assess, improve, load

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
    found = improve(limits)
    rota, over, lower = found["rota"], found["over"], found["lower_bound"]
    hours = assess(rota, limits)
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
  guide: `# Operating Guide

- \`plan-rota\` (and the \`rota\` library: \`load\`, \`assess\`, \`improve\`) searches for a rota within staff hour caps and reports overtime beside its lower bound.
`,
};

export const HARNESS_ACCOUNT = `# The Built Harness

Everything under \`harness/\` is yours, and it is there on every task! Each solve starts fresh with the task, your harness and fixed host limits. The host supplies the solver model, \`submit\` and, where the model has one, a web search: the Solver can look up a standard, method or published figure during a solve, and so can you while you build.

## A toolkit that grows

Put the work in \`.toolchain/lib/\` as importable functions with explicit inputs, and add a thin program in \`.toolchain/bin/\` in front of the ones worth a command. Put \`export PYTHONPATH="$ANA_TOOLCHAIN/lib\${PYTHONPATH:+:$PYTHONPATH}"\` in \`.toolchain/env.sh\` so the Solver can either run the program or import the functions in working scripts and combine them its own way. The first line of each file's docstring is what the Solver sees in \`<harness_toolkit>\` when it chooses, so say what goes in, what comes out and what it saves.

Begin with what costs the Solver most: a mistake it repeats, or work it keeps doing by hand. When a later task needs a variation, widen the existing function before you add another (for example, after the Solver wrote its own swap search on three tasks, \`improve\` gained a \`start\` parameter so it can refine any starting rota). Offer tools clearly, state whether they search exhaustively or use a heuristic, and leave the choice to the Solver. Keep scratch scripts in \`$TMPDIR\` (never submitted); where a request asks for standalone delivered code, tell the Solver to copy the needed package folder cleanly beside it rather than importing from \`$ANA_TOOLCHAIN\`. In a long calculation use \`$ANA_SOLVE_CPUS\` workers, and stop with what you have before a command would time out.

The example rests on \`.toolchain/env.sh\` and \`.toolchain/lib/rota.py\`:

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
