import { lstatSync, readdirSync, readlinkSync, realpathSync } from "./filesystem.ts";
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "./path.ts";

export function containsPath(path: string, root: string): boolean {
  if (path === root) return true;
  if (root === sep) return path.startsWith(sep);
  const boundary = root.endsWith(sep) ? root : `${root}${sep}`;
  return path.startsWith(boundary);
}

export function posixContainsPath(path: string, root: string): boolean {
  if (path === root) return true;
  if (root === "/") return path.startsWith("/");
  const boundary = root.endsWith("/") ? root : `${root}/`;
  return path.startsWith(boundary);
}

export function assertContainedNoSymlink(root: string, target: string): string {
  const absRoot = resolve(root);
  const absTarget = resolve(target);
  if (!containsPath(absTarget, absRoot)) {
    throw new Error(`${target} lies outside ${root}`);
  }
  const rel = relative(absRoot, absTarget);
  let cur = absRoot;
  for (const part of rel === "" ? [] : rel.split(sep)) {
    cur = join(cur, part);
    const stat = lstatSync(cur, { throwIfNoEntry: false });
    if (stat === undefined) break;
    if (stat.isSymbolicLink()) {
      throw new Error(`${cur} must not be a symbolic link`);
    }
  }
  const rootStat = lstatSync(absRoot, { throwIfNoEntry: false });
  if (
    rootStat !== undefined &&
    lstatSync(absTarget, { throwIfNoEntry: false }) !== undefined &&
    !containsPath(realpathSync(absTarget), realpathSync(absRoot))
  ) {
    throw new Error(`${target} resolves outside ${root}`);
  }
  return absTarget;
}

export function isContainedRegularFile(root: string, file: string): boolean {
  try {
    const abs = assertContainedNoSymlink(root, file);
    const stat = lstatSync(abs, { throwIfNoEntry: false });
    return stat !== undefined && !stat.isSymbolicLink() && stat.isFile();
  } catch {
    return false;
  }
}

export function isContainedRealDir(root: string, dir: string): boolean {
  try {
    const abs = assertContainedNoSymlink(root, dir);
    const stat = lstatSync(abs, { throwIfNoEntry: false });
    return stat !== undefined && !stat.isSymbolicLink() && stat.isDirectory();
  } catch {
    return false;
  }
}

export function hasSymlinkInTree(dir: string): boolean {
  const root = lstatSync(dir, { throwIfNoEntry: false });
  if (root === undefined) return false;
  if (root.isSymbolicLink()) return true;
  if (!root.isDirectory()) return false;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) return true;
    if (entry.isDirectory() && hasSymlinkInTree(join(dir, entry.name))) return true;
  }
  return false;
}

function symlinkEscapesRoot(absRoot: string, cur: string, full: string): boolean {
  const target = readlinkSync(full);
  const rel = normalize(join(relative(absRoot, cur), target));
  if (isAbsolute(target) || rel === ".." || rel.startsWith(`..${sep}`)) return true;
  if (lstatSync(resolve(dirname(full), target), { throwIfNoEntry: false }) === undefined) return false;
  try {
    return !containsPath(realpathSync(full), absRoot);
  } catch {
    return true;
  }
}

export function hasEscapingSymlinkInTree(dir: string): boolean {
  const root = lstatSync(dir, { throwIfNoEntry: false });
  if (root === undefined) return false;
  if (root.isSymbolicLink() || !root.isDirectory()) return true;
  const absRoot = realpathSync(dir);
  const walk = (cur: string): boolean => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      if (entry.isSymbolicLink() && symlinkEscapesRoot(absRoot, cur, full)) return true;
      if (!entry.isSymbolicLink() && entry.isDirectory() && walk(full)) return true;
    }
    return false;
  };
  return walk(absRoot);
}
