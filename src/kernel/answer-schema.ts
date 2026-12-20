import type { TSchema } from "typebox";
import { Compile } from "typebox/compile";
import { asRecord, isString, type JsonValue } from "../meta/json-shape.ts";
import { errorMessage } from "../meta/runtime-values.ts";
import type { Contract } from "./contract.ts";

const COMPILED = new WeakMap<object, ReturnType<typeof Compile>>();

function answerSchema(answerFormat: Contract["answerFormat"]): TSchema {
  if (!isString(asRecord(answerFormat)?.type)) {
    throw new Error("the contract's answer format is not a JSON Schema with a type");
  }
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
