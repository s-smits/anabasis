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

export const DIFFICULTY_SCALE = `Reach is how hard a task is for a strong current model working in the field:\n${GRADES.map((grade) => `- ${grade}`).join("\n")}

Assume a strong generalist with a shell, standard libraries and generous turns. A stated formula on clean inputs rarely exceeds grade 2. Prefer linked decisions across sources where specialist methods and reusable checks catch an early mistake that changes the final result.

Choose a decision that matters to the recipient. What in the supplied evidence rules out the strongest plausible alternative? If several readings are defensible, publish any necessary convention, accept equivalent outcomes or assess how the conclusion depends on the assumptions. A private choice by the generator cannot settle the question.`;
