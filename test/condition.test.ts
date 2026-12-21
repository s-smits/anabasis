import { type Condition, conditionsOf, recordCondition } from "../src/kernel/solves.ts";
import { describe, expect, it } from "bun:test";
import { append, read } from "../src/kernel/log.ts";
import { mkdtempSync, rmSync } from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { hashJsonValue, requireJsonValue } from "../src/meta/digest.ts";

const condition: Condition = {
  contract: "c1",
  harness: "h1",
  task: "t1",
  model: "claude/claude-opus-5",
  effort: "high",
  prices: { "claude/claude-opus-5": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 } },
  runtime: { "@earendil-works/pi-ai": "1.1.0", "@anthropic-ai/claude-agent-sdk": "0.3.285" },
  compaction: "off",
  solverTools: "s1",
  verifierTools: "v1",
  sandbox: "p1",
  limits: { wallSeconds: 7200, turns: 24, shellDefaultSeconds: 300, shellMaxSeconds: 900, concurrency: 3 },
  host: "0.1.0",
  side: "test",
};

describe("a condition", () => {
  it("is logged once under its id and read back whole, and a record edited under its id is refused", () => {
    const scratch = mkdtempSync(join(tmpdir(), "ana-condition-"));
    try {
      const log = join(scratch, "log.jsonl");
      const { contract, ...rest } = condition;
      const strong: Condition = { ...condition, side: "strong" };
      const ids = [{ ...rest, contract }, strong, condition].map((each) => recordCondition(log, each));
      expect(ids).toEqual([hashJsonValue(condition), hashJsonValue(strong), hashJsonValue(condition)]);
      expect(read(log).map((event) => event.kind)).toEqual(["condition.recorded", "condition.recorded"]);
      expect(conditionsOf(read(log)).get(hashJsonValue(strong))).toEqual(strong);
      expect(() => recordCondition(log, { ...condition, prices: {} })).toThrow("prices no such model");
      const edited = requireJsonValue({ ...strong, harness: "h2" });
      append(log, "condition.recorded", { id: hashJsonValue(condition), condition: edited });
      expect(() => conditionsOf(read(log))).toThrow("does not hash to its id");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
