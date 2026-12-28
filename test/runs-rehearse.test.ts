import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { normalizeContext } from "@earendil-works/pi-ai";
import { markAnswer } from "../src/audit/judge.ts";
import { append, LOG_FILE, read } from "../src/kernel/log.ts";
import type { TaskPackage } from "../src/kernel/task.ts";
import type { Ending } from "../src/kernel/solve.ts";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { capturedExecPath } from "../src/meta/process.ts";
import { dirname, join } from "../src/meta/path.ts";
import type { Campaign } from "../tools/campaign/round.ts";
import { SEED_FILE } from "../tools/runs/registry.ts";
import { scriptedSeats, sidesOf } from "../tools/runs/rehearse.ts";
import { sweep } from "./helpers/examiner-seat.ts";
import { seed, seedCampaign, snapshotCampaign } from "../tools/runs/manage.ts";
import { draftCommand } from "../tools/eval/draft.ts";
import { decodeOutput, runSync } from "../src/meta/subprocess.ts";
import { lay } from "./helpers/lay.ts";
import { sixPoints } from "./helpers/points.ts";

const FIXTURE = new URL("./fixtures/harness-min", import.meta.url).pathname;
const root = realpathSync(mkdtempSync(join(tmpdir(), "ana-rehearse-")));
const AT = "2026-10-08T00:00:00.000Z";
const line = (kind: string, data: JsonObject) => JSON.stringify({ at: AT, kind, data });
const LINES = [
  line("task.proposed", { version: "v1" }),
  line("build.started", { session: "b-1" }),
  line("build.checkpoint", { session: "b-1", harness: "abcdef123456" }),
  line("comparison.started", { session: "g-1" }),
  line("build.finished", { session: "b-1", ended: "finished" }),
  line("exam.started", { session: "x-1" }),
  line("build.started", { session: "b-2" }),
];

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  sweep();
});

function campaignAt(name: string, lines: readonly string[], tail = ""): string {
  const folder = join(root, name);
  lay(folder, { [LOG_FILE]: `${lines.join("\n")}${lines.length > 0 ? "\n" : ""}${tail}` });
  return folder;
}

describe("a seed", () => {
  let from: string;
  beforeAll(() => {
    from = campaignAt("source", LINES, '{"at":"2026');
    for (const [path, content] of [
      ["checks/brief.json", "{}"],
      ["exams/f32e9cd8/checks/evaluator.py", "CHECKS = {}\n"],
      ["states/abc/agent/BUILT_AGENTS.md", "guide\n"],
      ["launch-b-1.json", "{}"],
    ] as const) {
      mkdirSync(dirname(join(from, path)), { recursive: true });
      writeFileSync(join(from, path), content);
    }
  });
  it("refuses a snapshot folder that holds the campaign or lies inside it, and leaves the campaign whole", () => {
    const before = readFileSync(join(from, LOG_FILE), "utf8");
    expect(() => snapshotCampaign(from, from)).toThrow("holds the campaign");
    expect(() => snapshotCampaign(from, dirname(from))).toThrow("holds the campaign");
    expect(() => snapshotCampaign(from, join(from, "snapshot", "source"))).toThrow("holds the campaign");
    expect(readFileSync(join(from, LOG_FILE), "utf8")).toBe(before);
    expect(existsSync(join(from, "launch-b-1.json"))).toBe(true);
  });

  it("refuses a name that is taken and a folder with no log, and leaves nothing of a copy that does not read", () => {
    expect(() => seedCampaign(from, from, {})).toThrow("is there already");
    expect(() => seedCampaign(join(root, "nowhere"), join(root, "seed-2"), {})).toThrow("holds no log.jsonl");
    expect(() => seedCampaign(from, join(root, "seed-3"), { before: "b-9" })).toThrow("holds no session");
    expect(existsSync(join(root, "seed-3"))).toBe(false);
    const strange = campaignAt("source-3", [...LINES, line("round.imagined", {})]);
    expect(() => seedCampaign(strange, join(root, "seed-4"), {})).toThrow("is not a log event");
    expect(existsSync(join(root, "seed-4"))).toBe(false);
  });

  it("cuts before a comparison start and lists checkpoints and comparisons in --points", async () => {
    const cut = seedCampaign(from, join(root, "seed-before-comp"), { before: "g-1" });
    expect(cut.events).toBe(3);
    const logged: string[] = [];
    const orig = console.log;
    console.log = (...parts: unknown[]) => {
      logged.push(parts.map(String).join(" "));
    };
    try {
      await seed(["--from", from, "--points"]);
    } finally {
      console.log = orig;
    }
    const out = logged.join("\n");
    expect(out).toContain("2 build.checkpoint b-1 abcdef123456");
    expect(out).toContain("3 comparison.started g-1");
  });
});

describe("simulation CLI seams", () => {
  it("prints usage for checkpoint.ts --help without crashing", () => {
    const ran = runSync([
      capturedExecPath,
      join(import.meta.dir, "..", "tools", "campaign", "checkpoint.ts"),
      "--help",
    ]);
    expect(ran.exitCode).toBe(0);
    expect(decodeOutput(ran.stdout)).toContain("bun tools/campaign/checkpoint.ts --name <name> --id <id>");
  });

  it("permits same-family and cross-family reviewer overrides in draft.ts", async () => {
    const name = `sim-draft-rev-${String(process.pid)}`;
    const dir = join(import.meta.dir, "..", ".ana", "d2", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, LOG_FILE),
      `${line("campaign.opened", {
        project: "p",
        prompt: "Audit tables.",
        seats: {
          builder: { model: "claude/claude-opus-5-5", effort: "medium" },
          examiner: { model: "claude/claude-opus-5-5", effort: "medium" },
          reviewer: { model: "openai-codex/gpt-6.1-sol", effort: "medium" },
        },
        solver: { model: "claude/claude-opus-5-5", effort: "medium" },
      })}\n`,
    );
    try {
      const drafted = async (reviewer: string) =>
        await draftCommand(
          [
            "--name",
            name,
            ..."--session d-1 --examiner claude/claude-opus-5-5 --reviewer".split(" "),
            reviewer,
            "--reviewer-effort",
            "low",
          ],
          async () => ({ ended: "finished", puts: 0, held: [], refused: [] }),
          null,
        );
      for (const reviewer of ["claude/claude-sonnet-5-5", "openai-codex/gpt-6-luna"])
        expect((await drafted(reviewer)).ended).toBe("finished");
      await expect(drafted("openrouter/auto")).rejects.toThrow("unknown vendor");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const pack = (taskId: string): TaskPackage => ({
  taskId,
  family: "fixture",
  publicInput: { base: 2 },
  hidden: null,
  ruleIds: ["R1"],
  checks: join(root, "no-checks"),
});
const [other, held] = [pack("t-1"), pack("t-2")];
const graded = [other, held].flatMap(({ taskId }) => [
  { taskId, answer: { answer: `${taskId} right` }, refusedBy: null },
  { taskId, answer: { answer: `${taskId} wrong` }, refusedBy: "check-product" },
]);
const SCRIPT = { held: sidesOf("fail:pass"), starter: "fail" } as const;

function campaignOver(folder: string, ending?: Ending) {
  const log = join(folder, LOG_FILE);
  const calls: unknown[] = [];
  const named: unknown[] = [];
  // SAFETY: a rehearsal's seats read a campaign's log, its test solver and `solveOnce`, and no more.
  const campaign = {
    log,
    states: join(folder, "kept"),
    test: { effort: "medium", side: "test" },
    limits: { turns: 24 },
    setting: () => "scripted",
    solveOnce: async (...asked: Parameters<Campaign["solveOnce"]>) => {
      const by = asked[2];
      named.push(asked[4]);
      const context = normalizeContext({ messages: [{ role: "user", content: "Solve.", timestamp: 0 }] });
      const turn = await by.models?.("").streamSimple(by.model, context).result();
      calls.push(turn?.content.find((part) => part.type === "toolCall"));
      return {
        solve: `s-${String(calls.length)}`,
        ending:
          ending ??
          (turn?.content.some((part) => part.type === "toolCall" && part.name === "submit") === true
            ? { outcome: "fail", kind: "turns-ended" }
            : { outcome: "pass" }),
      };
    },
  } as unknown as Campaign;
  return { campaign, calls, named, log };
}

describe("scripted solves", () => {
  it("are refused on a campaign that is no seed, whose next round would count their solves", () => {
    const { campaign } = campaignOver(campaignAt("real", []), { outcome: "pass" });
    expect(() =>
      scriptedSeats(SCRIPT, graded, [])(campaign, { builder: undefined, reference: FIXTURE }),
    ).toThrow("is no seed");
  });

  it("are marked by their text alone", async () => {
    const folder = campaignAt("judged", []);
    writeFileSync(join(folder, SEED_FILE), "{}");
    const { campaign, log } = campaignOver(folder);
    const { judge } = scriptedSeats(SCRIPT, graded, [])(campaign, { builder: undefined, reference: FIXTURE });
    if (judge === undefined) throw new Error("no scripted judge");
    const task = {
      taskId: "t-1",
      family: "fixture",
      publicInput: { base: 2 },
      hidden: { points: sixPoints() },
    };
    for (const [solve, memo] of Object.entries({ "s-1": "one", "s-2": "two", "s-3": "one" }))
      append(log, "verdict", { solve, task: "t-1", kind: "pass", answer: { memo } });
    const contract = { conventions: "", rules: [], scope: "Memos." };
    for (const solve of ["s-1", "s-2", "s-3"])
      await markAnswer(judge, { log, comparison: "g-1", task, contract, solve });
    const [one, two, same] = read(log).flatMap(({ kind, data }) =>
      kind === "referee.marks" ? [data.share] : [],
    );
    expect(same).toBe(one);
    expect(two).not.toBe(one);
  });
});
