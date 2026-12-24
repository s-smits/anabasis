import { sha256 } from "#src/meta/digest.ts";
import { existsSync, readFileSync, realpathSync } from "#src/meta/filesystem.ts";
import { gitText } from "#src/meta/git.ts";
import { capturedJsonParse } from "#src/meta/json-runtime.ts";
import { asRecord } from "#src/meta/json-shape.ts";
import { basename, join } from "#src/meta/path.ts";
import { type BoxEngine, quoted } from "#tools/runs/host-config.ts";
import { within } from "#tools/runtime/gate.ts";

const DOCKERFILE = ".claude/skills/test-code-alignment/scripts/box/Dockerfile";
const CONTENTS = [DOCKERFILE, "package.json", "bun.lock", "packages/ui/package.json", "packages/ui/bun.lock"];
const REPOSITORY = "ana-mutate-box";
const INSIDE = "/etc/ana-mutate-box";
const MEMORY_EVENTS = "/sys/fs/cgroup/memory.events";
const SIZE: Readonly<Record<BoxEngine, string>> = {
  docker: "{{.NCPU}} {{.MemTotal}}",
  podman: "{{.Host.CPUs}} {{.Host.MemTotal}}",
};
const LIMITS =
  'NR == 1 && /^[0-9]+ [0-9]+$/ && $1 > 1 && $2 > 2 ^ 30 { c = $1 - 1; m = $2 / 2; g = 8 * 2 ^ 30; if (c > 4) c = 4; if (m > g) m = g; printf "--cpus %d --memory %.0f", c, m }';
const ALONE = "bwrap --dev-bind / / --unshare-user --unshare-pid --proc /proc --die-with-parent".split(" ");
const KILLED_FROM_INSIDE = 137;
const ENDS_PROCESSES =
  /\bkill\w*\(|\bSIG(?:KILL|TERM|INT|HUP)\b|\b(?:pkill|killall|bootout|launchctl)\b|\bkill -|"kill"|endHolders|\w+AndReap\w+/u;
const DELETES =
  /\b(?:rmSync|unlink\w*|rmdir\w*|trash|removeWhole|release(?:Root|Left))\b|\brm\(|\brm -|"rm"|-delete\b|"clean"|"remove"/u;

export const inBox = (): boolean => existsSync(INSIDE);

export function boxable(root: string): boolean {
  const manifest = join(root, "package.json");
  if (inBox() || !existsSync(manifest)) return false;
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

// SAFETY: in the box each test run gets a process list of its own, so a mutant that kills everything ends that run and not the mutation tool beside it.
export const alone = (argv: readonly string[]): readonly string[] => (inBox() ? [...ALONE, ...argv] : argv);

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

export function boxImage(root: string, bun: string): string {
  const texts = CONTENTS.map((path) => readFileSync(join(root, path), "utf8"));
  return `${REPOSITORY}:${bun}-${sha256(texts.join("\0")).slice(0, 12)}`;
}

const nameOf = (dir: string) => quoted(`ana-mutate-${basename(dir)}`);

export const boxEnd = (engine: BoxEngine, dir: string): string =>
  `${engine} rm -fv ${nameOf(dir)} >/dev/null 2>&1 || true`;

export const boxReady = (engine: BoxEngine): string => `${engine} info >/dev/null 2>&1 || exit 71`;

export const boxBuild = (engine: BoxEngine, image: string, bun: string): string =>
  [
    `if ! ${engine} image inspect ${quoted(image)} >/dev/null 2>&1; then`,
    '  context="$d-side/context"; mkdir -p "$context/packages/ui"',
    `  cp ${quoted(DOCKERFILE)} package.json bun.lock "$context/"`,
    '  cp packages/ui/package.json packages/ui/bun.lock "$context/packages/ui/"',
    `  ${engine} build -q --build-arg BUN=${quoted(bun)} -t ${quoted(image)} "$context" >/dev/null`,
    `  ${engine} image prune -af --filter label=${REPOSITORY} --filter until=336h >/dev/null 2>&1 || true`,
    "fi",
  ].join("\n");

const OPEN: Readonly<Record<BoxEngine, string>> = {
  docker: "--security-opt systempaths=unconfined",
  podman: "--security-opt unmask=ALL --security-opt label=disable",
};

// SAFETY: the box has its own process list, no capability and no network; the unconfined options, and a /tmp off the image's overlay, only let a test start its own Bubblewrap.
export function boxRun(engine: BoxEngine, image: string, dir: string, command: string): string {
  return [
    `d="$HOME/${dir}"`,
    `set -- -v "$d:$d" -v "$d-side:$d-side" -v /tmp`,
    `objects="$(cat "$d/.git/objects/info/alternates" 2>/dev/null || true)"`,
    `if [ -n "$objects" ]; then set -- "$@" -v "$objects:$objects:ro"; fi`,
    ...(engine === "podman"
      ? [
          `if [ "$(podman info --format '{{.Host.Security.Rootless}}')" = true ]; then set -- "$@" --userns=keep-id; fi`,
        ]
      : []),
    `limits="$(${engine} info --format '${SIZE[engine]}' | awk '${LIMITS}')"`,
    'if [ -z "$limits" ]; then echo "the engine names no size with room for a box" >&2; exit 1; fi',
    boxEnd(engine, dir),
    'awake=""; if [ "$(uname -s)" = Darwin ]; then awake="caffeinate -i"; fi',
    `exec $awake ${engine} run --rm --init -i --pull=never --name ${nameOf(dir)} $limits --pids-limit 4096 --network none --cap-drop ALL --user "$(id -u):$(id -g)" -e HOME=/box --security-opt no-new-privileges --security-opt seccomp=unconfined --security-opt apparmor=unconfined ${OPEN[engine]} "$@" -w "$d" ${quoted(image)} ${command}`,
  ].join("\n");
}
