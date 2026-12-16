export function isSafePathSegment(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value) && !value.includes("..");
}

const ENV_FILE = /(?:^|\/)\.env(?:\.|$)/u;
const ENV_TEMPLATE = /(?:^|\/)\.env\.(?:[\w-]+\.)?(?:example|sample|template|dist)$/u;
export const isPrivateEnvPath = (path: string): boolean => ENV_FILE.test(path) && !ENV_TEMPLATE.test(path);
