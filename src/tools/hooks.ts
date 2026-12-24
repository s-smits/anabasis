import type { Context } from "@earendil-works/chord/context";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { AgentTool } from "../agent/session.ts";
import { BEFORE_SUBMIT_NUDGE_PREFIX, DELIVERABLES } from "../kernel/answer-files.ts";
import { installedHooks } from "../harness/programs.ts";
import { HOOK_NAMES, type HookName, HOOKS } from "../meta/bundle-layout.ts";
import { sha256OfFile, statEntries } from "../meta/digest.ts";
import { mkdirSync, replaceFile } from "../meta/filesystem.ts";
import { capturedJsonStringify } from "../meta/json-runtime.ts";
import { asRecord, type JsonObject, numberOf } from "../meta/json-shape.ts";
import { join } from "../meta/path.ts";
import { boundText, plural } from "../meta/text.ts";
import { shellQuote } from "../sandbox/isolation.ts";
import { text, withLine } from "./answer.ts";
import { reserveSeconds, type SolveClock, usedSeconds } from "./command.ts";

const HELD = 16_384;
const NAMED_CHANGES = 100;
const TIMEOUTS_ALLOWED = 2;
const LAST_FINDING_STATUS = 125;
const UNWATCHED = /(?:^|\/)(?:\.[^/]*|node_modules|__pycache__)(?:\/|$)/u;

interface HookSeat {
  readonly env: Pick<ExecutionEnv, "exec">;
  readonly toolTree: string | null;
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

function workIn(home: string): ReadonlyMap<string, string> {
  try {
    return new Map(
      statEntries(home).flatMap(({ path, stat }) =>
        stat.isFile() && !UNWATCHED.test(path)
          ? [[path, `${String(stat.size)} ${String(stat.mtimeMs)} ${String(stat.ino)}`] as const]
          : [],
      ),
    );
  } catch {
    return new Map();
  }
}

export function solveHooks({ env, toolTree, home, staged, clock, turnsLeft, prefix }: HookSeat) {
  const figures: Partial<Record<HookName, { ran: number; spoke: number; failed: number; seconds: number }>> =
    {};
  const inputs = toolTree === null ? "" : inputsClause(home, staged);
  const installed = new Set(toolTree === null ? [] : installedHooks(toolTree));
  const heard = new Set<string>();
  let seen: ReadonlyMap<string, string> | undefined;
  let timeouts = 0;
  let paused = false;

  const run = async (name: HookName, context: Context, about: JsonObject = {}): Promise<string | null> => {
    const { seconds, bytes } = HOOKS[name];
    const left = clock.seconds - usedSeconds(clock) - reserveSeconds(clock.seconds);
    if (!installed.has(name) || left <= seconds) return null;
    const began = performance.now();
    let said = "";
    const command = `${inputs}"$ANA_TOOLCHAIN/hooks/${name}" ${shellQuote(capturedJsonStringify(about))}`;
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
    if (name === "after_command" && ran?.ok === false && ran.error.code === "timeout") timeouts += 1;
    const found =
      name === "before_submit" && status !== 0 && status !== null && status <= LAST_FINDING_STATUS;
    const { shown } = boundText(found || (status === 0 && name !== "before_submit") ? said : "", bytes);
    const failed = status !== 0 && (!found || shown === "");
    const speaks = shown !== "" && (name === "before_submit" || !heard.has(shown));
    figures[name] ??= { ran: 0, spoke: 0, failed: 0, seconds: 0 };
    const own = figures[name];
    own.ran += 1;
    own.spoke += Number(speaks);
    own.failed += Number(failed);
    own.seconds += (performance.now() - began) / 1000;
    heard.add(shown);
    return speaks ? shown : null;
  };

  return {
    start: (context: Context) => run("start", context),
    watched: (tool: AgentTool): AgentTool =>
      tool.name === "read" || !installed.has("after_command")
        ? tool
        : {
            ...tool,
            execute: async (args, api, context) => {
              seen ??= workIn(home);
              const before = seen;
              const result = await tool.execute(args, api, context);
              if (result.isError === true || timeouts >= TIMEOUTS_ALLOWED) return result;
              seen = workIn(home);
              const changed = [...seen].flatMap(([path, stamp]) =>
                before.get(path) === stamp ? [] : [path],
              );
              if (changed.length === 0) return result;
              const about = { tool: tool.name, changed: changed.slice(0, NAMED_CHANGES) };
              const note = await run("after_command", context, about);
              seen = workIn(home);
              return note === null ? result : withLine(result, api, `[after_command] ${note}`);
            },
          },
    beforeSubmit: async (context: Context): Promise<ToolExecutionResult | null> => {
      if (paused || turnsLeft() <= 1) return null;
      const note = await run("before_submit", context);
      if (context.abortSignal?.aborted === true) throw new Error("The solve was cancelled.");
      if (note === null) return null;
      paused = true;
      return text(
        `${BEFORE_SUBMIT_NUDGE_PREFIX}:\n${note}\nThis check pauses you once. Mend what is really wrong, keep what is sound and call submit again.`,
      );
    },
    figures: (): JsonObject | undefined => (Object.keys(figures).length === 0 ? undefined : { ...figures }),
  };
}

export function hookText(ends: readonly (JsonObject | null | undefined)[]): string {
  const told = HOOK_NAMES.flatMap((name) => {
    const rows = ends
      .map((end) => asRecord(asRecord(end?.hooks)?.[name]))
      .filter((row): row is JsonObject => row !== null);
    if (rows.length === 0) return [];
    const sum = (field: string) => rows.reduce((total, row) => total + numberOf(row[field]), 0);
    const where = ends.length === 1 ? "" : ` in ${String(rows.length)} of ${String(ends.length)} solves`;
    return [
      `${name} ran ${plural(sum("ran"), "time")}${where}, spoke ${String(sum("spoke"))}, failed ${String(sum("failed"))}, ${sum("seconds").toFixed(1)} s in all`,
    ];
  });
  return told.length === 0 ? "" : `Hooks: ${told.join("; ")}.`;
}
