export const HIGHER =
  "set work in which an able analyst has to judge how much (rungs 3 and 4 of the difficulty scale)";

const COMMISSION_CORE = `Set the jobs that a specialist of this field is really sent for, in every kind that the operator's prompt names, and let each new kind of work be another kind of job than the last. An estimate, a forecast, the design of a study, records set right and somebody else's method under review each ask for a judgement of their own. What they share is a recipient who acts on the delivery: who signs, orders, publishes, pays or starts again because of what it says.

Each kind has its own measure of good work, and you settle it before you write the request:
- a figure or a forecast: how near it and its margin come to what the files support, under every model that an able specialist could defend from them;
- a plan or the design of a study: what it costs the recipient over the many cases that the files still allow, so that the best one reads the files best and nobody has to guess the truth you started from;
- records: every entry that now says what its source says, and every sound entry left alone;
- a review: the faults that change the conclusion, found and weighed, and the sound parts left standing.

Every sound method counts, and a mistake costs what it would cost the recipient. The request states every rule, payoff and fact that the recipient knows. A rule left unsaid, a faulty file and a note that contradicts another only test whether somebody guesses your thoughts.`;

const COMMISSION_BEFORE_TRY =
  "Before you hand a task in, do the job by two routes from the public files alone, your own and the one you expect of the plain agent, and hold both to the same measure. What does the second cost the recipient, and which records speak against it? Where an able specialist could read those records and still defend it, the files do not settle the work yet: give them the history that does, or choose other work. The key itself rests on what the files show, never on the constants you chose.";

const COMMISSION_AFTER_TRY =
  "The key itself rests on what the files show, never on the constants you chose. Once your own answer from the public files stands, hand the task in.";

export const COMMISSION = `${COMMISSION_CORE}\n\n${COMMISSION_BEFORE_TRY}`;

export const commissionText = (liveTries: boolean): string =>
  `${COMMISSION_CORE}\n\n${liveTries ? COMMISSION_AFTER_TRY : COMMISSION_BEFORE_TRY}`;
