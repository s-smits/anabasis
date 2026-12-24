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

const FIELDS = `Examples (grade 1 -> 4 -> 7):
- Orbital transfer. 1: Hohmann burn with spare fuel. 4: Full-force L2 insertion. 7: Chaotic manifold route near the energy bound.
- Watershed audit. 1: Annual mean from one clean CSV. 4: Multi-station SQLite archive with diagnostics, workbook and memo. 7: Conflicting gauge revisions, datum shifts and cross-artefact audit checks.
- Feedback control. 1: Pole-placed PI on a first-order plant. 4: Unstable saturating plant needing anti-windup. 7: Open-loop unstable non-minimum-phase plant near sensitivity bounds.`;

export const DIFFICULTY_SCALE = `From the first task, aim for grades 5–7 where the brief supports it. What could a capable generalist get plausibly wrong here? Vary the decision and the evidence it depends on. Where two cases exercise the same method, what does the second one teach you?

Reach scale:\n${GRADES.map((grade) => `- ${grade}`).join("\n")}

Work back from the recipient’s decision. Clean inputs, stated formulas or recipes stay at grade 2–3. Push toward specialist method choice, coupled constraints, conflicting sources and assumption checks. Give the facts a professional would have and leave decisions the evidence can settle.

${FIELDS}

Expose polished wrong answers by checking consequences in delivered work. Where several readings are defensible, publish needed conventions or accept equivalent outcomes rather than enforcing a private generator choice.`;
