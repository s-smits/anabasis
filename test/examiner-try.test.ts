import { afterAll, describe, expect, it } from "bun:test";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import { writing } from "../src/examiner/write.ts";
import { DELIVERABLES } from "../src/kernel/answer-files.ts";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import type { JsonObject } from "../src/meta/json-shape.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { instance, invoke, seat, sweep, toolOf } from "./helpers/examiner-seat.ts";

const ANSWER = { answer: "49", unit: "N" };

afterAll(sweep);

const spelled = (base: number) => {
  const { family, public_input, hidden } = instance(base);
  return { family, public_input, hidden };
};

describe("a value given from a file in the Examiner's home", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "ana-from-file-")));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "ana-from-file-out-")));
  afterAll(() => {
    for (const dir of [home, outside]) rmSync(dir, { recursive: true, force: true });
  });
  const large = {
    ...spelled(7),
    public_input: { base: 7, rows: Array.from({ length: 10_000 }, (_, n) => n * 1.5) },
  };
  writeFileSync(join(home, "task.json"), JSON.stringify(large));
  writeFileSync(join(home, "input.json"), JSON.stringify(large.public_input));
  writeFileSync(join(home, "answer.json"), JSON.stringify(ANSWER));
  writeFileSync(join(outside, "task.json"), JSON.stringify(large));
  symlinkSync(join(outside, "task.json"), join(home, "linked.json"));

  const trying = (at: string | null = home) => {
    const s = seat("write", []);
    const request = { ...s.request, verify: async () => ({ kind: "pass" as const }) };
    return toolOf(writing(request, undefined, { home: at ?? undefined }), "try_answer");
  };
  const prepared = (args: JsonObject, at: string | null = home) => trying(at).prepareArguments?.(args);

  it("reads a whole list from a file before the schema is checked, and refuses one of the wrong shape without echoing it", () => {
    const files = [{ path: "out/report.md", text: "x".repeat(60_000) }];
    writeFileSync(join(home, "files.json"), JSON.stringify(files));
    writeFileSync(
      join(home, "misshapen.json"),
      JSON.stringify([{ name: "out/report.md", body: "y".repeat(60_000) }]),
    );
    const byFile = { ...large, answer: ANSWER, files: { from_file: "files.json" } };
    const tool = trying();
    const check = (args: JsonObject) => {
      validateToolArguments(tool, { type: "toolCall", id: "", name: tool.name, arguments: args });
    };
    expect(() => check(byFile)).toThrow("files");
    const filled = prepared(byFile);
    expect(filled).toMatchObject({ files });
    // SAFETY: the prepared arguments of a call whose arguments are a JSON object.
    expect(() => check(filled as JsonObject)).not.toThrow();

    const rawBin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    writeFileSync(join(home, "chart.png"), rawBin);
    const withBase64 = prepared({
      ...large,
      answer: ANSWER,
      files: [{ path: "chart.png", base64: { from_file: "chart.png" } }],
    });
    expect(withBase64).toMatchObject({
      files: [{ path: "chart.png", base64: rawBin.toString("base64") }],
    });
    writeFileSync(join(home, "data.csv"), "a,b\n1,2\n");
    writeFileSync(join(home, "design.json"), '{"joints":[[0,0,0]]}');
    writeFileSync(join(home, "literal.json"), '{"from_file":"loop.json"}');
    writeFileSync(
      join(home, "public.json"),
      JSON.stringify({
        files: [
          { path: "data.csv", text: { from_file: "data.csv" } },
          { path: "design.json", text: { from_file: "design.json" } },
          { path: "literal.json", text: { from_file: "literal.json" } },
        ],
      }),
    );
    expect(prepared({ ...large, public_input: { from_file: "public.json" }, answer: ANSWER })).toMatchObject({
      public_input: {
        files: [
          { path: "data.csv", text: "a,b\n1,2\n" },
          { path: "design.json", text: '{"joints":[[0,0,0]]}' },
          { path: "literal.json", text: '{"from_file":"loop.json"}' },
        ],
      },
    });
    expect(() =>
      prepared({
        ...large,
        answer: ANSWER,
        files: [{ path: "design.json", text: { from_file: { text: "design.json" } } }],
      }),
    ).toThrow("from_file must be a relative path string");
    expect(
      prepared({
        ...large,
        answer: ANSWER,
        files: [{ path: "design.json", text: { from_file: "design.json" } }],
      }),
    ).toMatchObject({
      files: [{ path: "design.json", text: '{"joints":[[0,0,0]]}' }],
    });
    writeFileSync(
      join(home, "chart-input.json"),
      JSON.stringify({ files: [{ path: "chart.png", base64: { from_file: "chart.png" } }] }),
    );
    expect(
      prepared({ ...large, public_input: { from_file: "chart-input.json" }, answer: ANSWER }),
    ).toMatchObject({
      public_input: { files: [{ path: "chart.png", base64: rawBin.toString("base64") }] },
    });
    writeFileSync(join(home, "loop.json"), JSON.stringify({ from_file: "loop.json" }));
    expect(() => prepared({ ...large, answer: { from_file: "loop.json" } })).toThrow("4 files deep");
    expect(prepared({ ...large, answer: { from_file: "task.json", extra: 1 } })).toMatchObject({
      answer: { from_file: "task.json", extra: 1 },
    });
    let refusal = "";
    try {
      prepared({ ...large, answer: ANSWER, files: { from_file: "misshapen.json" } });
    } catch (error) {
      refusal = String(error);
    }
    expect(refusal).toContain("files.0.path");
    expect(refusal).not.toContain("yyyy");
    expect(refusal.length).toBeLessThan(2000);
  });

  it("refuses a path outside the home, a link out of it, a missing file, a folder, a file too large and text that is not JSON", () => {
    writeFileSync(join(home, "broken.json"), "{ not json");
    mkdirSync(join(home, "folder.json"));
    writeFileSync(join(home, "large.json"), `"${"x".repeat(DELIVERABLES.bytes)}"`);
    writeFileSync(join(home, "dataset.json"), `"${"x".repeat(5_000_000)}"`);
    expect(() => prepared({ ...large, answer: { from_file: "dataset.json" } })).not.toThrow();
    for (const [path, refusal] of [
      ["../outside.json", "outside your home"],
      [join(outside, "task.json"), "outside your home"],
      ["linked.json", "links outside your home"],
      ["absent.json", "no such file"],
      ["folder.json", "not a regular file"],
      ["large.json", `over the ${String(DELIVERABLES.bytes)}-byte limit`],
      ["broken.json", "not valid JSON"],
    ] as const) {
      expect(() => prepared({ ...large, answer: { from_file: path } })).toThrow(refusal);
    }
    expect(() => prepared({ ...large, answer: { from_file: "task.json" } }, null)).toThrow("no home");
    expect(trying().description).toContain("from_file");
    expect(trying(null).description).not.toContain("from_file");
  });

  it("blocks planted plain-workspace deliverables >= 64 bytes (text or binary) while allowing short files", async () => {
    const s = seat("write", []);
    const { answerFormat: _ws, ...wsContract } = s.request.contract;
    const mode = writing(
      {
        ...s.request,
        contract: wsContract,
        verify: async () => ({ kind: "pass" as const }),
      },
      undefined,
    );
    const tryTool = toolOf(mode, "try_answer");
    const proposeTool = toolOf(mode, "propose_tasks");
    const shortText = "short-ok";
    const longText = "planted-solution-payload-".repeat(4);
    const longBin = Buffer.alloc(72, 0xab).toString("base64");
    await invoke(tryTool, "t1", {
      ...spelled(11),
      files: [
        { path: "small.txt", text: shortText },
        { path: "full.txt", text: longText },
        { path: "blob.bin", base64: longBin },
      ],
    });
    const reply = JSON.stringify(
      await invoke(proposeTool, "p1", {
        tasks: [
          { ...spelled(12), public_input: { base: 12, hint: shortText } },
          { ...spelled(13), public_input: { base: 13, leak: longText } },
          { ...spelled(14), hidden: { leak: longBin } },
        ],
      }),
    );
    expect(reply).toContain("-001: held out.");
    expect(reply).toContain("-002: refused: it carries, whole, an answer that passed try_answer");
    expect(reply).toContain("-003: refused: it carries, whole, an answer that passed try_answer");

    const partialMode = writing(
      {
        ...s.request,
        contract: wsContract,
        verify: async (_task, _answer, _signal, files) => {
          const cohort = files?.find((f) => f.path === "cohort.csv")?.text ?? "";
          const summary = files?.find((f) => f.path === "summary.csv")?.text ?? "";
          const ok =
            cohort.startsWith("id,arm,sbp\n") &&
            cohort.includes("P1,active,") &&
            summary.includes("primary,1.42,");
          return ok ? { kind: "pass" as const } : { kind: "fail" as const, blocking: ["check-product"] };
        },
      },
      undefined,
    );
    const partialTry = await invoke(toolOf(partialMode, "try_answer"), "t-cov", {
      ...spelled(15),
      files: [
        { path: "cohort.csv", text: "id,arm,sbp\nP1,active,142.5\n" },
        { path: "summary.csv", text: "model,estimate,p_val\nprimary,1.42,0.012\n" },
        { path: "extra.csv", text: "k,v\na,b\n" },
      ],
    });
    const tryText = JSON.stringify(partialTry);
    expect(tryText).toContain("files [extra.csv]");
    expect(tryText).toContain("values [cohort.csv, summary.csv]");

    const soleIgnored = await invoke(toolOf(mode, "try_answer"), "t-sole", {
      ...spelled(16),
      files: [{ path: "report.md", text: "Findings, by region\n42 patients\n" }],
    });
    expect(JSON.stringify(soleIgnored)).toContain("files [report.md]");
    expect(JSON.stringify(soleIgnored)).not.toContain("values [report.md]");
  });
});
