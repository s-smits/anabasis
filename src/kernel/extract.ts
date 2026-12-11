import { asRecord, isString } from "../meta/json-shape.ts";
import { capturedJsonParse, parseJsonAs } from "../meta/json-runtime.ts";
import { keysIf } from "../meta/optional-key.ts";
import { delimiter } from "../meta/path.ts";
import { decodeOutput, runSync } from "../meta/subprocess.ts";
import { plural } from "../meta/text.ts";
import { zipMembers } from "../meta/zip.ts";
import { toolchainPathDirs } from "../sandbox/policy.ts";
import { type AnswerFile, DELIVERABLES, type FileManifest, readAnswerFiles } from "./answer-files.ts";
import EXTRACT_PY from "./extract.py" with { type: "text" };

interface Formulas {
  readonly cachedEvaluated: number;
  readonly uncachedFormula: number;
  readonly formulaError: number;
  readonly zeroRefFormulaCount: number;
}

export interface Extracted {
  readonly path: string;
  readonly kind:
    | "text"
    | "sheet"
    | "document"
    | "slides"
    | "notebook"
    | "pdf"
    | "database"
    | "archive"
    | "binary";
  readonly text: string;
  readonly formulas: Formulas | null;
  readonly fault: string | null;
  readonly hostFault?: string;
}

class HostExtractorError extends Error {}

export const EXTRACT = { cellsPerSheet: 100_000, emptyRows: 500, pdfMs: 15_000, maxChars: 500_000 };
const SQLITE_MAGIC = "SQLite format 3\0";
const PY_MAX_BUFFER = 16 * 1024 * 1024;
const cachedBins = new Map<string, string>();

function toolBin(name: string): string {
  const hit = cachedBins.get(name);
  if (hit !== undefined) return hit;
  const resolved = Bun.which(name, { PATH: toolchainPathDirs().join(delimiter) }) ?? name;
  cachedBins.set(name, resolved);
  return resolved;
}

const isZip = (bytes: Buffer): boolean =>
  bytes.length >= 4 &&
  bytes[0] === 0x50 &&
  bytes[1] === 0x4b &&
  (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07);

const isSqlite = (bytes: Buffer): boolean =>
  bytes.length >= 16 && bytes.subarray(0, 16).toString("utf8") === SQLITE_MAGIC;

const lastLine = (text: string): string => text.trim().split(/\r?\n/u).at(-1)?.trim() ?? "";

function hostExitFault(
  tool: string,
  ran: { readonly exitCode: number | null; readonly signal: string | null },
): string | null {
  if (ran.exitCode !== null) return null;
  const why = ran.signal === null ? "is not installed on this host" : `timed out (${ran.signal})`;
  return `${tool} ${why}`;
}

function pyExtract(
  mode: "xlsx" | "docx" | "pptx" | "sqlite",
  bytes: Buffer,
  limits = EXTRACT,
): Pick<Extracted, "text" | "formulas"> {
  const ran = runSync(
    [
      toolBin("python3"),
      "-I",
      "-c",
      EXTRACT_PY,
      mode,
      String(limits.cellsPerSheet),
      String(limits.emptyRows),
      String(limits.maxChars),
    ],
    { input: bytes, timeout: limits.pdfMs, maxBuffer: PY_MAX_BUFFER },
  );
  if (ran.cappedAt !== null) {
    throw new HostExtractorError(`python3 extractor exceeded ${String(ran.cappedAt)} bytes of output`);
  }
  if (ran.exitCode !== 0) {
    const host = hostExitFault("python3", ran);
    if (host !== null) throw new HostExtractorError(host);
    throw new Error(lastLine(decodeOutput(ran.stderr)) || `python3 extractor exited ${String(ran.exitCode)}`);
  }
  return parseJsonAs<Pick<Extracted, "text" | "formulas">>(decodeOutput(ran.stdout));
}

function notebookOf(text: string): string {
  const cells = asRecord(capturedJsonParse(text))?.cells;
  if (!Array.isArray(cells)) throw new Error("a notebook without cells");
  return cells
    .map((cell) => {
      const row = asRecord(cell);
      const outputs = Array.isArray(row?.outputs)
        ? row.outputs
            .map((out) => {
              const item = asRecord(out);
              return joinedText(item?.text) || joinedText(asRecord(item?.data)?.["text/plain"]);
            })
            .join("")
        : "";
      return `## ${isString(row?.cell_type) ? row.cell_type : "cell"}\n${joinedText(row?.source)}${outputs === "" ? "" : `\n# output\n${outputs}`}`;
    })
    .join("\n\n");
}

function pdfOf(bytes: Buffer, limits = EXTRACT): Pick<Extracted, "text" | "fault" | "hostFault"> {
  const ran = runSync([toolBin("pdftotext"), "-q", "-layout", "fd://0", "-"], {
    input: bytes,
    timeout: limits.pdfMs,
    maxBuffer: PY_MAX_BUFFER,
  });
  if (ran.cappedAt !== null) {
    const host = `pdftotext exceeded ${String(ran.cappedAt)} bytes of output`;
    return { text: "", fault: host, hostFault: host };
  }
  if (ran.exitCode === 0) {
    const decoded = decodeOutput(ran.stdout);
    const text =
      decoded.length <= limits.maxChars ? decoded : `${decoded.slice(0, limits.maxChars)}\n[truncated]`;
    return { text, fault: null };
  }
  const host = hostExitFault("pdftotext", ran);
  if (host !== null) return { text: "", fault: host, hostFault: host };
  return { text: "", fault: `pdftotext ${decodeOutput(ran.stderr).trim() || "failed"}` };
}

export function extract(file: AnswerFile, limits = EXTRACT): Extracted {
  const { path } = file;
  const members = new Map((file.entries ?? []).map((entry) => [entry.path, entry.text]));
  const base = { path, formulas: null, fault: null };
  const bytes = Buffer.from(file.base64, "base64");
  const lower = path.toLowerCase();
  const zipLike = members.size > 0 || isZip(bytes);
  try {
    if (zipLike && (lower.endsWith(".xlsx") || members.has("xl/workbook.xml"))) {
      return { ...base, kind: "sheet", ...pyExtract("xlsx", bytes, limits) };
    }
    if (zipLike && (lower.endsWith(".docx") || members.has("word/document.xml"))) {
      return { ...base, kind: "document", ...pyExtract("docx", bytes, limits) };
    }
    if (
      zipLike &&
      (lower.endsWith(".pptx") ||
        [...members.keys()].some((name) => /^ppt\/slides\/slide\d+\.xml$/u.test(name)))
    ) {
      return { ...base, kind: "slides", ...pyExtract("pptx", bytes, limits) };
    }
    if (members.size > 0) {
      return {
        ...base,
        kind: "archive",
        text: [...members].map(([name, text]) => `## ${name}\n${text}`).join("\n\n"),
      };
    }
    if (lower.endsWith(".pdf")) return { ...base, kind: "pdf", ...pdfOf(bytes, limits) };
    if (isSqlite(bytes)) return { ...base, kind: "database", ...pyExtract("sqlite", bytes, limits) };
    if (file.text === undefined) return { ...base, kind: "binary", text: "" };
    const notebook = lower.endsWith(".ipynb");
    return {
      ...base,
      kind: notebook ? "notebook" : "text",
      text: notebook ? notebookOf(file.text) : file.text,
    };
  } catch (error) {
    const fault = `could not read ${path}: ${String(error)}`;
    return {
      ...base,
      kind: "binary",
      text: file.text ?? "",
      fault,
      ...keysIf(error instanceof HostExtractorError, () => ({ hostFault: fault })),
    };
  }
}

const IMAGE_EXT = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
} as const;

function joinedText(value: unknown): string {
  return Array.isArray(value) ? value.filter(isString).join("") : isString(value) ? value : "";
}

function notebookImages(filePath: string, text: string): { readonly path: string; readonly bytes: Buffer }[] {
  let cells: unknown;
  try {
    cells = asRecord(capturedJsonParse(text))?.cells;
  } catch {
    return [];
  }
  if (!Array.isArray(cells)) return [];
  const outputs = cells.flatMap((cell, i) => {
    const list = asRecord(cell)?.outputs;
    return Array.isArray(list) ? list.map((out, j) => ({ i, j, data: asRecord(asRecord(out)?.data) })) : [];
  });
  return outputs.flatMap(({ i, j, data }) =>
    Object.entries(IMAGE_EXT).flatMap(([mime, ext]) => {
      const raw = joinedText(data?.[mime]).trim();
      return raw === ""
        ? []
        : [
            {
              path: `${filePath}#cell-${String(i)}-out-${String(j)}.${ext}`,
              bytes: Buffer.from(raw, "base64"),
            },
          ];
    }),
  );
}

export function answerImages(file: AnswerFile): { readonly path: string; readonly bytes: Buffer }[] {
  const bytes = Buffer.from(file.base64, "base64");
  if (isZip(bytes)) {
    return zipMembers(bytes, DELIVERABLES.bytes)
      .members.filter(({ path }) => Bun.file(path).type in IMAGE_EXT)
      .map(({ path, data }) => ({ path: `${file.path}#${path}`, bytes: data }));
  }
  if (file.text !== undefined) {
    return file.path.toLowerCase().endsWith(".ipynb") ? notebookImages(file.path, file.text) : [];
  }
  return file.base64 === "" ? [] : [{ path: file.path, bytes }];
}

const FORMULA_ANOMALIES = [
  ["formulaError", "formula error"],
  ["uncachedFormula", "uncached formula"],
  ["zeroRefFormulaCount", "zero-ref formula"],
] as const;

export function deliverableAnomalies(file: AnswerFile, limits = EXTRACT): string[] {
  const extracted = extract(file, limits);
  if (extracted.hostFault !== undefined) return [];
  if (extracted.fault !== null) return ["extract fault"];
  const { formulas } = extracted;
  return [
    ...(formulas === null
      ? []
      : FORMULA_ANOMALIES.flatMap(([key, label]) =>
          formulas[key] > 0 ? [plural(formulas[key], label)] : [],
        )),
    ...(extracted.kind !== "binary" && extracted.text.trim() === "" ? ["empty extract"] : []),
  ];
}

export function formatDeliveredFiles(log: string, files: readonly FileManifest[]): string {
  return readAnswerFiles(log, files)
    .map((raw) => {
      const issues = deliverableAnomalies(raw);
      const bytes = Buffer.from(raw.base64, "base64").length;
      return `${raw.path} (${String(bytes)} B${issues.length === 0 ? "" : `; ${issues.join(", ")}`})`;
    })
    .join(", ");
}

export function headOf(extracted: Extracted): string[] {
  const bytes = Buffer.byteLength(extracted.text);
  const words = extracted.text.split(/\s+/u).filter((word) => word !== "");
  const numeric = words.filter((word) => /\d/u.test(word)).length;
  const { formulas, fault } = extracted;
  return [
    `${extracted.path} (${extracted.kind}, ${String(bytes)} bytes extracted, ${String(words.length)} words, prose to numeric ${numeric === 0 ? "all prose" : (words.length / numeric - 1).toFixed(2)})`,
    ...(formulas === null
      ? []
      : [
          `formulas: ${String(formulas.cachedEvaluated)} evaluated, ${String(formulas.uncachedFormula)} uncached, ${String(formulas.formulaError)} errors, ${String(formulas.zeroRefFormulaCount)} without a reference`,
        ]),
    ...(fault === null ? [] : [`extraction fault: ${fault}`]),
  ];
}
