import { eventsOf, read } from "#src/kernel/log.ts";
import { asRecord, isString } from "#src/meta/json-shape.ts";
import { runCommand } from "#skills/main/cli.ts";
import { namedLogs } from "#skills/main/logs.ts";

interface Tally {
  fired: number;
  answered: number;
  readonly runs: Set<string>;
}

const kindOf = (key: string) => key.split(":")[0] ?? key;
const strings = (value: unknown) => (Array.isArray(value) ? value.filter(isString) : []);

if (import.meta.main) {
  await runCommand(
    {
      name: "answers",
      usage: "answers.ts [--why] <log or campaign folder>...",
      options: { why: "flag" },
      positionals: [1, 1000],
    },
    async (args) => {
      const tallies = new Map<string, Tally>();
      const why: string[] = [];
      for (const { name, path } of await namedLogs(args.positionals)) {
        for (const { event } of eventsOf(read(path), "checker.read")) {
          const answered = (Array.isArray(event.data.answered) ? event.data.answered : []).flatMap((one) => {
            const row = asRecord(one);
            return isString(row?.finding) && isString(row.why)
              ? [{ finding: row.finding, why: row.why }]
              : [];
          });
          const open = [...strings(event.data.faults), ...strings(event.data.notes)].flatMap(
            (text) => /^\[(\S+)\] /u.exec(text)?.[1] ?? "unkeyed",
          );
          for (const [key, told] of [
            ...open.map((one) => [one, false] as const),
            ...answered.map(({ finding }) => [finding, true] as const),
          ]) {
            const tally = tallies.get(kindOf(key)) ?? { fired: 0, answered: 0, runs: new Set<string>() };
            tally.fired += 1;
            tally.answered += told ? 1 : 0;
            tally.runs.add(name);
            tallies.set(kindOf(key), tally);
          }
          why.push(...answered.map((one) => `${name}\t${one.finding}\t${one.why}`));
        }
      }
      console.log("kind\tfired\tanswered\tshare\truns");
      for (const [kind, { fired, answered, runs }] of [...tallies].toSorted(([a], [b]) =>
        a.localeCompare(b),
      )) {
        const share = `${String(Math.round((100 * answered) / fired))}%`;
        console.log([kind, fired, answered, share, runs.size].join("\t"));
      }
      if (args.flag("why")) console.log(["", "run\tfinding\twhy", ...why].join("\n"));
    },
  );
}
