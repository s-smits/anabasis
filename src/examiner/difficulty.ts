export const GRADES = [
  "0: one lookup, or a direct transform of the input;",
  "1: a routine method applied once;",
  "2: a few standard steps, one constraint at a time;",
  "3: several steps with one subtlety of the field that a careful generalist catches;",
  "4: constraints that interact, or the field's own engine used with care;",
  "5: specialist work: a method a generalist would not choose, or a tolerance that punishes approximation;",
  "6: work a specialist gets wrong on a first pass;",
  "7: tightly coupled specialist work combining interacting constraints, cross-source alignment, formal diagnostics, and domain engines where reusable tooling wins consistently.",
] as const;

const SOLVER =
  "Grades calibrate against a strong solver with a shell, standard libraries, and generous turns. Clean single-source inputs, stated formulas, recipes, or small enumerations sit at grade 2 or below. Push tasks from task 1 to defeat ad-hoc scripting via dependent multi-stage pipelines across multi-document workspaces and reference annexes—where early extraction, cross-source alignment, or invariant errors cascade into downstream deliverables—while proving solvability by exact forward construction. Target repeatable, harness-controllable difficulty where reusable verification and domain tooling beat an unaided solver consistently, not hidden guesswork or single-draw noise.";

const SCALE = `Reach is how hard a task is for a strong current model working in the field:\n${GRADES.map((grade) => `- ${grade}`).join("\n")}`;

export const DIFFICULTY_SCALE = [
  SCALE,
  SOLVER,
  "Before writing, identify what in this domain separates a naive first-pass script from careful specialist work.",
].join("\n\n");
