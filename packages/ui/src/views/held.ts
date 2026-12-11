import { useState } from "react";
import { useWaited } from "../waited.ts";

interface Held<View> {
  readonly view: View | null;
  readonly stale: boolean;
  readonly slow: boolean;
}

export function useHeld<View>(asked: string | null, ready: View | null): Held<View> {
  const [last, setLast] = useState<View | null>(ready);
  const kept = asked === null ? null : (ready ?? last);
  if (kept !== last) setLast(kept);
  const slow = useWaited(asked !== null && ready === null ? asked : null);
  if (asked === null) return { view: null, stale: false, slow: false };
  if (ready !== null) return { view: ready, stale: false, slow: false };
  return { view: last, stale: last !== null, slow };
}
