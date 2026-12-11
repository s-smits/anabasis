import { useCallback, useState, useSyncExternalStore } from "react";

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
