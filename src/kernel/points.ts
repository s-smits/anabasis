import { asArray, asRecord, isRecord, isString, type JsonValue } from "../meta/json-shape.ts";
import { safePaths } from "./answer-files.ts";
import DELIVERY_CHECK_PY from "./delivery-check.py" with { type: "text" };

export interface RubricPoint {
  readonly point: string;
  readonly shown: string;
  readonly source: string;
  readonly weight: 1 | 2;
}

export const POINTS = { least: 3, most: 12, characters: 400 } as const;
export const DELIVERY_CHECK_ID = "check-deliverables";
export { DELIVERY_CHECK_PY };
export const isHostDeliveryCheck = (source: string): boolean => source.trim() === DELIVERY_CHECK_PY.trim();

export function deliverablesFault(hidden: JsonValue): string | null {
  const given = asArray(asRecord(hidden)?.deliverables);
  if (given.length === 0) {
    return "`hidden.deliverables` must list at least one required relative file path";
  }
  const seen = new Set<string>();
  for (const entry of given) {
    if (!isString(entry)) return "`hidden.deliverables` must hold relative file paths as strings";
    const path = entry.trim();
    if (!safePaths([path]) || /[\r\n]/u.test(path)) {
      return `\`hidden.deliverables\` contains an invalid relative path: ${entry}`;
    }
    if (seen.has(path)) return `\`hidden.deliverables\` lists ${path} twice`;
    seen.add(path);
  }
  return null;
}

export const rubricPoints = (hidden: JsonValue): RubricPoint[] =>
  asArray(asRecord(hidden)?.points).flatMap((each) => {
    const { point, shown, source, weight = 1 } = asRecord(each) ?? {};
    const whole = [point, shown, source].every((part) => isString(part) && part.trim() !== "");
    // SAFETY: every part was just checked to be text.
    return whole && (weight === 1 || weight === 2) ? [{ point, shown, source, weight } as RubricPoint] : [];
  });

export function pointsFault(hidden: JsonValue): string | null {
  const given = asArray(asRecord(hidden)?.points);
  const points = rubricPoints(hidden);
  const form = "`{ point, shown, source, weight }`, with weight 1 or 2";
  if (given.length < POINTS.least || given.length > POINTS.most)
    return `\`hidden.points\` holds ${String(given.length)} points, and a marker needs ${String(POINTS.least)} to ${String(POINTS.most)}, each ${form}`;
  if (points.length < given.length) return `every entry of \`hidden.points\` is ${form}`;
  if (points.some(({ point, shown }) => Math.max(point.length, shown.length) > POINTS.characters))
    return `a point and what shows it take at most ${String(POINTS.characters)} characters each`;
  if (new Set(points.map(({ point }) => point.trim().toLowerCase())).size < points.length)
    return "`hidden.points` names one point twice";
  return null;
}

export const withoutPoints = (hidden: JsonValue): JsonValue =>
  isRecord(hidden) ? Object.fromEntries(Object.entries(hidden).filter(([key]) => key !== "points")) : hidden;

export function shareMet(points: readonly RubricPoint[], met: ReadonlySet<number>): number {
  const worth = (list: readonly RubricPoint[]) => list.reduce((sum, { weight }) => sum + weight, 0);
  return worth(points.filter((_, at) => met.has(at + 1))) / worth(points);
}
