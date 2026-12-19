export const GRADES = [
  "0: one lookup, or a direct transform of the input;",
  "1: a routine method applied once;",
  "2: a few standard steps, one constraint at a time;",
  "3: several steps with one subtlety of the field that a careful generalist catches;",
  "4: constraints that interact, or the field's own engine used with care;",
  "5: specialist work: a method a generalist would not choose, or a tolerance that punishes approximation;",
  "6: work a specialist gets wrong on a first pass;",
  "7: tightly coupled specialist work where a small upstream error breaks a binding constraint or reverses the final decision.",
] as const;

const FIELDS = `Examples of depth across fields:
- Orbital transfer. A cheap route misses its arrival window once the full force model is applied.
- Watershed audit. A revised gauge datum changes which source explains the flood. Do the corrected series, figure and advice agree?
- Feedback control. Gains that stabilise the nominal plant may fail under disturbances when the actuator saturates.`;

export const DIFFICULTY_SCALE = `From the first task, aim for grades 5–7 where the brief supports it. Choose the hardest realistic assignment a specialist could complete and independently check within the limits. What would a strong generalist with a shell get wrong that a reusable method, domain engine or independent check could catch?

Reach is how hard a task is for a strong current model working in the field:\n${GRADES.map((grade) => `- ${grade}`).join("\n")}

Work back from the recipient’s decision. A stated formula on clean inputs rarely exceeds grade 2. Where stages depend on each other, carry an early choice through to the delivered result. Give the facts a professional would have and leave them the decisions the evidence can settle.

${FIELDS}

What would expose a polished but wrong answer? Check a consequence in the delivered work. If several readings are defensible, publish any necessary convention, accept equivalent outcomes or assess how the conclusion depends on the assumptions. A private choice by the generator cannot settle the question.`;
