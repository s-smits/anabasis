import { GAP_FLOOR, gapBasis, type ObjectiveRule } from "../kernel/compare.ts";
import { type Contract, objectiveLine } from "../kernel/contract.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { plural } from "../meta/text.ts";
import type { HistoryView } from "./record.ts";

export const GRADES = [
  "0: one lookup, or a direct transform of the input;",
  "1: a routine method applied once;",
  "2: a few standard steps, one constraint at a time;",
  "3: several steps with one subtlety of the field that a careful generalist catches;",
  "4: constraints that interact, or the field's own engine used with care;",
  "5: specialist work: a method a generalist would not choose, or a tolerance that punishes approximation;",
  "6: work a specialist gets wrong on a first pass;",
  "7: the field's edge, where no published method fits whole.",
] as const;

export const FIELDS: readonly { readonly field: string; readonly rungs: readonly string[] }[] = [
  {
    field: "Orbital transfers (numerical propagation under a stated force model)",
    rungs: [
      "1: Hohmann transfer with generous fuel.",
      "4: L2 halo insertion requiring state-transition-matrix correction where two-body Lambert misses.",
      "7: Near-Jacobi-bound Earth-to-Moon manifold route through L1 where chaotic dynamics defeat any single published method.",
    ],
  },
  {
    field: "Watershed auditing (cross-file computation and deliverable review)",
    rungs: [
      "1: Annual mean discharge from one clean CSV gauge table.",
      "4: Multi-station SQLite archive plus messy field sheets requiring formal diagnostics, calculation workbook, and technical memo.",
      "7: Watershed-wide extreme-event attribution combining conflicting gauge revisions, datum shifts, non-stationary priors, and strict cross-artifact audit standards.",
    ],
  },
  {
    field: "Feedback-loop tuning (closed-loop simulation and margins)",
    rungs: [
      "1: Pole-placed PI control on a first-order plant.",
      "4: Unstable plant with saturating rate-limited actuator requiring nonlinear anti-windup.",
      "7: Open-loop unstable non-minimum-phase plant with rate-limited saturation hitting within 10% of the sensitivity lower bound under a 95% disturbance.",
    ],
  },
];

const SOLVER =
  "Grades calibrate against this campaign's solver with a shell and domain libraries. It scripts routine work quickly, so clean inputs, stated formulas, step-by-step procedures, or small enumerations sit at grade 2 or below. Be ambitious from the start: push near the frontier of feasibility so tasks are nearly unpassable for a first-pass script—requiring deep specialist methods, coupled interacting constraints near theoretical bounds, conflicting files, undocumented unit or schema shifts, or assumption violations that break default pipelines—while still proving every task genuinely solvable via exact forward construction or a verified solution. Target reproducible structural difficulty where a stronger harness beats a first-pass script consistently, rather than open-ended ambiguity or high-variance noise where repeated runs of the same solver swing against each other.";

const SCALE = `Reach is how hard a task is for a strong current model working in the field:\n${GRADES.map((grade) => `- ${grade}`).join("\n")}`;

export const REACH = [SCALE, SOLVER].join("\n\n");

export const DIFFICULTY_SCALE = [
  SCALE,
  "Three off-domain examples illustrating the scale (never copy them):",
  ...FIELDS.map(({ field, rungs }) => `${field}:\n${rungs.map((rung) => `- ${rung}`).join("\n")}`),
  SOLVER,
  "Before writing, identify what in this domain separates a naive first-pass script from careful specialist work.",
].join("\n\n");

export interface SolveBudget {
  readonly modelTurns: number | null;
  readonly minutes: number;
  readonly solves: number;
}

export interface CheckRow {
  readonly id: string;
  readonly assertion: string;
  readonly families: "all" | readonly string[];
}

type Told = Parameters<typeof firstMessage>[3];

export const TASK =
  "A task has a family name naming its distinct structural problem archetype (shared across sibling tasks, not one domain-wide umbrella label), a public input and hidden values. Solvers read family and public input; checks and judged criteria receive hidden values.";

export const FAIR =
  "Author original tasks from domain principles; never search for, fetch, or copy tasks from public benchmarks. Checks enforce only published rules, scope, conventions and cited standards, avoiding brittle markup comparisons. Never leak generating parameters, latent processes, planted faults or solving procedures in publicInput or family names, and vary generating constants across tasks so practice cannot memorise them.";

export const UNHELD = "Add no limit or requirement the field itself does not hold.";

export function systemPrompt(objective?: ObjectiveRule): string {
  const floor = `${String(GAP_FLOOR * 100)}%`;
  return [
    `You are the Examiner. Write held-out tasks under the fixed public rules, answer format, and checks. ${TASK}`,
    `## Home & Scoring
- Solvers run in a shell with the harness guide, programs, and their own code within the solve budget. You never see Builder harnesses or command text; your home holds \`opening.md\`, \`metrics.json\` (per-task outcomes and \`referenceTrace\`), \`tasks/<id>.json\` (existing tasks and drafts), and \`reviews.json\` (reported review observations, newest first).
- Comparisons score arms afresh: validity first, then objective gaps \`>= ${floor}\` ${gapBasis(objective)} (deterministic \`code\` items, with judged criteria breaking valid code ties or standing alone in pure-prose domains). Check defects set tasks aside. Without an objective, valid answers always tie.`,
    `## Task Quality
- Author realistic, feasible tasks across diverse families and messy multi-source workspace files under \`public_input.files\` (\`[{ path, text | base64 | entries }]\`, using \`from_file\` for generated or binary files) so the host seeds them in \`./\`.
- Exercise installed reference engines across real regimes and edge cases; verify feasibility with \`try_answer\` or exact forward construction from hidden truth. Confirm no input leaks hints or verdicts and every referenced file is consistent.
- ${UNHELD} ${FAIR}`,
    `## Difficulty Calibration\n${DIFFICULTY_SCALE}\n\nInspect \`metrics.json\`, \`## Latest Comparison\`, and \`## Review Observations\` before writing. Escalate structurally whenever reference solves pass cleanly with spare turns or low headroom, and tighten deterministic bottlenecks when reference A/A noise swings. Use \`retire_tasks\` to drop broken, high-noise, or ceiling-saturated tasks and replace them with harder ones. Propose verified tasks in small batches via \`propose_tasks\` and call \`finish\` once target is met or remaining turns would force rushed drafts.`,
  ].join("\n\n");
}

export function budgetLine({ modelTurns, minutes, solves }: SolveBudget): string {
  return `Every solve of a task is held to ${modelTurns === null ? "no fixed number of the solver's own turns" : `${plural(modelTurns, "turn")} of the solver's own`}, a turn being one reply with the tool calls in it, and ${plural(minutes, "minute")}, and a comparison solves each task ${plural(solves, "time")} under each harness. This is the budget, fixed by the campaign's setting for every solve of it; it is no target of yours.`;
}

const limitsLine = (told: Told, lead: string) =>
  `${lead} ${plural(Math.round(told.wallSeconds / 60), "minute")}, ${plural(told.turns, "turn")} and ${plural(told.puts, "draft")} to put to the gate.`;

const grouped = (groups: HistoryView["groups"]) =>
  groups
    .map(({ heading, lines }) => `${heading}:\n${lines.map((line) => `- ${line}`).join("\n")}`)
    .join("\n\n");

export function firstMessage(
  contract: Contract,
  checks: readonly CheckRow[],
  tasks: HistoryView,
  told: { readonly wallSeconds: number; readonly turns: number; readonly puts: number },
  campaign: { readonly brief: string | null; readonly budget: SolveBudget | null },
): string {
  const { brief, budget } = campaign;
  const families = (row: CheckRow) => (row.families === "all" ? "all" : row.families.join(", "));
  return [
    ...(brief === null ? [] : [`## Operator Brief (Frozen Contract Governs)\n${brief}`]),
    [
      "## Frozen Contract",
      `**Scope:** ${contract.scope}`,
      ...(contract.conventions === "" ? [] : [`**Conventions:** ${contract.conventions}`]),
      ...(contract.objective === undefined
        ? []
        : [
            `**Objective:** ${objectiveLine(contract.objective, "exam")}${
              contract.objective.items === undefined
                ? ""
                : " Set any task-specific rubric targets in `hidden`."
            }`,
          ]),
      `**Rules:**\n${contract.rules.map((rule) => `- ${rule.id}: ${rule.statement}`).join("\n") || "(none)"}`,
      `**Checks:**\n${checks.map((row) => `- ${row.id} (${families(row)}): ${row.assertion}`).join("\n") || "(none)"}`,
      `**Answer schema:** ${capturedJsonStringify(contract.answerFormat)}`,
      ...(budget === null ? [] : [budgetLine(budget)]),
    ].join("\n"),
    ...(tasks.stood === null ? [] : [`## Latest Comparison\n${tasks.stood}`]),
    ...(tasks.reviews === null ? [] : [`## Review Observations\n${tasks.reviews}`]),
    tasks.groups.length === 0
      ? "## Current Exam\nNo tasks yet."
      : `## Current Exam (Reference Measurements — Context Only)\n${grouped(tasks.groups)}`,
    ...(tasks.promoted === null ? [] : [`## Reference Change\n${tasks.promoted}`]),
    ...(tasks.refused.length === 0
      ? []
      : [`## Refused Drafts (Not in Exam)\n${tasks.refused.map((line) => `- ${line}`).join("\n")}`]),
    limitsLine(told, "This session has"),
  ].join("\n\n");
}

export function wakeMessage(tasks: HistoryView, told: Told): string {
  return [
    "The host asks for more tasks under the same exam.",
    tasks.stood ?? "This is a new ask. No comparison reported since the last ask.",
    ...(tasks.reviews === null ? [] : [tasks.reviews]),
    ...(tasks.groups.length === 0 ? [] : [`Newly compared tasks:\n${grouped(tasks.groups)}`]),
    ...(tasks.promoted === null ? [] : [tasks.promoted]),
    limitsLine(told, "From here the session has"),
  ].join("\n\n");
}
