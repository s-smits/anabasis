import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { type CampaignReading, TOKEN_PARAMETER } from "./models.ts";
import { keysIf } from "../../../src/meta/optional-key.ts";
import { hasText } from "../../../src/meta/text.ts";

export type Pane = "campaign" | "moves" | "tasks" | "log";

export interface Route {
  readonly project: string | null;
  readonly campaign: string | null;
  readonly pane: Pane;
  readonly move: number | null;
  readonly solve: string | null;
  readonly task: string | null;
  readonly harness: string | null;
  readonly file: string | null;
  readonly diff: string | null;
  readonly event: number | null;
  readonly token: string | null;
}

export type RouteChange = Partial<Route>;

export interface Navigation {
  readonly route: Route;
  readonly push: (change: RouteChange) => void;
  readonly replace: (change: RouteChange) => void;
}

export interface PaneProps {
  readonly reading: CampaignReading;
  readonly navigation: Navigation;
}

export const PANES: readonly Pane[] = ["campaign", "moves", "tasks", "log"];

const KEYS = [
  "project",
  "campaign",
  "pane",
  "move",
  "solve",
  "task",
  "harness",
  "file",
  "diff",
  "event",
  TOKEN_PARAMETER,
] as const;

const INSIDE_PANE = {
  move: null,
  solve: null,
  task: null,
  file: null,
  diff: null,
  event: null,
} as const satisfies RouteChange;

const INSIDE_CAMPAIGN = {
  move: null,
  solve: null,
  task: null,
  harness: null,
  file: null,
  diff: null,
  event: null,
} as const satisfies RouteChange;

const OVER_VIEW: readonly string[] = [
  TOKEN_PARAMETER,
  "move",
  "solve",
  "task",
  "harness",
  "file",
  "diff",
  "event",
];

const listeners = new Set<() => void>();

export function kept(key: string, value: string | null): string | null {
  try {
    if (value === null) return globalThis.localStorage.getItem(key);
    globalThis.localStorage.setItem(key, value);
  } catch {
    // A page rendered without a window, or a browser that keeps no storage, reads the URL alone.
  }
  return value;
}

export function useKept<T>(
  key: string,
  initial: T,
  scope: "view" | "every-view" = "view",
): readonly [T, React.Dispatch<React.SetStateAction<T>>] {
  const [stored] = useState(() => {
    try {
      const query = new URLSearchParams(globalThis.location.search);
      for (const each of OVER_VIEW) query.delete(each);
      return `ana.view.${scope === "every-view" ? "" : query.toString()}.${key}`;
    } catch {
      return null;
    }
  });
  const [value, setValue] = useState<T>(() => {
    try {
      const held = stored === null ? null : globalThis.sessionStorage.getItem(stored);
      // SAFETY: only this hook writes under `stored`, from a value of the same `T`.
      return held === null ? initial : (JSON.parse(held) as T);
    } catch {
      return initial;
    }
  });
  try {
    if (stored !== null) globalThis.sessionStorage.setItem(stored, JSON.stringify(value));
  } catch {
    // Closed or full storage keeps nothing, and the view still works.
  }
  return [value, setValue] as const;
}

export function routeOf(search: string): Route {
  const query = new URLSearchParams(search);
  const named = (key: (typeof KEYS)[number]) => {
    const value = query.get(key);
    return hasText(value) ? value : null;
  };
  const place = (key: "move" | "event") => {
    const value = Number(named(key) ?? Number.NaN);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  };
  const pane = PANES.find((each) => each === query.get("pane")) ?? "campaign";
  return {
    project: named("project"),
    campaign: named("project") === null ? kept("ana.campaign", named("campaign")) : named("campaign"),
    pane,
    move: place("move"),
    solve: named("solve"),
    task: named("task"),
    harness: named("harness"),
    file: named("file"),
    diff: named("diff"),
    event: place("event"),
    token: kept("ana.token", named(TOKEN_PARAMETER)),
  };
}

export function searchOf(route: Route): string {
  const query = new URLSearchParams();
  const shown: Route = { ...route, project: route.campaign === null ? route.project : null };
  for (const key of KEYS) {
    const pane = shown.pane === "campaign" ? null : shown.pane;
    const value = key === "pane" ? pane : shown[key];
    if (value !== null) query.set(key, String(value));
  }
  const written = query.toString();
  return written === "" ? "" : `?${written}`;
}

export function changedRoute(route: Route, change: RouteChange): Route {
  const projectMoved = change.project !== undefined && change.project !== route.project;
  const campaignMoved = change.campaign === undefined ? projectMoved : change.campaign !== route.campaign;
  const paneMoved = change.pane !== undefined && change.pane !== route.pane;
  return {
    ...route,
    ...keysIf(projectMoved, () => ({ campaign: null })),
    ...keysIf(campaignMoved, () => INSIDE_CAMPAIGN),
    ...keysIf(paneMoved, () => INSIDE_PANE),
    ...change,
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  globalThis.addEventListener("popstate", listener);
  return () => {
    listeners.delete(listener);
    globalThis.removeEventListener("popstate", listener);
  };
}

function navigate(change: RouteChange, entry: "push" | "replace"): void {
  const next = searchOf(changedRoute(routeOf(globalThis.location.search), change));
  if (next === globalThis.location.search) return;
  const url = `${globalThis.location.pathname}${next}${globalThis.location.hash}`;
  if (entry === "push") globalThis.history.pushState(null, "", url);
  else globalThis.history.replaceState(null, "", url);
  for (const listener of listeners) listener();
}

export function useRoute(): Navigation {
  const search = useSyncExternalStore(
    subscribe,
    () => globalThis.location.search,
    () => "",
  );
  const route = useMemo(() => routeOf(search), [search]);
  const push = useCallback((change: RouteChange) => navigate(change, "push"), []);
  const replace = useCallback((change: RouteChange) => navigate(change, "replace"), []);
  return useMemo(() => ({ route, push, replace }), [route, push, replace]);
}
