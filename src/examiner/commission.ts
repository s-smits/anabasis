export const HIGHER =
  "set work in which an able analyst has to judge how much (rungs 3 and 4 of the difficulty scale)";

const COMMISSION_CORE = `On a new kind of work, commission a delivery on which somebody acts. Set the jobs that a specialist of this field is really sent for. Where the operator's prompt names several kinds of job, cover them all and let each new kind of work be another one: a plan, a forecast or an estimate with its margin, the design of a study, records set right, somebody else's method put right. Where it fixes one quantity, every job serves that quantity. The files show the past on which it rests. You hold what it will meet: many cases that nobody else sees. Whatever the files leave open, such as a rate, a size, a trend or the shape of a relation, is drawn afresh in each case from what they still allow, under every model that an able specialist could defend from them. So the best delivery is the one that reads the files best, and nobody has to guess the truth you started from. Code charges it its expected cost over those cases, by the payoffs that the request states. A plan costs what it leads to. A figure costs what the recipient loses by acting on it when it is too high or too low, and its margin what a miss and needless width cost. Corrected records and a corrected method cost what the decision that rests on them then leads to, over everything a doubtful entry may truly be.

That is what makes such work worth setting! Every sound method counts, because code reads what the delivery costs and never how far it lies from yours. A better method keeps earning, and a mistake costs what it would cost the recipient. On a \`[0, 1]\` score a straight line runs from 0, the cost of a delivery made without the data or of records and a method left as they were, to 1, the least that any one delivery could cost over the same cases, or a bound below it that you can prove.

The request states every rule, payoff and fact that the recipient knows. Take the payoffs from the recipient's own trade and settle them before you compare answers. A cruder answer that then costs less than yours is simply the better one. A rule left unsaid, a faulty file and a note that contradicts another only test whether somebody guesses your thoughts.`;

const COMMISSION_BEFORE_TRY =
  "Before you hand a task in, do the job in two ways from the public files alone, your own and the one you expect of the plain agent, and charge both by the same code. What does the second cost the recipient, and which records speak against it? Where an able specialist could read those records and still defend it, the files do not settle the work yet: give them the history that does, or choose other work. The key itself rests on what the files show, never on the constants you chose.";

const COMMISSION_AFTER_TRY =
  "The key itself rests on what the files show, never on the constants you chose. Once your own answer from the public files stands, hand the task in.";

export const COMMISSION = `${COMMISSION_CORE}\n\n${COMMISSION_BEFORE_TRY}`;

export const commissionText = (liveTries: boolean): string =>
  `${COMMISSION_CORE}\n\n${liveTries ? COMMISSION_AFTER_TRY : COMMISSION_BEFORE_TRY}`;
