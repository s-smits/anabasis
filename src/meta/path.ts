import { sep } from "node:path";

// oxlint-disable-next-line import/no-default-export -- `node:path`'s default export, re-exported so a default import has its one route through src/meta (`ana/require-meta-runtime-import`)
export { default } from "node:path";
export {
  basename,
  delimiter,
  dirname,
  extname,
  isAbsolute,
  join,
  normalize,
  parse,
  posix,
  relative,
  resolve,
  sep,
} from "node:path";

export function isSafePathSegment(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) && !value.includes("..");
}

function hasRoot(path: string, root: string, slash: string): boolean {
  if (path === root) return true;
  if (root === slash) return path.startsWith(slash);
  return path.startsWith(root.endsWith(slash) ? root : `${root}${slash}`);
}

export const containsPath = (path: string, root: string): boolean => hasRoot(path, root, sep);
export const posixContainsPath = (path: string, root: string): boolean => hasRoot(path, root, "/");
