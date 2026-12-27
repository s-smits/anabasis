import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, storedZip, zipMembers } from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { type AnswerFile, keepAnswerFiles, textFiles } from "../src/kernel/answer-files.ts";
import {
  answerImages,
  deliverableAnomalies,
  EXTRACT,
  extract,
  fairCapLengths,
  formatDeliveredFiles,
  headOf,
} from "../src/kernel/extract.ts";

const zipped = (path: string, entries: Record<string, string>): AnswerFile => {
  const [file] = textFiles([
    { path, entries: Object.entries(entries).map(([name, text]) => ({ path: name, text })) },
  ]);
  if (file === undefined) throw new Error("no file");
  return file;
};

const plain = (path: string, text: string): AnswerFile => {
  const [file] = textFiles([{ path, text }]);
  if (file === undefined) throw new Error("no file");
  return file;
};

const cell = (ref: string, inner: string, type?: string) =>
  `<c r="${ref}"${type === undefined ? "" : ` t="${type}"`}>${inner}</c>`;

const workbook = (rows: readonly string[][], shared: readonly string[] = []) =>
  zipped("book.xlsx", {
    "xl/workbook.xml": "<workbook/>",
    "xl/sharedStrings.xml": `<sst>${shared.map((text) => `<si><t>${text}</t></si>`).join("")}</sst>`,
    "xl/worksheets/sheet1.xml": `<worksheet><sheetData>${rows.map((row) => `<row>${row.join("")}</row>`).join("")}</sheetData></worksheet>`,
  });

const sqliteBytes = (setup: (db: Database) => void): string => {
  const dir = mkdtempSync(join(tmpdir(), "ana-extract-db-"));
  try {
    const dbPath = join(dir, "sample.db");
    const db = new Database(dbPath);
    setup(db);
    db.close();
    return readFileSync(dbPath).toString("base64");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

describe("the offline file extractor", () => {
  it("shares a budget so that small files are whole and the rest are cut alike", () => {
    for (const [sizes, budget, cap] of [
      [[], 7, 7],
      [[2, 3], 9, 9],
      [[2, 8], 5, 3],
      [[8, 1, 8], 9, 4],
      [[8, 8], 9, 4],
      [[5], -3, 0],
    ] as const)
      expect(fairCapLengths(sizes, budget)).toBe(cap);
  });

  it("keeps each value under its own column when a row skips cells, and counts the skipped ones", () => {
    const text = (ref: string, said: string) => cell(ref, `<is><t>${said}</t></is>`, "inlineStr");
    const sparse = workbook([
      [text("A1", "item"), text("B1", "2024"), text("C1", "2025"), text("D1", "2026")],
      [text("A2", "capex"), cell("D2", "<v>100</v>")],
      [cell("B3", "<v>7</v>"), cell("", "<v>8</v>")],
      [text("AB4", "far")],
    ]);
    expect(extract(sparse).text.split("\n").slice(1)).toEqual([
      "item\t2024\t2025\t2026",
      "capex\t\t\t100",
      "\t7\t8",
      `${"\t".repeat(27)}far`,
    ]);
    const styled = workbook([
      [text("A1", "x"), cell("XFD1", ""), cell("", "")],
      [cell("B2", ""), text("C2", "y")],
    ]);
    expect(extract(styled).text.split("\n").slice(1)).toEqual(["x", "\t\ty"]);
    const wide = Array.from({ length: 40 }, (_, at) => [cell(`XFD${String(at + 1)}`, "<v>1</v>")]);
    expect(extract(workbook(wide)).text.length).toBeLessThan(120_000);
  });

  it("classifies formula error cells while leaving unevaluated formulas unflagged and accepting valid formulas cleanly", () => {
    const cases: [string, string[]][] = [
      [cell("A1", "<f>SUM(B1:B3)</f><v>6</v>"), []],
      [cell("A2", "<f>SUM(B1:B3)</f>"), []],
      [cell("A2", "<f>A1+1</f><v/>"), []],
      [cell("A2", '<f>""</f><v/>', "str"), []],
      [cell("A3", "<f>1/0</f><v>#DIV/0!</v>", "e"), ["formulaError"]],
      [cell("A4", "<f>Sheet2!A1</f><v>#REF!</v>", "str"), ["formulaError"]],
      [cell("A5", "<f>SUM(Sales[Amount])</f><v>42</v>"), []],
      [cell("A6", "<f>SUM(B:B)</f><v>10</v>"), []],
      [cell("A7", "<f>ROW()-1</f><v>0</v>"), []],
    ];
    for (const [cellXml, expected] of cases) {
      const { formulas, kind } = extract(workbook([[cellXml]]));
      expect(kind).toBe("sheet");
      const nonzero = Object.entries(formulas ?? {})
        .filter(([, count]) => count > 0)
        .map(([name]) => name);
      expect(nonzero).toEqual(expected);
    }
    const evaluated = extract(
      workbook([
        [cell("A1", "<f>SUM(Sales[Amount])</f><v>42.17</v>"), cell("B1", "<f>SUM(B:B)</f><v>2</v>")],
      ]),
    );
    expect(evaluated.formulas).toEqual({ formulaError: 0 });
    expect(deliverableAnomalies(workbook([[cell("A1", "<f>SUM(Sales[Amount])</f><v>42</v>")]]))).toEqual([]);
    expect(
      deliverableAnomalies(
        workbook([[cell("A1", "<f>1/0</f><v>#DIV/0!</v>", "e"), cell("A2", "<f>SUM(B1:B3)</f>")]]),
      ),
    ).toEqual(["1 formula error"]);
    expect(deliverableAnomalies(workbook([[cell("A1", "<f>SUM(B1:B3)</f><v>6</v>")]]))).toEqual([]);
    expect(deliverableAnomalies(plain("bad.ipynb", "{not json"))).toEqual(["extract fault"]);
    expect(deliverableAnomalies(plain("empty.md", "  "))).toEqual(["empty extract"]);
    const bigDocx = zipped("big.docx", {
      "word/document.xml": `<w:document><w:p><w:r><w:t>${"é".repeat(3_000_000)}</w:t></w:r></w:p></w:document>`,
    });
    const boundedDocx = extract(bigDocx);
    expect(boundedDocx.hostFault).toBeUndefined();
    expect(boundedDocx.fault).toBeNull();
    expect(boundedDocx.text.endsWith("\n[truncated]")).toBe(true);
    const uncapped = { ...EXTRACT, maxChars: 4_000_000 };
    expect(extract(bigDocx, uncapped).hostFault).toContain("exceeded");
    expect(deliverableAnomalies(bigDocx, uncapped)).toEqual([]);
    const store = mkdtempSync(join(tmpdir(), "ana-extract-fmt-"));
    try {
      const log = join(store, "log.jsonl");
      const saved = keepAnswerFiles(log, [plain("empty.md", ""), plain("ok.md", "hi")]);
      expect(formatDeliveredFiles(log, saved)).toBe("empty.md (0 B; empty extract), ok.md (2 B)");
    } finally {
      rmSync(store, { recursive: true, force: true });
    }
  });

  it("reads shared, inline and escaped strings by row, and stops a sheet after its empty-row run", () => {
    const shared = ["Region", "Q1 &amp; Q2"];
    const read = extract(
      workbook(
        [
          [cell("A1", "<v>0</v>", "s"), cell("B1", "<v>1</v>", "s")],
          [cell("A2", "<is><t>North &#x2192; East</t></is>", "inlineStr"), cell("B2", "<v>12.5</v>")],
        ],
        shared,
      ),
    );
    expect(read.text).toBe("## sheet1.xml\nRegion\tQ1 & Q2\nNorth → East\t12.5");
    const blank = Array.from({ length: EXTRACT.emptyRows + 2 }, (_, at) => [
      cell(`A${String(at + 1)}`, "<v></v>"),
    ]);
    const cut = extract(workbook([...blank, [cell("A9999", "<v>late</v>")]]));
    expect(cut.text).not.toContain("late");
    expect(cut.text).toEndWith("\n[truncated]");
    const cellCut = extract(
      workbook([[cell("A1", "<v>1</v>"), cell("B1", "<v>2</v>")], [cell("A2", "<v>3</v>")]]),
      { ...EXTRACT, cellsPerSheet: 2 },
    );
    expect(cellCut.text).toBe("## sheet1.xml\n1\t2\n[truncated]");
  });

  it("reads a document's paragraphs, a deck's slides in order, a notebook's cells and outputs, and plain text", () => {
    const doc = zipped("memo.docx", {
      "word/document.xml":
        "<w:document><w:p><w:r><w:t>First</w:t><w:tab/><w:t>£1.9m</w:t><w:br/><w:t>2027</w:t></w:r></w:p><w:p><w:r><w:t>Second</w:t></w:r></w:p></w:document>",
    });
    expect(extract(doc)).toMatchObject({ kind: "document", text: "First £1.9m 2027\nSecond", fault: null });
    const p = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const cellOf = (text: string) => `<w:tc>${p(text)}</w:tc>`;
    const box = `<w:txbxContent>${p("Box 1")}${p("Box 2")}</w:txbxContent>`;
    const framed = `<mc:AlternateContent><mc:Choice>${box}</mc:Choice><mc:Fallback>${box}</mc:Fallback></mc:AlternateContent>`;
    const controlled = `<w:sdt><w:sdtContent>${cellOf("Held")}</w:sdtContent></w:sdt>`;
    const body = `<w:p><w:r><w:t>Lead</w:t>${framed}</w:r></w:p><w:tbl><w:tr>${controlled}${cellOf("Open")}</w:tr></w:tbl>`;
    const rich = {
      "word/endnotes.xml": `<w:endnotes>${p("End")}</w:endnotes>`,
      "word/footnotes.xml": `<w:footnotes>${p("Foot")}</w:footnotes>`,
      "word/document.xml": `<w:document>${"<w:x>".repeat(1200)}${body}${"</w:x>".repeat(1200)}</w:document>`,
    };
    expect(extract(zipped("rich.docx", rich)).text).toBe("Lead\nBox 1\nBox 2\nHeld\tOpen\nFoot\nEnd");
    expect(extract(zipped("hollow.docx", { "other.txt": "words" })).fault).toContain("word/document.xml");
    const deck = zipped("deck.pptx", {
      "ppt/slides/slide10.xml": "<p:sld><a:p><a:r><a:t>Ten</a:t></a:r></a:p></p:sld>",
      "ppt/slides/slide2.xml": "<p:sld><a:p><a:r><a:t>Two</a:t></a:r></a:p></p:sld>",
    });
    expect(extract(deck).text).toBe("## slide 2\nTwo\n\n## slide 10\nTen");
    const notebook = {
      cells: [
        { cell_type: "markdown", source: ["# Title"] },
        {
          cell_type: "code",
          source: "print(1)",
          outputs: [
            { text: ["1\n"] },
            { data: { "text/plain": ["0.5"] } },
            { data: { "text/plain": ["0.7"] } },
            { output_type: "error", ename: "ValueError", evalue: "bad input" },
          ],
        },
      ],
    };
    expect(extract(plain("work.ipynb", JSON.stringify(notebook))).text).toBe(
      "## markdown\n# Title\n\n## code\nprint(1)\n# output\n1\n0.5\n0.7\nValueError: bad input",
    );
    const bomNotebook = plain(
      "bom.ipynb",
      `\uFEFF${JSON.stringify({
        cells: [
          {
            cell_type: "code",
            source: "plot()",
            outputs: [{ data: { "image/png": Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64") } }],
          },
        ],
      })}`,
    );
    expect(extract(bomNotebook)).toMatchObject({ kind: "notebook", fault: null });
    expect(answerImages(bomNotebook)).toHaveLength(1);
    expect(deliverableAnomalies(bomNotebook)).toEqual([]);
    const utf16Le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("a,b\n1,2\n", "utf16le")]);
    const utf16Csv = { path: "table.csv", base64: utf16Le.toString("base64") };
    expect(extract(utf16Csv)).toMatchObject({ kind: "text", text: "a,b\n1,2\n", fault: null });
    expect(deliverableAnomalies(utf16Csv)).toEqual([]);
    const utf16Be = Buffer.concat([
      Buffer.from([0xfe, 0xff]),
      Buffer.from("x\ty\n3\t4\n", "utf16le").swap16(),
    ]);
    const utf16Tsv = { path: "table.tsv", base64: utf16Be.toString("base64") };
    expect(extract(utf16Tsv)).toMatchObject({ kind: "text", text: "x\ty\n3\t4\n", fault: null });
    for (const raw of [
      Buffer.from([0xff]),
      Buffer.from([0xff, 0x00, 0x61]),
      Buffer.from([0xfe, 0x00, 0x61]),
      Buffer.from([0xff, 0xfe, 0x41]),
      Buffer.from([0xff, 0xfe, 0x00, 0x00]),
    ]) {
      expect(extract({ path: "bad.csv", base64: raw.toString("base64") }).kind).toBe("binary");
    }
    expect(extract(plain("notes.md", "words"))).toMatchObject({ kind: "text", text: "words" });
  });

  it("names a fault instead of throwing, and reads a binary file as empty", () => {
    const bad = extract(plain("bad.ipynb", "{not json"));
    expect(bad.fault).toContain("could not read bad.ipynb");
    expect(bad.text).toBe("{not json");
    expect(extract(plain("empty.ipynb", "{}")).fault).toContain("a notebook without cells");
    expect(
      extract({ path: "chart.png", base64: Buffer.from([0x89, 0x50]).toString("base64") }),
    ).toMatchObject({ kind: "binary", text: "", fault: null });
    const pdf = extract({ path: "report.pdf", base64: Buffer.from("not a pdf").toString("base64") });
    expect([pdf.kind, pdf.text, pdf.fault === null]).toEqual(["pdf", "", false]);
    const validPdf = [
      "%PDF-1.4",
      "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
      "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
      "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj",
      "4 0 obj << /Length 44 >> stream\nBT /F1 12 Tf 10 100 Td (Hello PDF) Tj ET\nendstream endobj",
      "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj",
      "trailer << /Root 1 0 R >>",
      "%%EOF",
    ].join("\n");
    const okFile: AnswerFile = { path: "ok.pdf", base64: Buffer.from(validPdf).toString("base64") };
    const okPdf = extract(okFile);
    expect(extract(okFile)).toBe(okPdf);
    if (okPdf.hostFault === undefined) {
      expect([okPdf.kind, okPdf.fault, okPdf.text.trim()]).toEqual(["pdf", null, "Hello PDF"]);
      expect(extract(okFile, { ...EXTRACT, maxChars: okPdf.text.length }).text).toBe(okPdf.text);
      expect(extract(okFile, { ...EXTRACT, maxChars: okPdf.text.length - 1 }).text).toEndWith(
        "\n[truncated]",
      );
    } else {
      expect([okPdf.kind, okPdf.text, okPdf.fault]).toEqual(["pdf", "", okPdf.hostFault]);
    }
    expect(deliverableAnomalies(okFile)).toEqual([]);
  });

  it("heads a reading with path and kind, flags incomplete extracts, and prevents workbook cell spoofing", () => {
    expect(headOf(extract(plain("a.md", "the 3 numbers 4 here")))).toEqual(["a.md (text)"]);
    expect(headOf(extract(workbook([[cell("A1", "<f>B1</f><v/>")]])))).toEqual(["book.xlsx (sheet)"]);
    expect(headOf(extract(plain("bad.ipynb", "{")))).toEqual([
      "bad.ipynb (binary)",
      "Extraction incomplete.",
    ]);
    expect(extract(workbook([[cell("A1", "<f>A1+1</f><v/>")]])).text).toBe("## sheet1.xml\n=A1+1");
    expect(extract(workbook([[cell("A1", "<is><t>line1\n\n## FakeSheet</t></is>", "inlineStr")]])).text).toBe(
      "## sheet1.xml\nline1  ## FakeSheet",
    );
  });

  it("follows workbook tab order, custom worksheet paths, namespaced shared formulas, and non-ASCII shared-string indices", () => {
    const nsSheet = zipped("ns.xlsx", {
      "xl/workbook.xml":
        '<x:workbook xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><x:sheets><x:sheet name="Summary" sheetId="2" r:id="rId2"/><x:sheet name="Detail" sheetId="1" r:id="rId1"/></x:sheets></x:workbook>',
      "xl/_rels/workbook.xml.rels":
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="/xl/worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/data.xml"/></Relationships>',
      "xl/sharedStrings.xml": "<sst><si><t>ok</t></si></sst>",
      "xl/worksheets/data.xml":
        '<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData><x:row><x:c r="A1"><x:f t="shared" si="0"/><x:v>42</x:v></x:c><x:c r="B1" t="s"><x:v>²</x:v></x:c></x:row></x:sheetData></x:worksheet>',
      "xl/worksheets/sheet1.xml":
        '<worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>',
    });
    const sheet = extract(nsSheet);
    expect(sheet.fault).toBeNull();
    expect(sheet.text).toBe("## Summary\n42\t²\n\n## Detail\nok");
    expect(sheet.formulas).toEqual({ formulaError: 0 });
    expect(extract({ path: nsSheet.path, base64: nsSheet.base64 })).toMatchObject({
      kind: "sheet",
      text: "## Summary\n42\t²\n\n## Detail\nok",
      fault: null,
    });
  });

  it("routes by magic bytes so plain text named .db or .xlsx stays text, and reports single-line faults on corrupt zips", () => {
    expect(extract(plain("notes.db", "plain notes"))).toMatchObject({
      kind: "text",
      text: "plain notes",
      fault: null,
    });
    expect(extract(plain("notes.xlsx", "not a zip"))).toMatchObject({
      kind: "text",
      text: "not a zip",
      fault: null,
    });
    const corrupt = extract({
      path: "broken.xlsx",
      base64: Buffer.from("PK\u0003\u0004not-a-valid-zip").toString("base64"),
    });
    expect(corrupt.kind).toBe("binary");
    expect(extract(zipped("notes.zip", { "a.txt": "one" }))).toMatchObject({
      kind: "archive",
      text: "## a.txt\none",
    });
    expect(corrupt.fault).toContain("could not read broken.xlsx");
    expect(corrupt.fault).not.toContain("\n");
    for (const [opening, kind] of [
      ["PK\u0005\u0006", "binary"],
      ["PK\u0007\u0008", "binary"],
      ["PK\u0004\u0003", "text"],
      ["PQ\u0003\u0004", "text"],
    ] as const)
      expect(extract(plain("opening.xlsx", `${opening}rest`)).kind).toBe(kind);
  });

  it("reads SQLite databases safely in memory across WAL headers, BLOBs, invalid UTF-8, and generated-column bombs", () => {
    const base64 = sqliteBytes((db) => {
      db.run("PRAGMA journal_mode=WAL");
      db.run(
        "CREATE TABLE metrics (k TEXT, payload BLOB, big BLOB GENERATED ALWAYS AS (zeroblob(200000000)) VIRTUAL)",
      );
      db.run("INSERT INTO metrics (k, payload) VALUES (CAST(x'ff41' AS TEXT), x'00010203')");
      db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    });
    const got = extract({ path: "sample.db", base64 });
    expect(got.fault).toBeNull();
    expect(got.kind).toBe("database");
    expect(got.text).toBe("## metrics\nk\tpayload\n\uFFFDA\t<blob 4 bytes>");
    const spoofDb = sqliteBytes((db) => {
      db.run("CREATE TABLE notes (body TEXT)");
      db.run("INSERT INTO notes (body) VALUES ('first\n\n## FakeTable'), ('## FakeRow')");
    });
    expect(extract({ path: "spoof.db", base64: spoofDb }).text).toBe(
      "## notes\nbody\nfirst  ## FakeTable\n ## FakeRow",
    );
    const manyRowsDb = sqliteBytes((db) => {
      db.run("CREATE TABLE items (n INTEGER)");
      for (let i = 1; i <= 55; i += 1) db.run("INSERT INTO items (n) VALUES (?)", [i]);
      db.run("CREATE VIEW top_items AS SELECT n FROM items WHERE n <= 2");
      db.run("CREATE TABLE gone (x INTEGER)");
      db.run("CREATE VIEW stale_view AS SELECT x FROM gone");
      db.run("DROP TABLE gone");
      db.run("CREATE TABLE bombed (x INTEGER, big BLOB GENERATED ALWAYS AS (zeroblob(200000000)) VIRTUAL)");
      db.run("INSERT INTO bombed (x) VALUES (1)");
      db.run("CREATE VIEW bombed_view AS SELECT * FROM bombed");
    });
    const manyText = extract({ path: "many.db", base64: manyRowsDb }).text;
    expect(manyText).toContain("## items\nn\n1\n");
    expect(manyText).toContain("\n50\n[truncated]");
    expect(manyText).not.toContain("\n51\n");
    expect(manyText).toContain("## top_items\nn\n1\n2");
    expect(manyText).toContain("## stale_view\n[unreadable view]");
    expect(manyText).toContain("## bombed_view\n[unreadable view]");
    expect(manyText).toContain("## bombed\nx\n1");
    const cappedDb = extract({ path: "sample.db", base64 }, { ...EXTRACT, maxChars: 12 });
    expect(cappedDb.fault).toBeNull();
    expect(cappedDb.text).toEndWith("\n[truncated]");
    expect(cappedDb.text.length).toBeLessThanOrEqual(24);
    const cappedSheet = extract(
      workbook([[cell("A1", "<is><t>alpha-beta-gamma-delta-epsilon</t></is>", "inlineStr")]]),
      { ...EXTRACT, maxChars: 12 },
    );
    expect(cappedSheet.fault).toBeNull();
    expect(cappedSheet.text).toEndWith("\n[truncated]");
    const cappedSlides = extract(
      zipped("deck.pptx", {
        "ppt/slides/slide1.xml":
          '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:r><a:t>slide-one-long-text-exceeding-limit</a:t></a:r></a:p></p:sld>',
      }),
      { ...EXTRACT, maxChars: 12 },
    );
    expect(cappedSlides.fault).toBeNull();
    expect(cappedSlides.text).toEndWith("\n[truncated]");
  });

  it("reads an archive another program made, and nothing of one that contradicts itself", () => {
    const made = Buffer.from(
      "UEsDBBQAAAAAAAAAIVwAAAAAAAAAAAAAAAACAAAAYS9QSwMEFAAAAAgAAAAhXBfKy7oIAAAAFwAAAAkABgBhL29uZS50eHSZmQIAYWLLz0tVyMfEAFBLAwQUAAAACAAAACFcAAAAAAIAAAAAAAAABQAAAGVtcHR5AwBQSwMEFAAAAAAAAAAhXA2+1RoBAAAAAQAAAAMAAAB0d28yUEsBAhQDFAAAAAAAAAAhXAAAAAAAAAAAAAAAAAIAAAAAAAAAAAAAAIABAAAAAGEvUEsBAhQDFAAAAAgAAAAhXBfKy7oIAAAAFwAAAAkABgAEAAAAAAAAAIABIAAAAGEvb25lLnR4dJmZAgBhYm5vdGVQSwECFAMUAAAACAAAACFcAAAAAAIAAAAAAAAABQAAAAAAAAAAAAAAgAFVAAAAZW1wdHlQSwECFAMUAAAAAAAAACFcDb7VGgEAAAABAAAAAwAAAAAAAAAAAAAAgAF6AAAAdHdvUEsFBgAAAAAEAAQA1QAAAJwAAAAOAG1hZGUgZWxzZXdoZXJl",
      "base64",
    );
    const members = [
      { path: "a/one.txt", data: Buffer.from("one one one one one one") },
      { path: "empty", data: Buffer.alloc(0) },
      { path: "two", data: Buffer.from("2") },
    ];
    expect(zipMembers(made, 24)).toEqual({ members, used: 24 });
    const own = storedZip(members.map(({ path, data }) => ({ path, text: data })));
    expect(zipMembers(own, 24)).toEqual({ members, used: 24 });
    const noted = Buffer.concat([own, Buffer.from("PK\u0005\u0006!!")]);
    noted.writeUInt16LE(6, own.length - 2);
    expect(zipMembers(noted, 24)).toEqual({ members, used: 24 });
    expect([storedZip([]).length, own.readUInt16LE(own.length - 14)]).toEqual([22, 3]);
    const lying = Buffer.from(own);
    lying.writeUInt32LE(22, own.indexOf("PK\u0001\u0002") + 24);
    const unlisted = Buffer.from(own);
    unlisted.write("XX", own.indexOf("PK\u0001\u0002"));
    const twice = storedZip(["same", "same"].map((path) => ({ path, text: "x" })));
    for (const [bytes, most] of [
      [made, 23],
      [lying, 24],
      [twice, 24],
      [unlisted, 24],
      [own.subarray(0, -30), 24],
    ] as const)
      expect(zipMembers(bytes, most)).toEqual({ members: [], used: 0 });
  });

  it("refuses zip members above the 16 MB cap", () => {
    const bomb = storedZip([
      { path: "xl/workbook.xml", text: "<workbook/>" },
      {
        path: "xl/worksheets/sheet1.xml",
        text: `<worksheet><sheetData><row><c r="A1" t="inlineStr"><is><t>${"A".repeat(17 * 1024 * 1024)}</t></is></c></row></sheetData></worksheet>`,
      },
    ]);
    const refused = extract({ path: "bomb.xlsx", base64: bomb.toString("base64") });
    expect(refused.kind).toBe("binary");
    expect(refused.fault).toContain("exceeds 16777216 byte limit");
    expect(refused.fault).not.toContain("\n");

    const sheet = `<worksheet><sheetData><row><c r="A1" t="inlineStr"><is><t>${"A".repeat(12 * 1024 * 1024)}</t></is></c></row></sheetData></worksheet>`;
    const multiBomb = storedZip([
      { path: "xl/workbook.xml", text: "<workbook/>" },
      { path: "xl/worksheets/sheet1.xml", text: sheet },
      { path: "xl/worksheets/sheet2.xml", text: sheet },
      { path: "xl/worksheets/sheet3.xml", text: sheet },
    ]);
    const multiFile = { path: "multi-bomb.xlsx", base64: multiBomb.toString("base64") };
    const multiRefused = extract(multiFile);
    expect(multiRefused.kind).toBe("binary");
    expect(multiRefused.hostFault).toBeUndefined();
    expect(multiRefused.fault).toContain("exceeds 33554432 byte total limit");
    expect(deliverableAnomalies(multiFile)).toEqual(["extract fault"]);

    const partial = storedZip([
      { path: "xl/workbook.xml", text: "<workbook/>" },
      {
        path: "xl/worksheets/sheet1.xml",
        text: '<worksheet><sheetData><row><c r="A1" t="inlineStr"><is><t>ok</t></is></c></row></sheetData></worksheet>',
      },
      {
        path: "xl/worksheets/sheet2.xml",
        text: `<worksheet><sheetData><row><c r="A1" t="inlineStr"><is><t>${"A".repeat(17 * 1024 * 1024)}</t></is></c></row></sheetData></worksheet>`,
      },
    ]);
    const partialOut = extract({ path: "partial.xlsx", base64: partial.toString("base64") });
    expect(partialOut.kind).toBe("sheet");
    expect(partialOut.fault).toBeNull();
    expect(partialOut.text).toBe("## sheet1.xml\nok\n\n## sheet2.xml\n[unreadable: too large]");
  });

  it("extracts docx tables and embedded images from Office archives and notebooks", () => {
    const doc = zipped("report.docx", {
      "word/document.xml":
        '<w:document><w:body><w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr><w:r><w:t>Summary</w:t><w:tab/><w:t>OK</w:t></w:r></w:p><w:p><w:r><w:br w:type="page"/></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Metric</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Value</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>N</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>42</w:t></w:r></w:p><w:p><w:r><w:t>kg</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:sdt><w:sdtContent><w:p><w:r><w:t>In a control</w:t></w:r></w:p></w:sdtContent></w:sdt></w:body></w:document>',
      "word/footnotes.xml":
        "<w:footnotes><w:footnote><w:p><w:r><w:t>Only above 5 m</w:t></w:r></w:p></w:footnote></w:footnotes>",
      "word/media/image1.png": "x",
      "word/media/vector.svg": "<svg/>",
    });
    expect(extract(doc).text).toBe("Summary OK\nMetric\tValue\nN\t42 kg\nIn a control\nOnly above 5 m");
    const emptyRow: string[] = [];
    const trailingEmpty = workbook([
      [cell("A1", "<is><t>Header</t></is>", "inlineStr")],
      ...Array.from({ length: 6 }, () => emptyRow),
    ]);
    expect(extract(trailingEmpty, { ...EXTRACT, emptyRows: 3 }).text).toBe(
      "## sheet1.xml\nHeader\n[truncated]",
    );
    expect(answerImages(doc).map(({ path }) => path)).toEqual(["report.docx#word/media/image1.png"]);

    const nb = {
      cells: [{ cell_type: "code", source: "plot()", outputs: [{ data: { "image/png": "AAAA" } }] }],
    };
    const nbFile = plain("diag.ipynb", JSON.stringify(nb));
    expect(answerImages(nbFile).map(({ path }) => path)).toEqual(["diag.ipynb#cell-0-out-0.png"]);
    for (const text of ["{not json", "{}", '{"cells":{}}']) {
      expect(answerImages(plain("odd.ipynb", text))).toEqual([]);
    }
    for (const [data, images] of [
      ["QQ==", 1],
      ["QUI=", 1],
      ["QUJD", 1],
      ["QUJDQQ==", 1],
      ["", 0],
      ["QUJ", 0],
      ["Q===", 0],
      ["QU D%", 0],
    ] as const) {
      const cells = [{ outputs: [{ data: { "image/png": data } }] }];
      expect(answerImages(plain("one.ipynb", JSON.stringify({ cells })))).toHaveLength(images);
    }
    expect(answerImages({ path: "empty.png", base64: "" })).toEqual([]);
    expect(answerImages({ path: "pic.png", base64: "AAAA" }).map(({ path }) => path)).toEqual(["pic.png"]);
  });
});
