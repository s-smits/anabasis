import { afterAll, describe, expect, it } from "bun:test";
import { homeAt, turnBefore } from "#skills/try-before-launch/scripts/cut.ts";
import { resolveCutEvent } from "#skills/try-before-launch/scripts/trace-forks.ts";
import { CLAUDE_SESSIONS_DIR } from "../src/agent/backends/claude-transcript.ts";
import { examStaged } from "../src/campaign/opening.ts";
import type { Draft } from "../src/examiner/draft.ts";
import { type LogEvent, read } from "../src/kernel/log.ts";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { parseJsonAs } from "../src/meta/json-runtime.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join, resolve } from "../src/meta/path.ts";
import { EXAMINER_HOMES, snapshotHome } from "../src/sandbox/policy.ts";
import { spawnTextSync } from "./helpers/bun-spawn-sync.ts";
import { lay } from "./helpers/lay.ts";
import { logged } from "./helpers/logged.ts";

const ROOT = resolve(import.meta.dir, "..");
const tmp = mkdtempSync(join(tmpdir(), "ana-cut-test-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const OLD = "/private/var/folders/aa/T/ana-built-bash/solve-exam-old-x-1/home";
type Step = readonly [tool: string, args: JsonObject, text?: string, isError?: boolean];

function campaign(name: string, steps: readonly Step[], unanswered: readonly number[] = []) {
  const source = join(tmp, name);
  mkdirSync(join(source, CLAUDE_SESSIONS_DIR), { recursive: true });
  const row = (type: string, uuid: string, message: JsonObject) =>
    JSON.stringify({ type, uuid, sessionId: "11111111-2222-3333-4444-555555555555", message });
  const transcript = steps.flatMap(([tool, input], i) => [
    row("assistant", `a${String(i)}`, {
      id: `m${String(i)}`,
      model: "claude-opus-5-5",
      content: [{ type: "tool_use", id: `t${String(i)}`, name: `mcp__custom-tools__${tool}`, input }],
    }),
    ...(unanswered.includes(i + 1)
      ? []
      : [
          row("user", `u${String(i)}`, {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: `t${String(i)}`, content: "ok" }],
          }),
        ]),
  ]);
  writeFileSync(
    join(source, CLAUDE_SESSIONS_DIR, "x-1.jsonl"),
    `${[row("user", "open", { role: "user", content: "Open." }), ...transcript].join("\n")}\n`,
  );
  const at = "2026-12-21T00:00:00.000Z";
  const events: LogEvent[] = [
    logged(at, "exam.started", { session: "x-1" }),
    ...steps.flatMap(([tool, args, text = "", isError = false], i): LogEvent[] => [
      logged(at, "exam.turn", { session: "x-1", turn: i + 1 }),
      logged(at, "exam.call", {
        session: "x-1",
        turn: i + 1,
        toolCallId: `t${String(i)}`,
        tool,
        args,
        text,
        isError,
      }),
    ]),
    logged(at, "exam.finished", { session: "x-1", ended: "finished" }),
  ];
  writeFileSync(join(source, "log.jsonl"), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
  return { source, events: read(join(source, "log.jsonl")) };
}

const roomy = () => false;

const STEPS: readonly Step[] = [
  ["write", { path: "notes.md", content: "first\n" }],
  ["send_message", { message: "one" }],
  ["bash", { command: `cat ${OLD}/notes.md && echo second >> notes.md` }, "first\n"],
  ["send_message", { message: "two" }],
  ["bash", { command: "rm notes.md" }],
  ["finish", {}],
];

describe("cutting a session right before a moment", () => {
  it("stops at the last turn Claude can resume before the chosen use of a tool", () => {
    const { source, events } = campaign("moments", STEPS);
    const before = (moment: string, session?: string) => turnBefore(source, events, moment, session);
    expect(before("send_message")).toMatchObject({ session: "x-1", atTurn: 3 });
    expect(before("send_message#1")).toMatchObject({ atTurn: 1 });
    expect(before("finish", "x-1")).toMatchObject({ atTurn: 5 });
    expect(() => before("send_message#3")).toThrow("made 2 send_message calls");
    expect(() => before("compare")).toThrow("its tools are write, send_message, bash, finish");
    expect(() => before("finish", "x-9")).toThrow("x-9 made 0 finish calls");
    expect(() => before("write")).toThrow("use --before x-1 instead");
    expect(() => before("Send Message")).toThrow("name a tool");
    const torn = campaign("torn", STEPS, [3]);
    expect(turnBefore(torn.source, torn.events, "send_message")).toMatchObject({ atTurn: 2 });
  });

  it("matches turns by tool call when Claude saved more messages than the host counted", () => {
    const { source } = campaign("merged", STEPS);
    const events = read(join(source, "log.jsonl")).flatMap((event): LogEvent[] => {
      const turn = Number(event.data.turn);
      if (event.kind === "exam.turn" && turn === 2) return [];
      return [turn >= 2 ? { ...event, data: { ...event.data, turn: turn - 1 } } : event];
    });
    const { session, atTurn } = turnBefore(source, events, "send_message");
    expect(atTurn).toBe(2);
    expect(resolveCutEvent(source, events, session, atTurn).transcriptTurn).toBe(3);
  });

  it("gives the resumed seat the files it had at that turn", async () => {
    const { source, events } = campaign("homes", STEPS);
    const ended = join(tmp, "ended");
    lay(ended, { "kept.txt": "saved at the end\n" });
    snapshotHome(ended, join(source, EXAMINER_HOMES), "x-1");
    const at = async (name: string, atTurn: number) => {
      const target = join(tmp, "seeds", `sim-${name}`);
      mkdirSync(target, { recursive: true });
      const cutEvents = events.findIndex(
        ({ kind, data }) => kind === "exam.turn" && data.turn === atTurn + 1,
      );
      const cut = { seat: "exam", session: "x-1", cutEvents } as const;
      const said = await homeAt({ source, tree: ROOT, target }, events, cut, roomy);
      return { said, home: join(target, "examiner-home") };
    };
    const late = await at("late", 5);
    expect(late.said).toBe("as the session left it");
    expect(readFileSync(join(late.home, "kept.txt"), "utf8")).toBe("saved at the end\n");

    const middle = await at("middle", 3);
    expect(middle.said).toBe("rebuilt from 2 recorded commands, all with the same output");
    expect(readFileSync(join(middle.home, "notes.md"), "utf8")).toBe("first\nsecond\n");
  });

  it("lays the frozen check program beside the files of an Examiner that ran it", async () => {
    const { source, events } = campaign("checked", [
      ["bash", { command: "cat checks/evaluator.py > seen.txt" }],
      ["finish", {}],
    ]);
    const draft = { domain: "a domain" };
    lay(examStaged(source, parseJsonAs<Draft>(draft)).checks, {
      "brief.json": JSON.stringify({ correctnessContract: "check-program/v1", truthChecks: [] }),
      "evaluator.py": "CHECKS = {}\n",
    });
    const target = join(tmp, "seeds", "sim-checked");
    mkdirSync(target, { recursive: true });
    const drafted = [logged("", "exam.drafted", { session: "d-1", draft }), ...events];
    const cut = { seat: "exam", session: "x-1", cutEvents: 4 } as const;
    expect(await homeAt({ source, tree: ROOT, target }, drafted, cut, roomy)).toContain("1 recorded command");
    expect(readFileSync(join(target, "examiner-home", "seen.txt"), "utf8")).toBe("CHECKS = {}\n");
  });

  it("rebuilds one folder at a time, and none while memory is short", async () => {
    const { source, events } = campaign("busy", STEPS);
    const cut = { seat: "exam", session: "x-1", cutEvents: 3 } as const;
    const rebuild = async (name: string, tight: boolean) => {
      const target = join(tmp, "seeds", `sim-${name}`);
      mkdirSync(target, { recursive: true });
      return homeAt({ source, tree: ROOT, target }, events, cut, () => tight);
    };
    await expect(rebuild("tight", true)).rejects.toThrow("short of memory");
    const first = rebuild("first", false);
    await expect(rebuild("second", false)).rejects.toThrow("another cut is rebuilding");
    expect(await first).toBe("rebuilt from 1 recorded command, all with the same output");
  });

  it("refuses a folder it cannot rebuild and names the turn", async () => {
    const { source, events } = campaign("lost", [
      ["bash", { command: "cat gone.txt" }, "", true],
      ["bash", { command: 'cat "$TMPDIR/from-an-earlier-session.txt"' }, "42"],
      ["finish", {}],
    ]);
    const target = join(tmp, "seeds", "sim-lost");
    mkdirSync(target, { recursive: true });
    const cut = { seat: "exam", session: "x-1", cutEvents: 5 } as const;
    await expect(homeAt({ source, tree: ROOT, target }, events, cut, roomy)).rejects.toThrow(
      "T2 worked in x-1 and fails now",
    );
    const unsaved: LogEvent[] = [
      logged("", "draft.finished", { session: "d-1", ended: "stands" }),
      ...events,
    ];
    await expect(
      homeAt({ source, tree: ROOT, target }, unsaved, { ...cut, cutEvents: 2 }, roomy),
    ).rejects.toThrow("d-1 left no saved folder");
  });

  it("prints a ready command with the steering prompt, and starts other models at a session boundary", () => {
    const { source } = campaign("command", [
      ["finish", {}],
      ["finish", {}],
    ]);
    const tree = join(tmp, "tree");
    const cut = (...flags: readonly string[]) =>
      spawnTextSync(
        process.execPath,
        [
          join(ROOT, ".claude/skills/try-before-launch/scripts/live-seat.ts"),
          "cut",
          "--from",
          source,
          "--tree",
          tree,
          "--json",
          ...flags,
        ],
        { cwd: ROOT },
      );
    const nudge = "Keep this context. Tell the Builder what it's missing.";
    const resumed = cut("--name", "sim-a", "--before", "finish", "--nudge", nudge);
    expect(parseJsonAs<JsonObject>(resumed.stdout)).toMatchObject({
      atTurn: 1,
      home: "as the session found it",
      command: `tools/eval/examine.ts --session x-sim --fork-from x-1 --at-turn 1 --nudge '${nudge.replace("'", String.raw`'\''`)}'`,
    });
    expect(parseJsonAs<JsonObject>(cut("--name", "sim-b", "--before", "x-1").stdout)).toMatchObject({
      cutEvents: 0,
      command: "tools/eval/examine.ts --session x-1",
    });
    expect(cut("--name", "sim-c", "--before", "x-1", "--nudge", nudge).stderr).toContain("starts a new one");
    expect(cut("--name", "sim-c").stderr).toContain("name --before <moment>");
    expect(existsSync(join(tree, ".ana/d2/sim-c"))).toBe(false);
  });
});
