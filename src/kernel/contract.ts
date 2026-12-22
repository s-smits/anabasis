import type { TSchema } from "typebox";
import { Compile } from "typebox/compile";
import {
  asArray,
  asRecord,
  isNumber,
  isString,
  type JsonValue,
  keyIfDefined,
  textOf,
} from "../meta/json-shape.ts";
import { hashJsonValue } from "../meta/digest.ts";
import { errorMessage } from "../meta/process.ts";

const RUBRIC_ITEM_ID = /^[a-z][a-z0-9-]*$/u;

interface Rule {
  readonly id: string;
  readonly statement: string;
}

export type RubricItem =
  | { readonly id: string; readonly weight: number; readonly kind?: "code" }
  | { readonly id: string; readonly weight?: number; readonly kind: "judge"; readonly criterion: string };

export interface Objective {
  readonly quantity: string;
  readonly direction: "lower" | "higher";
  readonly scale?: "unit";
  readonly scalarTieBreak?: true;
  readonly items?: readonly RubricItem[];
}

export interface Contract {
  readonly answerFormat?: JsonValue;
  readonly objective?: Objective;
  readonly conventions: string;
  readonly rules: readonly Rule[];
  readonly scope: string;
}

export const isWorkspaceContract = (contract: Pick<Contract, "answerFormat">): boolean =>
  contract.answerFormat === undefined;

export const CRITERION = { least: 20, most: 220, perContract: 1 };
const RESERVED_RUBRIC_IDS = new Set(["holistic", "objective"]);

export const hasJudge = (objective: Objective | undefined): boolean =>
  (objective?.items ?? []).some(({ kind }) => kind === "judge");

export function codeObjective(objective: Objective | undefined): Objective | undefined {
  if (objective?.items === undefined) return objective;
  const { items } = objective;
  const code = items.filter(({ kind }) => kind !== "judge");
  if (code.length === 0)
    return objective.scalarTieBreak
      ? { quantity: objective.quantity, direction: objective.direction }
      : undefined;
  return code.length === items.length ? objective : { ...objective, items: code };
}

export const POINTS = { least: 2, most: 6, shortest: 20, longest: 400 };

export const judgePoints = (hidden: JsonValue): readonly string[] =>
  asArray(asRecord(hidden)?.judge_points).filter(isString);

export function pointsFault(objective: Objective | undefined, hidden: JsonValue): string | null {
  if (!hasJudge(objective)) return null;
  const given = asArray(asRecord(hidden)?.judge_points);
  const sound =
    given.length >= POINTS.least &&
    given.length <= POINTS.most &&
    new Set(given.map((point) => (isString(point) ? point.trim() : point))).size === given.length &&
    given.every((point) => {
      const length = isString(point) && !/[\r\n]/u.test(point) ? point.trim().length : 0;
      return length >= POINTS.shortest && length <= POINTS.longest;
    });
  return sound
    ? null
    : `a judged task needs hidden.judge_points: ${String(POINTS.least)} to ${String(POINTS.most)} different single-line strings of ${String(POINTS.shortest)} to ${String(POINTS.longest)} characters`;
}

function criterionFault(text: unknown): string | null {
  if (!isString(text)) return "requires a criterion";
  if (text.includes("\n")) return "states its criterion on one line";
  const { length } = text.trim();
  return length < CRITERION.least || length > CRITERION.most
    ? `states its criterion in ${String(CRITERION.least)} to ${String(CRITERION.most)} characters`
    : null;
}

export function rubricFaults(objective: Objective | undefined, checkIds: readonly string[] = []): string[] {
  if (!objective) return [];
  const { items, scalarTieBreak, direction, scale } = objective;
  if (scalarTieBreak && (scale !== undefined || items?.length !== 1 || items[0]?.kind !== "judge"))
    return ["a scalar tie-break requires one judged criterion and the original numerical scale"];
  if (items === undefined) return [];
  if (items.length === 0) return ["objective.items must contain at least one item when declared"];
  const faults: string[] = [];
  if (!scalarTieBreak && direction !== "higher")
    faults.push(
      'objective.items requires direction "higher" except with scalarTieBreak and a scalar objective',
    );
  if (!scalarTieBreak && scale !== "unit") faults.push('objective.items requires scale "unit"');
  const seen = new Set<string>();
  for (const item of items) {
    if (
      !isString(item.id) ||
      !RUBRIC_ITEM_ID.test(item.id) ||
      Object.hasOwn(Object.prototype, item.id) ||
      RESERVED_RUBRIC_IDS.has(item.id)
    ) {
      faults.push(`objective.items names an invalid item ${textOf(item.id)}`);
      continue;
    }
    if (seen.has(item.id)) faults.push(`objective.items names ${item.id} twice`);
    if (checkIds.includes(item.id)) faults.push(`objective.items.${item.id} shares its id with a check`);
    seen.add(item.id);
    if (
      (item.kind !== "judge" || item.weight !== undefined) &&
      (!isNumber(item.weight) || !Number.isFinite(item.weight) || item.weight <= 0)
    ) {
      faults.push(`objective.items.${item.id} requires a positive finite weight`);
    }
    const kind: unknown = item.kind;
    if (kind !== undefined && kind !== "code" && kind !== "judge") {
      faults.push(`objective.items.${item.id} is of kind code or judge`);
    }
    const criterion = item.kind === "judge" ? criterionFault(item.criterion) : null;
    if (criterion !== null) faults.push(`objective.items.${item.id} ${criterion}`);
  }
  const judged = items.filter(({ kind }) => kind === "judge");
  if (judged.length > CRITERION.perContract) {
    faults.push(`objective.items holds at most ${String(CRITERION.perContract)} judged items`);
  }
  return faults;
}

export function objectiveLine(objective: Objective, reader: "exam" | "build" = "build"): string {
  const { quantity, direction, items, scalarTieBreak } = objective;
  const base = `Of two valid answers to one task, the one with the ${direction} ${quantity} is the better; a valid answer beats any invalid one, whatever its measure.`;
  if (items === undefined || items.length === 0) return base;
  const hasCode = codeObjective(objective) !== undefined;
  const listed = items
    .map((item) =>
      item.kind === "judge"
        ? `${item.id} (judged by a model${hasCode ? " on code ties" : ""}${reader === "exam" ? `: ${item.criterion}` : ""})`
        : `${item.id} (${String(item.weight)})`,
    )
    .join(", ");
  if (scalarTieBreak) return `${base} ${listed}.`;
  return hasCode
    ? `${base} Code scores on [0, 1] use the weights shown. ${listed}.`
    : `A valid answer beats any invalid one. Compare valid answers on ${quantity} using ${listed}.`;
}

const COMPILED = new WeakMap<object, ReturnType<typeof Compile>>();

function answerSchema(answerFormat: Contract["answerFormat"]): TSchema {
  if (!isString(asRecord(answerFormat)?.type))
    throw new Error("the contract's answer format is not a JSON Schema with a type");
  // SAFETY: a JSON Schema, which TypeBox's checker reads as it does its own.
  return answerFormat as TSchema;
}

export function answerFormatFault(answerFormat: Contract["answerFormat"], answer: JsonValue): string | null {
  if (answerFormat === undefined) return null;
  const schema = answerSchema(answerFormat);
  try {
    let format = COMPILED.get(schema);
    if (format === undefined) {
      format = Compile(schema);
      COMPILED.set(schema, format);
    }
    if (format.Check(answer)) return null;
    return format
      .Errors(answer)
      .map((fault) => `${fault.instancePath || "/"}: ${fault.message}`)
      .join("; ");
  } catch (error) {
    return errorMessage(error);
  }
}

function validateContractIdentity(contract: Contract): void {
  if (contract.answerFormat !== undefined) answerSchema(contract.answerFormat);
  const ids = contract.rules.map((rule) => rule.id);
  const twice = ids.find((id, index) => ids.indexOf(id) !== index);
  if (twice !== undefined) throw new Error(`the contract names rule ${twice} twice`);
}

export function contractHash(contract: Contract): string {
  validateContractIdentity(contract);
  return hashJsonValue(contract);
}

export const publicObjective = ({ items, ...objective }: Objective) => ({
  ...objective,
  ...keyIfDefined(
    "items",
    items?.map(({ id, kind, weight }) => ({
      id,
      ...keyIfDefined("kind", kind),
      ...keyIfDefined("weight", weight),
    })),
  ),
});

export const publicContract = ({ objective, ...contract }: Contract) => ({
  ...contract,
  ...keyIfDefined("objective", objective === undefined ? undefined : publicObjective(objective)),
});

export const publicContractHash = (contract: Contract): string => {
  validateContractIdentity(contract);
  return hashJsonValue(publicContract(contract));
};
