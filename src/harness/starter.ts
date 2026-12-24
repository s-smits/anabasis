import { AGENT_DIR, CODING_TOOLS, HOOKS } from "../meta/bundle-layout.ts";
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
  hooks: {
    after_command: `#!/usr/bin/env python3
import json, sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from rota import assess

def read(path, *keys):
    try:
        data = json.loads(Path(path).read_text())
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) and all(key in data for key in keys) else None

known = [found for path in Path(".").rglob("*.json") if (found := read(path, "staff", "shifts"))]
for path in json.loads(sys.argv[1]).get("changed", []):
    rota = read(path, "assignments")
    if rota is None or len(known) != 1:
        continue
    try:
        over = [f"{p} {used} of {cap}" for p, (used, cap) in assess(rota, known[0]).items() if used > cap]
    except (ValueError, LookupError, TypeError) as error:
        over = [str(error)]
    if over:
        print(f"{path} breaks the staff limits: {', '.join(over)}.")
`,
  },
  guide: `# Operating Guide

- When a request holds staff limits and shifts, call \`plan-rota\` first. It saves the best rota.
- When it says equally good rotas differ, find what in the request should decide and say so in the delivery.
- When the request adds a rule of its own, \`from rota import assess, plan\` and pass \`plan(limits, rule)\` your rule.
`,
};

export const HARNESS_ACCOUNT = `# The Built Harness

Everything under \`harness/\` is yours, and it is there on every task! Each solve starts fresh with the task, your harness and fixed host limits. The host supplies the solver model, \`submit\` and any enabled web search.

## A few powerful tools

Build few tools and let each take over a whole stage that the solver would otherwise write, debug and wait for. One call runs every function that applies and says what it left out. Let a tool write its functions into the solver’s own script, so that the delivery also runs without your harness. Register only what serves most kinds of task and try it on several released ones. If the solver still writes the same code, the tool is too small, too rigid or comes at the wrong moment.

Thinking is a stage too, and the one most often skipped. Take the solver’s calculation as a function and test what it takes for granted, rerun it with other sound choices and values, list the assumed values that no source supports, and list what the inputs show and the report leaves out. Time a small run first, use \`$ANA_SOLVE_CPUS\` workers and stop with what you have before a command would time out.

## Three moments that come by themselves

A solver forgets a tool it has to remember. Put what always matters in a hook, an executable the host runs in the solver’s workspace with your toolchain. All three are optional.

| \`.toolchain/hooks/\` | When it runs | What the solver sees | Limit |
| --- | --- | --- | --- |
| \`start\` | once, before the first turn | your output in the opening message, up to ${String(HOOKS.start.bytes)} characters | ${String(HOOKS.start.seconds)} s |
| \`after_command\` | after a successful call that changed files | your output at the end of that result, up to ${String(HOOKS.after_command.bytes)} characters | ${String(HOOKS.after_command.seconds)} s |
| \`before_submit\` | at \`submit\` | your output, if you exit with a status other than 0. It pauses the solver once | ${String(HOOKS.before_submit.seconds)} s |

\`after_command\` follows any successful call that changed files, your native tools included, and gets one JSON argument, \`{"tool":"bash","changed":["report.md"]}\`. The others get \`{}\`. \`$ANA_INPUTS\` names a JSON file that maps each path the solver started with to its SHA-256, when the host could list them.

Let \`start\` point to versions, gaps and open questions, and never to a conclusion: the solver must still open the files. \`after_command\` can rerun a calculation the moment it is written. Speak only on evidence from this workspace and stay silent on sound work, because a hook that talks every time is soon ignored. Try each hook on a good delivery as well as on a poor one. Keep its notes in \`$TMPDIR\`: a file it leaves in the workspace is handed in with the work.

Only standard output counts, and \`start\` and \`after_command\` say the same thing once. A time-out shows nothing, and neither does a status other than 0 from those two. \`before_submit\` shows what it printed when it ends with a status from 1 to 125, so let a crash print nothing. Two time-outs switch \`after_command\` off. Practice and comparisons tell you how often each ran, spoke and failed.

This example stays silent until a saved rota breaks the limits. Save it as \`.toolchain/hooks/after_command\`.

\`\`\`python
${EXAMPLE.hooks.after_command.trimEnd()}
\`\`\`

It uses the library of the example tool, \`.toolchain/lib/rota.py\`:

\`\`\`python
${EXAMPLE.libraries["rota.py"].trimEnd()}
\`\`\`

Test imports and hooks from a fresh workspace, including package dependencies. For this example, put \`${EXAMPLE.env}\` in \`.toolchain/env.sh\`.

## Registering a native tool

Work from \`harness/\`. Each entry in \`agent/tools-spec.json\` names an executable at \`.toolchain/bin/<name>\`. It receives one JSON argument in the solver's workspace under shell limits.

Every tool’s description and parameters load in every solve, so keep both short. Related tools can share a launcher. Keep build scripts outside \`bin/\`.

Regenerate the manifest from the implementation’s schema or argument parser when it changes. Describe when to use each tool, its output, units and defaults. The example emits its definition with \`--spec\`.

With Bash enabled, Anabasis generates \`ana-tool NAME --field value\` and help from the same parameters. Implement only the JSON entry point. For example, \`startDate\` becomes \`--start-date\`. Check \`--help\` for numbered flags when names collide. A boolean flag alone means true, or pass \`true\` or \`false\` explicitly. For a string list use one flag followed by several values. Omitted optional fields stay absent.

Save this adapter as \`.toolchain/bin/${PLANNER}\`.

\`\`\`python
${EXAMPLE.programs[PLANNER].trimEnd()}
\`\`\`

In one call it reads the limits, tries several rules, checks each rota, saves the best and names what is still open. Create the directories you use and make each file executable. The command below writes the manifest with the four coding presets and one tool. Try limits that no rota can meet and a draft with an unknown shift.

\`\`\`sh
chmod +x .toolchain/bin/${PLANNER} .toolchain/hooks/after_command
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

- Keep \`agent/BUILT_AGENTS.md\` short. Every rule names its trigger: when you see this, do that. Leave out what a hook or tool already does by itself.
- Vendor libraries and portable dependencies under \`.toolchain/\` for offline use on Linux. Its \`bin/\` is on PATH. Resolve paths from \`$ANA_TOOLCHAIN\`. Bash sources \`.toolchain/env.sh\` automatically.
- Compile native dependencies with an executable \`.toolchain/setup\`. Write its outputs to \`$ANA_TOOLCHAIN_BUILD\`. They are cached per machine and read-only in solves, with \`$ANA_TOOLCHAIN_BUILD/bin\` on PATH. Keep \`.toolchain/\` itself free of compiled binaries. Your own shell has no build directory, so test programs that need it with \`check_harness\` and practice.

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
