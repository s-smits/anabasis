import { useMountEffect } from "./mount.ts";
import { changedRoute, searchOf } from "./route.ts";
import type { Navigation } from "./route.ts";

interface RouteTarget {
  readonly project: string | null;
  readonly campaign: string | null;
  readonly navigation: Navigation;
}

export function canonicalRouteSearch({ project, campaign, navigation }: RouteTarget): string | null {
  const canonical = searchOf(changedRoute(navigation.route, { project, campaign }));
  const now = "location" in globalThis ? globalThis.location.search : canonical;
  return canonical === now ? null : `${now} ${canonical}`;
}

export function SyncRouteUrl({ project, campaign, navigation }: RouteTarget): null {
  useMountEffect(() => navigation.replace({ project, campaign }));
  return null;
}
