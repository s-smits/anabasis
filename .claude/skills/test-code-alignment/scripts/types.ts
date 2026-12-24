import { readFileSync, writeFileSync } from "#src/meta/filesystem.ts";
import { capturedExecPath } from "#src/meta/process.ts";
import { join } from "#src/meta/path.ts";
import { decodeOutput, runSync } from "#src/meta/subprocess.ts";
import type { Mutant } from "./faults.ts";

export const TYPES = "bun check";
const CHECK = [capturedExecPath, "check", "--no-script", "--no-pretty", "--all", "-p", "tsconfig.json"];
const UNUSED_NAME = new Set(["6133", "6138", "6192", "6196", "6198", "6199", "6205"]);

function filesWithErrors(tree: string): ReadonlySet<string> {
  const { stdout, stderr } = runSync(CHECK, { cwd: tree });
  const said = `${decodeOutput(stdout)}\n${decodeOutput(stderr)}`;
  return new Set(
    [...said.matchAll(/^(?<file>\S+?\.tsx?)\(.*?TS(?<code>\d+)/gmu)].flatMap(({ groups }) =>
      groups?.file === undefined || UNUSED_NAME.has(groups.code ?? "") ? [] : [groups.file],
    ),
  );
}

export function refusedByTypes(copy: string, mutants: readonly Mutant[]): ReadonlySet<string> {
  const healthy = filesWithErrors(copy);
  const files = [...Map.groupBy(mutants, ({ file }) => file)]
    .filter(([file]) => !healthy.has(file))
    .map(([file, faults]) => ({ file, faults, whole: readFileSync(join(copy, file), "utf8") }));
  const refused = (allowed: (id: string) => boolean, shift: number): ReadonlySet<string> => {
    const asked = files
      .map((each) => ({ ...each, faults: each.faults.filter(({ id }) => allowed(id)) }))
      .filter(({ faults }) => faults.length > 0);
    const rounds = Math.max(shift * asked.length, ...asked.map(({ faults }) => faults.length));
    const found = new Set<string>();
    for (let round = 0; round < rounds; round += 1) {
      const planted = asked.map(({ file, faults, whole }, at) => {
        const fault = faults[(round + at * shift) % rounds];
        const text =
          fault === undefined ? whole : whole.slice(0, fault.start) + fault.text + whole.slice(fault.end);
        writeFileSync(join(copy, file), text);
        return { file, id: fault?.id };
      });
      const wrong = filesWithErrors(copy);
      for (const { file, id } of planted) if (id !== undefined && wrong.has(file)) found.add(id);
    }
    for (const { file, whole } of files) writeFileSync(join(copy, file), whole);
    return found;
  };
  const once = refused(() => true, 0);
  return refused((id) => once.has(id), 1);
}
