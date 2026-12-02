/**
 * Remote host execution, routing, fan-out queries, and bounded per-machine health readings over
 * `ANA_HOSTS`.
 *
 *   bun run runs on <host> <verb> [args ...]
 *   bun run runs hosts [--all] [--health [--here]]
 *   bun run runs holds <name ...>
 */
import type { Static, TSchema } from "typebox";
import { Value } from "typebox/value";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import type { JsonValue } from "#src/meta/json-shape.ts";
import { capturedSpawn, runtimeProcess, warn } from "#src/meta/process.ts";
import { runCaptured } from "#src/meta/subprocess.ts";
import { scanText } from "../secrets/rules.ts";
import { readControllers } from "./code.ts";
import { quoted, shellPath, sshScript, treeBun } from "./host-command.ts";
import { CARRIED, configuredRuntime, type Host, hostNamed, hostsOf, RUN_CAP } from "./host-config.ts";
import { CLI, runs } from "./registry.ts";

const HOST_MS = 30_000;
export const NAMING = new Set(["stop", "continue", "pause", "keep", "copy"]);
const SWITCHES = new Set(["--yes", "--all", "--json", "--hold", "--here"]);

interface Routes {
  readonly here: readonly string[] | null;
  readonly away: readonly (readonly [Host, readonly string[]])[];
}

export function carriedTo(host: Host): Readonly<Record<string, string>> {
  const shared = CARRIED.map((key) => [key, runtimeProcess.env[key] ?? ""] as const);
  const merged = {
    ...Object.fromEntries(shared),
    ...host.settings,
    ANA_RUN_CAP: String(host.capacity ?? RUN_CAP),
  };
  const sent = Object.entries(merged).filter(([, value]) => value !== "");
  for (const [key, value] of sent) {
    if (scanText(key, value).length > 0) {
      throw new Error(`${host.name}: the value of ${key} looks like a credential, and none travels`);
    }
  }
  return Object.fromEntries(sent);
}

function scriptCommand(host: Host, script: string, args: readonly string[]): string[] {
  if (
    !/^(tools|\.claude\/skills)\//.test(script) ||
    script.split("/").some((part) => part === ".." || part === "")
  ) {
    throw new Error("a host script must be a repository-relative tools or skill path");
  }
  const runtime = host.prepared === true ? host : configuredRuntime(host);
  const env = (runtime.envFiles ?? []).map((file) => ` --env-file=${shellPath(file)}`).join("");
  const carried = Object.entries(carriedTo(host)).map(([key, value]) => `${key}=${quoted(value)} `);
  return sshScript(
    host,
    `cd ${shellPath(host.tree)}\n${carried.join("")}ANA_HOP=1 ${treeBun(runtime.bun)}${env} ${quoted(script)} ${args.map(quoted).join(" ")}`,
  );
}

export async function verbOn(host: Host, args: readonly string[]): Promise<number> {
  return await scriptOn(host, CLI, args);
}

export async function scriptOn(host: Host, script: string, args: readonly string[]): Promise<number> {
  const io = { stdin: "inherit", stdout: "inherit", stderr: "inherit" } as const;
  const ready = host.prepared === true ? host : (await readControllers([host]))[0];
  if (ready === null || ready === undefined) return 1;
  return await capturedSpawn(scriptCommand(ready, script, args), io).exited;
}

export async function on(args: readonly string[]): Promise<void> {
  const [name, ...verb] = args;
  runtimeProcess.exitCode = await verbOn(hostNamed(name), verb);
}

export async function hosts(args: readonly string[]): Promise<void> {
  const all = hostsOf();
  if (all.length === 0) console.log("no host: ANA_HOSTS names none in this environment");
  const started = performance.now();
  const ready = await readControllers(all);
  await Promise.all(
    all.map(async (host, index) => {
      const controller = ready[index];
      if (controller === null || controller === undefined) {
        console.log(
          `${host.name}: controller unavailable (${((performance.now() - started) / 1000).toFixed(1)} s)`,
        );
        return;
      }
      const said = await runCaptured(scriptCommand(controller, CLI, ["status", ...args]), {
        timeout: HOST_MS,
      });
      const late =
        said.signal === null
          ? `answered with exit ${String(said.exitCode)}`
          : `no answer in ${String(HOST_MS / 1000)} s`;
      console.log(
        `── ${host.name} (${((performance.now() - started) / 1000).toFixed(1)} s)\n${said.stdout}${said.stderr}${said.exitCode === 0 ? "" : `  ${host.name} ${late}`}`.trimEnd(),
      );
    }),
  );
}

function namedAt(verb: string, args: readonly string[]): number[] {
  const words: number[] = [];
  for (let at = 0; at < args.length && args[at] !== "--"; at += 1) {
    const arg = args[at] ?? "";
    if (!arg.startsWith("-")) words.push(at);
    else if (!arg.includes("=") && !SWITCHES.has(arg)) at += 1;
  }
  return verb === "stop" ? words : words.slice(0, NAMING.has(verb) ? 1 : 0);
}

export function namedIn(verb: string, args: readonly string[]): string[] {
  return namedAt(verb, args).map((at) => args[at] ?? "");
}

function routesOf(verb: string, args: readonly string[], held: ReadonlyMap<string, Host>): Routes {
  const at = namedAt(verb, args);
  const names = at.map((index) => args[index] ?? "");
  const rest = args.filter((_, index) => !at.includes(index));
  const away = [...new Set(names.flatMap((name) => held.get(name) ?? []))].map(
    (host) => [host, [verb, ...names.filter((name) => held.get(name) === host), ...rest]] as const,
  );
  const here = names.filter((name) => !held.has(name));
  return { here: names.length === 0 || here.length > 0 ? [...here, ...rest] : null, away };
}

export function holds(names: readonly string[]): void {
  const here = new Set(runs().map(({ name }) => name));
  for (const name of names.filter((one) => here.has(one))) console.log(name);
}

export async function asked(
  args: readonly string[],
  targets = hostsOf(),
  mode: "prepared" | "configured" = "prepared",
): Promise<{ host: Host; lines: string[] | null; elapsedMs: number }[]> {
  return await askedScript(CLI, args, targets, mode);
}

export function answerOf<S extends TSchema>(schema: S, lines: readonly string[] | null): Static<S> | null;
export function answerOf(schema: TSchema, lines: readonly string[] | null): JsonValue | null {
  if (lines === null) return null;
  try {
    const value = capturedJsonParse(lines.join("\n"));
    return Value.Check(schema, value) ? value : null;
  } catch {
    return null;
  }
}

export async function askedScript(
  script: string,
  args: readonly string[],
  all = hostsOf(),
  mode: "prepared" | "configured" = "prepared",
): Promise<{ host: Host; lines: string[] | null; elapsedMs: number }[]> {
  const started = performance.now();
  const ready = mode === "configured" ? all : await readControllers(all);
  return await Promise.all(
    all.map(async (host, index) => {
      const controller = ready[index];
      if (controller === null || controller === undefined) {
        return { host, lines: null, elapsedMs: Math.round(performance.now() - started) };
      }
      const { stdout, exitCode, signal } = await runCaptured(scriptCommand(controller, script, args), {
        timeout: HOST_MS,
      });
      const elapsedMs = Math.round(performance.now() - started);
      if (exitCode !== 0) {
        warn(
          `${host.name} did not answer ${args[0] ?? ""} (${signal === null ? `exit ${String(exitCode)}` : "timed out"}, ${(elapsedMs / 1000).toFixed(1)} s)`,
        );
      }
      return {
        host,
        lines: exitCode === 0 ? stdout.split("\n").filter((line) => line !== "") : null,
        elapsedMs,
      };
    }),
  );
}

export async function holders(
  names: readonly string[],
  here: ReadonlySet<string>,
): Promise<Map<string, Host>> {
  const held = new Map<string, Host>();
  if (names.length === 0) return held;
  for (const { host, lines } of await asked(["holds", ...names])) {
    if (lines === null && names.every((name) => here.has(name))) {
      warn(`${host.name}: not checked for another original of ${names.join(", ")}`);
      continue;
    }
    if (lines === null) throw new Error(`${host.name}: cannot locate a campaign without its answer`);
    for (const name of lines.filter((one) => names.includes(one))) {
      const other = held.get(name);
      if (other !== undefined) {
        throw new Error(`${name} names a campaign on ${other.name} and on ${host.name}`);
      }
      held.set(name, host);
    }
  }
  return held;
}

export async function routed(verb: string, args: readonly string[]): Promise<Routes> {
  const here = new Set(runs().map(({ name }) => name));
  const names = args.includes("--here") ? [] : namedIn(verb, args);
  const held = await holders(names, here);
  const duplicate = names.find((name) => here.has(name) && held.has(name));
  if (duplicate !== undefined) throw new Error(`${duplicate}: more than one original campaign`);
  return routesOf(verb, args, held);
}
