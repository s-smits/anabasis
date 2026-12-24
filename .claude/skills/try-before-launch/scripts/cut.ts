import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { CommandArgs } from "#skills/main/cli.ts";
import { openingOf } from "#src/campaign/opening.ts";
import { inExaminerSandbox } from "#src/examiner/shell.ts";
import { eventsOf, LOG_FILE, type LogEvent, read } from "#src/kernel/log.ts";
import { type Call, callsOf, traceOf, tracesIn } from "#src/kernel/trace.ts";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { asNumber, asRecord, type JsonObject, keyIfDefined, textOf } from "#src/meta/json-shape.ts";
import { systemType, tmpdir } from "#src/meta/os.ts";
import { basename, dirname, join } from "#src/meta/path.ts";
import { hold, release, runSync, zeroExitText } from "#src/meta/subprocess.ts";
import { plural } from "#src/meta/text.ts";
import { shellQuote } from "#src/sandbox/isolation.ts";
import { BUILT_COMMAND_SCRATCH_ROOT, EXAMINER_HOMES, restoreHome } from "#src/sandbox/policy.ts";
import { sandboxedEnv } from "#src/tools/env.ts";
import { worktreesOf } from "#tools/campaign/campaign.ts";
import { seedCampaign } from "#tools/runs/manage.ts";
import { CAMPAIGNS } from "#tools/runs/registry.ts";
import { logAcross } from "#tools/runs/snapshots.ts";
import { COMMAND_FOR_SEAT, FORK_SEATS, resolveCutEvent, resumableTurns } from "./trace-forks.ts";

const EXAMINER_HOME = "examiner-home";
const REPLAYING = join(tmpdir(), "ana-cut.replaying");
const WRITES = new Set(["bash", "write"]);
const OWN_FOLDER = new RegExp(
  String.raw`/[^\s"'\x60=:]*/${basename(BUILT_COMMAND_SCRATCH_ROOT)}/[\w.-]+`,
  "gu",
);
const BOUNDARY: Readonly<Record<string, (id: string) => string>> = {
  d: (id) => `${COMMAND_FOR_SEAT.draft} --session ${id}`,
  x: (id) => `${COMMAND_FOR_SEAT.exam} --session ${id}`,
  b: () => "tools/campaign/harness-builder.ts --moves 1",
  g: (id) => `tools/campaign/checkpoint.ts --id ${id} --new latest`,
};

export function turnBefore(
  folder: string,
  events: readonly LogEvent[],
  moment: string,
  session: string | null = null,
) {
  const [, tool, nth] = /^([a-z_]+)(?:#([1-9]\d*))?$/u.exec(moment) ?? [];
  if (tool === undefined) throw new Error(`--before ${moment}: name a tool, <tool>#<n> or a session`);
  const traces = tracesIn(events);
  const calls = FORK_SEATS.flatMap((seat) => callsOf(traces, seat))
    .filter(({ id }) => session === null || id === session)
    .toSorted((a, b) => a.index - b.index);
  const uses = calls.filter((call) => call.tool === tool);
  const at = nth === undefined ? uses.length : Number(nth);
  const use = uses[at - 1];
  if (use === undefined) {
    const known = [...new Set(calls.map((call) => call.tool))].join(", ") || "none";
    throw new Error(
      `--before ${moment}: ${session ?? "the run"} made ${plural(uses.length, `${tool} call`)}; its tools are ${known}`,
    );
  }
  const reached = traceOf(events, use.seat, use.id).turns.findIndex(({ turn }) => turn === use.turn);
  const atTurn = resumableTurns(folder, events, use.id).findLast((turn) => turn <= reached);
  if (
    tool === "update_taskset" &&
    calls.some((c) => c.id === use.id && c.tool === "try_answer" && c.index < use.index)
  ) {
    throw new Error(
      `${use.id} tried answers before this ${tool}, and a resumed seat forgets their references: cut before try_answer#1 instead`,
    );
  }
  if (atTurn === undefined) {
    throw new Error(`nothing to resume before ${use.id} calls ${tool}: use --before ${use.id} instead`);
  }
  return {
    session: use.id,
    atTurn,
    use: `${tool} in ${use.id} T${String(reached + 1)} (${String(at)} of ${String(uses.length)})`,
  };
}

const memoryTight = (): boolean => {
  if (systemType() !== "Darwin") return false;
  const level = zeroExitText(runSync(["/usr/sbin/sysctl", "-n", "kern.memorystatus_vm_pressure_level"]));
  return level !== null && Number(level) > 1;
};

async function replay(
  tree: string,
  target: string,
  session: string,
  calls: readonly Call[],
  { tight, seedDir }: { readonly tight: () => boolean; readonly seedDir: string | undefined },
) {
  if (!hold(REPLAYING)) throw new Error("another cut is rebuilding a folder on this machine: wait for it");
  const scratch = mkdtempSync(join(tmpdir(), "ana-cut-"));
  const log = join(scratch, basename(target), LOG_FILE);
  mkdirSync(dirname(log));
  writeFileSync(log, "");
  const other: number[] = [];
  try {
    await inExaminerSandbox(
      { log, id: session },
      {
        repoRoot: tree,
        otherTrees: worktreesOf(tree),
        keep: join(target, EXAMINER_HOME),
        ...keyIfDefined("seedDir", seedDir),
      },
      async ({ shell }) => {
        const env = sandboxedEnv(shell);
        const here = (text: string) => text.replaceAll(OWN_FOLDER, () => shell.dirs.root);
        const again = async ({ tool, args }: Call) => {
          const given = asRecord(args) ?? {};
          if (tool === "write") {
            const [path, content] = [here(textOf(given.path)), here(textOf(given.content))];
            const { ok } = await env.writeFile(path, content, BACKGROUND_CONTEXT);
            return { failed: !ok, said: "" };
          }
          let said = "";
          const ran = await env.exec(
            `export UV_NO_CONFIG=1\n${here(textOf(given.command))}`,
            {
              ...keyIfDefined("timeout", asNumber(given.timeout) ?? undefined),
              onOutput: (text) => {
                said += text;
              },
            },
            BACKGROUND_CONTEXT,
          );
          return { failed: !ran.ok || ran.value.exitCode !== 0, said: said.trim() };
        };
        try {
          for (const call of calls) {
            if (tight()) {
              throw new Error("this machine is short of memory: close something or wait, then cut again");
            }
            const { failed, said } = await again(call);
            if (failed && !call.isError) {
              throw new Error(
                `T${String(call.turn)} worked in ${session} and fails now, so its folder cannot be rebuilt past that turn: ${said.slice(-300) || capturedJsonStringify(call.args).slice(0, 300)}`,
              );
            }
            const tail = said.slice(-200);
            const matches = tail === "" ? /^(?:$|Turn \d)/u.test(call.text.trim()) : call.text.includes(tail);
            if (failed !== call.isError || (call.tool === "bash" && !matches)) other.push(call.turn ?? 0);
          }
        } finally {
          await env.cleanup(BACKGROUND_CONTEXT).catch(() => undefined);
        }
      },
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    release(REPLAYING);
  }
  const differ = other.length === 0 ? "all" : `all but T${[...new Set(other)].join(", T")}`;
  return `rebuilt from ${plural(calls.length, "recorded command")}, ${differ} with the same output`;
}

export async function homeAt(
  { source, tree, target }: { readonly source: string; readonly tree: string; readonly target: string },
  events: readonly LogEvent[],
  { seat, session, cutEvents }: Pick<ReturnType<typeof resolveCutEvent>, "seat" | "session" | "cutEvents">,
  tight = memoryTight,
): Promise<string> {
  const keep = join(target, EXAMINER_HOME);
  const { turns, calls: made } = traceOf(events, seat, session);
  const calls = made
    .filter(({ tool }) => WRITES.has(tool))
    .map((call) => ({ ...call, turn: turns.findIndex(({ turn }) => turn === call.turn) + 1 }));
  const before = calls.filter(({ index }) => index < cutEvents);
  const saved = join(source, EXAMINER_HOMES);
  if (before.length === calls.length && existsSync(join(saved, `${session}.json`))) {
    rmSync(keep, { recursive: true, force: true });
    restoreHome(saved, session, keep);
    if (seat === "exam") rmSync(join(keep, "tasks"), { recursive: true, force: true });
    return "as the session left it";
  }
  const started = eventsOf(events, `${seat}.started`).find(({ event }) => event.data.session === session);
  const earlier = eventsOf(events.slice(0, started?.index), ["exam.finished", "draft.finished"]).at(-1);
  if (earlier === undefined) rmSync(keep, { recursive: true, force: true });
  else if (!existsSync(join(saved, `${textOf(earlier.event.data.session)}.json`))) {
    throw new Error(
      `${textOf(earlier.event.data.session)} left no saved folder for ${session} to start from`,
    );
  }
  if (before.length === 0) return "as the session found it";
  if (seat === "draft") {
    mkdirSync(keep, { recursive: true });
    writeFileSync(join(keep, "opening.md"), `${textOf(started?.event.data.prompt)}\n`);
  }
  return replay(tree, target, session, before, { tight, seedDir: openingOf(events)?.seedDir });
}

export async function runCut(args: CommandArgs): Promise<number> {
  const [fromArg, tree, name] = [args.required("from"), args.required("tree"), args.required("name")];
  const [before, atTurn] = [args.value("before"), args.int("at-turn")];
  const nudge = args.value("nudge")?.trim() ?? "";
  if (!name.startsWith("sim-")) args.die(`--name ${name}: a simulation seed starts with sim-`);
  if ((before === null) === (atTurn === null)) {
    args.die("name --before <moment>, or --session with --at-turn");
  }
  const source = existsSync(join(fromArg, LOG_FILE)) ? fromArg : dirname(await logAcross(fromArg, "whole"));
  const log = join(source, LOG_FILE);
  if (!existsSync(log)) args.die(`${log} does not exist`);
  const events = read(log);
  const target = join(tree, CAMPAIGNS, name);
  const start = (command: string) =>
    `  run: bun .claude/skills/try-before-launch/scripts/live-seat.ts start --tree <tree> --name ${name} --out <scratch>/${name} --cap 6 --minutes 20 --login <N> --model <model> -- ${command}`;
  const tell = (made: JsonObject, lines: readonly string[]) => {
    console.log(args.flag("json") ? capturedJsonStringify({ ...made, target }, null, 2) : lines.join("\n"));
    return 0;
  };
  if (before?.includes("-") === true) {
    if (nudge !== "") args.die(`--nudge needs a conversation to resume, and ${before} starts a new one`);
    const command =
      BOUNDARY[before.charAt(0)]?.(before) ?? args.die(`--before ${before}: no seat starts there`);
    const { events: cutEvents } = seedCampaign(source, target, { before });
    return tell({ session: before, cutEvents, command }, [
      `seeded ${name} at event ${String(cutEvents)}, before ${before} starts`,
      start(command),
    ]);
  }
  const point =
    before === null
      ? { session: args.required("session"), atTurn: atTurn ?? 0, use: null }
      : turnBefore(source, events, before, args.value("session"));
  const resolved = resolveCutEvent(source, events, point.session, point.atTurn);
  if (existsSync(target)) args.die(`${target} already exists`);
  const partial = `${target}-partial`;
  seedCampaign(source, partial, { events: String(resolved.cutEvents) });
  let home: string;
  try {
    home = await homeAt({ source, tree, target: partial }, events, resolved);
    renameSync(partial, target);
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    throw error;
  }
  const command = [
    `${resolved.command} --session ${resolved.seat === "draft" ? "d" : "x"}-sim`,
    `--fork-from ${resolved.session} --at-turn ${String(resolved.atTurn)}`,
    ...(nudge === "" ? [] : [`--nudge ${shellQuote(nudge)}`]),
  ].join(" ");
  return tell({ ...resolved, before: point.use, home, command }, [
    `seeded ${name} at event ${String(resolved.cutEvents)}: resumes ${resolved.session} after T${String(resolved.atTurn)}${resolved.preCompaction ? " (pre-compaction)" : ""}${point.use === null ? "" : `, right before ${point.use}`}`,
    `  home: ${home}`,
    start(command),
    ...(nudge === "" ? [] : ["  control: the same cut under another name, without --nudge"]),
  ]);
}
