import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  replaceFile,
  statSync,
} from "#src/meta/filesystem.ts";
import { gitMaybe, gitText } from "#src/meta/git.ts";
import { killProcessGroup, runCaptured, sshOptions } from "#src/meta/subprocess.ts";
import { capturedJsonParse, capturedJsonStringify } from "#src/meta/json-runtime.ts";
import { asRecord, isNumber, type JsonValue } from "#src/meta/json-shape.ts";
import { capturedSpawn, errorMessage, runtimeProcess } from "#src/meta/process.ts";
import { join, resolve } from "#src/meta/path.ts";
import {
  type Bench,
  benchesForRoot,
  checkHost,
  checkHostsFor,
  type Host,
  hostsFor,
  NO_VERDICT,
  ownName,
  quoted,
  remoteHostsFor,
  snapshotTree,
  spread,
} from "#tools/runs/host-config.ts";
import { minuteLoads } from "#tools/runs/load.ts";
import {
  answer,
  armHolds,
  busyCount,
  EXIT,
  holdsSlotIn,
  LOCKS,
  type Place,
  prepareSlot,
  type Queue,
  queueOf,
  Refusal,
  releaseSlot,
  retried,
  say,
  setting,
  type Slot,
  slotCapacity,
  slotFolder,
  takeSlot,
  TASK_SCRIPT,
  taskOn,
} from "./slot.ts";

const TASKS = ["test", "typecheck", "lint", "secrets", "gate"];
const LOCAL_IN_ALL = new Set(["secrets", "typecheck", "lint"]);
const FORWARDED = [
  "ANA_LINT_STRICT",
  "ANA_LINT_PATHS",
  "ANA_TEST_BAIL",
  "ANA_TEST_WORKERS",
  "ANA_TEST_IDLE_SECONDS",
  "ANA_CLIMB",
];
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const LINUX_TESTS = /platform\s*[!=]==\s*"linux"|osIsolationSupport\(/u;
const BUN_TIMES = "test/.test-timings.json";
const NEWEST_SHARE = 0.3;
const LEAST_CHUNK_MS = 20_000;
const CHROME_MAC = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const CHROME_PROBE = `if [ -n "\${ANA_UI_CHROME:-}" ]; then [ -x "$ANA_UI_CHROME" ]; else [ -x "${CHROME_MAC}" ] || command -v google-chrome >/dev/null 2>&1 || command -v google-chrome-stable >/dev/null 2>&1; fi`;

interface Need {
  readonly name: string;
  readonly probe: string;
  readonly wants: (task: readonly string[]) => boolean;
}

const runsTests = (task: readonly string[]): boolean =>
  task[0] === "test" || (task[0] === "gate" && !task.includes("--static"));
const NEEDS: readonly Need[] = [
  {
    name: "Chrome",
    probe: CHROME_PROBE,
    wants: (task) =>
      runsTests(task) &&
      (task[0] === "gate" ||
        task.some((arg) => arg.includes("packages/ui") || /browser-[^/]*\.test\./u.test(arg))),
  },
  { name: "git replay --ref", probe: "git replay -h 2>&1 | grep -q -- --ref-action", wants: runsTests },
];

interface Ran {
  readonly status: number;
  readonly times: string;
}

interface Job {
  readonly root: string;
  readonly pin: string;
  readonly task: readonly string[];
  readonly wall: number;
}

const LOCAL_STATIC: Queue = { place: undefined, folder: join(LOCKS, "local-static"), count: 2 };

const ANY_HOST = new Set(["", "auto", "all"]);
const LINUX = "linux";
const COOL = 0.5;

interface Listed {
  readonly hosts: readonly Host[];
  readonly checkHere: boolean;
  readonly checkHosts: readonly Host[];
  readonly remote: readonly Host[];
  readonly benches: readonly Bench[];
}

function listed(root: string, choice: string): Listed {
  try {
    const apart = choice === "" || choice === "auto";
    const pool = ANY_HOST.has(choice) || choice === LINUX ? checkHostsFor(root) : { here: true, hosts: [] };
    return {
      hosts: hostsFor(root),
      checkHere: pool.here,
      checkHosts: pool.hosts,
      remote: apart ? [] : remoteHostsFor(root),
      benches: benchesForRoot(root),
    };
  } catch (error) {
    if (choice === "") {
      say(`${errorMessage(error)}; runs here`);
      return { hosts: [], checkHere: true, checkHosts: [], remote: [], benches: [] };
    }
    throw new Refusal(`${errorMessage(error)}; ANA_CHECK_HOST=here runs the task here`, EXIT.usage);
  }
}

async function linuxHosts(
  order: Awaited<ReturnType<typeof minuteLoads>>["order"],
  { remote, benches }: Listed,
  waitMs: number,
): Promise<Host[]> {
  const found = order
    .flatMap(({ host, share, system, campaigns }) =>
      host === undefined || system !== "Linux"
        ? []
        : [
            {
              host: campaigns > 0 && host.checks !== 1 ? { ...host, checks: 1 } : host,
              campaigns,
              turn: remote.includes(host) ? 1 : share < COOL ? 0 : 2,
            },
          ],
    )
    .toSorted((a, b) => a.campaigns - b.campaigns || a.turn - b.turn);
  const held = await Promise.all(
    found.map(({ host }) => armHolds(host, benches, "no Linux check goes there now", waitMs)),
  );
  return found.flatMap(({ host }, at) => (held[at] === true ? [] : [host]));
}

async function placesFor(
  root: string,
  shards: boolean,
): Promise<{ places: readonly Place[]; picked: boolean; linux: readonly Host[]; allowHere: boolean }> {
  const choice = checkHost()?.trim() ?? "";
  const here = { places: [undefined], picked: false, linux: [], allowHere: true };
  if (choice === "here") return here;
  const all = listed(root, choice);
  const { hosts, checkHere, checkHosts, remote, benches } = all;
  if (choice === "" && checkHere && checkHosts.length === 0) return here;
  const waitMs = setting("ANA_RUNNER_PICK_WAIT", 5) * 1000;
  if (choice === LINUX) {
    const places = await linuxHosts(
      (await minuteLoads([...checkHosts, ...remote], waitMs)).order,
      all,
      waitMs,
    );
    if (places.length > 0) return { places, picked: true, linux: [], allowHere: false };
    throw new Refusal("no Linux host answers that no benchmark holds; no task started", EXIT.unavailable);
  }
  if (ANY_HOST.has(choice)) {
    const started = performance.now();
    const benched = new Set(benches.flatMap((b) => (b.host === undefined ? [] : [b.host.name])));
    const local = checkHere ? [undefined] : [];
    const { order: rawRead, silent } = await minuteLoads(
      [
        ...local,
        ...checkHosts.filter((host) => shards || !benched.has(host.name)),
        ...(shards ? remote : []),
      ],
      waitMs,
    );
    const read = rawRead.map((row) =>
      row.host && row.campaigns > 0 ? { ...row, host: { ...row.host, checks: 1 } } : row,
    );
    const ranked = read
      .filter(({ host }) => host === undefined || !(benched.has(host.name) || remote.includes(host)))
      .map(({ label, host, share, campaigns }) => {
        const slots = slotCapacity(host);
        const busy = busyCount(slotFolder(host), slots);
        return { label, host, share, campaigns, busy, slots, score: share + busy / slots };
      })
      .toSorted((a, b) => a.campaigns - b.campaigns || a.score - b.score);
    const loads = ranked.map(
      ({ label, share, campaigns, busy, slots }) =>
        `${label} ${share.toFixed(2)}${busy > 0 ? ` [${String(busy)}/${String(slots)}]` : ""}${campaigns > 0 ? " (campaign)" : ""}`,
    );
    const took = ((performance.now() - started) / 1000).toFixed(1);
    say(
      `auto: 1m load a core ${loads.join(", ") || "from none"}${
        silent.length === 0 ? "" : `; no answer from ${silent.join(", ")}`
      } (read in ${took}s)`,
    );
    const cool =
      choice === "all" ? ranked.filter(({ share, campaigns }) => share < COOL && campaigns <= 1) : ranked;
    const kept = cool.length === 0 ? ranked.slice(0, 1) : cool;
    if (kept.length === 0 && !checkHere) {
      throw new Refusal(
        "no configured check host answers; ANA_CHECK_HOST=here runs the task here",
        EXIT.unavailable,
      );
    }
    const spare = read.filter(
      ({ host, share }) => share < COOL || (host !== undefined && remote.includes(host)),
    );
    return {
      places: kept.length === 0 ? [undefined] : kept.map(({ host }) => host),
      picked: true,
      linux: shards ? await linuxHosts(spare, all, waitMs) : [],
      allowHere: checkHere,
    };
  }
  const named = [...hosts, ...remote];
  const host = named.find((each) => each.name === choice || each.ssh === choice);
  if (host !== undefined) {
    const spare = runtimeProcess.env.ANA_RUNNER_SPARE_HELD === "1";
    const held = await armHolds(
      host,
      benches,
      spare ? "no check goes there now" : "running there because ANA_CHECK_HOST named it",
      waitMs,
    );
    if (held && spare) {
      throw new Refusal(`no task started on ${host.name}; an arm holds it`, EXIT.unavailable);
    }
    return { places: [host], picked: false, linux: [], allowHere: false };
  }
  const names = named.map((each) => each.name).join(", ");
  throw new Refusal(
    `ANA_CHECK_HOST=${choice} names no host; write here, auto, all, linux or one of: ${
      names === "" ? "none, since ANA_HOSTS lists no host" : names
    }`,
    EXIT.usage,
  );
}

async function slotAmong(
  queues: readonly Queue[],
  live?: ReadonlySet<Place>,
  emptiestFirst = false,
): Promise<{ place: Place; slot: Slot }> {
  for (const { folder } of queues) mkdirSync(folder, { recursive: true });
  const limit = setting("ANA_RUNNER_QUEUE_WAIT", 2400);
  let waited = 0;
  for (;;) {
    const open = live === undefined ? queues : queues.filter(({ place }) => live.has(place));
    const ordered = emptiestFirst
      ? open.toSorted(
          (a, b) => busyCount(a.folder, a.count) / a.count - busyCount(b.folder, b.count) / b.count,
        )
      : open;
    if (ordered.length === 0) throw new Refusal("no host remains for this chunk", EXIT.noVerdict);
    for (const { place, folder, count } of ordered) {
      const slot = takeSlot(folder, count);
      if (slot !== null) return { place, slot };
    }
    const ours = ordered.some(({ folder }) => holdsSlotIn(folder));
    if (!ours) {
      const named = ordered.map(({ place }) => place?.ssh ?? "local").join(" or ");
      if (waited >= limit) {
        throw new Refusal(`waited ${String(limit)}s for a slot on ${named}; no task started`, EXIT.noSlot);
      }
      waited++;
      if (waited % 15 === 0) say(`waiting for a slot on ${named} (${String(waited)}s)`);
    }
    await Bun.sleep(1000);
  }
}

async function attached(cmd: string[], release: () => void): Promise<number> {
  const child = capturedSpawn(cmd, { detached: true, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
  const handlers = (["SIGHUP", "SIGINT", "SIGTERM"] as const).map((signal) => {
    const onSignal = (): void => {
      killProcessGroup(child, signal);
      release();
      queueMicrotask(() => runtimeProcess.exit(EXIT.interrupted));
    };
    runtimeProcess.on(signal, onSignal);
    return [signal, onSignal] as const;
  });
  try {
    return await child.exited;
  } finally {
    for (const [signal, onSignal] of handlers) runtimeProcess.off(signal, onSignal);
  }
}

function carried(root: string): string[] {
  const strict = gitMaybe(root, "config", "--type=bool", "--get", "ana.lintStrict") === "true" ? "1" : "";
  return FORWARDED.flatMap((name) => {
    const raw = runtimeProcess.env[name] ?? "";
    const value = raw === "" ? (name === "ANA_LINT_STRICT" ? strict : "") : raw;
    return value === "" ? [] : [`${name}=${quoted(value)}`];
  });
}

async function onHost(
  host: Host,
  slot: Slot,
  job: Job,
  release: () => void,
  commitOf: () => string,
): Promise<Ran> {
  const { root, pin, wall } = job;
  const dir = await prepareSlot(host, slot, { root, pin }, commitOf);
  const prefix = `${root}/`;
  const remoteTask = job.task.map((arg) =>
    arg === root ? "." : arg.startsWith(prefix) ? arg.slice(prefix.length) || "." : arg,
  );
  const words = [
    ...carried(root),
    taskOn(dir, pin, wall, remoteTask),
    ...(runtimeProcess.stdout.isTTY ? [] : ["2>&1 | cat"]),
  ];
  let status = await attached(["ssh", ...sshOptions(host.ssh), "-tt", host.ssh, words.join(" ")], release);
  let times = "";
  if (status !== EXIT.noVerdict) {
    const bunTimes = quoted(`${dir}/${BUN_TIMES}`);
    const rewritten = `! cmp -s ${bunTimes} ${quoted(`${dir}.times`)} && cat ${bunTimes}`;
    const left = await retried("reading the status", () =>
      answer([
        "ssh",
        ...sshOptions(host.ssh),
        host.ssh,
        `cat ${quoted(`${dir}.status`)} && { ${rewritten} || true; }`,
      ]),
    );
    const [first = "", ...rest] = (left ?? "").split("\n");
    status = /^\d+$/u.test(first) ? Number(first) : EXIT.noVerdict;
    times = rest.join("\n");
  }
  if (status === EXIT.noVerdict) {
    say(`the connection to ${host.ssh} dropped, or its task left no exit status, so this is no verdict`);
  }
  return { status, times };
}

async function inSlot(host: Place, slot: Slot, job: Job, commitOf: () => string): Promise<Ran> {
  const release = (): void => releaseSlot(slot);
  try {
    if (host === undefined) {
      const { root, pin, wall, task } = job;
      const times = join(root, BUN_TIMES);
      const written = (): string => (existsSync(times) ? readFileSync(times, "utf8") : "");
      const before = written();
      const status = await attached(
        ["/bin/bash", "--norc", TASK_SCRIPT, "here", root, pin, String(wall), ...task],
        release,
      );
      const after = written();
      return { status, times: after === before ? "" : after };
    }
    return await onHost(host, slot, job, release, commitOf);
  } finally {
    release();
  }
}

const numbersOf = (value: JsonValue | undefined): Record<string, number> =>
  Object.fromEntries(
    Object.entries(asRecord(value) ?? {}).flatMap(([name, ms]) => (isNumber(ms) ? [[name, ms]] : [])),
  );

function parsed(text: string): JsonValue {
  try {
    return capturedJsonParse(text);
  } catch {
    return null;
  }
}

function timesOf(store: string): Record<string, Record<string, number>> {
  const all = asRecord(existsSync(store) ? parsed(readFileSync(store, "utf8")) : null) ?? {};
  return Object.fromEntries(Object.entries(all).map(([place, files]) => [place, numbersOf(files)]));
}

function learn(store: string, place: string, files: readonly string[], text: string): void {
  const ran = numbersOf(asRecord(parsed(text))?.files);
  const times = timesOf(store);
  const mine = { ...times[place] };
  for (const file of files) {
    const ms = ran[file];
    const mean = mine[file];
    if (ms !== undefined) {
      mine[file] = Math.round(mean === undefined ? ms : mean + NEWEST_SHARE * (ms - mean));
    }
  }
  times[place] = mine;
  replaceFile(store, `${capturedJsonStringify(times)}\n`);
}

function shardChunks(
  files: readonly string[],
  store: string,
  places: readonly Place[],
  slots: number,
): { files: string[]; weight: number }[] {
  const running = new Set(places.map((host) => host?.name ?? ownName()));
  const means = Object.entries(timesOf(store)).flatMap(([place, each]) => (running.has(place) ? [each] : []));
  const meanOf = (file: string): number | null => {
    const seen = means.flatMap((each) => each[file] ?? []);
    return seen.length === 0 ? null : seen.reduce((sum, ms) => sum + ms, 0) / seen.length;
  };
  const known = files.flatMap((file) => meanOf(file) ?? []);
  const median = known.toSorted((a, b) => a - b)[Math.floor(known.length / 2)] ?? 1;
  const weight = (file: string): number => meanOf(file) ?? median;
  const total = files.reduce((sum, file) => sum + weight(file), 0);
  const byTime = known.length === 0 ? files.length : Math.max(1, Math.floor(total / LEAST_CHUNK_MS));
  const count = Math.min(files.length, 2 * slots, byTime);
  const chunks: { files: string[]; weight: number }[] = Array.from({ length: count }, () => ({
    files: [],
    weight: 0,
  }));
  for (const file of files.toSorted((a, b) => weight(b) - weight(a))) {
    let lightest = chunks[0];
    for (const chunk of chunks.slice(1)) {
      if (lightest === undefined || chunk.weight < lightest.weight) lightest = chunk;
    }
    if (lightest === undefined) continue;
    lightest.files.push(file);
    lightest.weight += weight(file);
  }
  return chunks;
}

async function sharded(
  job: Job,
  places: readonly Place[],
  linux: readonly Host[],
  commitOf: () => string,
): Promise<number> {
  const [name = "test", ...named] = job.task;
  const files = (named.length > 0 ? named : ["test"]).flatMap((path) =>
    TEST_FILE.test(path)
      ? [path]
      : readdirSync(join(job.root, path), { recursive: true })
          .map(String)
          .filter((file) => TEST_FILE.test(file) && !file.split("/").includes("node_modules"))
          .map((file) => join(path, file)),
  );
  if (files.length === 0) throw new Refusal(`all: no test files in ${named.join(" ")}`, EXIT.usage);
  const store = join(
    gitText(job.root, "rev-parse", "--path-format=absolute", "--git-common-dir"),
    "ana-test-times.json",
  );
  const slots = places.reduce((sum, host) => sum + slotCapacity(host), 0);
  const chunks = shardChunks(files, store, places, slots);
  const onLinux = files.filter((file) => {
    const path = resolve(job.root, file);
    return existsSync(path) && LINUX_TESTS.test(readFileSync(path, "utf8"));
  });
  const again =
    linux.length === 0
      ? `; no Linux host is free, so ${String(onLinux.length)} files with Linux tests ran on none`
      : `, and ${String(onLinux.length)} again on ${linux.map((host) => host.name).join(" or ")}`;
  const where = places.map((host) => `${host?.name ?? ownName()} (${String(slotCapacity(host))})`).join(", ");
  say(
    `all: ${String(files.length)} test files in ${String(chunks.length)} chunks over ${where}${
      onLinux.length === 0 ? "" : again
    }`,
  );
  const exits: number[] = [];
  const once = async (
    { place: host, slot }: { place: Place; slot: Slot },
    chunk: string[],
  ): Promise<number> => {
    const at = host?.name ?? ownName();
    let status: number;
    try {
      const ran = await inSlot(host, slot, { ...job, task: [name, ...chunk] }, commitOf);
      status = ran.status;
      if (!NO_VERDICT.has(status)) {
        try {
          learn(store, at, chunk, ran.times);
        } catch (error) {
          say(`all: the test times of ${at} went unrecorded: ${String(error)}`);
        }
      }
    } catch (error) {
      if (!(error instanceof Refusal) || !NO_VERDICT.has(error.code)) throw error;
      say(error.message);
      status = error.code;
    }
    if (NO_VERDICT.has(status)) say(`all: no verdict from ${at} on ${String(chunk.length)} files`);
    else {
      say(`all: ${String(chunk.length)} files on ${at} exited ${String(status)}`);
      exits.push(status);
    }
    return status;
  };
  const live = new Set<Place>([...places, ...linux]);
  const readOnLinux = async (): Promise<boolean> => {
    if (linux.length === 0 || onLinux.length === 0) return true;
    try {
      for (;;) {
        const seat = await slotAmong(linux.map(queueOf), live);
        if (!NO_VERDICT.has(await once(seat, onLinux))) return true;
        live.delete(seat.place);
      }
    } catch (error) {
      if (!(error instanceof Refusal) || !NO_VERDICT.has(error.code)) throw error;
      say(error.message);
    }
    say(`all: ${String(onLinux.length)} files with Linux tests have no verdict from Linux`);
    return false;
  };
  const queues = places.map(queueOf);
  const refusal: { code?: number } = {};
  const [linuxRead, { unrun }] = await Promise.all([
    readOnLinux(),
    spread([{ slots }], chunks, {
      run: async (chunk) => {
        try {
          while (queues.some(({ place }) => live.has(place))) {
            const seat = await slotAmong(queues, live, true);
            if (!NO_VERDICT.has(await once(seat, chunk.files))) return "done";
            live.delete(seat.place);
          }
        } catch (error) {
          if (!(error instanceof Refusal) || !NO_VERDICT.has(error.code)) throw error;
          refusal.code ??= error.code;
          say(error.message);
        }
        return "elsewhere";
      },
    }),
  ]);
  const failed = exits.find((status) => status !== 0);
  if (failed !== undefined) return failed;
  if (refusal.code !== undefined) return refusal.code;
  if (unrun.length > 0) {
    say(`all: ${String(unrun.length)} chunks found no place that gave a verdict`);
    return EXIT.noVerdict;
  }
  return linuxRead ? 0 : EXIT.noVerdict;
}

const lacksOf = async (place: Place, needs: readonly Need[], timeoutMs: number): Promise<string[]> => {
  const held = await Promise.all(
    needs.map(async ({ probe }) => {
      const asked = `PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"; ${probe}`;
      const argv =
        place === undefined ? ["/bin/sh", "-c", asked] : ["ssh", ...sshOptions(place.ssh), place.ssh, asked];
      return (await runCaptured(argv, { timeout: timeoutMs })).exitCode === 0;
    }),
  );
  return needs.flatMap(({ name }, at) => (held[at] === true ? [] : [name]));
};

async function ablePlaces(
  places: readonly Place[],
  task: readonly string[],
  allowHere: boolean,
): Promise<readonly Place[]> {
  const needs = NEEDS.filter(({ wants }) => wants(task));
  const waitMs = setting("ANA_RUNNER_PICK_WAIT", 5) * 1000;
  const asked = await Promise.all(
    places.map(async (place) => ({ place, lacks: await lacksOf(place, needs, waitMs) })),
  );
  const unable = asked.filter(({ lacks }) => lacks.length > 0);
  if (unable.length === 0) return places;
  const named = unable.map(({ place, lacks }) => `${place?.name ?? ownName()} (no ${lacks.join(", no ")})`);
  if (unable.length < places.length) {
    say(`skipping ${named.join(", ")}`);
    return asked.filter(({ lacks }) => lacks.length === 0).map(({ place }) => place);
  }
  if (!allowHere || checkHost()?.trim() === LINUX || (await lacksOf(undefined, needs, waitMs)).length > 0) {
    return places;
  }
  say(`no selected host has what the task needs: ${named.join(", ")}; running locally`);
  return [undefined];
}

async function main(argv: readonly string[]): Promise<number> {
  const [root = "", pin = "", ...task] = argv;
  if (!TASKS.includes(task[0] ?? "")) {
    throw new Refusal(`usage: run.ts <tree> <bun pin> {${TASKS.join("|")}} [arguments...]`, EXIT.usage);
  }
  const job: Job = { root, pin, task, wall: setting("ANA_RUNNER_WALL", 3600) || 3600 };
  const all = checkHost()?.trim() === "all";
  if (all && task[0] === "gate") {
    say("all: the gate leads here, and its test chunks go out");
    return await attached(
      ["/bin/bash", "--norc", TASK_SCRIPT, "lead", root, pin, String(job.wall), ...task],
      () => {},
    );
  }
  if (all && LOCAL_IN_ALL.has(task[0] ?? "")) {
    listed(root, "all");
    const { slot } = await slotAmong([LOCAL_STATIC]);
    return (await inSlot(undefined, slot, job, () => "")).status;
  }
  const isPath = (arg: string): boolean =>
    TEST_FILE.test(arg) || statSync(join(root, arg), { throwIfNoEntry: false })?.isDirectory() === true;
  const shards = all && task[0] === "test" && task.slice(1).every(isPath);
  const { places: rawPlaces, picked, linux, allowHere } = await placesFor(root, shards);
  const places = picked ? await ablePlaces(rawPlaces, task, allowHere) : rawPlaces;
  let commit: string | null = null;
  const commitOf = (): string => (commit ??= snapshotTree(root, "runner snapshot"));
  if (shards) return await sharded(job, places, linux, commitOf);
  let remaining = [...places];
  for (;;) {
    const { place: host, slot } = await slotAmong(remaining.map(queueOf));
    if (picked) say(`auto: runs on ${host?.name ?? `${ownName()}, this machine`}`);
    try {
      const { status } = await inSlot(host, slot, job, commitOf);
      if (!NO_VERDICT.has(status) || !picked || host === undefined) return status;
      remaining = remaining.filter((each) => each !== host);
      if (remaining.length === 0) return status;
      say(`no verdict from ${host.name}; trying another place`);
    } catch (error) {
      if (!picked || !(error instanceof Refusal) || error.code !== EXIT.unavailable || host === undefined) {
        throw error;
      }
      remaining = remaining.filter((each) => each !== host);
      if (remaining.length === 0) throw error;
      say(`${error.message}; trying another place`);
    }
  }
}

try {
  runtimeProcess.exitCode = await main(runtimeProcess.argv.slice(2));
} catch (error) {
  if (!(error instanceof Refusal)) throw error;
  say(error.message);
  runtimeProcess.exitCode = error.code;
}
