import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join, resolve } from "../src/meta/path.ts";
import { capturedExecPath } from "../src/meta/process.ts";
import { decodeOutput, runSync } from "../src/meta/subprocess.ts";
import { wriCampaign } from "./helpers/wri-campaign.ts";

const log = join(mkdtempSync(join(tmpdir(), "ana-wri-log-")), "log.jsonl");
writeFileSync(
  log,
  `${wriCampaign((tag) => `secret ${tag}`)
    .map((event) => JSON.stringify(event))
    .join("\n")}\n`,
);
const query = (...args: string[]) => {
  const ran = runSync([
    capturedExecPath,
    resolve(import.meta.dir, "../tools/wri/log.ts"),
    ...args,
    "--log",
    log,
  ]);
  expect(ran.exitCode).toBe(0);
  return decodeOutput(ran.stdout).trim().split("\n").slice(1);
};

describe("log.ts events joined to the solve each event names", () => {
  it("reads every solve.<column> from the solves fold, and filters and counts on it", () => {
    const [header = "", ...rows] = query("solves");
    const columns = header.split("\t");
    const folded = new Map(
      rows
        .filter((row) => row.includes("\t"))
        .map((row) => {
          const cells = row.split("\t");
          return [cells[0] ?? "", Object.fromEntries(columns.map((column, at) => [column, cells[at] ?? ""]))];
        }),
    );
    const calls = query(
      "events",
      "--kind",
      "solve.call",
      "--fields",
      "solve,solve.role,solve.harness,solve.outcome",
    );
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      const [id = "", role, harness, outcome] = call.split("\t").slice(2);
      const row = folded.get(id);
      expect([role, harness, outcome]).toEqual([row?.role, row?.harness, row?.outcome]);
    }
    const counted = query("events", "--kind", "solve.call", "--count-by", "solve.role");
    const sum = counted.reduce((total, line) => total + Number(line.split(" ")[0]), 0);
    expect(sum).toBe(calls.length);
    for (const line of counted) {
      const [count = "", role = ""] = line.split(" ");
      expect(query("events", "--kind", "solve.call", "--where", `solve.role=${role}`)).toHaveLength(
        Number(count),
      );
    }
    expect(
      query("events", "--kind", "comparison.started", "--fields", "solve.role").every((row) =>
        row.endsWith("\t-"),
      ),
    ).toBe(true);
  });
});
