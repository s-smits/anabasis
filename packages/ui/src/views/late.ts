import { useWaited } from "../waited.ts";
import type { Live } from "../live.ts";

export function useLate(live: Pick<Live<unknown>, "current" | "error"> | null): boolean {
  const running = live !== null && !live.current && live.error === null;
  return useWaited(running ? "read" : null);
}
