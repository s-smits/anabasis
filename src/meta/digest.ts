import { closeSync, lstatSync, openSync, readlinkSync, readSync } from "./filesystem.ts";
import { join } from "./path.ts";

export function sha256(value: string | Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

const FILE_CHUNK = Buffer.alloc(1 << 20);
const FILE_HASH_CAP = 50_000;
const RACY_MS = 2000;
const FILE_HASHES = new Map<string, string>();

export function sha256OfFile(path: string): string {
  const hasher = new Bun.CryptoHasher("sha256");
  const fd = openSync(path, "r");
  try {
    for (let read = readSync(fd, FILE_CHUNK); read > 0; read = readSync(fd, FILE_CHUNK)) {
      hasher.update(FILE_CHUNK.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return hasher.digest("hex");
}

export function pathsUnder(dir: string): string[] {
  const glob = new Bun.Glob("**");
  return [...glob.scanSync({ cwd: dir, dot: true, onlyFiles: false, followSymlinks: false })].toSorted();
}

const isRacy = (stat: NonNullable<ReturnType<typeof lstatSync>>, now = Date.now()): boolean =>
  Math.abs(now - Number(stat.ctimeMs)) < RACY_MS;

function fileHash(full: string, stat: NonNullable<ReturnType<typeof lstatSync>>): string {
  if (isRacy(stat)) return sha256OfFile(full);
  const key = `${String(stat.dev)}:${String(stat.ino)}:${String(stat.size)}:${String(stat.mtimeMs)}:${String(stat.ctimeMs)}`;
  const cached = FILE_HASHES.get(key);
  if (cached !== undefined) return cached;
  const digest = sha256OfFile(full);
  if (FILE_HASHES.size >= FILE_HASH_CAP) FILE_HASHES.clear();
  FILE_HASHES.set(key, digest);
  return digest;
}

export function cachedSha256OfFile(path: string): string {
  return fileHash(path, lstatSync(path));
}

export function statEntries(dir: string) {
  return pathsUnder(dir).map((path) => {
    const full = join(dir, path);
    return { path, full, stat: lstatSync(full) };
  });
}

export function stampOf(entries: ReturnType<typeof statEntries>): string {
  return sha256(
    entries
      .map(
        ({ path, stat }) =>
          `${path}\0${String(stat.size)}\0${String(stat.mtimeMs)}\0${String(stat.ctimeMs)}\0${String(stat.mode)}\0${String(stat.ino)}`,
      )
      .join("\0\0"),
  );
}

export function entryContent({ path, full, stat }: ReturnType<typeof statEntries>[number]) {
  return {
    path,
    mode: stat.mode,
    content: stat.isSymbolicLink() ? readlinkSync(full) : stat.isFile() ? fileHash(full, stat) : null,
  };
}

export function treeContent(dir: string): { path: string; mode: number; content: string | null }[] {
  return statEntries(dir).map(entryContent);
}

export function treeStamp(real: string): string {
  return stampOf(statEntries(real));
}
