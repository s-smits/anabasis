import { osIsolationSupport } from "./helpers/wall.ts";
import { claimRoot, solveDirs } from "../src/sandbox/policy.ts";
import { afterAll, describe, expect, it } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { FileError } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { Contract } from "../src/kernel/contract.ts";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import {
  DELIVERABLES,
  fileRowBytes,
  keepAnswerFiles,
  manifestOf,
  readAnswerFiles,
  textFiles,
} from "../src/kernel/answer-files.ts";
import { append, read } from "../src/kernel/log.ts";
import { verdictsOf } from "../src/kernel/solves.ts";
import { hashJsonValue, sha256 } from "../src/meta/digest.ts";
import { parseJsonAs } from "../src/meta/json-runtime.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import {
  type Desk,
  endingWith,
  installToolCli,
  openDesk,
  submitTool,
  text,
  tool,
} from "../src/tools/answer.ts";
import { sandboxBase } from "../src/tools/command.ts";
import { sandboxedEnv } from "../src/tools/env.ts";
import { zipOf } from "./helpers/zip.ts";

const PYTHON_ZIP =
  "UEsDBBQACAAIAKyMcl0AAAAAAAAAAAAAAAAYAAAAeGwvd29ya3NoZWV0cy9zaGVldDEueG1ssynOSE0tcUksSbSzKcovVyiyVTJSsrNJBjGcQKw0u+BQXw1HQytHS00b/TQ7mzI7QyM9Uxv9Mjsb/WQgBuoCkghjAFBLBwgiyBpNQwAAAFIAAABQSwMEFAAIAAgArIxyXQAAAAAAAAAAAAAAAAwAAAB4bC9lbXB0eS54bWwDAFBLBwgAAAAAAgAAAAAAAABQSwMEFAAIAAAAAAAhAAAAAAAAAAAAAAAAAAkAAAB4bC9tZWRpYS9QSwcIAAAAAAAAAAAAAAAAUEsBAhQDFAAIAAgArIxyXSLIGk1DAAAAUgAAABgAAAAAAAAAAAAAAIABAAAAAHhsL3dvcmtzaGVldHMvc2hlZXQxLnhtbFBLAQIUAxQACAAIAKyMcl0AAAAAAgAAAAAAAAAMAAAAAAAAAAAAAACAAYkAAAB4bC9lbXB0eS54bWxQSwECFAMUAAgAAAAAACEAAAAAAAAAAAAAAAAACQAAAAAAAAAAAAAAgAHFAAAAeGwvbWVkaWEvUEsFBgAAAAADAAMAtwAAAPwAAAAAAA==";

const CONTRACT: Contract = {
  answerFormat: {
    type: "object",
    additionalProperties: false,
    properties: { span: { type: "number" }, note: { type: "string" } },
    required: ["span"],
  },
  conventions: "",
  rules: [],
  scope: "Beams.",
};

const homes: string[] = [];
afterAll(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

function solving(desk: Desk = openDesk(), seeded: Readonly<Record<string, string>> = {}) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-answer-")));
  homes.push(home);
  const env = new NodeExecutionEnv({ cwd: home });
  const log = join(home, "log.jsonl");
  const registered = submitTool(desk, CONTRACT, seeded);
  const submit = async (params: { malformed?: string } = {}) => {
    const api: Pick<ToolExecutionApi, "callId" | "env"> = { callId: "call", env };
    // SAFETY: submit reads only `api.env` from the execution API.
    const result = await registered.execute(params, api as ToolExecutionApi, BACKGROUND_CONTEXT);
    const first = result.output?.[0];
    return {
      text: first?.type === "text" ? first.text : "",
      terminate: result.control?.terminate === true,
      details: result.details,
    };
  };
  const answer = (content: string) => writeFileSync(join(home, "answer.json"), content);
  return { home, log, desk, env, submit, answer };
}

describe("submit", () => {
  it("captures nested text and binary bytes once and logs only their manifest", async () => {
    const s = solving();
    s.answer('{"span":4}');
    mkdirSync(join(s.home, "deliverables", "reports"), { recursive: true });
    writeFileSync(join(s.home, "deliverables", "reports", "a.txt"), "résultat\n");
    writeFileSync(join(s.home, "deliverables", "copy.txt"), "résultat\n");
    writeFileSync(join(s.home, "deliverables", "book.bin"), Buffer.from([0xff, 0, 0xfe]));
    expect((await s.submit()).terminate).toBe(true);
    expect(s.desk.files?.find((file) => file.path === "reports/a.txt")?.text).toBe("résultat\n");
    const kept = keepAnswerFiles(s.log, s.desk.files ?? []);
    const files = readAnswerFiles(s.log, kept);
    expect(files.find((file) => file.path === "reports/a.txt")?.text).toBe("résultat\n");
    expect(files.find((file) => file.path === "book.bin")).toEqual({ path: "book.bin", base64: "/wD+" });
    expect(readdirSync(join(s.home, "states", "deliverables"))).toHaveLength(2);
    append(s.log, "verdict", {
      solve: "s",
      answer: s.desk.submitted ?? null,
      files: kept.map((file) => ({ ...file })),
    });
    expect(readFileSync(s.log, "utf8")).not.toContain("base64");
    expect(readFileSync(s.log, "utf8")).not.toContain("résultat");
    const manifest = verdictsOf(read(s.log)).get("s")?.files ?? [];
    writeFileSync(join(s.home, "deliverables", "reports", "a.txt"), "changed after submit");
    expect(readAnswerFiles(s.log, manifest)).toEqual(files);
    const first = manifest[0];
    if (first === undefined) throw new Error("missing manifest");
    writeFileSync(join(s.home, "states", "deliverables", first.sha256), "corrupt");
    expect(() => readAnswerFiles(s.log, manifest)).toThrow("does not match its manifest");
  });

  it.each(["root", "file", "directory", "backslash", "closed", "locked", "shut"])(
    "refuses a %s symlink out of the deliverables folder, a backslash in a name or a closed file or folder, then permits a retry",
    async (kind) => {
      const s = solving();
      s.answer('{"span":4}');
      const folder = join(s.home, "deliverables");
      const outside = join(s.home, "outside");
      mkdirSync(outside);
      writeFileSync(join(outside, "memo.md"), "x");
      if (kind === "root") symlinkSync(outside, folder);
      else {
        const sub = join(folder, "sub");
        mkdirSync(sub, { recursive: true });
        if (kind === "backslash") writeFileSync(join(sub, String.raw`a\b`), "");
        else if (kind === "closed") writeFileSync(join(sub, "closed"), "", { mode: 0 });
        else if (kind === "locked") chmodSync(sub, 0);
        else if (kind === "shut") chmodSync(folder, 0);
        else symlinkSync(kind === "file" ? join(s.home, "answer.json") : s.home, join(folder, "escape"));
      }
      const result = await s.submit();
      expect(result.terminate).toBe(false);
      expect(result.text).toMatch(/symlink|symbolic|directory|a\\b holds a backslash|permission denied/u);
      expect(s.desk.submitted).toBeUndefined();
      if (kind === "shut") chmodSync(folder, 0o700);
      if (kind === "locked") chmodSync(join(folder, "sub"), 0o700);
      rmSync(folder, { recursive: true, force: true });
      expect((await s.submit()).terminate).toBe(true);
    },
  );

  it("refuses a file swapped for a link after the listing, and a folder it cannot look at", async () => {
    const s = solving();
    s.answer('{"span":4}');
    mkdirSync(join(s.home, "deliverables"));
    symlinkSync(join(s.home, "answer.json"), join(s.home, "deliverables", "swapped"));
    const [listDir, fileInfo] = [s.env.listDir.bind(s.env), s.env.fileInfo.bind(s.env)];
    s.env.listDir = async (path, context) => {
      const listed = await listDir(path, context);
      return listed.ok
        ? { ...listed, value: listed.value.map((each) => ({ ...each, kind: "file" })) }
        : listed;
    };
    expect((await s.submit()).text).toMatch(/symlink|symbolic/u);
    s.env.listDir = listDir;
    s.env.fileInfo = async () => ({ ok: false, error: new FileError("permission_denied", "no entry") });
    expect((await s.submit()).text).toContain("no entry");
    s.env.fileInfo = fileInfo;
    expect(s.desk.submitted).toBeUndefined();
  });

  it("reads an answer.json that links to the answer, as head -c read it", async () => {
    const s = solving();
    mkdirSync(join(s.home, "out"));
    writeFileSync(join(s.home, "out", "answer.json"), '{"span": 5}');
    symlinkSync(join(s.home, "out", "answer.json"), join(s.home, "answer.json"));
    expect((await s.submit()).text).toBe("Submitted.");
    expect(s.desk.submitted).toEqual({ span: 5 });
  });
  it("refuses paths leaving the folder even in a malformed capture or manifest", () => {
    expect(textFiles([{ path: "a".repeat(255), base64: "eA==" }])).toHaveLength(1);
    const full = (bytes: number) => [{ path: "full.bin", base64: Buffer.alloc(bytes).toString("base64") }];
    expect(textFiles(full(DELIVERABLES.bytes))).toHaveLength(1);
    expect(() => textFiles(full(DELIVERABLES.bytes + 1))).toThrow(/bounds/u);
    for (const path of [
      "../answer.json",
      "/answer.json",
      "a/../../outside",
      "a//b",
      String.raw`a\b`,
      ".",
      "a/./b",
      "a".repeat(256),
    ]) {
      expect(() => textFiles([{ path, base64: "eA==" }])).toThrow();
      expect(() => manifestOf([{ path, bytes: 1, sha256: "a".repeat(64) }])).toThrow();
    }
    for (const bytes of ["1", 1.5, -1, null])
      expect(() => manifestOf([{ path: "a", bytes, sha256: "a".repeat(64) }])).toThrow("manifest entry");
    expect(() => textFiles([{ path: "bad.bin", base64: "not-valid-base64!" }])).toThrow(
      "invalid file base64",
    );
    expect(fileRowBytes({ path: "bad.xlsx", entries: [{ path: "a.xml", text: 123 }] })).toBeNull();
    expect(fileRowBytes({ path: "bad.xlsx", entries: [{ path: 123, text: "x" }] })).toBeNull();
    expect(fileRowBytes({ path: "bad.xlsx", entries: [{ path: "../esc.xml", text: "x" }] })).toBeNull();
  });

  it("gives a check the text members of an archive, within the inflated bound, and nothing of a damaged one", () => {
    const sheet = '<worksheet><c r="A1"><v>42</v></c></worksheet>';
    const book = zipOf([
      ["xl/worksheets/sheet1.xml", sheet, true],
      ["[Content_Types].xml", "\u00EF\u00BB\u00BF<Types/>", false],
      ["xl/media/image1.png", "\u0089PNG\r\n", false],
    ]);
    const [file] = textFiles([{ path: "report.xlsx", base64: book.toString("base64") }]);
    expect(file?.text).toBeUndefined();
    expect(file?.entries).toEqual([
      { path: "xl/worksheets/sheet1.xml", text: sheet },
      { path: "[Content_Types].xml", text: "\uFEFF<Types/>" },
    ]);
    const cut = book.subarray(0, -30).toString("base64");
    expect(textFiles([{ path: "cut.xlsx", base64: cut }])[0]?.entries).toBeUndefined();
    const csv = Buffer.from("a,b").toString("base64");
    expect(textFiles([{ path: "a.csv", base64: csv }])[0]?.entries).toBeUndefined();
    const streamed = textFiles([{ path: "book.xlsx", base64: PYTHON_ZIP }])[0]?.entries;
    expect(streamed?.map(({ path }) => path)).toEqual(["xl/worksheets/sheet1.xml", "xl/empty.xml"]);
    expect(streamed?.[0]?.text).toContain("<f>SUM(A1:A9)</f><v>12.5</v>");
  });

  it("bounds what a set of archives inflates to, and gives a file past it none of its members", () => {
    const half = zipOf([["a.xml", "\0".repeat(9 * 1024 * 1024), true]]).toString("base64");
    const [first, second] = textFiles([
      { path: "one.xlsx", base64: half },
      { path: "two.xlsx", base64: half },
    ]);
    expect(first?.entries).toHaveLength(1);
    expect(second?.entries).toBeUndefined();
    const twice = zipOf([
      ["a.xml", "1", false],
      ["a.xml", "2", false],
    ]).toString("base64");
    expect(textFiles([{ path: "twice.xlsx", base64: twice }])[0]?.entries).toBeUndefined();
    const bomb = zipOf([
      ["small.xml", "<a/>", true],
      ["bomb.xml", "\0".repeat(16 * 1024 * 1024 + 1), true],
    ]);
    expect(textFiles([{ path: "bomb.xlsx", base64: bomb.toString("base64") }])[0]?.entries).toBeUndefined();
  });

  it("gives a control's archive members to a check as a solver's would be", () => {
    const sheet = { path: "xl/worksheets/sheet1.xml", text: "<v>1</v>" };
    expect(
      textFiles([
        { path: "a.xlsx", entries: [sheet] },
        { path: "b.md", text: "# B" },
      ]),
    ).toMatchObject([
      { path: "a.xlsx", entries: [sheet] },
      { path: "b.md", base64: Buffer.from("# B").toString("base64"), text: "# B" },
    ]);
    for (const path of ["../a.xml", "a.xml"]) {
      expect(() =>
        textFiles([{ path: "a.xlsx", entries: [sheet, { path, text: "" }, { path: "a.xml", text: "" }] }]),
      ).toThrow("invalid answer file path");
    }
  });

  it("keeps a control's archive as bytes any zip reader opens, and reads its members back", () => {
    const s = solving();
    const members = [
      { path: "xl/worksheets/sheet1.xml", text: "<v>1</v>" },
      { path: "docProps/caf\u00E9.xml", text: "" },
      { path: "xl/sharedStrings.xml", text: "<t>caf\u00E9</t>" },
    ];
    const files = textFiles([{ path: "a.xlsx", entries: members }]);
    expect(readAnswerFiles(s.log, keepAnswerFiles(s.log, files))[0]?.entries).toEqual(members);
    const book = join(s.home, "a.xlsx");
    writeFileSync(book, Buffer.from(files[0]?.base64 ?? "", "base64"));
    const opened = Bun.spawnSync([
      "python3",
      "-I",
      "-c",
      "import sys, zipfile\nz = zipfile.ZipFile(sys.argv[1])\nprint(z.testzip(), [(n.encode(), z.read(n)) for n in z.namelist()][1:])",
      book,
    ]);
    expect(opened.stdout.toString().trim()).toBe(
      String.raw`None [(b'docProps/caf\xc3\xa9.xml', b''), (b'xl/sharedStrings.xml', b'<t>caf\xc3\xa9</t>')]`,
    );
  });

  it.each(["file", "total"])("refuses bytes over the %s bound", async (kind) => {
    const s = solving();
    s.answer('{"span":4}');
    const folder = join(s.home, "deliverables");
    mkdirSync(folder);
    if (kind === "file") writeFileSync(join(folder, "large.bin"), Buffer.alloc(16 * 1024 * 1024 + 1));
    else {
      writeFileSync(join(folder, "first.bin"), Buffer.alloc(8 * 1024 * 1024));
      writeFileSync(join(folder, "second.bin"), Buffer.alloc(8 * 1024 * 1024 + 1));
    }
    const result = await s.submit();
    expect(result.terminate).toBe(false);
    expect(result.text).toContain("larger");
    expect(s.desk.submitted).toBeUndefined();
    const [name, size] = kind === "file" ? ["large.bin", 16] : ["second.bin", 8];
    writeFileSync(join(folder, name), Buffer.alloc(size * 1024 * 1024));
    expect((await s.submit()).terminate).toBe(true);
  });

  it("accepts exactly 64 files and refuses a 65th even when every file is empty", async () => {
    const s = solving();
    s.answer('{"span":4}');
    mkdirSync(join(s.home, "deliverables"));
    for (let index = 0; index < 65; index++) writeFileSync(join(s.home, "deliverables", String(index)), "");
    expect((await s.submit()).text).toContain("64 files");
    expect(s.desk.submitted).toBeUndefined();
    rmSync(join(s.home, "deliverables", "64"));
    expect((await s.submit()).terminate).toBe(true);
    expect(s.desk.files).toHaveLength(64);
  });

  it("reads an old verdict without a manifest as the original JSON answer", () => {
    const s = solving();
    append(s.log, "verdict", { solve: "old", answer: { span: 4 }, kind: "pass" });
    const verdict = verdictsOf(read(s.log)).get("old");
    expect(verdict?.answer).toEqual({ span: 4 });
    expect(verdict?.files).toBeUndefined();
    expect(readAnswerFiles(s.log, verdict?.files ?? [])).toEqual([]);
  });

  it("keeps the accepted answer's digest in durable details and ends the round", async () => {
    const { answer, desk, submit } = solving();
    answer('{"span":4}');
    expect(await submit()).toMatchObject({
      details: { answerDigest: hashJsonValue({ span: 4 }) },
      terminate: true,
    });
    expect(desk.submitted).toEqual({ span: 4 });
    expect(desk.files).toBeUndefined();
    answer('{"span":8}');
    expect((await submit()).terminate).toBe(true);
    expect(desk.submitted).toEqual({ span: 4 });
  });

  it("refuses invalid files without ending the task, then accepts a valid retry", async () => {
    const { desk, submit, answer } = solving();
    for (const [content, reason] of [
      [null, /no answer\.json/u],
      ['{"span": 4,', /not JSON/u],
      ['{"span": "wide"}', /answer format/u],
      ['{"span": "4"}', /answer format/u],
      ['{"span": 4, "depth": 1}', /answer format/u],
      [JSON.stringify({ span: 1, note: "x".repeat(1024 * 1024) }), /larger.*1048576/u],
    ] as const) {
      if (content !== null) answer(content);
      const result = await submit();
      expect(result.terminate).toBe(false);
      expect(result.text).toMatch(reason);
      expect(desk.submitted).toBeUndefined();
    }
    answer('{"span": 4}'.padEnd(1024 * 1024));
    expect((await submit()).terminate).toBe(true);
    expect(desk.submitted).toEqual({ span: 4 });
  });

  it("shows a long result as its first and last lines, within what an agent may see", async () => {
    const said = Array.from({ length: 3000 }, (_, at) => `line ${String(at)}`);
    const long = tool({
      name: "long",
      description: "Long output.",
      parameters: submitTool(openDesk(), CONTRACT).parameters,
      execute: async () => text(said.join("\n")),
    });
    const api: Pick<ToolExecutionApi, "callId"> = { callId: "call" };
    // SAFETY: a result without a place to spill reads nothing from the execution API.
    const [part] = (await long.execute({}, api as ToolExecutionApi, BACKGROUND_CONTEXT)).output ?? [];
    const lines = part?.type === "text" ? part.text.split("\n") : [];
    expect([lines[0], lines.at(-1)]).toEqual([said[0], said.at(-1)]);
    expect(lines.length).toBeGreaterThan(1990);
    expect(lines.length).toBeLessThanOrEqual(2000);
  });

  it("gives every field of a tool an option name of its own", () => {
    const { home } = solving();
    const fields = ["fooBar", "foo_bar", "foo-bar-2", "help", "HTTPServer_"];
    const properties = Object.fromEntries(fields.map((name) => [name, { type: "string" }]));
    installToolCli(home, [
      { name: "one", description: "One.", parameters: { type: "object", properties, required: ["help"] } },
      { name: "two", description: "Two.", parameters: { type: "object", properties: { n: {} } } },
    ]);
    const kept = readdirSync(home, { recursive: true, encoding: "utf8" }).find((path) =>
      path.endsWith("tools.json"),
    );
    const [one, two] = parseJsonAs<{ options: { cliName: string; required: boolean }[] }[]>(
      readFileSync(join(home, kept ?? ""), "utf8"),
    );
    expect(one?.options.map(({ cliName, required }) => [cliName, required])).toEqual([
      ["foo-bar", false],
      ["foo-bar-3", false],
      ["foo-bar-2", false],
      ["help-2", true],
      ["http-server", false],
    ]);
    expect(two?.options.map(({ required }) => required)).toEqual([false]);
  });

  it("leaves a result at the limit whole, and adds a closing note only where there is one", async () => {
    // SAFETY: a result without a place to spill reads nothing from the execution API.
    const api = { callId: "call" } as ToolExecutionApi;
    const saying = (said: string) =>
      tool({
        name: "say",
        description: "Says it.",
        parameters: submitTool(openDesk(), CONTRACT).parameters,
        execute: async () => {
          if (said === "") throw new Error("nothing to say");
          return text(said);
        },
      });
    for (const [most, whole] of [
      ["x".repeat(50 * 1024 - 512), true],
      ["x".repeat(50 * 1024 - 511), false],
      ["\n".repeat(1997), true],
      ["\n".repeat(1998), false],
    ] as const) {
      const { output } = await saying(most).execute({}, api, BACKGROUND_CONTEXT);
      expect(Bun.deepEquals(output, text(most).output)).toBe(whole);
    }
    for (const [note, noted, failed] of [
      ["", ["said"], "nothing to say"],
      ["2 left", ["said", "2 left"], "nothing to say\n\n2 left"],
    ] as const) {
      const run = (said: string) => endingWith(saying(said), () => note).execute({}, api, BACKGROUND_CONTEXT);
      expect((await run("said")).output).toEqual(noted.map((part) => ({ type: "text", text: part })));
      await expect(run("")).rejects.toThrow(new Error(failed));
    }
  });

  it("reads literal shell metacharacters safely without invoking a shell", async () => {
    const { desk, submit, answer } = solving();
    answer('{"span": 4, "note": "$(touch ran); `id`"}');
    expect((await submit()).terminate).toBe(true);
    expect(desk.submitted).toEqual({ span: 4, note: "$(touch ran); `id`" });
  });

  it("ends the task flagged where the solver says it is malformed, and reads no file", async () => {
    const { desk, submit, answer } = solving();
    answer('{"span": 4}');
    const blank = solving();
    const refused = await blank.submit({ malformed: "  " });
    expect(refused.terminate).toBe(false);
    expect(refused.text).toMatch(/no answer\.json/u);
    expect(blank.desk.flagged).toBeUndefined();
    expect((await submit({ malformed: " The span is given twice, as 4 m and 5 m. " })).terminate).toBe(true);
    expect(desk).toEqual({ submitted: undefined, flagged: "The span is given twice, as 4 m and 5 m." });
    expect((await submit()).terminate).toBe(true);
    expect(desk.submitted).toBeUndefined();
  });

  it("captures new and modified plain workspace files when deliverables/ is empty, skipping unchanged inputs, host metadata and what it may not read", async () => {
    const unchangedBytes = Buffer.from("a,b\n1,2\n");
    const editedBytes = Buffer.from("x,y\n3,4\n");
    const seeded = { "data/in.csv": sha256(unchangedBytes), "data/edit.csv": sha256(editedBytes) };
    const s = solving(openDesk(), seeded);
    mkdirSync(join(s.home, "data"), { recursive: true });
    mkdirSync(join(s.home, "public"), { recursive: true });
    mkdirSync(join(s.home, ".cache"), { recursive: true });
    writeFileSync(join(s.home, "data", "in.csv"), unchangedBytes);
    writeFileSync(join(s.home, "data", "edit.csv"), "x,y\n3,99\n");
    writeFileSync(join(s.home, "report.md"), "# Summary\n");
    writeFileSync(join(s.home, "public", "task.json"), "{}");
    writeFileSync(join(s.home, ".cache", "tmp.txt"), "skip");
    writeFileSync(join(s.home, "closed.txt"), "skip", { mode: 0 });
    mkdirSync(join(s.home, "closed"), { mode: 0 });
    mkdirSync(join(s.home, "deliverables"));
    s.answer('{"span":4}');
    expect((await s.submit()).terminate).toBe(true);
    chmodSync(join(s.home, "closed"), 0o700);
    expect(s.desk.files?.map(({ path, text: body }) => [path, body])).toEqual([
      ["data/edit.csv", "x,y\n3,99\n"],
      ["report.md", "# Summary\n"],
    ]);

    const fullSeeded = Buffer.alloc(16 * 1024 * 1024, 97);
    const large = solving(openDesk(), { "z-input.bin": sha256(fullSeeded) });
    writeFileSync(join(large.home, "a-output.txt"), "x");
    writeFileSync(join(large.home, "z-input.bin"), fullSeeded);
    large.answer('{"span":4}');
    writeFileSync(join(large.home, "z-input.bin"), Buffer.alloc(DELIVERABLES.bytes, 98));
    expect((await large.submit()).text).toContain("z-input.bin is larger than");
    writeFileSync(join(large.home, "z-input.bin"), fullSeeded);
    expect((await large.submit()).terminate).toBe(true);
    expect(large.desk.files?.map(({ path, text: body }) => [path, body])).toEqual([["a-output.txt", "x"]]);
  });

  it.skipIf(!osIsolationSupport().ok)(
    "submits and spills oversized tool output cleanly through WalledEnv under the real OS wall",
    async () => {
      const repoRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "ana-submit-wall-repo-")));
      const dirs = solveDirs(`submit-wall-${crypto.randomUUID()}`);
      const release = await claimRoot(dirs.root);
      let env: ReturnType<typeof sandboxedEnv> | undefined;
      try {
        const base = await sandboxBase(dirs, { repoRoot }, "submit wall test");
        env = sandboxedEnv({
          base,
          dirs,
          toolTree: null,
          limits: { shellDefaultSeconds: 10, shellMaxSeconds: 20 },
        });
        writeFileSync(join(dirs.home, "answer.json"), '{"span":7}');
        writeFileSync(join(dirs.home, "note.txt"), "walled-output");
        writeFileSync(join(dirs.home, "~"), "tilde-file");
        const desk = openDesk();
        const api: Pick<ToolExecutionApi, "callId" | "env"> = { callId: "call", env };
        const submit = () =>
          // SAFETY: submit reads only `api.env` from the execution API.
          submitTool(desk, CONTRACT).execute({}, api as ToolExecutionApi, BACKGROUND_CONTEXT);
        const large = join(dirs.home, "large.bin");
        writeFileSync(large, Buffer.alloc(DELIVERABLES.bytes + 1));
        expect(JSON.stringify((await submit()).output)).toContain("large.bin is larger than");
        rmSync(large);
        const submitted = await submit();
        expect(submitted.control?.terminate).toBe(true);
        expect(desk.submitted).toEqual({ span: 7 });
        expect(desk.files?.map(({ path, text: body }) => [path, body])).toEqual([
          ["note.txt", "walled-output"],
          ["~", "tilde-file"],
        ]);
        const big = tool({
          name: "big",
          description: "Large output.",
          parameters: submitTool(desk, CONTRACT).parameters,
          execute: async () => text("x".repeat(60_000)),
        });
        // SAFETY: spill reads only `api.env` from the execution API.
        const spilled = await big.execute({}, api as ToolExecutionApi, BACKGROUND_CONTEXT);
        const out = spilled.output?.[0];
        const msg = out?.type === "text" ? out.text : "";
        const match = /The full file is at ([^\s\]]+)\./u.exec(msg);
        expect(match?.[1]).toBeDefined();
        const readBack = await env.readTextFile(match?.[1] ?? "", BACKGROUND_CONTEXT);
        expect(readBack.ok && readBack.value.length === 60_000).toBe(true);
      } finally {
        await env?.cleanup(BACKGROUND_CONTEXT);
        await release();
        rmSync(dirs.host, { recursive: true, force: true });
        rmSync(repoRoot, { recursive: true, force: true });
      }
    },
  );

  it("serializes concurrent submit calls so desk is never both submitted and flagged", async () => {
    const { desk, env, answer } = solving();
    answer('{"span": 9}');
    let activeHooks = 0;
    let maxHooks = 0;
    const submit = submitTool(desk, CONTRACT, {}, async () => {
      activeHooks += 1;
      maxHooks = Math.max(maxHooks, activeHooks);
      await Bun.sleep(20);
      activeHooks -= 1;
      return null;
    });
    const api: Pick<ToolExecutionApi, "callId" | "env"> = { callId: "concurrent", env };
    // SAFETY: submit reads only `api.env` from the execution API.
    const execApi = api as ToolExecutionApi;
    await Promise.all([
      submit.execute({}, execApi, BACKGROUND_CONTEXT),
      submit.execute({ malformed: "conflicting call" }, execApi, BACKGROUND_CONTEXT),
    ]);
    const stopped = { ...BACKGROUND_CONTEXT, abortSignal: AbortSignal.abort() };
    await expect(submit.execute({}, execApi, stopped)).rejects.toThrow("cancelled");
    // SAFETY: a call without a place to work is refused before anything else is read.
    const nowhere = { callId: "nowhere" } as ToolExecutionApi;
    await expect(submitTool(openDesk(), CONTRACT).execute({}, nowhere, BACKGROUND_CONTEXT)).rejects.toThrow(
      "environment",
    );
    expect(maxHooks).toBe(1);
    expect(desk.submitted).toEqual({ span: 9 });
    expect(desk.flagged).toBeUndefined();
  });
});
