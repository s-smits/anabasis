import { asRecord, isString, textOf } from "../meta/json-shape.ts";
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
  readonly uncachedFormula: number;
  readonly formulaError: number;
}

interface Extracted {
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

function runExtractor(
  tool: string,
  args: readonly string[],
  bytes: Buffer,
  limits = EXTRACT,
): { readonly stdout: string } | { readonly fault: string; readonly hostFault?: string } {
  const ran = runSync([toolBin(tool), ...args], {
    input: bytes,
    timeout: limits.pdfMs,
    maxBuffer: PY_MAX_BUFFER,
  });
  if (ran.cappedAt !== null) {
    const host = `${tool} exceeded ${String(ran.cappedAt)} bytes of output`;
    return { fault: host, hostFault: host };
  }
  if (ran.exitCode === 0) return { stdout: decodeOutput(ran.stdout) };
  if (ran.exitCode === null) {
    const host = `${tool} ${ran.signal === null ? "is not installed on this host" : `timed out (${ran.signal})`}`;
    return { fault: host, hostFault: host };
  }
  return { fault: lastLine(decodeOutput(ran.stderr)) || `${tool} exited ${String(ran.exitCode)}` };
}

function pyExtract(
  mode: "xlsx" | "docx" | "pptx" | "sqlite",
  bytes: Buffer,
  limits = EXTRACT,
): Pick<Extracted, "text" | "formulas"> {
  const out = runExtractor(
    "python3",
    [
      "-I",
      "-c",
      EXTRACT_PY,
      mode,
      String(limits.cellsPerSheet),
      String(limits.emptyRows),
      String(limits.maxChars),
    ],
    bytes,
    limits,
  );
  if ("fault" in out) {
    if (out.hostFault !== undefined) throw new HostExtractorError(out.hostFault);
    throw new Error(out.fault);
  }
  return parseJsonAs<Pick<Extracted, "text" | "formulas">>(out.stdout);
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
  const out = runExtractor("pdftotext", ["-q", "-layout", "fd://0", "-"], bytes, limits);
  if ("fault" in out) return { text: "", ...out };
  const text =
    out.stdout.length <= limits.maxChars
      ? out.stdout
      : `${out.stdout.slice(0, limits.maxChars)}\n[truncated]`;
  return { text, fault: null };
}

const ZIP_FORMATS = [
  ["xlsx", "sheet", (m: ReadonlyMap<string, string>) => m.has("xl/workbook.xml")],
  ["docx", "document", (m: ReadonlyMap<string, string>) => m.has("word/document.xml")],
  [
    "pptx",
    "slides",
    (m: ReadonlyMap<string, string>) => [...m.keys()].some((n) => /^ppt\/slides\/slide\d+\.xml$/u.test(n)),
  ],
] as const;

const EXTRACTED = new WeakMap<AnswerFile, Extracted>();

export function extract(file: AnswerFile, limits = EXTRACT): Extracted {
  if (limits === EXTRACT) {
    const cached = EXTRACTED.get(file);
    if (cached !== undefined) return cached;
  }
  const result = computeExtract(file, limits);
  if (limits === EXTRACT) EXTRACTED.set(file, result);
  return result;
}

function computeExtract(file: AnswerFile, limits: typeof EXTRACT): Extracted {
  const { path } = file;
  const members = new Map((file.entries ?? []).map((entry) => [entry.path, entry.text]));
  const base = { path, formulas: null, fault: null };
  const bytes = Buffer.from(file.base64, "base64");
  const lower = path.toLowerCase();
  const zipLike = members.size > 0 || isZip(bytes);
  try {
    const zipped = zipLike
      ? ZIP_FORMATS.find(([ext, , has]) => lower.endsWith(`.${ext}`) || has(members))
      : undefined;
    if (zipped !== undefined) return { ...base, kind: zipped[1], ...pyExtract(zipped[0], bytes, limits) };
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
  "image/bmp": "bmp",
} as const;

function joinedText(value: unknown): string {
  return Array.isArray(value) ? value.filter(isString).join("") : textOf(value);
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
      const raw = joinedText(data?.[mime]).replaceAll(/\s+/gu, "");
      return raw === "" || raw.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(raw)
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
    .map((raw, at) => {
      const issues = deliverableAnomalies(raw);
      const bytes = files[at]?.bytes ?? Buffer.from(raw.base64, "base64").length;
      return `${raw.path} (${String(bytes)} B${issues.length === 0 ? "" : `; ${issues.join(", ")}`})`;
    })
    .join(", ");
}

export function headOf(extracted: Pick<Extracted, "path" | "kind" | "fault">): string[] {
  return [
    `${extracted.path} (${extracted.kind})`,
    ...(extracted.fault === null ? [] : ["Extraction incomplete."]),
  ];
}

export function fairCapLengths(sizes: readonly number[], budget: number): number {
  let left = Math.max(0, budget);
  const sorted = [...sizes].toSorted((a, b) => a - b);
  for (const [index, size] of sorted.entries()) {
    const share = Math.floor(left / (sorted.length - index));
    if (size > share) return share;
    left -= size;
  }
  return budget;
}
