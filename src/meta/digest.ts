import { closeSync, lstatSync, openSync, readlinkSync, readSync, statSync } from "./filesystem.ts";
import { join } from "./path.ts";

export const sha256 = (value: string | Uint8Array): string =>
  new Bun.CryptoHasher("sha256").update(value).digest("hex");

const FILE_CHUNK = Buffer.alloc(1 << 20);
const [FILE_HASH_CAP, RACY_MS] = [50_000, 2000];
const FILE_HASHES = new Map<string, string>();

function hashFileRaw(path: string): string {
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

function fileHash(full: string, stat: NonNullable<ReturnType<typeof lstatSync>>): string {
  if (Math.abs(Date.now() - Number(stat.ctimeMs)) < RACY_MS) return hashFileRaw(full);
  const key = `${String(stat.dev)}:${String(stat.ino)}:${String(stat.size)}:${String(stat.mtimeMs)}:${String(stat.ctimeMs)}`;
  const cached = FILE_HASHES.get(key);
  if (cached !== undefined) return cached;
  const digest = hashFileRaw(full);
  if (FILE_HASHES.size >= FILE_HASH_CAP) FILE_HASHES.clear();
  FILE_HASHES.set(key, digest);
  return digest;
}

export const sha256OfFile = (path: string): string => fileHash(path, statSync(path));

export const pathsUnder = (dir: string): string[] =>
  [
    ...new Bun.Glob("**").scanSync({ cwd: dir, dot: true, onlyFiles: false, followSymlinks: false }),
  ].toSorted();

export const statEntries = (dir: string) =>
  pathsUnder(dir).map((path) => {
    const full = join(dir, path);
    return { path, full, stat: lstatSync(full) };
  });

export const stampOf = (entries: ReturnType<typeof statEntries>): string =>
  sha256(
    entries
      .map(
        ({ path, stat }) =>
          `${path}\0${String(stat.size)}\0${String(stat.mtimeMs)}\0${String(stat.ctimeMs)}\0${String(stat.mode)}\0${String(stat.ino)}`,
      )
      .join("\0\0"),
  );

export const entryContent = ({ path, full, stat }: ReturnType<typeof statEntries>[number]) => ({
  path,
  mode: stat.mode,
  content: stat.isSymbolicLink() ? readlinkSync(full) : stat.isFile() ? fileHash(full, stat) : null,
});

export const treeContent = (dir: string): { path: string; mode: number; content: string | null }[] =>
  statEntries(dir).map(entryContent);

export const treeStamp = (real: string): string => stampOf(statEntries(real));
