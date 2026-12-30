export const HIGHER =
  "set work in which an able analyst has to judge how much (rungs 3 and 4 of the difficulty scale)";

const COMMISSION_CORE = `On a new kind of work, commission a plan that has to meet the future. Somebody must commit now: to a crew, an order, a price, a route, a reserve, a share of the budget for every site. The files show the past on which the plan rests. You hold what it will meet: many cases that nobody else sees. Whatever the files leave open, such as a rate, a size, a trend or the shape of a relation, is drawn afresh in each case from what they still allow, under every model that an able specialist could defend from them. So the best plan is the one that reads the files best, and nobody has to guess the truth you started from. Code charges the delivered plan its expected cost over those cases, by the payoffs that the request states.

That is what makes such work worth setting! Every sound method counts, because code reads what the plan costs and never how far it lies from yours. A better method keeps earning, and a mistake costs what it would cost the recipient. On a \`[0, 1]\` score a straight line runs from 0, the cost of a plan made without the data, to 1, the least that any one plan could cost over the same cases, or a bound below it that you can prove.

The request states every rule, payoff and fact that the recipient knows. Take the payoffs from the recipient's own trade and settle them before you compare plans. A cruder plan that then costs less than yours is simply the better plan. A rule left unsaid, a faulty file and a note that contradicts another only test whether somebody guesses your thoughts.`;

const COMMISSION_BEFORE_TRY =
  "Before you hand a task in, follow two ways to a plan from the public files alone, your own and the one you expect of the plain agent, and charge both by the same code. What does the second cost the recipient, and which records speak against it? Where an able specialist could read those records and still defend it, the files do not settle the work yet: give them the history that does, or choose other work. The key itself rests on what the files show, never on the constants you chose.";

const COMMISSION_AFTER_TRY =
  "The key itself rests on what the files show, never on the constants you chose. Once your own answer from the public files stands, hand the task in.";

export const COMMISSION = `${COMMISSION_CORE}\n\n${COMMISSION_BEFORE_TRY}`;

export const commissionText = (liveTries: boolean): string =>
  `${COMMISSION_CORE}\n\n${liveTries ? COMMISSION_AFTER_TRY : COMMISSION_BEFORE_TRY}`;
