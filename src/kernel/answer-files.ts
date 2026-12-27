import { sha256 } from "../meta/digest.ts";
import {
  decodeUtf8Strict,
  mkdirSync,
  readFileSync,
  renameSync,
  storedZip,
  writeFileSync,
  zipTexts,
} from "../meta/filesystem.ts";
import {
  asRecord,
  asString,
  isNumber,
  isString,
  type JsonObject,
  type JsonValue,
  keyIfDefined,
  keysIf,
} from "../meta/json-shape.ts";
import { dirname, join } from "../meta/path.ts";
import { boundText } from "../meta/text.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";

export interface AnswerFile {
  readonly path: string;
  readonly base64: string;
  readonly text?: string;
  readonly entries?: readonly TextFile[];
}

type TextFile = { readonly path: string; readonly text: string };

export type ControlFile =
  | TextFile
  | { readonly path: string; readonly base64: string }
  | { readonly path: string; readonly entries: readonly TextFile[] };

export interface FileManifest {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

const SHOWN_BYTES = 4096;
const NAME_BYTES = 255;

export const DELIVERABLES = { folder: "deliverables", count: 64, bytes: 16 * 1024 * 1024 };

function filing(): (path: string, bytes: Buffer) => AnswerFile {
  let left = DELIVERABLES.bytes;
  return (path, bytes) => {
    const { members, used } = zipTexts(bytes, left);
    left -= used;
    return {
      path,
      base64: bytes.toString("base64"),
      ...keyIfDefined("text", decodeUtf8Strict(bytes)),
      ...keyIfDefined("entries", members.length > 0 ? members : undefined),
    };
  };
}

export function safePaths(paths: readonly string[]): boolean {
  return (
    new Set(paths).size === paths.length &&
    paths.every(
      (path) =>
        Buffer.byteLength(path) <= NAME_BYTES &&
        path.split("/").every((part) => part !== "" && part !== "." && part !== "..") &&
        !path.includes("\\") &&
        !path.includes("\0"),
    )
  );
}

export function manifestOf(value: JsonValue | undefined): FileManifest[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("invalid answer file manifest");
  const manifest = value.map((entry) => {
    const row = asRecord(entry);
    if (
      row === null ||
      !isString(row.path) ||
      !isNumber(row.bytes) ||
      !Number.isSafeInteger(row.bytes) ||
      row.bytes < 0 ||
      !isString(row.sha256) ||
      !/^[a-f0-9]{64}$/u.test(row.sha256)
    ) {
      throw new Error("invalid answer file manifest entry");
    }
    return { path: row.path, bytes: row.bytes, sha256: row.sha256 };
  });
  if (!safePaths(manifest.map((file) => file.path))) throw new Error("invalid answer file path");
  return manifest;
}

function checkCaptureBounds(count: number, totalBytes: number): void {
  if (count > DELIVERABLES.count || totalBytes > DELIVERABLES.bytes) {
    throw new Error("answer files exceed the capture's bounds");
  }
}

export function capturedBuffers(
  rows: readonly { readonly path: string; readonly bytes: Uint8Array }[],
): AnswerFile[] {
  let total = 0;
  const filed = filing();
  const files = rows.map(({ path, bytes }) => {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    total += buf.length;
    return filed(path, buf);
  });
  checkCaptureBounds(files.length, total);
  if (!safePaths(files.map((file) => file.path))) throw new Error("invalid answer file path");
  return files;
}

export function fileRowBytes(row: Record<string, JsonValue | undefined>): Buffer | null {
  if (!isString(row.path) || !safePaths([row.path])) return null;
  if (isString(row.text)) return Buffer.from(row.text, "utf8");
  if (isString(row.base64)) {
    const bytes = Buffer.from(row.base64, "base64");
    return bytes.toString("base64") === row.base64 ? bytes : null;
  }
  if (!Array.isArray(row.entries)) return null;
  const members = row.entries.flatMap((item) => {
    const member = asRecord(item);
    return isString(member?.path) && isString(member.text) ? [{ path: member.path, text: member.text }] : [];
  });
  return members.length === row.entries.length && safePaths(members.map(({ path }) => path))
    ? storedZip(members)
    : null;
}

export function textFiles(rows: readonly ControlFile[]): AnswerFile[] {
  const archived = rows.flatMap((row) => ("entries" in row ? [row.entries.map(({ path }) => path)] : []));
  if (![rows.map(({ path }) => path), ...archived].every(safePaths))
    throw new Error("invalid answer file path");
  return capturedBuffers(
    rows.map((row) => {
      const bytes = fileRowBytes(row);
      if (bytes === null) throw new Error("invalid file base64");
      return { path: row.path, bytes };
    }),
  );
}

export function scanPublicFiles(publicInput: JsonValue) {
  const [files, byIndex] = [new Map<string, Buffer>(), new Map<number, Buffer>()];
  const raw = asRecord(publicInput)?.files;
  if (raw === undefined) return { files, byIndex, fault: null };
  if (!Array.isArray(raw))
    return {
      files,
      byIndex,
      fault: "publicInput.files must be an array of { path, text | base64 | entries } file entries",
    };
  let [fault, total]: [string | null, number] = [null, 0];
  for (const [index, each] of raw.entries()) {
    const row = asRecord(each);
    const path = asString(row?.path);
    if (path === null || row === null) {
      fault ??= "publicInput.files entry (unnamed) has an invalid path or unreadable content";
      continue;
    }
    if (!("text" in row || "base64" in row || "entries" in row)) {
      fault ??= `publicInput.files entry "${path}" must carry text, base64, or entries`;
      continue;
    }
    const bytes = fileRowBytes(row);
    if (bytes === null) {
      fault ??= `publicInput.files entry "${path}" has an invalid path or unreadable content`;
      continue;
    }
    if ([...files.keys()].some((o) => o === path || o.startsWith(`${path}/`) || path.startsWith(`${o}/`))) {
      fault ??= `publicInput.files path "${path}" duplicates or overlaps another file path`;
      continue;
    }
    if (total + bytes.length > DELIVERABLES.bytes) {
      fault ??= `publicInput.files exceeds the ${String(DELIVERABLES.bytes)}-byte total limit`;
      continue;
    }
    files.set(path, bytes);
    byIndex.set(index, bytes);
    total += bytes.length;
  }
  return { files, byIndex, fault };
}

export const taskFiles = (publicInput: JsonValue): Map<string, Buffer> => scanPublicFiles(publicInput).files;

export function mapPublicInputFiles(
  publicInput: JsonValue,
  onFile: (row: JsonObject, path: string, bytes: Buffer | null) => JsonValue,
  byIndex?: ReadonlyMap<number, Buffer>,
): JsonValue {
  const record = asRecord(publicInput);
  if (record === null || !Array.isArray(record.files)) return publicInput;
  return {
    ...record,
    files: record.files.map((entry, index) => {
      const row = asRecord(entry);
      if (row === null || !isString(row.path)) return entry;
      return onFile(row, row.path, byIndex === undefined ? fileRowBytes(row) : (byIndex.get(index) ?? null));
    }),
  };
}

export const opened = (
  publicInput: JsonValue,
  filesDir = "",
  byIndex: ReadonlyMap<number, Buffer> = scanPublicFiles(publicInput).byIndex,
): JsonValue =>
  mapPublicInputFiles(
    publicInput,
    (row, path, bytes) => {
      if (bytes === null) return row;
      const { text: _t, base64: _b, entries: _e, ...rest } = row;
      return {
        ...rest,
        path,
        ...keyIfDefined("file", filesDir === "" ? undefined : `${filesDir}/${path}`),
        bytes: bytes.length,
      };
    },
    byIndex,
  );

const storeOf = (log: string) => join(dirname(log), "states", DELIVERABLES.folder);

export function keepAnswerFiles(log: string, files: readonly AnswerFile[]): FileManifest[] {
  const store = storeOf(log);
  mkdirSync(store, { recursive: true });
  return files.map((file) => {
    const bytes = Buffer.from(file.base64, "base64");
    const digest = sha256(bytes);
    const scratch = join(store, `in-${crypto.randomUUID()}`);
    writeFileSync(scratch, bytes, { flush: true });
    renameSync(scratch, join(store, digest));
    return { path: file.path, bytes: bytes.length, sha256: digest };
  });
}

export function readAnswerFiles(log: string, manifest: readonly FileManifest[]): AnswerFile[] {
  const filed = filing();
  return manifest.map((file) => {
    const at = join(storeOf(log), file.sha256);
    let bytes: Buffer;
    try {
      bytes = readFileSync(at);
    } catch (error) {
      throw new Error(`answer file ${file.path} is not in the campaign's store (${at})`, { cause: error });
    }
    if (sha256(bytes) !== file.sha256) {
      throw new Error(`answer file ${file.path} does not match its manifest`);
    }
    return filed(file.path, bytes);
  });
}

export function shownFiles(
  log: string,
  manifest: readonly FileManifest[],
  files: readonly AnswerFile[] = readAnswerFiles(log, manifest),
): JsonValue[] {
  let left = DELIVERABLES.count * SHOWN_BYTES;
  const shown = (text: string) => boundText(text, SHOWN_BYTES).shown;
  const texts = files.map(({ text }) => (text === undefined ? undefined : shown(text)));
  for (const text of texts) left -= Buffer.byteLength(text ?? "");
  return files.map(({ path, entries = [] }, at) => {
    const listed = entries.flatMap((member) => {
      const item = { path: member.path, text: shown(member.text) };
      left -= Buffer.byteLength(capturedJsonStringify(item)) + 1;
      return left < 0 ? [] : [item];
    });
    return {
      ...manifest[at],
      path,
      ...keyIfDefined("text", texts[at]),
      ...keysIf(entries.length > 0, () => ({ entries: listed, unlisted: entries.length - listed.length })),
    };
  });
}
