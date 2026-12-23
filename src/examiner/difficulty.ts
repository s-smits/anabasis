const GRADES = [
  "0: a decision under uncertainty with a stated payoff, resting on several results;",
  "1: open choices that interact, so the best answer to each alone is not the best together;",
  "2: the usual method gives a plausible answer that a check against the same files contradicts;",
  "3: plausible analyses disagree on the decision, and evidence in the files settles which one holds;",
  "4: an early choice shapes all later work, and only an independent check of the result shows it was wrong;",
  "5: a whole commission that joins several of these in linked deliverables for different readers;",
  "6: a commission whose plan must also hold in cases the recipient has yet to face;",
  "7: more than a specialist's usual assignment: it crosses fields, takes several passes, and one error or omission anywhere reverses the advice.",
] as const;

export const DIFFICULTY_SCALE = `From the first task, aim for grades 5–7 where the brief supports it. A task earns its grade when you can name the choice a capable generalist with a shell would get wrong, and the reusable method or check that shows it from the files.

${GRADES.map((grade) => `- ${grade}`).join("\n")}

Work whose method or decision steps the files prescribe falls below the scale, however long it is, and however many sources conflict or errors are hidden. Climb through decisions the evidence can settle and parts that build on each other, never through vagueness or more files. The work must fit the solve limits, and the files must hold what a sound answer needs.

Examples (grade 0 -> 4 -> 7):
- Orbital transfer. Fuel reserve under uncertain burns -> a force model that fits until arrival -> route, window, reserve and recovery plan that agree with the crew's schedule and the budget on every launch date.
- Watershed audit. Flood defence under uncertain flows and stated losses -> a gauge datum error that every later figure inherits -> design flow, defence, staged budget and public notice that agree under floods not yet seen.
- Exhibition loan. Insurance under uncertain transit risk -> a misdated condition report that every later step inherits -> routes, climate limits, insurance and lender terms that still agree when one lender withdraws.`;
