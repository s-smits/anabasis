import { type Static, Type } from "typebox";

const RUNGS = [
  "one known method on clean files",
  "one flaw that has a name in every textbook of the field, and the files show it to anybody who looks",
  "several such flaws side by side, each mended by itself, so the work is longer and no harder",
  "a plain method and an amount that is not plain: how far one short record leans on the others, how wide a reserve has to be, which shape holds past the last measurement, where both easy extremes cost the recipient dearly and records held back from the fit settle it",
  "parts that act on one another, such as a queue that builds up, stock that ages, a limit that all share or a finding that changes what the next one means, so that careful work part by part ends in a confident wrong plan",
  "an early choice that shapes all later work and fits well on the whole, but fails in the cases that carry the cost, where only a second, independent route or a replay against the records shows it",
  "a whole commission for several readers, whose parts stand on rungs 3 to 5 and rest on one another, so that a late finding has to travel back through every file, figure and sentence",
  "more than a specialist's usual assignment: all of this in a plan that must hold in cases the recipient has yet to face, where goals pull apart and one omission reverses the advice",
] as const;
const LEAST = 3;
const TOP = RUNGS.length - 1;

export const AIM = Type.Object(
  {
    rung: Type.Integer({ minimum: 0, maximum: TOP, description: "Its rung on the difficulty scale." }),
    slip: Type.String({
      pattern: "\\S",
      maxLength: 400,
      description: "What the plain agent will do in this task, and why its own checks will let it pass.",
    }),
  },
  { description: "Your forecast. No Solver, Builder or marker sees it." },
);
export type Aim = Static<typeof AIM>;

export const DIFFICULTY_SCALE = `The plain agent is an able analyst with a shell, and it knows this field as well as you do. It opens every file, looks for every flaw that has a name and checks its own sums, so it sees through rungs 0 to 2 in its first pass, however many files they fill. Start on rungs ${String(LEAST)} and ${String(LEAST + 1)}, where an able analyst has to judge how much, and where good and poor judgement both leave a tidy file behind. The host hands back a new kind of work below rung ${String(LEAST)}. The rungs above are for a world in which the plain agent has already fallen short. A catch that one table gives away is no such rung: the plain agent finds it, however well it is hidden.

${RUNGS.map((rung, at) => `- ${String(at)}: ${rung}`).join("\n")}

A task stands on its rung when you can say what the plain agent will do in it, why its own checks will let that pass, and which records in the files refute it. Say the first two in \`aim\` with every task.
Climb from a task on which it fell short, by one of two ways. Set the same habit in another trade. Or stay in that world, whose files you know well, and let the next decision rest on the last one: who has to act on it, what they commit to, what that sets in motion for somebody else, and what the first answer has to become once the last one is known. A world built well carries several rungs, and its files are already right.

Examples (rung 1 -> 3 -> 6):
- Orbital transfer. A burn logged in the wrong unit -> reserves for every burn of a tour, where three followed a long coast and scattered twice as wide: too few to trust alone, too many to average away -> route, window, reserves and recovery plan that still agree on every launch date once the reserve is known.
- Watershed. A gauge that was moved in one year -> heights for forty dikes, where the short records hold no great flood and the long ones say how far to lean on them -> dikes, staged budget and public notice that agree under floods nobody has seen.
- Exhibition loan. A crate valued twice -> insurance per route, where some routes have two incidents on record and some have none, and none is not the same as safe -> routes, climate limits, insurance and lender terms that still agree when one lender withdraws.`;

export const RESULTS =
  "A try takes minutes, and you hear your forecast again beside what happened. That is how you learn where this solver really stops, so hand tasks in one by one and let each result shape the next! Once your own answer from the public files stands, hand the task in. Most tasks go back, so spend your care on the few that do not: only a task on which the plain agent falls short has earned a longer check of its key.";

export const CLIMB =
  "What did it test without being told? That catch is spent, and a better hidden one goes the same way. Read what it did take for granted, in this work and in its earlier tries, and set a decision that turns on that.";

export const SOUND_ROOM =
  "Now see whether the gap is real, before you build on it. Find the step at which it went wrong. Let the program that wrote the files, unchanged, write a dozen fresh sets. On each, reach an answer by its method, by yours and by a second sound one, and let the process itself decide which served the recipient best. On average the sound ones come out nearly the same and its own clearly worse. Where your figures gather away from those you put in, mend your method, never the seed or the payoffs. Where its method does as well on average, or the files allow its figure as well as yours, the gap lies in your key: remove the task, or mend it and hand it in again. Make each point as wide as the sound methods differ over those sets. Where the gap holds, you have found something rare: a habit. What did the agent take for granted and never test? Set one or two other tasks, in other trades and with other files, in which the same habit costs the recipient dearly. Then look for the next habit, because an exam on one habit tests little.";

export const tooLow = ({ rung }: Aim): string | null =>
  rung < LEAST
    ? `rung ${String(rung)} is too low for a new kind of work: ${RUNGS[rung] ?? ""}. Start on rung ${String(LEAST)} or higher.`
    : null;

export const forecast = ({ rung, slip }: Aim): string =>
  `You put it on rung ${String(rung)} (${RUNGS[rung] ?? ""}) and expected: ${slip}`;
