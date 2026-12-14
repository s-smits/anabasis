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
  "Grades calibrate against a strong solver with a shell, standard libraries, and generous turns. Clean inputs, stated formulas, recipes, or small enumerations sit at grade 2 or below. Push tasks from task 1 to defeat ad-hoc scripting—requiring specialist methodology, coupled constraints, conflicting sources, undocumented unit/schema shifts, hidden interactions, or assumption violations—while proving solvability via exact forward construction. Target reproducible structural difficulty where a stronger harness beats an unaided solver consistently, not ambiguity or random variance.";

const SCALE = `Reach is how hard a task is for a strong current model working in the field:\n${GRADES.map((grade) => `- ${grade}`).join("\n")}`;

export const DIFFICULTY_SCALE = [
  SCALE,
  SOLVER,
  "Before writing, identify what in this domain separates a naive first-pass script from careful specialist work.",
].join("\n\n");
