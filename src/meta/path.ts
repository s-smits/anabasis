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
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value) && !value.includes("..");
}

const ENV_FILE = /(?:^|\/)\.env(?:\.|$)/u;
const ENV_TEMPLATE = /(?:^|\/)\.env\.(?:[\w-]+\.)?(?:example|sample|template|dist)$/u;
export const isPrivateEnvPath = (path: string): boolean => ENV_FILE.test(path) && !ENV_TEMPLATE.test(path);
