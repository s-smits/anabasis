import { existsSync, readFileSync } from "#src/meta/filesystem.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { asRecord } from "#src/meta/json-shape.ts";
import { homedir, systemType } from "#src/meta/os.ts";
import { basename, join, resolve } from "#src/meta/path.ts";

const MEMORY_EVENTS = "/proc/vmstat";
const SHUT_IN = [
  ..."bwrap --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp --tmpfs /run --ro-bind-try /run/systemd/resolve /run/systemd/resolve --unshare-user --unshare-pid --unshare-net --die-with-parent".split(
    " ",
  ),
  "--overlay-src",
  homedir(),
  "--tmp-overlay",
  homedir(),
];
const ENDED_BY_A_SIGNAL = 128;
const ENDS_PROCESSES =
  /\bkill(?!ed\b)\w*\(|(?<!runtimeProcess\.)\b(?:p?pid|pgid)s?\b|stopProcessTree|\bSIG(?:KILL|TERM|INT|HUP)\b|\b(?:pkill|killall|bootout|launchctl)\b|\bkill -|\["kill"|endHolders|\w+AndReap\w+/u;
const DELETES =
  /\b(?:rmSync|unlink\w*|rmdir\w*|trash|removeWhole|release(?:Root|Left))\b|\brm\(|\brm -|"rm"|-delete\b|"clean"|"remove"/u;

const HANDS_ON =
  /^(?:(?:src\/meta|tools\/run(?:s|time)|\.claude\/skills\/test-code-alignment\/scripts)\/|src\/sandbox\/isolation\.ts$)/u;

const isMacOnly = (file: string): boolean => basename(file).startsWith("darwin");

const BOX_ONLY =
  "it ends processes, deletes folders or hands such code its input, so its faults run only in a box, and none takes part";

const HOST_KINDS = ["box", "mac", "bare"] as const;
export type HostKind = (typeof HOST_KINDS)[number];
export const hostKindOf = (said: string | undefined) => HOST_KINDS.find((kind) => kind === said);

export function barredFrom(host: HostKind, file: string, guarded: ReadonlySet<string>): string | null {
  if (isMacOnly(file) && host !== "mac") return "only macOS runs this";
  return guarded.has(file) && host !== "box" ? BOX_ONLY : null;
}

export function hostKind(): HostKind {
  if (systemType() !== "Linux") return "mac";
  return Bun.which("bwrap") === null ? "bare" : "box";
}
export const inBox = (): boolean => hostKind() === "box";

export function boxable(root: string): boolean {
  const manifest = join(root, "package.json");
  if (!existsSync(manifest)) return false;
  return asRecord(capturedJsonParse(readFileSync(manifest, "utf8")))?.name === "anabasis";
}

// SAFETY: a mutant of code that ends processes or deletes folders can end every program of the user or take their files, and one in HANDS_ON can hand such code a wrong path, number or host, so these files' mutants start only in a box. A macOS file outside HANDS_ON holds rules alone, and a box cannot run it.
export function boxOnly(root: string, files: readonly string[]): ReadonlySet<string> {
  if (!boxable(root)) return new Set();
  return new Set(
    files.filter((file) => {
      const text = readFileSync(join(root, file), "utf8");
      return HANDS_ON.test(file) || (!isMacOnly(file) && (ENDS_PROCESSES.test(text) || DELETES.test(text)));
    }),
  );
}

// SAFETY: in the box a test run of this repository sees its own processes alone and writes in its own folders alone, or in a layer over the home folder that ends with it, so a mutant that ends or deletes everything harms that run and nothing beside it.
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
  return exitCode !== null && exitCode > ENDED_BY_A_SIGNAL ? true : undefined;
}
