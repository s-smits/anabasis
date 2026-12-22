import {
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
} from "#src/meta/filesystem.ts";
import { hostTool, runCaptured, sshOptions } from "#src/meta/subprocess.ts";
import { homedir } from "#src/meta/os.ts";
import { errorCode, processAnswers, runtimeProcess } from "#src/meta/process.ts";
import { dirname, join } from "#src/meta/path.ts";
import {
  type Bench,
  checkSlots,
  type Host,
  ownName,
  quoted,
  RUNNER_SLOTS,
  shellPath,
  sshCommand,
} from "#tools/runs/host-config.ts";

export const EXIT = { usage: 2, unavailable: 69, noSlot: 75, interrupted: 130, noVerdict: 255 } as const;
export const TASK_SCRIPT = join(import.meta.dir, "task.sh");

export interface Slot {
  readonly path: string;
  readonly number: number;
}

export type Place = Host | undefined;

export interface Queue {
  readonly place: Place;
  readonly folder: string;
  readonly count: number;
}

export class Refusal extends Error {
  readonly code: number;
  constructor(message: string, code: number) {
    super(message);
    this.code = code;
  }
}

const heldByThisRunner = new Set<string>();
export const say = (line: string): void => console.error(`runner: ${line}`);
// SAFETY: sessions with another TMPDIR share the hosts' slots, so the locks lie where every session looks.
export const LOCKS = join(homedir(), RUNNER_SLOTS, "held");
export const slotFolder = (place: Place): string => join(LOCKS, place?.ssh ?? "local");
export const slotCapacity = (place: Place): number => (place === undefined ? 1 : checkSlots(place));
export const queueOf = (place: Place): Queue => ({
  place,
  folder: slotFolder(place),
  count: slotCapacity(place),
});

export function setting(name: string, fallback: number): number {
  const text = runtimeProcess.env[name] ?? "";
  if (text === "") return fallback;
  if (!/^\d+$/u.test(text)) {
    throw new Refusal(`${name} must be a non-negative integer, got '${text}'`, EXIT.usage);
  }
  return Number(text);
}

export async function armHolds(
  { name, ssh }: Host,
  benches: readonly Bench[],
  then: string,
  timeoutMs: number,
): Promise<boolean> {
  const asked = benches
    .filter((bench) => bench.host?.name === name)
    .map(async ({ sitting }) => {
      const { exitCode, stdout } = await runCaptured(
        ["ssh", ...sshOptions(ssh), ssh, `${shellPath(sitting)} status`],
        { timeout: timeoutMs },
      );
      return exitCode !== 0 || stdout.split("\n")[0]?.trim() !== "idle";
    });
  const holds = (await Promise.all(asked)).some(Boolean);
  if (holds) say(`a benchmark's arm holds ${name}: ${then}`);
  return holds;
}

function slotOccupied(path: string, mode: "read" | "clean"): boolean {
  const live = (holder: string): boolean =>
    holder === String(runtimeProcess.pid)
      ? heldByThisRunner.has(path)
      : /^[1-9]\d*$/u.test(holder) && processAnswers(Number(holder));
  let linkTarget: string | null = null;
  try {
    linkTarget = readlinkSync(path);
  } catch {
    // Not a symlink.
  }
  if (linkTarget !== null) {
    if (live(linkTarget)) return true;
    if (mode === "clean") rmSync(path, { force: true });
    return false;
  }
  let held: string[] = [];
  try {
    held = readdirSync(path);
  } catch (error) {
    if (mode === "clean" && errorCode(error) === "ENOTDIR") rmSync(path, { force: true });
  }
  if (held.some(live)) return true;
  if (mode === "clean") {
    for (const dead of held) rmSync(join(path, dead), { recursive: true, force: true });
  }
  return false;
}

export const busyCount = (folder: string, count: number): number =>
  Array.from({ length: count }, (_, at) => join(folder, `slot-${String(at + 1)}`)).filter((path) =>
    slotOccupied(path, "read"),
  ).length;

export function takeSlot(folder: string, count: number): Slot | null {
  const mine = String(runtimeProcess.pid);
  const claim = join(folder, `claim-${mine}`);
  for (let number = 1; number <= count; number++) {
    const path = join(folder, `slot-${String(number)}`);
    if (slotOccupied(path, "clean")) continue;
    mkdirSync(join(claim, mine), { recursive: true });
    try {
      renameSync(claim, path);
      heldByThisRunner.add(path);
      return { path: join(path, mine), number };
    } catch {
      // Another task took it between the two steps.
    }
  }
  rmSync(claim, { recursive: true, force: true });
  return null;
}

export function releaseSlot(slot: Slot): void {
  rmSync(slot.path, { recursive: true, force: true });
  heldByThisRunner.delete(dirname(slot.path));
}

export const holdsSlotIn = (folder: string): boolean =>
  [...heldByThisRunner].some((path) => dirname(path) === folder);

export async function retried(what: string, step: () => Promise<string | null>): Promise<string | null> {
  const pause = setting("ANA_RUNNER_RETRY_DELAY", 5);
  for (let attempt = 1; ; attempt++) {
    const result = await step();
    if (result !== null || attempt === 3) return result;
    say(`${what} failed; retry ${String(attempt)} of 2 in ${String(attempt * pause)}s`);
    await Bun.sleep(attempt * pause * 1000);
  }
}

export async function answer(
  cmd: string[],
  env?: Record<string, string | undefined>,
): Promise<string | null> {
  const result = await runCaptured(cmd, env === undefined ? {} : { env });
  if (result.exitCode === 0) return result.stdout.trim();
  if (result.stderr.trim() !== "") console.error(result.stderr.trimEnd());
  return null;
}

const setUp = (host: Host, dir: string): string => `set -eu
d=${quoted(dir)}
mkdir -p "$d"
if [ "$(git -C "$d" rev-parse --git-dir 2>/dev/null || true)" != .git ]; then rm -rf "$d/.git"; git init -q "$d"; fi
objects="$(git -C ${shellPath(host.tree)} rev-parse --path-format=absolute --git-path objects 2>/dev/null || true)"
if [ -n "$objects" ]; then printf '%s\\n' "$objects" >"$d/.git/objects/info/alternates"; fi
rm -f "$d.status"
printf '%s' ${quoted(readFileSync(TASK_SCRIPT, "utf8"))} >"$d.task.sh"
df -Pk "$HOME" | awk 'NR == 2 { print $4 }'
git -C "$d" rev-parse -q --verify 'refs/runner/snapshot^{commit}' 2>/dev/null || true`;

export async function prepareSlot(
  host: Host,
  slot: Slot,
  tree: { readonly root: string; readonly pin: string },
  commitOf: () => string,
): Promise<string> {
  const { root, pin } = tree;
  if (pin === "") throw new Refusal(`${root} pins no Bun in package.json's packageManager`, EXIT.usage);
  const dir = `${RUNNER_SLOTS}/${ownName()}-slot-${String(slot.number)}`;
  const setup = await retried("the slot's set-up", () =>
    answer(["ssh", ...sshOptions(host.ssh), host.ssh, setUp(host, dir)]),
  );
  if (setup === null) throw new Refusal(`${host.ssh} does not answer; no task started`, EXIT.unavailable);
  const [free = "", have = ""] = setup.split("\n");
  const least = setting("ANA_RUNNER_MIN_FREE_GB", 3);
  if (!/^\d+$/u.test(free) || Number(free) < least * 1024 * 1024) {
    throw new Refusal(
      `${host.ssh} reads '${free}' KiB free, and a task needs ${String(least)} GiB; no task started`,
      EXIT.unavailable,
    );
  }
  const commit = commitOf();
  if (have === commit) {
    say(`reused ${root} on ${host.ssh}, slot ${String(slot.number)}, as ${commit.slice(0, 9)}`);
  } else {
    const sent = await retried("the push", () =>
      answer(
        [
          hostTool("git"),
          "-C",
          root,
          "push",
          "--quiet",
          "--no-verify",
          "--force",
          `${host.ssh}:${dir}`,
          `${commit}:refs/runner/snapshot`,
        ],
        { ...runtimeProcess.env, GIT_SSH_COMMAND: sshCommand(host.ssh) },
      ),
    );
    if (sent === null) {
      throw new Refusal(`${host.ssh} did not take the tree; no task started`, EXIT.unavailable);
    }
    say(`sent ${root} to ${host.ssh}, slot ${String(slot.number)}, as ${commit.slice(0, 9)}`);
  }
  return dir;
}

export const taskOn = (dir: string, pin: string, wall: number, task: readonly string[]): string =>
  ["/bin/bash --norc", ...[`${dir}.task.sh`, "host", dir, pin, String(wall), ...task].map(quoted)].join(" ");
