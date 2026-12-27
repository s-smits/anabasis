import { asRecord, isString, keysIf, textOf } from "../meta/json-shape.ts";
import { capturedJsonParse, parseJsonAs } from "../meta/json-runtime.ts";
import { delimiter } from "../meta/path.ts";
import { decodeOutput, runSync } from "../meta/subprocess.ts";
import { plural } from "../meta/text.ts";
import { zipMembers } from "../meta/filesystem.ts";
import { toolchainPathDirs } from "../sandbox/toolchain.ts";
import { type AnswerFile, DELIVERABLES, type FileManifest, readAnswerFiles } from "./answer-files.ts";
import EXTRACT_PY from "./extract.py" with { type: "text" };

interface Extracted {
  readonly path: string;
  readonly kind:
    "text" | "sheet" | "document" | "slides" | "notebook" | "pdf" | "database" | "archive" | "binary";
  readonly text: string;
  readonly formulas: { readonly formulaError: number } | null;
  readonly fault: string | null;
  readonly hostFault?: string;
}

class HostExtractorError extends Error {}

export const EXTRACT = { cellsPerSheet: 100_000, emptyRows: 500, pdfMs: 15_000, maxChars: 500_000 };
const SQLITE_MAGIC = "SQLite format 3\0";
const PY_MAX_BUFFER = 16 * 1024 * 1024;

const toolBin = (name: string): string =>
  Bun.which(name, { PATH: toolchainPathDirs().join(delimiter) }) ?? name;

const ZIP_OPENINGS = new Set(["PK\u0003", "PK\u0005", "PK\u0007"]);
const isZip = (bytes: Buffer): boolean => ZIP_OPENINGS.has(bytes.toString("latin1", 0, 3));

const isSqlite = (bytes: Buffer): boolean => bytes.subarray(0, 16).toString("utf8") === SQLITE_MAGIC;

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
  const host =
    ran.cappedAt !== null
      ? `exceeded ${String(ran.cappedAt)} bytes of output`
      : ran.signal !== null
        ? `timed out (${ran.signal})`
        : ran.exitCode === null
          ? "is not installed on this host"
          : null;
  if (host !== null) return { fault: `${tool} ${host}`, hostFault: `${tool} ${host}` };
  if (ran.exitCode === 0) return { stdout: decodeOutput(ran.stdout) };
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

const stripBom = (text: string): string => text.replace(/^\uFEFF/u, "");

function decodeUtf16Table(bytes: Buffer): string | null {
  if (bytes.length < 2) return null;
  const le = bytes[0] === 0xff && bytes[1] === 0xfe;
  const be = bytes[0] === 0xfe && bytes[1] === 0xff;
  if (!le && !be) return null;
  try {
    const text = new TextDecoder(le ? "utf-16le" : "utf-16be", { fatal: true }).decode(bytes.subarray(2));
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}

function notebookOf(text: string): string {
  const cells = asRecord(capturedJsonParse(stripBom(text)))?.cells;
  if (!Array.isArray(cells)) throw new Error("a notebook without cells");
  return cells
    .map((cell) => {
      const row = asRecord(cell);
      const outputs = Array.isArray(row?.outputs)
        ? row.outputs
            .map((out) => {
              const item = asRecord(out);
              if (item?.output_type === "error") {
                const name = isString(item.ename) && item.ename !== "" ? item.ename : "Error";
                const value = isString(item.evalue) ? item.evalue : "";
                return value === "" ? name : `${name}: ${value}`;
              }
              return joinedText(item?.text) || joinedText(asRecord(item?.data)?.["text/plain"]);
            })
            .map((part) => part.replace(/\r?\n$/u, ""))
            .filter((part) => part !== "")
            .join("\n")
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

const BASE64 = /^(?=.)(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;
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
  try {
    const zipped = ZIP_FORMATS.find(
      ([ext, , has]) => has(members) || (lower.endsWith(`.${ext}`) && isZip(bytes)),
    );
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
    if (file.text === undefined) {
      if (lower.endsWith(".csv") || lower.endsWith(".tsv")) {
        const decoded = decodeUtf16Table(bytes);
        if (decoded !== null) return { ...base, kind: "text", text: decoded };
      }
      return { ...base, kind: "binary", text: "" };
    }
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
    cells = asRecord(capturedJsonParse(stripBom(text)))?.cells;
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
      const path = `${filePath}#cell-${String(i)}-out-${String(j)}.${ext}`;
      return BASE64.test(raw) ? [{ path, bytes: Buffer.from(raw, "base64") }] : [];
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

export function deliverableAnomalies(file: AnswerFile, limits = EXTRACT): string[] {
  const extracted = extract(file, limits);
  if (extracted.hostFault !== undefined) return [];
  if (extracted.fault !== null) return ["extract fault"];
  const errors = extracted.formulas?.formulaError ?? 0;
  return [
    ...(errors > 0 ? [plural(errors, "formula error")] : []),
    ...(extracted.kind !== "binary" && extracted.text.trim() === "" ? ["empty extract"] : []),
  ];
}

export const formatDeliveredFiles = (log: string, files: readonly FileManifest[]): string =>
  readAnswerFiles(log, files)
    .map((raw, at) => {
      const issues = deliverableAnomalies(raw);
      return `${raw.path} (${String(files[at]?.bytes)} B${issues.length === 0 ? "" : `; ${issues.join(", ")}`})`;
    })
    .join(", ");

export const headOf = ({ path, kind, fault }: Pick<Extracted, "path" | "kind" | "fault">): string[] => [
  `${path} (${kind})`,
  ...(fault === null ? [] : ["Extraction incomplete."]),
];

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
