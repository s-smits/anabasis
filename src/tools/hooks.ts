import type { Context } from "@earendil-works/chord/context";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { BEFORE_SUBMIT_NUDGE_PREFIX, DELIVERABLES } from "../kernel/answer-files.ts";
import { SUBMIT_HOOK } from "../meta/bundle-layout.ts";
import { sha256OfFile, statEntries } from "../meta/digest.ts";
import { mkdirSync, replaceFile } from "../meta/filesystem.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { asRecord, type JsonObject, numberOf } from "../meta/json-shape.ts";
import { join } from "../meta/path.ts";
import { boundText, plural } from "../meta/text.ts";
import { shellQuote } from "../sandbox/isolation.ts";
import { text } from "./answer.ts";
import { reserveSeconds, type SolveClock, usedSeconds } from "./command.ts";

const HELD = 16_384;
const LAST_FINDING_STATUS = 125;

interface HookSeat {
  readonly env: Pick<ExecutionEnv, "exec">;
  readonly installed: boolean;
  readonly home: string;
  readonly staged: string;
  readonly clock: SolveClock;
  readonly turnsLeft: () => number;
  readonly prefix?: string | undefined;
}

function inputsClause(home: string, staged: string): string {
  try {
    const files = statEntries(home).filter(
      ({ path, stat }) => !stat.isDirectory() && !/^\.git(?:\/|$)/u.test(path),
    );
    const size = files.reduce((total, { stat }) => total + stat.size, 0);
    if (size > DELIVERABLES.bytes || !files.every(({ stat }) => stat.isFile())) return "";
    const manifest = join(staged, "inputs.json");
    mkdirSync(staged, { recursive: true });
    replaceFile(
      manifest,
      capturedJsonStringify(Object.fromEntries(files.map(({ path, full }) => [path, sha256OfFile(full)]))),
    );
    return `ANA_INPUTS=${shellQuote(manifest)} `;
  } catch {
    return "";
  }
}

export function submitHook({ env, installed, home, staged, clock, turnsLeft, prefix }: HookSeat) {
  const { path, seconds, bytes } = SUBMIT_HOOK;
  const inputs = installed ? inputsClause(home, staged) : "";
  let figures: JsonObject | undefined;
  let paused = false;
  return {
    beforeSubmit: async (context: Context): Promise<ToolExecutionResult | null> => {
      const left = clock.seconds - usedSeconds(clock) - reserveSeconds(clock.seconds);
      if (!installed || paused || turnsLeft() <= 1 || left <= seconds) return null;
      const began = performance.now();
      let said = "";
      const command = `${inputs}"$ANA_TOOLCHAIN/${path}" '{}'`;
      const ran = await env
        .exec(
          prefix === undefined ? command : `${prefix}\n${command}`,
          {
            timeout: seconds,
            onOutput: (chunk, _context, info) => {
              if (info.stream !== "stderr") said = (said + chunk).slice(0, HELD);
            },
          },
          context,
        )
        .catch(() => null);
      const status = ran?.ok === true ? ran.value.exitCode : null;
      const found = status !== null && status > 0 && status <= LAST_FINDING_STATUS;
      const { shown } = boundText(found ? said : "", bytes);
      paused = shown !== "";
      const before = asRecord(figures?.before_submit);
      figures = {
        before_submit: {
          ran: numberOf(before?.ran) + 1,
          spoke: Number(paused),
          failed: numberOf(before?.failed) + Number(status !== 0 && !paused),
          seconds: numberOf(before?.seconds) + (performance.now() - began) / 1000,
        },
      };
      if (context.abortSignal?.aborted === true) throw new Error("The solve was cancelled.");
      return paused
        ? text(
            `${BEFORE_SUBMIT_NUDGE_PREFIX}:\n${shown}\nThis check pauses you once. Mend what is really wrong, keep what is sound and call submit again.`,
          )
        : null;
    },
    figures: (): JsonObject | undefined => figures,
  };
}

export function hookText(ends: readonly (JsonObject | null | undefined)[]): string {
  const names = [...new Set(ends.flatMap((end) => Object.keys(asRecord(end?.hooks) ?? {})))];
  const told = names.map((name) => {
    const rows = ends
      .map((end) => asRecord(asRecord(end?.hooks)?.[name]))
      .filter((row): row is JsonObject => row !== null);
    const sum = (field: string) => rows.reduce((total, row) => total + numberOf(row[field]), 0);
    const where = ends.length === 1 ? "" : ` in ${String(rows.length)} of ${String(ends.length)} solves`;
    return `${name} ran ${plural(sum("ran"), "time")}${where}, spoke ${String(sum("spoke"))}, failed ${String(sum("failed"))}, ${sum("seconds").toFixed(1)} s in all`;
  });
  return told.length === 0 ? "" : `Hooks: ${told.join("; ")}.`;
}
