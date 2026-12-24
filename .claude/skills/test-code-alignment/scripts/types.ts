import { readFileSync, writeFileSync } from "#src/meta/filesystem.ts";
import { capturedExecPath } from "#src/meta/process.ts";
import { join } from "#src/meta/path.ts";
import { runCaptured } from "#src/meta/subprocess.ts";
import { within } from "#tools/runtime/gate.ts";
import type { Fault } from "./faults.ts";
import { remembered } from "./scope.ts";

export const TYPES = "bun check";
const CHECK = [capturedExecPath, "check", "--no-script", "--no-pretty", "--all", "-p", "tsconfig.json"];
const UNUSED_NAME = new Set(["6133", "6138", "6192", "6196", "6198", "6199", "6205"]);

async function filesWithErrors(copy: string): Promise<ReadonlySet<string>> {
  const { stdout, stderr } = await runCaptured(CHECK, { cwd: copy });
  return new Set(
    [...`${stdout}\n${stderr}`.matchAll(/^(?<file>\S+?\.tsx?)\(.*?TS(?<code>\d+)/gmu)].flatMap(
      ({ groups }) => (groups?.file === undefined || UNUSED_NAME.has(groups.code ?? "") ? [] : [groups.file]),
    ),
  );
}

type Plan = readonly (readonly Fault[])[];

function roundsApart(tree: string, faults: readonly Fault[]): Plan {
  const reach = remembered((file) => within(tree, file, Number.POSITIVE_INFINITY));
  const queues = [...Map.groupBy(faults, ({ file }) => file).values()].map((own) => [...own]);
  const rounds: Fault[][] = [];
  while (queues.some((own) => own.length > 0)) {
    const round: Fault[] = [];
    for (const own of queues.toSorted((a, b) => b.length - a.length)) {
      const [fault] = own;
      if (fault === undefined) break;
      const { file } = fault;
      if (round.some((other) => reach(file).has(other.file) || reach(other.file).has(file))) continue;
      round.push(fault);
      own.shift();
    }
    rounds.push(round);
  }
  return rounds;
}

// SAFETY: the first pass plants one fault in every file at once, so an error may come from a fault in a file it reads; a suspect is refused only where it errs again beside faults in files it has nothing to do with.
export async function refusedByTypes(
  copies: readonly string[],
  faults: readonly Fault[],
  halted: () => boolean,
): Promise<ReadonlySet<string>> {
  const [first = ""] = copies;
  const wrong = await filesWithErrors(first);
  const asked = faults.filter(({ file }) => !wrong.has(file));
  const wholeOf = remembered((file) => readFileSync(join(first, file), "utf8"));
  for (const { file } of asked) wholeOf(file);
  const refused = async (rounds: Plan): Promise<Fault[]> => {
    const found: Fault[] = [];
    let next = 0;
    await Promise.all(
      copies.map(async (copy) => {
        for (let round = rounds[next++]; round !== undefined && !halted(); round = rounds[next++]) {
          for (const { file, start, end, text } of round)
            writeFileSync(join(copy, file), wholeOf(file).slice(0, start) + text + wholeOf(file).slice(end));
          const errs = await filesWithErrors(copy);
          found.push(...round.filter(({ file }) => errs.has(file)));
          for (const { file } of round) writeFileSync(join(copy, file), wholeOf(file));
        }
      }),
    );
    return found;
  };
  const queues = [...Map.groupBy(asked, ({ file }) => file).values()];
  const longest = Math.max(0, ...queues.map((own) => own.length));
  const suspects = await refused(
    Array.from({ length: longest }, (_, at) => queues.flatMap((own) => own[at] ?? [])),
  );
  return new Set((await refused(roundsApart(first, suspects))).map(({ id }) => id));
}
