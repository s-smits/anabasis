import { ANSWER_FILE, readAnswerFiles } from "../kernel/answer-files.ts";
import { type LogEvent, readEventAt } from "../kernel/log.ts";
import { type Ran, verdictsOf } from "../kernel/solves.ts";
import { compareCodeUnits, sha256 } from "../meta/digest.ts";
import { existsSync, mkdirSync, replaceFile, writeFileSync } from "../meta/filesystem.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { dirname, join } from "../meta/path.ts";
import { pushTo } from "../meta/text.ts";
import { short } from "../campaign/admission.ts";

export const DELIVERED = "delivered";

export function taskFolder(taskId: string): string {
  const folder = taskId.replaceAll(/[^A-Za-z0-9._-]+/gu, "-");
  if (/^\.*$/u.test(folder)) throw new Error(`${taskId} names no practice file`);
  return folder;
}

export function layDelivered(
  into: string,
  { log, events }: { readonly log: string; readonly events: readonly LogEvent[] },
  solves: readonly Ran[],
  tasks: ReadonlyMap<string, string>,
): void {
  mkdirSync(into, { recursive: true });
  const verdicts = verdictsOf(events);
  const sides = new Map<string, (readonly [string, { solve: string; harness: string }])[]>();
  for (const { id, under } of solves) {
    const [task, judged] = [tasks.get(under.task), verdicts.get(id)];
    if (task === undefined || judged === undefined) continue;
    const [folder, name] = [taskFolder(task), sha256(id).slice(0, 8)];
    pushTo(sides, folder, [name, { solve: id, harness: short(under.harness) }] as const);
    const work = join(into, folder, name);
    if (existsSync(work)) continue;
    mkdirSync(work, { recursive: true });
    if (judged.files === undefined) {
      const answer = judged.answer ?? readEventAt(log, judged.index)?.data.answer ?? null;
      writeFileSync(join(work, ANSWER_FILE), `${capturedJsonStringify(answer, null, 2)}\n`);
    }
    for (const { path, base64 } of readAnswerFiles(log, judged.files ?? [])) {
      mkdirSync(dirname(join(work, path)), { recursive: true });
      writeFileSync(join(work, path), Buffer.from(base64, "base64"));
    }
  }
  for (const [folder, rows] of sides) {
    const listed = Object.fromEntries(rows.toSorted(([a], [b]) => compareCodeUnits(a, b)));
    replaceFile(join(into, folder, "sides.json"), `${capturedJsonStringify(listed, null, 2)}\n`);
  }
}
