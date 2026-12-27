import { AGENT_DIR, CODING_TOOLS } from "../meta/bundle-layout.ts";
import { mkdirSync } from "../meta/filesystem.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { join } from "../meta/path.ts";

const PLANNER = "plan-rota";

const TOOL = {
  name: PLANNER,
  description:
    "Build a longest-first greedy rota from staff limits and shifts, check hours against caps, and save it as JSON.",
  parameters: {
    limits: { type: "string", description: "Path to JSON staff limits and shift lengths in hours." },
    out: { type: "string", description: "Path for the saved rota JSON." },
  },
};

export const EXAMPLE = {
  spec: { presets: [...CODING_TOOLS], tools: [TOOL] },
  libraries: {
    "rota.py": `from collections import Counter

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
from rota import assess, plan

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
    limits = json.loads(Path(args["limits"]).read_text(), parse_float=Decimal)
    rota = plan(limits)
    hours = assess(rota, limits)
    over = sum(max(0, used - cap) for used, cap in hours.values())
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
print(f"Saved heuristic (longest-first greedy) rota to {out}: {over} hours over the limits ({listed}). A better schedule may exist.")
`,
  },
  guide: `# Operating Guide

- \`plan-rota\` computes a longest-first greedy rota from staff limits and shifts and reports hours over cap; on tight limits a better schedule may exist.
`,
};

export const HARNESS_ACCOUNT = `# The Built Harness

Everything under \`harness/\` is yours, and it is there on every task! Each solve starts fresh with the task, your harness and fixed host limits. The host supplies the solver model, \`submit\` and any enabled web search.

## A few powerful tools

Build few tools, for repeated calculations that cut what the solver would otherwise write, debug and wait for. Offer them: say what a tool does, whether it searches exhaustively or uses a heuristic, and leave the choice to the solver. Keep domain algorithms in an importable library under \`.toolchain/lib/\` and wrap them in a thin CLI that takes explicit paths and parameters and fails clearly on unexpected columns or units. Make a tool for what keeps coming back, and try it on several released tasks. If the solver still writes the same code, the tool is too small, too rigid or comes at the wrong moment.

Put each calculation behind a command that writes its result files. The Solver's own scripts read those files and import nothing of yours. Deliver only code the request asks for. In a long calculation use \`$ANA_SOLVE_CPUS\` workers, and stop with what you have before a command would time out.

The example tool below rests on \`.toolchain/lib/rota.py\`:

\`\`\`python
${EXAMPLE.libraries["rota.py"].trimEnd()}
\`\`\`

Test imports from a fresh workspace, including package dependencies. For this example, save the thin CLI as \`.toolchain/bin/${PLANNER}\` and run \`chmod +x .toolchain/bin/${PLANNER}\`.

\`\`\`python
${EXAMPLE.programs[PLANNER].trimEnd()}
\`\`\`

## Optional native registration

Programs in \`.toolchain/bin/\` are already on PATH at zero turn cost. You only need \`agent/tools-spec.json\` (with \`presets\` chosen from \`${capturedJsonStringify(CODING_TOOLS)}\` and \`tools\`) if you want a program exposed as a native tool; each entry in \`tools\` invokes \`.toolchain/bin/<name>\` with one JSON object in \`argv[1]\` (matching \`${PLANNER}\`, which also accepts \`--limits\` / \`--out\` flags and prints its entry on \`--tool-spec\`). Its description and parameter schema load on every turn of every solve, so keep both short, never tell the solver to call it first or last, and run \`check_harness\` after changing the manifest. Tool names take up to 45 letters, digits, underscores or hyphens starting with a letter; parameter types are \`string\`, \`number\`, \`integer\`, \`boolean\` and \`string[]\` (plus \`optional\` or \`enum\`). Without a spec the solver gets the four defaults.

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
