const GRADES = [
  "0: a decision under uncertainty with a stated payoff, resting on several results;",
  "1: open choices that interact, so the best answer to each alone is not the best together;",
  "2: the usual method needs a condition these files break, and only testing it shows so;",
  "3: plausible analyses disagree on the decision, and evidence in the files settles which one holds;",
  "4: an early choice shapes all later work, and only an independent check of the result shows it was wrong;",
  "5: a whole commission that joins several of these in linked deliverables for different readers;",
  "6: a commission whose plan must also hold in cases the recipient has yet to face;",
  "7: more than a specialist's usual assignment: it crosses fields, takes several passes, and one error or omission anywhere reverses the advice.",
] as const;

export const DIFFICULTY_SCALE = `From the first task, aim for grades 5–7 where the brief supports it. A task earns its grade when you can name what a careful generalist with a shell would take for granted, why their own checks would pass, and the test of the files that refutes it, or what the decision obliges that they would leave undone.

${GRADES.map((grade) => `- ${grade}`).join("\n")}

Work is below the scale when the brief, a requested field, a note or a discredited draft points at the deciding step, however technical the repair. State the rules and facts a recipient would. Let the data show where the usual method fails. Climb through parts that build on each other, never through vagueness or more files. The files must hold what a sound answer needs, within the solve limits, or show plainly what is missing.

Examples (grade 0 -> 4 -> 7):
- Orbital transfer. Fuel reserve under uncertain burns -> a force model that fits until arrival -> route, window, reserve and recovery plan that agree with the crew's schedule and the budget on every launch date.
- Watershed audit. Flood defence under uncertain flows and stated losses -> a rating curve trusted above any gauged flow -> design flow, defence, staged budget and public notice that agree under floods not yet seen.
- Exhibition loan. Insurance under uncertain transit risk -> risks added as if separate for crates in one lorry -> routes, climate limits, insurance and lender terms that still agree when one lender withdraws.`;
