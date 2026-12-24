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

type Round = readonly Fault[];

function roundsApart(faults: Round, blames: (fault: Fault, other: Fault) => boolean): Round[] {
  const queues = [...Map.groupBy(faults, ({ file }) => file).values()].map((own) => [...own]);
  const rounds: Fault[][] = [];
  while (queues.some((own) => own.length > 0)) {
    const round: Fault[] = [];
    for (const own of queues.toSorted((a, b) => b.length - a.length)) {
      const fits = (fault: Fault) => !round.some((other) => blames(fault, other) || blames(other, fault));
      const at = own.findIndex(fits);
      if (at !== -1) round.push(...own.splice(at, 1));
    }
    rounds.push(round);
  }
  return rounds;
}

// SAFETY: the first pass plants one fault in every file at once, so an error may come from a fault in a file it reads. Only an error beside no such fault counts, and the rest are tried again where none can be to blame.
export async function refusedByTypes(
  copies: readonly string[],
  faults: Round,
  halted: () => boolean,
): Promise<ReadonlySet<string>> {
  const [first = ""] = copies;
  const wrong = await filesWithErrors(first);
  const asked = faults.filter(({ file }) => !wrong.has(file));
  const wholeOf = remembered((file) => readFileSync(join(first, file), "utf8"));
  const reach = remembered((file) => within(first, file, Number.POSITIVE_INFINITY));
  for (const { file } of asked) {
    wholeOf(file);
    reach(file);
  }
  const blames = (fault: Fault, other: Fault): boolean =>
    fault.file !== other.file && !other.sealed && reach(fault.file).has(other.file);
  const refused = new Set<string>();
  const doubtful: Fault[] = [];
  const pass = async (rounds: readonly Round[]) => {
    let next = 0;
    await Promise.all(
      copies.map(async (copy) => {
        for (let round = rounds[next++]; round !== undefined && !halted(); round = rounds[next++]) {
          for (const { file, start, end, text } of round)
            writeFileSync(join(copy, file), wholeOf(file).slice(0, start) + text + wholeOf(file).slice(end));
          const errs = await filesWithErrors(copy);
          for (const fault of round) {
            writeFileSync(join(copy, fault.file), wholeOf(fault.file));
            if (!errs.has(fault.file)) continue;
            if (round.some((other) => blames(fault, other))) doubtful.push(fault);
            else refused.add(fault.id);
          }
        }
      }),
    );
  };
  const queues = [...Map.groupBy(asked, ({ file }) => file).values()];
  const longest = Math.max(0, ...queues.map((own) => own.length));
  await pass(Array.from({ length: longest }, (_, at) => queues.flatMap((own) => own[at] ?? [])));
  await pass(roundsApart([...doubtful], blames));
  return refused;
}
