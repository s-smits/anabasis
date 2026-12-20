import { useCallback, useState, useSyncExternalStore } from "react";
import type { Live } from "./live.ts";

const PATIENCE_MS = 400;

export function useWaited(on: string | null): boolean {
  const [clock] = useState<{ due: string | null }>(() => ({ due: null }));
  const subscribe = useCallback(
    (notify: () => void) => {
      clock.due = null;
      if (on === null) return () => undefined;
      const timer = setTimeout(() => {
        clock.due = on;
        notify();
      }, PATIENCE_MS);
      return () => clearTimeout(timer);
    },
    [clock, on],
  );
  const read = () => clock.due;
  const due = useSyncExternalStore(subscribe, read, read);
  return on !== null && due === on;
}

export const useLate = (live: Pick<Live<unknown>, "current" | "error"> | null): boolean =>
  useWaited(live !== null && !live.current && live.error === null ? "read" : null);

export function useHeld<View>(
  asked: string | null,
  ready: View | null,
): { readonly view: View | null; readonly stale: boolean; readonly slow: boolean } {
  const [last, setLast] = useState<View | null>(ready);
  const kept = asked === null ? null : (ready ?? last);
  if (kept !== last) setLast(kept);
  const slow = useWaited(asked !== null && ready === null ? asked : null);
  if (asked === null) return { view: null, stale: false, slow: false };
  if (ready !== null) return { view: ready, stale: false, slow: false };
  return { view: last, stale: last !== null, slow };
}
