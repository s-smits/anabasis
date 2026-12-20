import { isString } from "./json-shape.ts";

export { parseArgs, type ParseArgsOptionsConfig } from "node:util";

export const runtimeProcess = globalThis.process;

export type RuntimePlatform = typeof runtimeProcess.platform;

export function processAnswers(pid: number): boolean {
  try {
    runtimeProcess.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function warn(text: string): void {
  const coloured = runtimeProcess.stderr.isTTY && (runtimeProcess.env.NO_COLOR ?? "") === "";
  console.warn(coloured ? `\u001B[33m${text}\u001B[39m` : text);
}

export const capturedExecPath = runtimeProcess.execPath;
export const capturedSpawn = Bun.spawn;

export function errorCode(cause: unknown): string | undefined {
  return cause instanceof Error && "code" in cause && isString(cause.code) ? cause.code : undefined;
}

export function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function asError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(errorMessage(cause));
}

declare global {
  interface ObjectConstructor {
    // oxlint-disable-next-line typescript/method-signature-style -- an overload merged into the library's `ObjectConstructor`, which a property would redeclare
    create(o: null): Record<never, never>;
  }
}
