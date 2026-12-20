import { treeContent } from "#src/meta/digest.ts";
import { copyFileSync, existsSync, readFileSync, rmSync } from "#src/meta/filesystem.ts";
import { gitMaybe, gitText, gitTextInEnv, mainTree } from "#src/meta/git.ts";
import { capturedJsonParse, parseJsonAs } from "#src/meta/json-runtime.ts";
import { asRecord, isNumber, isString, type JsonValue } from "#src/meta/json-shape.ts";
import { keyIfDefined } from "#src/meta/optional-key.ts";
import { hostname, tmpdir } from "#src/meta/os.ts";
import { isAbsolute, join } from "#src/meta/path.ts";
import { isPrivateEnvPath, isSafePathSegment } from "#src/meta/path-segment.ts";
import { capturedExecPath, runtimeProcess } from "#src/meta/process.ts";
import { errorMessage } from "#src/meta/runtime-values.ts";
import { sshOptions } from "#src/meta/ssh.ts";
import { hashJsonValue } from "#src/meta/stable-json.ts";
import { runTextOrThrow, runTextSyncOrThrow } from "#src/meta/subprocess.ts";

export const RUN_CAP = 2;
export const MUTATION_RUNS = ".cache/ana-mutate/runs";
export const RUNNER_SLOTS = ".cache/ana-runner";
export const NO_VERDICT: ReadonlySet<number> = new Set([255, 75, 69]);
export const CARRIED: readonly string[] = [
  "ANA_KEEP",
  "ANA_LOCAL",
  "ANA_LOGINS",
  "ANA_LOGIN_RUNS",
  "ANA_LOGIN_SUBS",
];

export interface Host {
  readonly name: string;
  readonly ssh: string;
  readonly tree: string;
  readonly bun: string;
  readonly envFiles?: readonly string[];
  readonly capacity?: number;
  readonly checks?: number;
  readonly packs?: readonly string[];
  readonly settings?: Readonly<Record<string, string>>;
  readonly exclude?: readonly string[];
  readonly prepared?: true;
}

export interface Bench {
  readonly name: string;
  readonly host: Host | undefined;
  readonly store: string;
  readonly sitting: string;
  readonly packs: readonly string[];
  readonly minPromo?: number;
}

export interface LocalCluster {
  readonly url: string;
  readonly ctl?: string;
  readonly model?: string;
}

export interface Place {
  readonly remote?: string;
  readonly slots: number;
}

export interface Seat {
  readonly place: Place;
  readonly index: number;
  readonly leave: () => boolean;
}

interface Spreading<T> {
  readonly run: (task: T, seat: Seat) => Promise<"done" | "elsewhere">;
  readonly qualify?: (seat: Seat) => Promise<string | null>;
  readonly halt?: () => boolean;
  readonly startsAlone?: (task: T) => boolean;
}

const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString);

function settingsOf(name: string, value: unknown): Readonly<Record<string, string>> | undefined {
  if (value === undefined) return undefined;
  const entries = Object.entries(asRecord(value) ?? { "": null });
  for (const [key, one] of entries) {
    if (!isString(one)) throw new Error(`${name}: settings takes an object of strings`);
    if (!CARRIED.includes(key)) {
      throw new Error(`${name}: settings takes ${CARRIED.join(", ")}, and not ${key}`);
    }
  }
  return Object.fromEntries(entries.flatMap(([key, one]) => (isString(one) ? [[key, one] as const] : [])));
}

function listed(text: string, name = "ANA_HOSTS"): readonly JsonValue[] {
  if (text.trim() === "") return [];
  try {
    const value = capturedJsonParse(text);
    if (Array.isArray(value)) return value;
  } catch (error) {
    throw new Error(`${name} is not JSON (.env.runs.example): ${errorMessage(error)}`, { cause: error });
  }
  throw new Error(`${name} takes a JSON list (.env.runs.example)`);
}

export const isLocalOnly = (
  env: Readonly<Record<string, string | undefined>> = runtimeProcess.env,
): boolean => env.ANA_HOP === "1";

export const checkHost = (): string | undefined => runtimeProcess.env.ANA_CHECK_HOST;
export const checkSlots = (host: Host): number => host.checks ?? 2;

export const checkPlaces = (root: string, jobs: number | undefined): readonly Place[] =>
  (checkHost()?.trim() ?? "") === "" ? fleetPlaces(root, jobs) : [{ slots: jobs ?? 1 }];

export function fleetPlaces(root: string, jobs: number | undefined): readonly Place[] {
  const hosts = hostsFor(root).map((host) => ({ name: host.name, checks: checkSlots(host) }));
  if (hosts.length === 0) return [{ slots: jobs ?? 1 }];
  const dealt = new Map(hosts.map((host) => [host, 0]));
  for (let left = jobs ?? Infinity; left > 0 && [...dealt].some(([h, s]) => s < h.checks); ) {
    for (const [host, slots] of dealt) {
      if (left > 0 && slots < host.checks) {
        dealt.set(host, slots + 1);
        left -= 1;
      }
    }
  }
  return [...dealt].flatMap(([host, slots]) => (slots === 0 ? [] : [{ remote: host.name, slots }]));
}

export const namedPlaces = (places: readonly Place[]): string =>
  places.map(({ remote, slots }) => `${remote ?? "here"} (${String(slots)})`).join(", ");

export const placeEnv = ({ remote }: Place): Readonly<Record<string, string>> =>
  remote === undefined ? {} : { ANA_CHECK_HOST: remote, ANA_RUNNER_SPARE_HELD: "1" };

export async function spread<T>(
  places: readonly Place[],
  tasks: readonly T[],
  { run, qualify, halt = () => false, startsAlone = () => false }: Spreading<T>,
): Promise<{ unrun: T[]; refused: string[] }> {
  const live = new Set(places);
  const leave = (place: Place) => () => {
    const others = [...live].some((other) => other !== place);
    if (others) live.delete(place);
    return others;
  };
  const seats = places.flatMap((place) => Array.from({ length: place.slots }, () => place));
  const refusals =
    qualify === undefined
      ? []
      : await Promise.all(
          places.map((place) => qualify({ place, index: seats.indexOf(place), leave: leave(place) })),
        );
  const refused = refusals.filter((why) => why !== null);
  for (const [at, why] of refusals.entries()) if (why !== null) live.delete(places[at] ?? { slots: 0 });
  const queue = tasks.map((task, order) => ({ task, order }));
  const running = new Map<number, Promise<void>>();
  const room = (place: Place) => seats.filter((one, index) => one === place && !running.has(index)).length;
  const free = () =>
    seats.flatMap((place, index) => (live.has(place) && !running.has(index) ? [{ place, index }] : []));
  const take = (task: T) =>
    startsAlone(task)
      ? running.size === 0
        ? free()[0]
        : undefined
      : free().toSorted((one, other) => room(other.place) - room(one.place))[0];
  try {
    for (;;) {
      const head = queue[0];
      const open = head === undefined || halt() || live.size === 0 ? undefined : take(head.task);
      if (open === undefined || head === undefined) {
        if (running.size === 0) break;
        await Promise.race(running.values());
        continue;
      }
      queue.shift();
      const task: Promise<void> = (async () => {
        const said = await run(head.task, { ...open, leave: leave(open.place) });
        running.delete(open.index);
        if (said === "done") return;
        live.delete(open.place);
        const above = queue.findIndex((other) => other.order > head.order);
        queue.splice(above === -1 ? queue.length : above, 0, head);
      })();
      running.set(open.index, task);
    }
  } catch (error) {
    await Promise.allSettled(running.values());
    throw error;
  }
  return { unrun: queue.map(({ task }) => task), refused };
}

export function hostsOf(text = runtimeProcess.env.ANA_HOSTS ?? ""): readonly Host[] {
  if (isLocalOnly()) return [];
  const names = new Set<string>();
  return listed(text).map((entry) => {
    const host = asRecord(entry);
    if (host === null || !isString(host.name) || !isSafePathSegment(host.name) || host.name === "here") {
      throw new Error("each ANA_HOSTS entry needs a safe, unique name other than here");
    }
    const { name } = host;
    if (names.has(name.toLowerCase())) throw new Error(`ANA_HOSTS repeats ${name}`);
    names.add(name.toLowerCase());
    if (!isString(host.ssh) || host.ssh.startsWith("-") || /\s/u.test(host.ssh) || host.ssh === "") {
      throw new Error(`${name}: ssh takes one destination`);
    }
    if (!isString(host.tree) || host.tree === "" || !isString(host.bun) || host.bun === "") {
      throw new Error(`${name}: tree and bun are required`);
    }
    if (!isAbsolute(host.tree) && !host.tree.startsWith("~/")) {
      throw new Error(`${name}: tree takes an absolute path or ~/path`);
    }
    if (host.envFiles !== undefined && !isStringList(host.envFiles)) {
      throw new Error(`${name}: envFiles takes a list of paths`);
    }
    const count = (key: "capacity" | "checks"): number | undefined => {
      const given = host[key];
      if (given === undefined) return undefined;
      if (!isNumber(given) || !Number.isSafeInteger(given) || given < 1) {
        throw new Error(`${name}: ${key} takes a positive integer`);
      }
      return given;
    };
    if (host.packs !== undefined && (!isStringList(host.packs) || !host.packs.every(isSafePathSegment))) {
      throw new Error(`${name}: packs takes a list of pack names`);
    }
    if (host.exclude !== undefined && !isStringList(host.exclude)) {
      throw new Error(`${name}: exclude takes a list of tool names`);
    }
    return {
      name,
      ssh: host.ssh,
      tree: host.tree,
      bun: host.bun,
      ...keyIfDefined("envFiles", host.envFiles),
      ...keyIfDefined("capacity", count("capacity")),
      ...keyIfDefined("checks", count("checks")),
      ...keyIfDefined("packs", host.packs),
      ...keyIfDefined("settings", settingsOf(name, host.settings)),
      ...keyIfDefined("exclude", host.exclude),
    };
  });
}

export const envRunsFile = (root: string): string => {
  const top = gitMaybe(root, "rev-parse", "--show-toplevel");
  return join(top === null ? root : mainTree(root), ".env.runs");
};

function readEnvRuns(root: string, keys: readonly string[]): Record<string, string | undefined> {
  const file = envRunsFile(root);
  if (!existsSync(file)) return {};
  const env = Object.fromEntries(Object.entries(runtimeProcess.env).filter(([name]) => !keys.includes(name)));
  const expr = `process.stdout.write(JSON.stringify(Object.fromEntries(${JSON.stringify(keys)}.map((k) => [k, process.env[k] ?? ""]))))`;
  const parsed =
    asRecord(
      capturedJsonParse(
        runTextSyncOrThrow([capturedExecPath, `--env-file=${file}`, "-e", expr], { cwd: root, env }),
      ),
    ) ?? {};
  return Object.fromEntries(
    keys.map((key) => [key, isString(parsed[key]) && parsed[key] !== "" ? parsed[key] : undefined]),
  );
}

export function hostsFor(root: string): readonly Host[] {
  return (runtimeProcess.env.ANA_HOSTS ?? "") === ""
    ? hostsOf(readEnvRuns(root, ["ANA_HOSTS"]).ANA_HOSTS ?? "")
    : hostsOf();
}

export function benchesForRoot(root: string): readonly Bench[] {
  if ((runtimeProcess.env.EVAL_RUNNER ?? "") !== "") return benchesOf();
  const fromFile = readEnvRuns(root, ["ANA_HOSTS", "EVAL_RUNNER"]);
  if (fromFile.EVAL_RUNNER === undefined) return [];
  return benchesOf({
    ...runtimeProcess.env,
    ANA_HOSTS:
      (runtimeProcess.env.ANA_HOSTS ?? "") === "" ? fromFile.ANA_HOSTS : runtimeProcess.env.ANA_HOSTS,
    EVAL_RUNNER: fromFile.EVAL_RUNNER,
  });
}

export function configuredRuntime(host: Host): { bun: string; envFiles: string[] } {
  const rooted = (path: string) =>
    isAbsolute(path) || path.startsWith("~/") ? path : `${host.tree}/${path}`;
  return {
    bun: host.bun.includes("/") ? rooted(host.bun) : host.bun,
    envFiles: [...new Set([".env", ...(host.envFiles ?? [".env.runs"])].map(rooted))],
  };
}

export const ownName = (): string => hostname().replace(/\..*$/u, "");

export function benchesOf(env: Readonly<Record<string, string | undefined>> = runtimeProcess.env): Bench[] {
  const known = hostsOf(env.ANA_HOSTS ?? "");
  const names = new Set<string>();
  const given = (word: unknown): word is string => isString(word) && word !== "";
  const home = (path: string) => (isAbsolute(path) || path.startsWith("~/") ? path : `~/${path}`);
  return listed(env.EVAL_RUNNER ?? "", "EVAL_RUNNER").flatMap((entry): Bench[] => {
    const { name, host = "here", store, sitting, packs, minPromo } = asRecord(entry) ?? {};
    if (!given(name) || !isSafePathSegment(name) || !given(host) || !given(store) || !given(sitting)) {
      throw new Error("each EVAL_RUNNER entry needs a safe name, a store and a sitting command");
    }
    if (names.has(name)) throw new Error(`EVAL_RUNNER repeats ${name}`);
    names.add(name);
    if (!isStringList(packs) || packs.length === 0) {
      throw new Error(`${name}: packs takes a list of the packs whose runs it reads`);
    }
    if (minPromo !== undefined && (!isNumber(minPromo) || !Number.isSafeInteger(minPromo) || minPromo < 0)) {
      throw new Error(`${name}: minPromo takes a non-negative integer`);
    }
    if (host !== "here" && isLocalOnly(env)) return [];
    return [
      {
        name,
        host: host === "here" ? undefined : hostNamed(host, known),
        store: home(store),
        sitting: home(sitting),
        packs,
        ...keyIfDefined("minPromo", minPromo),
      },
    ];
  });
}

export function hostNamed(name: string | undefined, known = hostsOf()): Host {
  const host = known.find((one) => one.name === name);
  if (host === undefined) {
    throw new Error(
      `no host ${name ?? "named"}: ANA_HOSTS names ${known.map((one) => one.name).join(", ") || "none here"}`,
    );
  }
  return host;
}

export function rawLocalForRoot(root: string): string | undefined {
  const fromEnv = runtimeProcess.env.ANA_LOCAL;
  if (fromEnv !== undefined) return fromEnv.trim() === "" ? undefined : fromEnv;
  try {
    return readEnvRuns(root, ["ANA_LOCAL"]).ANA_LOCAL;
  } catch {
    return undefined;
  }
}

function localClusterOf(raw: string): LocalCluster {
  let parsed: JsonValue;
  try {
    parsed = capturedJsonParse(raw);
  } catch (error) {
    throw new Error(`ANA_LOCAL is not JSON (.env.runs.example): ${errorMessage(error)}`, { cause: error });
  }
  const entry = asRecord(parsed);
  if (entry === null || !isString(entry.url) || !/^https?:\/\/\S+$/u.test(entry.url)) {
    throw new Error("ANA_LOCAL needs an http(s) url (.env.runs.example)");
  }
  const { ctl, model } = entry;
  if (ctl !== undefined && (!isString(ctl) || ctl.trim() === "")) {
    throw new Error("ANA_LOCAL ctl takes a non-empty path (.env.runs.example)");
  }
  if (model !== undefined && (!isString(model) || model.trim() === "")) {
    throw new Error("ANA_LOCAL model takes a non-empty string (.env.runs.example)");
  }
  return {
    url: entry.url.replace(/\/+$/u, ""),
    ...keyIfDefined("ctl", ctl),
    ...keyIfDefined("model", model?.trim()),
  };
}

export const localClusterForRoot = (root: string): LocalCluster | undefined => {
  const raw = rawLocalForRoot(root);
  return raw === undefined ? undefined : localClusterOf(raw);
};

export async function rsync(from: string, to: string, ...flags: readonly string[]): Promise<string> {
  const remote = [from, to].find((side) => !side.startsWith("/") && side.includes(":"));
  const transport = remote === undefined ? [] : ["-e", sshCommand(remote.split(":")[0] ?? "")];
  return await runTextOrThrow(["rsync", "-az", ...transport, ...flags, from, to]);
}

export function sshCommand(destination: string): string {
  return ["ssh", ...sshOptions(destination)].map(quoted).join(" ");
}
export const sideOf = (host: Host | undefined, path: string): string =>
  host === undefined ? path : `${host.ssh}:${quoted(path)}`;
export function quoted(word: string): string {
  return `'${word.replaceAll("'", `'\\''`)}'`;
}
export const shellPath = (path: string): string =>
  path.startsWith("~/") ? `"$HOME"/${quoted(path.slice(2))}` : quoted(path);
export const treeBun = (configured: string): string =>
  `"$(p=$(grep -o '"packageManager": *"bun@[^"]*"' package.json 2>/dev/null | sed 's/.*bun@//; s/"$//'); if test -n "$p" && test -x "$HOME/.bun/releases/$p/bin/bun"; then echo "$HOME/.bun/releases/$p/bin/bun"; else echo ${shellPath(configured)}; fi)"`;
export const sshScript = (host: Host, script: string): string[] => [
  "ssh",
  ...sshOptions(host.ssh),
  host.ssh,
  `exec "$SHELL" -lc ${quoted(script)}`,
];
export const shellOn = (host: Host | undefined, script: string): string[] =>
  host === undefined ? ["/bin/sh", "-c", script] : sshScript(host, script);

const SNAPSHOT_EPOCH = "2000-01-01T00:00:00Z";

export function snapshotTree(root: string, label = "snapshot"): string {
  const index = join(tmpdir(), `ana-snapshot-index-${String(runtimeProcess.pid)}-${crypto.randomUUID()}`);
  const gitEnv = {
    ...runtimeProcess.env,
    GIT_INDEX_FILE: index,
    GIT_AUTHOR_DATE: SNAPSHOT_EPOCH,
    GIT_COMMITTER_DATE: SNAPSHOT_EPOCH,
  };
  const git = (...args: string[]): string => gitTextInEnv(root, gitEnv, ...args);
  const identity = ["-c", `user.name=${label}`, "-c", "user.email=snapshot@anabasis.invalid"];
  const head = gitMaybe(root, "rev-parse", "-q", "--verify", "HEAD^{commit}");
  try {
    const srcIndex = gitMaybe(root, "rev-parse", "--path-format=absolute", "--git-path", "index");
    if (srcIndex !== null && existsSync(srcIndex)) copyFileSync(srcIndex, index);
    const exclusions = [":(exclude,glob)**/.env", ":(exclude,glob)**/.env.*"];
    git("-c", "advice.addEmbeddedRepo=false", "add", "-A", "--", ".", ...exclusions);
    const refused = git("ls-files", "-z", "--format=./%(path)").split("\0").filter(isPrivateEnvPath);
    if (refused.length > 0)
      git("update-index", "--force-remove", "--", ...refused.map((path) => path.slice(2)));
    const tree = git("write-tree");
    if (head === null) return git(...identity, "commit-tree", tree, "-m", label);
    if (tree === gitText(root, "rev-parse", `${head}^{tree}`)) return head;
    const parents = gitText(root, "rev-parse", `${head}^@`)
      .split("\n")
      .flatMap((parent) => (parent === "" ? [] : ["-p", parent]));
    return git(...identity, "commit-tree", tree, ...parents, "-m", label);
  } finally {
    rmSync(index, { force: true });
  }
}

const RUNTIME = ["@anthropic-ai/claude-agent-sdk", "@earendil-works/pi-ai", "@earendil-works/pi-durable"];
export const CODE_TREES = ["src", "vendor", "tools/campaign", "tools/eval"] as const;

export function codeOf(tree: string): { runtime: { bun: string }; host: string } {
  const pins = parseJsonAs<{ dependencies: Record<string, string> }>(
    readFileSync(join(tree, "package.json"), "utf8"),
  ).dependencies;
  const lock = join(tree, "bun.lock");
  const resolved = existsSync(lock) ? asRecord(Bun.JSONC.parse(readFileSync(lock, "utf8"))) : null;
  const packages = asRecord(resolved?.packages) ?? {};
  const named = (entry: JsonValue | undefined) =>
    ["dependencies", "optionalDependencies", "peerDependencies"].flatMap((field) =>
      Object.keys(asRecord(asRecord(entry)?.[field]) ?? {}),
    );
  const production = new Map<string, JsonValue | undefined>();
  const visit = (parent: readonly string[], names: readonly string[]): void => {
    for (const name of names) {
      const place = [...parent.map((_, cut) => [...parent.slice(0, parent.length - cut), name]), [name]].find(
        (each) => packages[each.join("/")] !== undefined,
      );
      const key = place?.join("/") ?? "";
      if (place === undefined || production.has(key)) continue;
      const entry = packages[key];
      production.set(key, entry);
      visit(place, named(Array.isArray(entry) ? entry[2] : undefined));
    }
  };
  visit([], named(asRecord(resolved?.workspaces)?.[""]));
  const trees = CODE_TREES.map((part) =>
    existsSync(join(tree, part)) ? treeContent(join(tree, part)) : null,
  );
  return {
    runtime: { ...Object.fromEntries(RUNTIME.map((n) => [n, pins[n] ?? "unpinned"])), bun: Bun.version },
    host: hashJsonValue([...trees, resolved === null ? null : Object.fromEntries(production)]),
  };
}

export function hostOf(tree: string): string | undefined {
  return ["src", "vendor", "package.json"].every((part) => existsSync(join(tree, part)))
    ? codeOf(tree).host
    : undefined;
}
