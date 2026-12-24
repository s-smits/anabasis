import { afterAll, describe, expect, it } from "bun:test";
import {
  addUsage,
  CLAUDE_PROJECT_DIR,
  saveTranscript,
  stageFork,
  stageResume,
  transcriptTurns,
  usageOf,
} from "../src/agent/backends/claude-transcript.ts";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";

const root = mkdtempSync(join(tmpdir(), "ana-claude-transcript-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const sid = "11111111-2222-3333-4444-555555555555";
const row = (type: string, uuid: string, extra: JsonObject = {}) =>
  JSON.stringify({ type, uuid, sessionId: sid, ...extra });
const assistant = (uuid: string, id: string, content: JsonObject[], extra: JsonObject = {}) =>
  row("assistant", uuid, { message: { id, model: "claude-opus-5-5", content }, ...extra });
const uuidsIn = (text: string) => [...text.matchAll(/"uuid":"([^"]*)"/gu)].map(([, uuid]) => uuid ?? "");
const done = (uuid: string, id: string) => assistant(uuid, id, [{ type: "text", text: "Done." }]);

const transcript = `${[
  '"ignored-primitive"',
  JSON.stringify({ type: "system", uuid: "s0", sessionId: "not-a-uuid" }),
  row("user", "u0", { message: { role: "user", content: "Open." } }),
  assistant("a1-think", "msg_1", [
    { type: "text", thinking: "ignored" },
    { type: "thinking", thinking: "hmm" },
  ]),
  assistant("a1-tool", "msg_1", [
    { type: "tool_use", id: "tu_1", name: "bash" },
    { type: "text", id: "not-a-tool", text: "running" },
  ]),
  row("user", "u1-res", {
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: "ok" }] },
  }),
  row("attachment", "att-1"),
  row("attachment", "snapshot-1", { attachment: { type: "prompt_snapshot", systemPrompt: "Old prompt." } }),
  row("progress", "prog-1"),
  assistant("side-1", "msg_side", [{ type: "text", text: "side" }], { isSidechain: true }),
  row("assistant", "synth-1", {
    message: { id: "msg_synth", model: "<synthetic>", content: [{ type: "text", text: "x" }] },
  }),
  done("a2-text", "msg_2"),
  row("user", "u2-nudge", { message: { role: "user", content: "Old nudge." } }),
  row("attachment", "att-after-nudge"),
  assistant("a3-open", "msg_3", [{ type: "tool_use", id: "tu_orphan", name: "mcp__custom-tools__bash" }]),
  row("system", "sys-fake-result", {
    message: { role: "system", content: [{ type: "tool_result", tool_use_id: "tu_orphan", content: "no" }] },
  }),
].join("\n")}\n`;
const compacted = `${transcript}${row("system", "cb", { subtype: "compact_boundary" })}\n${row("user", "u4")}\n${done("a4", "msg_4")}\n`;
const splitTurn = `${[
  row("user", "u0", { message: { role: "user", content: "Open." } }),
  assistant("a1-open", "msg_1", [{ type: "tool_use", id: "tu_1", name: "mcp__custom-tools__bash" }]),
  row("system", "cb-mid", { subtype: "compact_boundary" }),
  row("user", "u1-res", {
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: "ok" }] },
  }),
].join("\n")}\n`;

describe.concurrent("Claude transcript forks and saves", () => {
  it("forks at the truncated prefix of any complete turn (including pre-compaction) and refuses unanswered, split, or absent turns", () => {
    const cases: readonly [string, number, string][] = [
      [transcript, 1, "snapshot-1"],
      [`${transcript}{"torn`, 2, "a2-text"],
      [transcript, 3, "unanswered tool calls (tu_orphan)"],
      [transcript, 4, "out of range: the transcript holds 3 turns"],
      [transcript, 0, "out of range"],
      [compacted, 2, "a2-text"],
      [compacted, 4, "a4"],
      [
        `${row("user", "u0")}\n${done("a1", "msg_1")}\n${row("system", "cb", { subtype: "compact_boundary" })}\n`,
        1,
        "a1",
      ],
      [splitTurn, 1, "split by a compaction"],
      [`${row("user", "u0")}\n`.replaceAll(sid, "no-uuid"), 1, "no valid sessionId UUID"],
      [`{"broken\n${transcript}`, 1, "JSON"],
    ];
    for (const [raw, atTurn, expected] of cases) {
      const dir = mkdtempSync(join(root, "stage-"));
      writeFileSync(join(dir, "src.jsonl"), raw);
      const stage = () => stageFork(join(dir, "config"), { transcript: join(dir, "src.jsonl"), atTurn });
      if (/^a[0-9]|^snapshot/u.test(expected)) {
        expect(stage()).toEqual({ resume: sid, resumeSessionAt: expected });
        const staged = readFileSync(
          join(dir, "config", "projects", CLAUDE_PROJECT_DIR, `${sid}.jsonl`),
          "utf8",
        );
        expect(uuidsIn(staged)).toEqual(uuidsIn(raw).slice(0, uuidsIn(raw).indexOf(expected) + 1));
        expect(staged).not.toContain('"systemPrompt":"Old prompt."');
      } else expect(stage).toThrow(expected);
    }
    const parsed = transcriptTurns(compacted);
    expect(parsed.compactions).toEqual([3]);
    expect(parsed.turns[0]).toMatchObject({ turn: 1, thinking: "hmm", tools: ["bash"] });
    expect(parsed.turns[3]).toMatchObject({ turn: 4, endUuid: "a4" });
  });

  it("adds one turn's use to another's, and a long cache write only where one was told", () => {
    const into = { ...usageOf(1, 2, 3, 4) };
    addUsage(into, { ...usageOf(10, 20, 30, 40), cacheWrite1h: 5 });
    addUsage(into, usageOf());
    expect<object>(into).toEqual({ ...usageOf(11, 22, 33, 44), cacheWrite1h: 5 });
  });

  it("saves only the named session's transcript, under a safe seat name", () => {
    const config = join(root, "save");
    mkdirSync(join(config, "projects", CLAUDE_PROJECT_DIR), { recursive: true });
    writeFileSync(join(config, "projects", CLAUDE_PROJECT_DIR, `${sid}.jsonl`), transcript);
    writeFileSync(join(config, "projects", "escape.jsonl"), "secret\n");
    const out = join(root, "saved");
    const cases: readonly [string, string, boolean, string | null][] = [
      ["x-1", sid, true, null],
      ["../bad", sid, false, "unsafe transcript path"],
      ["x-esc", "../escape", false, "unsafe transcript path"],
      ["x-none", "22222222-2222-3333-4444-555555555555", false, "transcript file not created"],
    ];
    for (const [seat, session, saved, fault] of cases) {
      expect(
        saveTranscript(config, { dir: out, seat }, session, "a3-open", { host: ["tu_orphan"], native: [] }),
      ).toBe(fault);
      expect(existsSync(join(out, `${seat}.jsonl`))).toBe(saved);
    }
    expect(readFileSync(join(out, "x-1.jsonl"), "utf8")).toBe(transcript);
  });

  it("resumes mixed tool turns without replaying the host or inventing Claude's own result", () => {
    const host = { type: "tool_use", id: "host", name: "mcp__custom-tools__update_taskset" };
    const search = { type: "tool_use", id: "search", name: "WebSearch" };
    const misnamed = { type: "tool_use", id: "search", name: "update_taskset" };
    for (const calls of [
      [host, search],
      [search, host],
      [host, misnamed],
      [misnamed, host],
    ]) {
      for (const finished of [true, false]) {
        const dir = mkdtempSync(join(root, "mixed-"));
        const project = join(dir, "projects", CLAUDE_PROJECT_DIR);
        const snapshot = { dir, seat: "examiner" };
        const file = join(project, `${sid}.jsonl`);
        mkdirSync(project, { recursive: true });
        const rows = [assistant("mixed", "msg", calls)];
        if (finished)
          rows.push(
            row("user", "answer", {
              message: {
                role: "user",
                content: [{ type: "tool_result", tool_use_id: "search", content: "saved" }],
              },
            }),
          );
        const original = `${rows.join("\n")}\n`;
        writeFileSync(file, original);
        expect(
          saveTranscript(dir, snapshot, sid, "mixed", { host: ["host"], native: ["search"] }),
        ).toBeNull();
        expect(() => stageResume(dir, snapshot, [])).toThrow("Missing results");
        const result = { type: "tool_result", tool_use_id: "host", content: "committed" };
        stageResume(dir, snapshot, [result]);
        const resumed = readFileSync(file, "utf8");
        expect(transcriptTurns(resumed).turns.at(-1)?.open).toEqual([]);
        expect(resumed.match(/"tool_use_id":"host"/gu)).toHaveLength(1);
        expect(resumed.match(/"tool_use_id":"search"/gu)).toHaveLength(1);
        expect(resumed.includes('"is_error":true')).toBe(!finished);
        expect(readFileSync(join(dir, "examiner.jsonl"), "utf8")).toBe(original);
      }
    }
  });

  it("keeps the previous checkpoint until every pending tool is on disk", () => {
    const config = mkdtempSync(join(root, "checkpoint-"));
    const project = join(config, "projects", CLAUDE_PROJECT_DIR);
    const persist = { dir: config, seat: "audit" };
    const saved = join(config, "audit.jsonl");
    mkdirSync(project, { recursive: true });
    writeFileSync(saved, "previous");
    writeFileSync(join(project, `${sid}.jsonl`), transcript);
    for (const ids of [["other"], ["tu_orphan", "other"]]) {
      expect(saveTranscript(config, persist, sid, "a3-open", { host: ids, native: [] })).toContain(
        "open tools mismatch",
      );
      expect(readFileSync(saved, "utf8")).toBe("previous");
    }
    expect(
      saveTranscript(config, persist, sid, "missing-uuid", { host: ["tu_orphan"], native: [] }),
    ).toContain("not yet on disk");
    expect(saveTranscript(config, persist, sid, "a2-text", { host: ["tu_orphan"], native: [] })).toContain(
      "assistant uuid mismatch",
    );
    expect(saveTranscript(config, persist, sid, "a3-open", { host: ["tu_orphan"], native: [] })).toBeNull();
    expect(() => stageResume(config, persist, [{ tool_use_id: "other" }])).toThrow("disagree");
    expect(() => stageResume(config, persist, [])).toThrow("Missing results");
  });

  it("clears open tool calls when a user entry mixes tool_result blocks with steered text", () => {
    const mixed = [
      row("user", "u0"),
      row("assistant", "a1", {
        message: {
          id: "msg_1",
          model: "claude-opus-5-5",
          content: [{ type: "tool_use", id: "tu_1", name: "mcp__custom-tools__bash", input: {} }],
        },
      }),
      row("user", "u1-mixed", {
        message: {
          content: [
            { type: "tool_result", tool_use_id: "tu_1", content: "ok" },
            { type: "text", text: "steered follow-up" },
          ],
        },
      }),
      row("assistant", "a2", {
        message: {
          id: "msg_2",
          model: "claude-opus-5-5",
          content: [
            { type: "tool_use", id: "tu_2a", name: "mcp__custom-tools__read", input: {} },
            { type: "tool_use", id: "tu_2b", name: "mcp__custom-tools__read", input: {} },
          ],
        },
      }),
      row("user", "u2-part", {
        message: {
          content: [
            { type: "tool_result", tool_use_id: "tu_2a", content: "first" },
            { type: "text", text: "mid-tool steer" },
          ],
        },
      }),
      row("user", "u2-rest", {
        message: { content: [{ type: "tool_result", tool_use_id: "tu_2b", content: "second" }] },
      }),
      done("a3", "msg_3"),
    ].join("\n");
    const parsed = transcriptTurns(`${mixed}\n`);
    expect(parsed.turns.map((turn) => ({ turn: turn.turn, open: turn.open, endUuid: turn.endUuid }))).toEqual(
      [
        { turn: 1, open: [], endUuid: "u1-mixed" },
        { turn: 2, open: [], endUuid: "u2-rest" },
        { turn: 3, open: [], endUuid: "a3" },
      ],
    );
    const dir = mkdtempSync(join(root, "mixed-fork-"));
    writeFileSync(join(dir, "src.jsonl"), `${mixed}\n`);
    expect(stageFork(join(dir, "config"), { transcript: join(dir, "src.jsonl"), atTurn: 1 })).toEqual({
      resume: sid,
      resumeSessionAt: "u1-mixed",
    });
    expect(stageFork(join(dir, "config2"), { transcript: join(dir, "src.jsonl"), atTurn: 2 })).toEqual({
      resume: sid,
      resumeSessionAt: "u2-rest",
    });
  });
});
