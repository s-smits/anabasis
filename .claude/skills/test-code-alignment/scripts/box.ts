import { existsSync, readFileSync, realpathSync } from "#src/meta/filesystem.ts";
import { gitText } from "#src/meta/git.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { asRecord } from "#src/meta/json-shape.ts";
import { join, resolve } from "#src/meta/path.ts";
import { within } from "#tools/runtime/gate.ts";

export const INSIDE = "/etc/ana-mutate-box";
const MEMORY_EVENTS = "/sys/fs/cgroup/memory.events";
const SHUT_IN =
  "bwrap --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp --unshare-user --unshare-pid --unshare-net --die-with-parent".split(
    " ",
  );
const KILLED_FROM_INSIDE = 137;
const ENDS_PROCESSES =
  /\bkill\w*\(|\bSIG(?:KILL|TERM|INT|HUP)\b|\b(?:pkill|killall|bootout|launchctl)\b|\bkill -|"kill"|endHolders|\w+AndReap\w+/u;
const DELETES =
  /\b(?:rmSync|unlink\w*|rmdir\w*|trash|removeWhole|release(?:Root|Left))\b|\brm\(|\brm -|"rm"|-delete\b|"clean"|"remove"/u;

export const inBox = (): boolean => existsSync(INSIDE);

export function boxable(root: string): boolean {
  const manifest = join(root, "package.json");
  if (!existsSync(manifest)) return false;
  return asRecord(capturedJsonParse(readFileSync(manifest, "utf8")))?.name === "anabasis";
}

// SAFETY: a mutant of code that ends processes or deletes folders can end every program of the user or take their files, and one of a helper can hand such code too wide a list, so these files' mutants start only in a box.
export function boxOnly(tree: string): ReadonlySet<string> {
  const root = realpathSync(tree);
  if (!boxable(root)) return new Set();
  const files = gitText(root, "ls-files", "--cached", "--others", "--exclude-standard", "*.ts", "*.tsx")
    .split("\n")
    .filter((file) => existsSync(join(root, file)));
  const holding = (text: RegExp) => files.filter((file) => text.test(readFileSync(join(root, file), "utf8")));
  return new Set([
    ...holding(DELETES),
    ...holding(ENDS_PROCESSES).flatMap((file) => [...within(root, file, 1)]),
  ]);
}

// SAFETY: in the box a test run of this repository sees its own processes alone and writes in its own folders alone, so a mutant that ends or deletes everything harms that run and nothing beside it.
export const shutIn = (
  argv: readonly string[],
  folders: readonly string[],
  boxed: boolean,
): readonly string[] =>
  boxed
    ? [...SHUT_IN, ...folders.flatMap((path) => ["--bind", resolve(path), resolve(path)]), ...argv]
    : argv;

export const memoryKills = (events = MEMORY_EVENTS): string | undefined =>
  existsSync(events) ? /^oom_kill \d+$/mu.exec(readFileSync(events, "utf8"))?.[0] : undefined;

// SAFETY: a run short of memory fails in ways that look like a caught mutant, so without two equal counts it has no verdict.
export function boxVerdict(
  exitCode: number | null,
  before: string | undefined,
  after: string | undefined,
): true | null | undefined {
  if (before === undefined || before !== after) return null;
  return exitCode === KILLED_FROM_INSIDE ? true : undefined;
}
