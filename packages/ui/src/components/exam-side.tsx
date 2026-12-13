import type { Withheld } from "../models.ts";

const WHY = {
  label: "while its rejection waits for a person's label",
  report: "until its comparison reports",
} as const satisfies Record<Exclude<Withheld, null>, string>;

export function ExamSide({ what }: { what: string }): React.JSX.Element {
  return (
    <p className="ana-exam-side">
      The exam side holds {what}: start the server with <code>--exam-side</code> to open it.
    </p>
  );
}

export function withheldWords(why: Exclude<Withheld, null>): string {
  return WHY[why];
}

export function RulingWithheld({ why }: { why: Exclude<Withheld, null> }): React.JSX.Element {
  return <p className="ana-exam-side">The ruling is withheld {WHY[why]}, in either tier.</p>;
}
