import { readFileSync, writeFileSync } from "#src/meta/filesystem.ts";
import { capturedExecPath } from "#src/meta/process.ts";
import { join } from "#src/meta/path.ts";
import { runCaptured } from "#src/meta/subprocess.ts";
import type { Fault } from "./faults.ts";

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

// SAFETY: each round plants one fault in every file, so an error may come from a fault elsewhere; the second pass pairs each suspect with other faults, and only one that errs both times is refused.
export async function refusedByTypes(
  copies: readonly string[],
  faults: readonly Fault[],
): Promise<ReadonlySet<string>> {
  const [first = ""] = copies;
  const wrong = await filesWithErrors(first);
  const files = [...Map.groupBy(faults, ({ file }) => file)]
    .filter(([file]) => !wrong.has(file))
    .map(([file, own]) => ({ file, own, whole: readFileSync(join(first, file), "utf8") }));
  const refused = async (allowed: (id: string) => boolean, shift: number): Promise<ReadonlySet<string>> => {
    const asked = files
      .map((each) => ({ ...each, own: each.own.filter(({ id }) => allowed(id)) }))
      .filter(({ own }) => own.length > 0);
    const rounds = Math.max(shift * asked.length, ...asked.map(({ own }) => own.length));
    const found = new Set<string>();
    let next = 0;
    const oneRound = async (copy: string, round: number) => {
      const planted = asked.map(({ file, own, whole }, at) => {
        const fault = own[(round + at * shift) % rounds];
        const { start = 0, end = 0, text = "" } = fault ?? {};
        writeFileSync(join(copy, file), whole.slice(0, start) + text + whole.slice(end));
        return { file, id: fault?.id };
      });
      const errs = await filesWithErrors(copy);
      for (const { file, id } of planted) if (id !== undefined && errs.has(file)) found.add(id);
    };
    await Promise.all(
      copies.map(async (copy) => {
        while (next < rounds) await oneRound(copy, next++);
        for (const { file, whole } of asked) writeFileSync(join(copy, file), whole);
      }),
    );
    return found;
  };
  const once = await refused(() => true, 0);
  return refused((id) => once.has(id), 1);
}
