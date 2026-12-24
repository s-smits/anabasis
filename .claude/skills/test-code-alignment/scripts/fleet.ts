import { mkdirSync, readFileSync } from "#src/meta/filesystem.ts";
import { capturedJsonStringify, parseJsonAs } from "#src/meta/json-runtime.ts";
import { availableParallelism } from "#src/meta/os.ts";
import { basename, join } from "#src/meta/path.ts";
import { capturedExecPath, capturedSpawn, errorMessage, runtimeProcess } from "#src/meta/process.ts";
import { createLineReader, killProcessGroup, runCaptured, sshOptions } from "#src/meta/subprocess.ts";
import {
  benchesForRoot,
  checkHost,
  type Host,
  hostsFor,
  remoteHostsFor,
  snapshotTree,
} from "#tools/runs/host-config.ts";
import {
  armHolds,
  busyCount,
  prepareSlot,
  queueOf,
  Refusal,
  releaseSlot,
  takeSlot,
  taskOn,
} from "#tools/runtime/router/slot.ts";
import { boxable, hostKind, type HostKind, hostKindOf } from "./box.ts";
import type { MarkBook } from "./marks.ts";
import { cleanCopy, scratchFor, SPARE_MS } from "./runner.ts";
import { type Batch, SAID, type Said } from "./serve.ts";

export interface Place {
  readonly name: string;
  readonly host?: Host;
  readonly workers: number;
  readonly is: HostKind;
  readonly held?: () => Promise<boolean>;
}
interface Tree {
  readonly root: string;
  readonly commit: string;
  readonly side: string;
}

const HERE = "here";
const SERVE = ".claude/skills/test-code-alignment/scripts/serve.ts";
const [ANSWER_MS, LATE_MS, SLOT_MS] = [25_000, 600_000, 1500];
const WIND_DOWN_MS = 10_000;
const [SILENT_MS, SILENT_TRIES] = [30_000, 30];
const [MARK_TRIES, LOOK_MS] = [2, 3000];
const [TURN_MS, HELD_MS] = [300_000, 30_000];
const PATIENT = { ms: null, signal: null, onAbort: "", onTimeout: "" };
const LONGEST_LINE = 64 * 1024 * 1024;
const ASK_HOST =
  "if [ `uname` != Linux ]; then echo mac; elif command -v bwrap >/dev/null; then echo box; else echo bare; fi; getconf _NPROCESSORS_ONLN";

const atOnce = (cores: number, share = 3 / 4): number => Math.min(6, Math.max(1, Math.floor(cores * share)));

async function placesFor(root: string, exclude: ReadonlySet<string>): Promise<Place[]> {
  const asked = checkHost()?.trim() ?? "";
  const wanted = (...names: readonly string[]) =>
    !names.some((name) => exclude.has(name)) && (asked === "" || names.includes(asked));
  const hosts = [...hostsFor(root), ...(boxable(root) ? remoteHostsFor(root) : [])];
  const benches = benchesForRoot(root);
  const joined = await Promise.all(
    hosts
      .filter(({ name, ssh }) => wanted(name, ssh))
      .map(async (host): Promise<Place[]> => {
        const { name, ssh } = host;
        const held = () => armHolds(host, benches, "no fault goes there", ANSWER_MS);
        if (await held()) return [];
        const { stdout, stderr } = await runCaptured(["ssh", ...sshOptions(ssh), ssh, ASK_HOST], {
          timeout: ANSWER_MS,
        });
        const [said, cores] = stdout.trim().split("\n");
        const is = hostKindOf(said);
        const workers = atOnce(Number(cores) || 1, host.packs === undefined ? undefined : 1 / 2);
        if (is !== undefined) return [{ name, host, workers, is, held }];
        console.error(`${name} sits out: ${stderr.trim().split("\n")[0] ?? "no answer"}`);
        return [];
      }),
  );
  const here = wanted(HERE) ? [{ name: HERE, workers: atOnce(availableParallelism()), is: hostKind() }] : [];
  return [...here, ...joined.flat()];
}

async function commandFor(place: Place, tree: Tree, wallMs: number) {
  const { host } = place;
  if (host === undefined)
    return {
      argv: [capturedExecPath, join(import.meta.dir, "serve.ts"), tree.side],
      cwd: tree.root,
      release: () => {},
    };
  const { folder, count } = queueOf(host);
  mkdirSync(folder, { recursive: true });
  const slot = takeSlot(folder, count);
  if (slot === null) return null;
  const release = () => releaseSlot(slot);
  // SAFETY: a batch holds its slot for minutes, so where a host has two or more, the last free one stays for checks.
  if (count > 1 && busyCount(folder, count) === count) {
    release();
    return null;
  }
  try {
    const manifest = readFileSync(join(tree.root, "package.json"), "utf8");
    const pin = /"packageManager"\s*:\s*"bun@(?<pin>[^"+]+)/u.exec(manifest)?.groups?.pin ?? "";
    const dir = await prepareSlot(host, slot, { root: tree.root, pin }, () => tree.commit);
    const words = [SERVE, `../${basename(dir)}.mutate`];
    const line = taskOn(dir, pin, Math.ceil(wallMs / 1000), words);
    return { argv: ["ssh", ...sshOptions(host.ssh), host.ssh, line], cwd: tree.root, release };
  } catch (error) {
    release();
    throw error;
  }
}

async function ask(
  place: Place,
  tree: Tree,
  batch: () => Batch | null,
  { say, signal }: { readonly say: (said: Said) => void; readonly signal: AbortSignal },
): Promise<"done" | "busy" | "nothing" | "leaves" | "silent"> {
  // SAFETY: a benchmark can start while a sweep runs, and tests beside it would spoil its times.
  if ((await place.held?.()) === true) return "leaves";
  let command: Awaited<ReturnType<typeof commandFor>>;
  try {
    command = await commandFor(place, tree, 86_400_000);
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    console.error(`${place.name}: ${error.message}`);
    return "silent";
  }
  if (command === null) {
    await Bun.sleep(SLOT_MS);
    return "busy";
  }
  const { argv, cwd, release } = command;
  const given = batch();
  if (given === null) {
    release();
    return "nothing";
  }
  const child = capturedSpawn(argv, { cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe", detached: true });
  let winding: ReturnType<typeof setTimeout> | undefined;
  const end = () => {
    Promise.resolve(child.stdin.end()).catch(() => undefined);
    // SAFETY: a host whose input ends stops its tests and cleans its folder itself; a slot freed before that goes to a check that then shares the folder.
    winding ??= setTimeout(() => killProcessGroup(child, "SIGKILL"), WIND_DOWN_MS);
  };
  signal.addEventListener("abort", end);
  const late = setTimeout(end, given.turnMs + LATE_MS);
  const look = async () => {
    if ((await place.held?.()) === true) end();
  };
  const looking = setInterval(() => {
    look().catch(() => undefined);
  }, HELD_MS);
  const [lines, errors] = [
    createLineReader(child.stdout, {
      maxBytes: LONGEST_LINE,
      overflow: `${place.name} sent an endless line`,
    }),
    new Response(child.stderr).text(),
  ];
  let [heard, done] = [false, false];
  try {
    await child.stdin.write(`${capturedJsonStringify(given)}\n`);
    await child.stdin.flush();
    for (let line = await lines.nextLine(PATIENT); line !== null; line = await lines.nextLine(PATIENT)) {
      if (!line.startsWith(SAID)) continue;
      const said = parseJsonAs<Said>(line.slice(SAID.length));
      if ("done" in said) done = true;
      else say(said);
      heard = true;
    }
  } catch (error) {
    console.error(`${place.name}: ${errorMessage(error)}`);
  } finally {
    end();
    await child.exited;
    clearTimeout(winding);
    clearTimeout(late);
    clearInterval(looking);
    signal.removeEventListener("abort", end);
    killProcessGroup(child, "SIGKILL");
    release();
  }
  const rest = (await errors).split("\n").filter((line) => line.startsWith("tests that fail") || !done);
  for (const line of rest.filter((each) => each.trim() !== "").slice(-4))
    console.error(`${place.name}: ${line}`);
  if (heard || signal.aborted) return "done";
  console.error(`${place.name}: it gave no answer`);
  return "silent";
}

export interface Round {
  readonly tree: string;
  readonly commit: string;
  readonly side: string;
  readonly places: Set<Place>;
  readonly tries: Map<string, number>;
  readonly halted: () => boolean;
  readonly send: (
    place: Place,
    batch: () => Batch | null,
    say: (said: Said) => void,
  ) => ReturnType<typeof ask>;
}

export async function drain<T>(
  { places, halted, send }: Round,
  among: ReadonlySet<Place>,
  given: {
    readonly wanted: (place: Place) => readonly T[];
    readonly batch: (
      place: Place,
      wanted: readonly T[],
    ) => { readonly asked: Batch; readonly taken: readonly T[] };
    readonly say: (place: Place, said: Said) => void;
    readonly busy: Set<T>;
  },
): Promise<void> {
  await Promise.all(
    [...among].map(async (place) => {
      let silent = 0;
      while (!halted() && places.has(place)) {
        const free = () => given.wanted(place).filter((one) => !given.busy.has(one));
        if (free().length === 0) {
          if (given.busy.size === 0) return;
          await Bun.sleep(LOOK_MS);
          continue;
        }
        let taken: readonly T[] = [];
        const next = () => {
          const wanted = free();
          if (wanted.length === 0) return null;
          const { asked, taken: own } = given.batch(place, wanted);
          taken = own;
          for (const one of own) given.busy.add(one);
          return asked;
        };
        try {
          const came = await send(place, next, (said) => given.say(place, said));
          silent = came === "silent" ? silent + 1 : 0;
          if (came === "leaves" || silent === SILENT_TRIES) places.delete(place);
        } finally {
          for (const one of taken) given.busy.delete(one);
        }
        // SAFETY: a lost connection comes back, so a host that joined is asked again for fifteen minutes.
        if (silent > 0 && places.has(place)) await Bun.sleep(SILENT_MS);
      }
    }),
  );
}

// SAFETY: one test can enter other functions on another system, so the marks come from Macs wherever one takes part.
export const markers = (places: ReadonlySet<Place>): Set<Place> => {
  const macs = [...places].filter(({ is }) => is === "mac");
  return new Set(macs.length > 0 ? macs : places);
};

export const batchFor = ({ commit }: Round, { workers }: Place): Batch => ({
  commit,
  workers,
  turnMs: TURN_MS,
  spareMs: SPARE_MS,
  sound: [],
  faults: [],
  mark: [],
  files: [],
  slow: [],
});

export async function markStale(
  round: Round,
  marks: MarkBook,
  files: ReadonlySet<string>,
  exact: boolean,
): Promise<boolean> {
  const { tries } = round;
  const stale = new Set(marks.stale(files, exact).filter((test) => (tries.get(test) ?? 0) < MARK_TRIES));
  if (stale.size === 0) return false;
  console.error(`${String(stale.size)} tests run once to see which functions they enter`);
  while (stale.size > 0 && round.places.size > 0 && !round.halted()) {
    const places = markers(round.places);
    await drain<string>(round, places, {
      busy: new Set(),
      wanted: () => [...stale],
      batch: (place, wanted) => {
        const slowest = wanted.toSorted((a, b) => marks.msOf(b) - marks.msOf(a));
        const share = slowest.reduce((sum, test) => sum + marks.msOf(test), 0) / (places.size * 2);
        const taken: string[] = [];
        for (let spent = 0; spent < share || taken.length === 0; spent += marks.msOf(taken.at(-1) ?? "")) {
          const test = slowest[taken.length];
          if (test === undefined) break;
          taken.push(test);
        }
        for (const test of taken) {
          tries.set(test, (tries.get(test) ?? 0) + 1);
          if (tries.get(test) === MARK_TRIES) stale.delete(test);
        }
        const slow = taken.filter(marks.slow);
        return { taken, asked: { ...batchFor(round, place), mark: taken, files: marks.files, slow } };
      },
      say: (_, said) => {
        if (!("marks" in said)) return;
        stale.delete(said.marks.test);
        marks.learn(said.marks);
      },
    });
  }
  // SAFETY: a test that gave no marks twice may enter anything it reaches, so its old marks no longer speak for it.
  for (const test of marks.stale(files, exact)) if (tries.get(test) === MARK_TRIES) marks.forget(test);
  return true;
}

export async function onFrozenTree(
  home: string,
  given: { readonly exclude: readonly string[]; readonly until: number | null },
  work: (round: Round) => Promise<number>,
): Promise<number> {
  const stop = new AbortController();
  for (const name of ["SIGINT", "SIGTERM"] as const) runtimeProcess.on(name, () => stop.abort());
  const late = given.until === null ? undefined : setTimeout(() => stop.abort(), given.until - Date.now());
  const places = new Set(await placesFor(home, new Set(given.exclude)));
  if (places.size === 0) throw new Error("no host takes part");
  console.error(
    `on ${[...places].map(({ name, workers, is }) => `${name} (${String(workers)}, ${is})`).join(", ")}`,
  );
  const scratch = await scratchFor("sweep");
  try {
    // SAFETY: the work reads one frozen copy, so an edit made while it runs changes neither a verdict nor the version a verdict is kept under.
    const [commit, tree] = [snapshotTree(home, "mutate snapshot"), join(scratch.path, "tree")];
    cleanCopy(home, commit, tree);
    const send: Round["send"] = (place, batch, say) =>
      ask(place, { root: tree, commit, side: scratch.path }, batch, { say, signal: stop.signal });
    const halted = () => stop.signal.aborted;
    return await work({ tree, commit, side: scratch.path, places, tries: new Map(), halted, send });
  } finally {
    clearTimeout(late);
    await scratch.release();
  }
}
