const GRADES = [
  "0: a decision under uncertainty with a stated payoff, resting on several results;",
  "1: open choices that interact, so the best answer to each alone is not the best together;",
  "2: the routine method fails quietly on these inputs, and the better one carries through every deliverable;",
  "3: sources conflict, and settling which to trust changes the method, the figures and the advice;",
  "4: an early choice shapes all later work, and only an independent check of the result shows it was wrong;",
  "5: a whole commission that joins several of these in linked deliverables for different readers;",
  "6: a commission whose plan must also hold in cases the recipient has yet to face;",
  "7: more than a specialist's usual assignment: it crosses fields, takes several passes, and one error or omission anywhere reverses the advice.",
] as const;

export const DIFFICULTY_SCALE = `From the first task, aim for grades 5–7 where the brief supports it. What could a capable generalist with a shell miss that a reusable method or independent check would catch?

${GRADES.map((grade) => `- ${grade}`).join("\n")}

Work with its methods named, or with linked deliverables and one open choice, falls below the scale, however long it is or many traps it holds. Climb through decisions the evidence can settle and parts that build on each other, never through vagueness or more files. The work must fit the solve limits, and the files must hold what a sound answer needs.

Examples (grade 0 -> 4 -> 7):
- Orbital transfer. Fuel reserve under uncertain burns -> a force model that fits until arrival -> route, window, reserve and recovery plan that agree with the crew's schedule and the budget on every launch date.
- Watershed audit. Flood defence under uncertain flows and stated losses -> a gauge datum error that every later figure inherits -> design flow, defence, staged budget and public notice that agree under floods not yet seen.
- Exhibition loan. Insurance under uncertain transit risk -> a misdated condition report that every later step inherits -> routes, climate limits, insurance and lender terms that still agree when one lender withdraws.

Follow a correction through to what the recipient will use. Accept defensible alternatives and separate them from a polished mistake by its consequences.`;
