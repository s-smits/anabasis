import { EXAMPLE } from "../../src/harness/starter.ts";

const CHECKER = "check-rota";
const HOST_CHECKER = "check-task-rota";

export const EXAMPLE_HARNESS = {
  ...EXAMPLE,
  programs: {
    [CHECKER]: `#!/usr/bin/env bun
// ${CHECKER} <rota.json> <limits.json>
// Tests a rota against each person's hour limit, one line a person. <limits.json> holds { staff, shifts }.
// Exit 0: every limit is met. 1: one is not. 2: it could not run.
import { readFileSync } from "node:fs";

const USAGE = "usage: ${CHECKER} <rota.json> <limits.json>";
const [rota, limits] = process.argv.slice(2);
if (rota === "--help") {
  console.log(USAGE);
  process.exit(0);
}
if (rota === undefined || limits === undefined) {
  console.error(USAGE);
  process.exit(2);
}

function read(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    console.error("${CHECKER}: cannot read " + file + ": " + error.message);
    process.exit(2);
  }
}

const { staff, shifts } = read(limits);
const hours = {};
for (const { staff: person, shift } of read(rota).assignments) {
  hours[person] = (hours[person] ?? 0) + (shifts.find(({ id }) => id === shift)?.hours ?? 0);
}
let failed = 0;
for (const { id, maxHours } of staff) {
  const over = (hours[id] ?? 0) - maxHours;
  if (over > 0) failed += 1;
  const state = over > 0 ? "over by " + over : "ok";
  console.log(id + ": " + (hours[id] ?? 0) + " of " + maxHours + " hours, " + state);
}
process.exit(failed === 0 ? 0 : 1);
`,
  },
  hostPrograms: {
    [HOST_CHECKER]: `#!/usr/bin/env bun
// ${HOST_CHECKER} <answer.json> [public/task.json]
// Campaign adapter: extracts publicInput from a task file and runs ${CHECKER}.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [rota, taskFile = "public/task.json"] = process.argv.slice(2);
if (rota === undefined) {
  console.error("usage: ${HOST_CHECKER} <answer.json> [public/task.json]");
  process.exit(2);
}
const task = JSON.parse(readFileSync(taskFile, "utf8"));
const scratch = mkdtempSync(join(tmpdir(), "rota-"));
try {
  const limits = join(scratch, "limits.json");
  writeFileSync(limits, JSON.stringify(task.publicInput));
  const ran = Bun.spawnSync(["${CHECKER}", rota, limits], { stdio: ["inherit", "inherit", "inherit"] });
  process.exit(ran.exitCode);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
`,
  },
};
