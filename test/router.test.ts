import { afterAll, describe, expect, it } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { parseJsonAs } from "../src/meta/json-runtime.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { capturedExecPath, capturedSpawn, runtimeProcess } from "../src/meta/process.ts";
import { execTextSync, spawnTextSync } from "./helpers/bun-spawn-sync.ts";
import { lay } from "./helpers/lay.ts";
import { waitFor } from "./helpers/processes.ts";

const ROUTER = join(import.meta.dir, "..", "tools", "runtime", "router");
const ROUTER_ENTRY = `import ${JSON.stringify(join(ROUTER, "run.ts"))}; // hostsFor\n`;
const realPs = Bun.which("ps") ?? "/bin/ps";
const MACHINE = execTextSync("uname", ["-n"]).trim().split(".")[0] ?? "";
const root = realpathSync(mkdtempSync(join(tmpdir(), "ana-router-")));
const cleanups: string[] = [root];

const SSH = `#!/bin/bash
args=("$@") options=() tty=0
while [[ "\${args[0]}" == -* ]]; do
  case "\${args[0]}" in
    -o) options+=("\${args[1]}") args=("\${args[@]:2}") ;;
    -tt) tty=1 args=("\${args[@]:1}") ;;
    *) args=("\${args[@]:1}") ;;
  esac
done
control="" auto=""
for option in "\${options[@]}"; do
  case "$option" in
    ControlPath=*) [[ -n "$control" ]] || control="\${option#ControlPath=}" ;;
    ControlMaster=*) [[ -n "$auto" ]] || auto="\${option#ControlMaster=}" ;;
  esac
done
[[ "$control" != none ]] || control=""
if [[ -n "$control" ]] && ((\${#control} + 17 >= 104)); then said too-long; exit 255; fi
host="\${args[0]}" home="$FAKE_HOMES/\${args[0]}"
said() { printf '%s %s %s %s\\n' "$host" "$1" "\${control:-none}" "\${options[*]}" >>"$FAKE_LOG"; }
if [[ -e "$home/down" ]]; then said refused; exit 255; fi
if [[ -e "$home/load" && "\${args[*]:1}" == *proc/loadavg* ]]; then
  said sampled
  cat "$home/load"
  exit 0
fi
if [[ -e "$home/no-chrome" && "\${args[*]:1}" == *google-chrome* ]]; then exit 1; fi
if [[ "\${args[*]:1}" == *"git replay"* ]]; then [[ ! -e "$home/old-git" ]]; exit; fi
if [[ -e "$home/has-chrome" && "\${args[*]:1}" == *google-chrome* ]]; then exit 0; fi
if [[ -e "$home/flaky" ]]; then
  left="$(cat "$home/flaky")"
  if ((left <= 1)); then rm -f "$home/flaky"; said dropped; exit 255; fi
  printf '%s\\n' "$((left - 1))" >"$home/flaky"
fi
if [[ -n "$control" && -e "$control" ]]; then said use
elif [[ -n "$control" && "$auto" == auto ]]; then : >"$control"; said open
else said direct; fi
if ((tty == 1)) && [[ -e "$home/drops" ]]; then exit 255; fi
status=0
(cd "$home" && exec env -i HOME="$home" PATH="$home/.local/bin:$FAKE_PATH" /bin/bash -c "\${args[*]:1}") || status=$?
[[ ! -e "$home/zero" ]] || status=0
exit "$status"
`;

const RECORDING_BUN = `#!/bin/bash
case "$*" in *router/run.ts*) exec ${capturedExecPath} "$@" ;; esac
if [[ "\${1-}" == --version ]]; then echo 1.4.2; exit 0; fi
if [[ "\${1-}" == install ]]; then exit 0; fi
printf 'bun=%s\\tactive=%s\\tstrict=%s\\tworkers=%s\\tbail=%s\\tclimb=%s\\tpaths=%s\\thostLoad=%s\\thosts=%s\\targs=%s\\n' "$0" "\${ANA_RUNNER_ACTIVE-}" \\
  "\${ANA_LINT_STRICT-}" "\${ANA_TEST_WORKERS-}" "\${ANA_TEST_BAIL-}" "\${ANA_CLIMB-}" "\${ANA_LINT_PATHS-}" "\${ANA_TEST_IDLE_SECONDS-}" "\${ANA_HOSTS-}" "$*" >>"$HOME/bun.log"
status=0
for arg in "$@"; do
  case "$arg" in
    hold:*) : >"\${arg#hold:}.ready"; until [[ -e "\${arg#hold:}.release" ]] || ((SECONDS > 120)); do sleep 0.05; done ;;
    exit:*) status="\${arg#exit:}" ;;
    */fails.test.ts) status=3 ;;
    nostart) : >"$HOME/nostart" ;;
  esac
done
[[ ! -e "$HOME/fail" ]] || status=$(cat "$HOME/fail")
times=""
case "$*" in *.test.ts*)
  for file in test/*.test.ts; do
    [[ -f "$file" ]] || continue
    times="$times\${times:+,}\\"$file\\":$(( $(wc -c <"$file") * 1000 * $(cat "$HOME/speed" 2>/dev/null || echo 1) ))"
  done ;;
esac
[[ -z "$times" || -e "$HOME/notimes" ]] ||
  printf '{"version":1,"run":"%s","files":{%s}}' "$RANDOM$$" "$times" >test/.test-timings.json
exit "$status"
`;

const QUIET_PS = `#!/bin/sh
case "$*" in
  *command=*) echo "    1     0 /sbin/launchd" ;;
  *) exec ${realPs} "$@" ;;
esac
`;

const HOST_TOOLS = {
  sysctl: "#!/bin/sh\nexit 1\n",
  df: `#!/bin/sh\nif [ -e "$HOME/garbled" ]; then echo nonsense; else exec /bin/df "$@"; fi\n`,
  chmod: `#!/bin/sh\nif [ -e "$HOME/nostart" ]; then printf '#!/bin/sh\\nexit 1\\n' >"$2"; fi\nexec /bin/chmod "$@"\n`,
  ps: QUIET_PS,
};

type Env = Readonly<Record<string, string | undefined>>;
type Place = "local" | "fake-mac" | "fake-linux" | "fake-peer";
const HOSTED = ["fake-mac", "fake-linux", "fake-peer"] as const;
const entry = (name: string, ssh: string, checks?: number) => ({
  name,
  ssh,
  tree: "~/anabasis",
  bun: "~/.bun/bin/bun",
  ...(checks === undefined ? {} : { checks }),
});
const [M1, ZBOOK, PEER] = [
  entry("m1", "fake-mac", 2),
  entry("zbook", "fake-linux", 1),
  entry("peer", "fake-peer"),
];
const HOSTS = JSON.stringify([M1, ZBOOK]);
const OUTSIDE = { ANA_REMOTE_HOSTS: JSON.stringify([PEER]) };
const EVAL_RUNNER = JSON.stringify([
  { name: "bench", host: "zbook", store: "store", sitting: "sitting.sh", packs: ["pack"] },
]);
const NO_WAIT = { ANA_RUNNER_QUEUE_WAIT: "0" };
const on = (choice: string, more: Env = {}): Env => ({ ANA_CHECK_HOST: choice, ...more });

const script = (path: string, body: string) => {
  lay(join(path, ".."), { [path.slice(path.lastIndexOf("/") + 1)]: body });
  chmodSync(path, 0o755);
};
const git = (cwd: string, ...args: string[]): string => execTextSync("git", args, { cwd });
const commit = (cwd: string, message: string): string =>
  git(cwd, "-c", "core.hooksPath=/dev/null", "commit", "-qam", message);
function tree(path: string, files: Readonly<Record<string, string>>): void {
  lay(path, files);
  git(path, "init", "-q");
  git(path, "config", "user.name", "Router Test");
  git(path, "config", "user.email", "router@localhost");
  git(path, "add", ".");
  commit(path, "base");
}

const [plain, bins, templateSource, templateHome, templateHomes] = [
  join(root, "plain"),
  join(root, "bin"),
  join(root, "template/source"),
  join(root, "template/home"),
  join(root, "template/homes"),
];
const STRIPPED_ENV = new Set([
  "ANA_CHECK_HOST",
  "ANA_RUNNER_ACTIVE",
  "ANA_RUNNER_SPARE_HELD",
  "ANA_TEST_WORKERS",
  "ANA_TEST_IDLE_SECONDS",
  "ANA_LINT_STRICT",
  "ANA_LINT_PATHS",
  "ANA_TEST_BAIL",
  "ANA_CLIMB",
  "GIT_INDEX_FILE",
  "EVAL_RUNNER",
  "ANA_REMOTE_HOSTS",
]);
const baseEnv: Env = {
  ...Object.fromEntries(Object.entries(Bun.env).filter(([name]) => !STRIPPED_ENV.has(name))),
  PATH: `${bins}:${Bun.env.PATH ?? ""}`,
  SHELL: "/bin/sh",
  FAKE_PATH: Bun.env.PATH ?? "",
  ANA_HOSTS: HOSTS,
  ANA_RUNNER_RETRY_DELAY: "0",
  ANA_RUNNER_MIN_FREE_GB: "1",
};

script(join(bins, "ssh"), SSH);
script(join(bins, "ps"), QUIET_PS);
const PINNED = ".bun/releases/1.4.2/bin/bun";
for (const bun of [PINNED, ".bun/bin/bun"]) script(join(templateHome, bun), RECORDING_BUN);
for (const host of HOSTED) {
  script(join(templateHomes, host, PINNED), RECORDING_BUN);
  for (const [name, body] of Object.entries(HOST_TOOLS))
    script(join(templateHomes, host, ".local/bin", name), body);
}
tree(templateSource, {
  "package.json": '{\n  "name": "t",\n  "packageManager": "bun@1.4.2"\n}\n',
  ".gitignore": "node_modules/\nignored/\nruns/\n!tools/runs/\n!tools/runs/**\n/test/.test-timings.json\n",
  "bun.lock": "first",
  edited: "old",
  deleted: "old",
  "tools/runs/discover.ts": "tracked",
  "tools/runtime/router/run.ts": ROUTER_ENTRY,
});
writeFileSync(join(templateSource, "edited"), "committed");
commit(templateSource, "second");
tree(plain, { "package.json": '{\n  "name": "anabasis"\n}\n', "tools/runtime/router/run.ts": ROUTER_ENTRY });
execTextSync(capturedExecPath, [join(ROUTER, "install.ts")], {
  env: { ...baseEnv, HOME: templateHome, ANA_HOSTS: undefined },
});

afterAll(() => {
  for (const path of cleanups) rmSync(path, { recursive: true, force: true });
});

const MAX_INFLIGHT = 8;
let inflight = 0;
const waiting: (() => void)[] = [];

async function spawned(command: readonly string[], cwd: string, env: Env) {
  const child = capturedSpawn([...command], {
    cwd,
    env: { ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 50_000,
    killSignal: "SIGKILL",
  });
  const [stdout, stderr, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { status, stdout, stderr };
}

async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  if (inflight < MAX_INFLIGHT) inflight += 1;
  else
    await new Promise<void>((resolve) => {
      waiting.push(resolve);
    });
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next === undefined) inflight -= 1;
    else next();
  }
}

const linesOf = (path: string): string[] =>
  existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
const isRunTest = (args = "") => args.startsWith("run test");

function makeCase(options: { readonly copySource?: boolean } = {}) {
  const dir = realpathSync(mkdtempSync(join(root, "c-")));
  const tmp = realpathSync(mkdtempSync(join("/tmp", "ana-r-")));
  cleanups.push(tmp);
  const [home, homes, log] = [join(dir, "home"), join(dir, "homes"), join(dir, "ssh.log")];
  const at = (place: Place): string => (place === "local" ? home : join(homes, place));
  lay(dir, { "home": null, "ssh.log": "" });
  for (const place of HOSTED) lay(at(place), { ".": null });
  for (const part of [".bun", ".local"]) {
    symlinkSync(join(templateHome, part), join(home, part));
    for (const place of HOSTED) symlinkSync(join(templateHomes, place, part), join(at(place), part));
  }
  const source = options.copySource === true ? join(dir, "source") : templateSource;
  if (options.copySource === true) cpSync(templateSource, source, { recursive: true });
  const shim = join(home, ".local/bin/bun");
  const env: Env = {
    ...baseEnv,
    HOME: home,
    TMPDIR: tmp,
    ANA_TEST_TMPDIR: tmp,
    FAKE_HOMES: homes,
    FAKE_LOG: log,
  };
  const now = (args: readonly string[], extra: Env = {}, cwd = source) =>
    spawned([shim, ...args], cwd, { ...env, ...extra });
  const run = (args: readonly string[], extra: Env = {}, cwd = source) => inTurn(() => now(args, extra, cwd));
  const ends = async (status: number, args: readonly string[], extra: Env = {}, cwd = source) => {
    const result = await run(args, extra, cwd);
    expect(result.status, `${args.join(" ")}: ${result.stderr}`).toBe(status);
    return result;
  };
  const calls = (place: Place): Record<string, string>[] =>
    linesOf(join(at(place), "bun.log")).map((line) =>
      Object.fromEntries(
        line.split("\t").map((field) => {
          const equals = field.indexOf("=");
          return [field.slice(0, equals), field.slice(equals + 1)];
        }),
      ),
    );
  const filesAt = (place: Place): string[] =>
    calls(place)
      .filter(({ args }) => isRunTest(args))
      .flatMap(({ args = "" }) => args.split(" ").filter((arg) => arg.endsWith(".test.ts")))
      .toSorted();
  const queueOf = (place: Place): string => join(home, ".cache/ana-runner/held", place);
  const loaded = (place: Place, cores: number, load: number, system = "Darwin", campaigns = 0): void => {
    const each = load.toFixed(2);
    lay(at(place), {
      load: `${String(cores)}\n${each} ${each} ${each}\n${String(campaigns)}\n${system}\n---\n`,
    });
  };
  return {
    dir,
    source,
    home,
    shim,
    env,
    log,
    at,
    now,
    run,
    ends,
    passes: (args: readonly string[], extra: Env = {}, cwd = source) => ends(0, args, extra, cwd),
    calls,
    filesAt,
    lastCall: (place: Place) => calls(place).at(-1),
    ran: (place: Place) => calls(place).some(({ args }) => isRunTest(args)),
    slot: (place: Place, k: number) => join(at(place), ".cache/ana-runner", `${MACHINE}-slot-${String(k)}`),
    queueOf,
    held: (place: Place): string[] => {
      const queue = queueOf(place);
      if (!existsSync(queue)) return [];
      return readdirSync(queue).flatMap((slot) => readdirSync(join(queue, slot)));
    },
    hold: (place: Place, slots: readonly number[], pid = runtimeProcess.pid): void => {
      rmSync(queueOf(place), { recursive: true, force: true });
      lay(queueOf(place), Object.fromEntries(slots.map((k) => [`slot-${String(k)}/${String(pid)}`, null])));
    },
    mark: (place: Place, ...states: string[]): void =>
      lay(at(place), Object.fromEntries(states.map((state) => [state, ""]))),
    loaded,
    spreadLoads: (): void => {
      loaded("fake-mac", 2, 0);
      loaded("fake-linux", 4, 400);
      loaded("fake-peer", 1, 0);
    },
    tests: (...files: string[]): void => lay(source, Object.fromEntries(files.map((file) => [file, ""]))),
    connections: () =>
      linesOf(log).map((line) => {
        const [host = "", how = ""] = line.split(" ");
        return { host, how };
      }),
  };
}
type Case = ReturnType<typeof makeCase>;

describe.concurrent("the router on the command line", () => {
  const routes = async (args: readonly string[], cwd: string, queued: boolean, said = args.join(" ")) => {
    const sb = makeCase();
    await sb.passes(args, { ANA_HOSTS: "[]" }, cwd);
    expect([cwd, existsSync(sb.queueOf("local")), sb.lastCall("local")]).toMatchObject([
      cwd,
      queued,
      { args: said, bun: join(sb.home, PINNED), active: queued ? "1" : "" },
    ]);
  };

  it("sends the five check tasks to the runner and runs everything else on the pinned Bun", async () => {
    const checks = ["run typecheck", "test test/a.test.ts", "test", "run secrets", "run gate"];
    await Promise.all([
      ...checks.map((said) =>
        routes(said.split(" "), templateSource, true, said.replace(/^test/u, "run test")),
      ),
      routes(
        ["run", "test", "--", "x.test.ts", "y.test.ts"],
        templateSource,
        true,
        "run test x.test.ts y.test.ts",
      ),
      routes(["run", "lint", "--", "--strict"], templateSource, true, "run lint --strict"),
      routes(["fmt"], templateSource, false),
      routes(["tools/runs/discover.ts", "test"], templateSource, false),
    ]);
  });

  it("routes from any folder of the root's package, also through --cwd or a link, and never from a nested package", async () => {
    const { source, dir } = makeCase({ copySource: true });
    const [nested, link] = [join(source, "packages/nested"), join(dir, "source-link")];
    lay(nested, { "package.json": '{\n  "name": "nested"\n}\n', "src": null });
    symlinkSync(source, link);
    const typecheck = ["run", "typecheck"];
    await Promise.all([
      routes(typecheck, nested, false),
      routes(typecheck, join(nested, "src"), false),
      routes(typecheck, join(source, "tools/runs"), true),
      routes(typecheck, link, true),
      routes(["--cwd", source, ...typecheck], dir, true, "run typecheck"),
      routes([`--cwd=${source}`, "test", "test/a.test.ts"], dir, true, "run test test/a.test.ts"),
      routes(["--cwd", source, "run", "test", "--", "x.test.ts"], dir, true, "run test x.test.ts"),
      routes(["--cwd", nested, ...typecheck], dir, false),
      routes(["--cwd", source, "fmt"], dir, false),
    ]);
  });

  it("puts aside what it replaces, and changes nothing when installed again", async () => {
    const other = join(root, "install-home");
    const bin = join(other, ".local/bin");
    script(join(bin, "bun"), "foreign bun\n");
    const install = async () => {
      const env = { ...baseEnv, HOME: other };
      const { status } = await spawned([capturedExecPath, join(ROUTER, "install.ts")], templateSource, env);
      return [status, readdirSync(bin).toSorted()] as const;
    };
    const [status, files] = await install();
    expect(status).toBe(0);
    expect(readFileSync(join(bin, "bun"), "utf8")).toBe(readFileSync(join(ROUTER, "bun"), "utf8"));
    expect(files.filter((name) => name.startsWith("bun.before-router-"))).toHaveLength(1);
    expect(await install()).toEqual([0, files]);
  });
});

describe.concurrent("which host runs a task", () => {
  it.each(["zbook", "fake-linux"])("takes a host by its name or ssh destination: %s", async (choice) => {
    const sb = makeCase();
    await sb.passes(["test"], on(choice));
    expect(HOSTED.filter(sb.ran)).toEqual(["fake-linux"]);
  });

  it.each(["1", "any", "peer", "elsewhere"])("refuses %s, naming the hosts there are", async (choice) => {
    const sb = makeCase();
    const { stderr } = await sb.ends(2, ["test"], on(choice));
    expect(stderr).toContain(`ANA_CHECK_HOST=${choice} names no host`);
    expect(stderr).toContain("here, auto, all, linux or one of: m1, zbook");
    expect([sb.connections(), sb.calls("local")]).toEqual([[], []]);
  });

  it("asks no host at all for a setting that is no count, or a tree that pins no Bun", async () => {
    const sb = makeCase();
    await sb.ends(2, ["test"], { ANA_RUNNER_WALL: "soon" });
    await sb.ends(2, ["test"], on("m1"), plain);
    expect(sb.connections()).toEqual([]);
  });

  it("takes a host that sets no checks, and a server outside only when it is named", async () => {
    const listed = makeCase();
    await listed.passes(["test"], on("peer", { ANA_HOSTS: JSON.stringify([PEER]) }));
    expect(listed.ran("fake-peer")).toBe(true);
    for (const choice of ["peer", "auto"]) {
      const sb = makeCase();
      sb.loaded("fake-mac", 4, 0);
      sb.loaded("fake-peer", 4, 0);
      await sb.passes(["test"], on(choice, OUTSIDE));
      const asked = sb.connections().some(({ host }) => host === "fake-peer");
      expect([sb.ran("fake-peer"), asked]).toEqual([choice === "peer", choice === "peer"]);
    }
  });

  const sitting = (sb: Case, body: string) =>
    script(join(sb.at("fake-linux"), "sitting.sh"), `#!/bin/sh\n${body}\n`);

  describe.concurrent("under all, for the files that need Linux", () => {
    const WALLED = ["test/bwrap.test.ts", "test/wall.test.ts"];
    const all = on("all", { EVAL_RUNNER });
    const setUp = (first = "idle", load = 0, system = "Linux") => {
      const sb = makeCase({ copySource: true });
      sb.tests("test/a.test.ts", "test/b.test.ts");
      lay(sb.source, {
        "test/wall.test.ts": ["describe.skipIf(!osIsolationSupport", "().ok)"].join(""),
        "test/bwrap.test.ts": ["it.skipIf(runtimeProcess.platform !", '== "linux")'].join(""),
      });
      sitting(sb, `echo '${first}'`);
      sb.loaded("fake-mac", 2, 0);
      sb.loaded("fake-linux", 4, load, system);
      return sb;
    };

    it("runs them again on a free Linux host, and fails as that run fails", async () => {
      const sb = setUp();
      expect((await sb.passes(["test"], all)).stderr).toContain("and 2 again on zbook");
      expect(sb.filesAt("fake-linux")).toEqual(WALLED);
      expect((await sb.passes(["test", "-t", "walled"], all)).stderr).not.toContain("again on");
      const before = sb.calls("fake-linux").length;
      await sb.passes(["test", "test/gone.test.ts"], all);
      expect(sb.calls("fake-linux")).toHaveLength(before);
      for (const [exit, status, says] of [
        ["4", 4, "all: 2 files on zbook exited 4"],
        ["69", 255, "all: no verdict from zbook on 2 files"],
      ] as const) {
        lay(sb.at("fake-linux"), { fail: exit });
        expect((await sb.ends(status, ["test"], all)).stderr).toContain(says);
      }
    });

    it("says so when the only Linux host refuses or stays busy", async () => {
      const sb = setUp();
      const alone = { ...all, ANA_HOSTS: JSON.stringify([ZBOOK]) };
      await sb.ends(2, ["test"], { ...alone, ANA_RUNNER_MIN_FREE_GB: "invalid" });
      expect([sb.ran("local"), sb.filesAt("fake-linux")]).toEqual([true, []]);
      sb.hold("fake-linux", [1]);
      const busy = await sb.ends(255, ["test"], { ...alone, ...NO_WAIT });
      expect(busy.stderr).toContain("waited 0s for a slot on fake-linux; no task started");
    });

    it("asks a server outside only where no own host can take them", async () => {
      const sb = setUp();
      sb.loaded("fake-peer", 4, 0, "Linux");
      await sb.passes(["test"], on("all", OUTSIDE));
      expect(sb.ran("fake-peer")).toBe(false);
      expect(new Set(sb.filesAt("fake-linux")).isSupersetOf(new Set(WALLED))).toBe(true);
      sb.mark("fake-linux", "old-git");
      const able = await sb.passes(["test"], on("linux", OUTSIDE));
      expect(able.stderr).toContain("skipping zbook (no git replay --ref)");
      expect(sb.ran("fake-peer")).toBe(true);
    });

    it.each(["all", "linux"])("goes outside while its own Linux host is busy: %s", async (choice) => {
      const sb = setUp("idle", 2.4);
      sb.loaded("fake-peer", 4, 0, "Linux");
      const env = on(choice, { ...OUTSIDE, EVAL_RUNNER });
      await sb.passes(["test"], env);
      expect([sb.ran("fake-peer"), sb.filesAt("fake-linux")]).toEqual([true, []]);
      sb.hold("fake-peer", [1, 2]);
      const elsewhere = { TMPDIR: sb.home, ANA_TEST_TMPDIR: sb.home, ...NO_WAIT };
      await sb.ends(choice === "all" ? 255 : 0, ["test"], { ...env, ...elsewhere });
      expect(sb.calls("fake-linux").length > 0).toBe(choice === "linux");
    });

    it.each<[string, first: string, load: number, system: string]>([
      ["held by a benchmark", "an arm holds the lock: pid 1", 0, "Linux"],
      ["under load", "idle", 2.4, "Linux"],
      ["no Linux", "idle", 0, "Darwin"],
    ])("runs nothing again on a host that is %s", async (_what, first, load, system) => {
      const sb = setUp(first, load, system);
      expect((await sb.passes(["test"], all)).stderr).not.toContain("again on");
      expect(sb.filesAt("fake-linux")).toEqual([]);
    });
  });

  it("reads the lists from .env.runs, gives a task none of them, and sets them for a tree that cannot", async () => {
    const sb = makeCase({ copySource: true });
    lay(sb.source, { ".env.runs": `ANA_HOSTS='${HOSTS}'\nANA_LOGINS=1\n` });
    const unset = { ANA_HOSTS: undefined };
    await sb.passes(["test"], on("m1", { ...unset, EVAL_RUNNER }));
    expect(sb.ran("fake-mac")).toBe(true);
    await sb.ends(2, ["test"], on("m1", { ANA_HOSTS: "" }));
    await sb.passes(["run", "typecheck"], on("all", unset));
    expect(sb.calls("local").filter(({ hosts }) => hosts !== "")).toEqual([]);
    lay(sb.source, {
      "tools/runtime/router/run.ts": "console.log(process.env.ANA_HOSTS, process.env.ANA_RUNNER_HOST_FILE);",
    });
    const older = await sb.run(["test"], on("m1", unset));
    expect(older.stdout.trim()).toBe(`${HOSTS} ${join(sb.source, ".env.runs")}`);
  });

  it.each<[string, sitting: string | null, more: Env, says: string | null, status: number]>([
    [
      "warns and goes",
      "echo 'an arm holds the lock: pid 1'",
      {},
      "running there because ANA_CHECK_HOST named it",
      0,
    ],
    ["warns and goes where the sitting cannot be read", null, {}, "a benchmark's arm holds zbook", 0],
    ["goes to an idle one", "echo idle; echo 'the last rows'", {}, null, 0],
    [
      "stays away when landing spares it",
      "echo 'an arm holds the lock: pid 1'",
      { ANA_RUNNER_SPARE_HELD: "1" },
      "arm holds zbook: no check goes there now",
      69,
    ],
    [
      "stays away when it does not answer in time",
      "sleep 30; echo idle",
      { ANA_RUNNER_SPARE_HELD: "1", ANA_RUNNER_PICK_WAIT: "1" },
      "a benchmark's arm holds zbook",
      69,
    ],
  ])("%s, when a benchmark's host is named", async (_what, body, more, says, status) => {
    const sb = makeCase();
    if (body !== null) sitting(sb, body);
    const started = performance.now();
    const result = await sb.now(["test"], on("zbook", { EVAL_RUNNER, ...more }));
    expect(result.status, result.stderr).toBe(status);
    expect(performance.now() - started).toBeLessThan(8000);
    if (says === null) expect(result.stderr).not.toContain("arm holds");
    else expect(result.stderr).toContain(says);
    expect(sb.ran("fake-linux")).toBe(status === 0);
  });

  it("never picks a benchmark's host under auto, and refuses a benchmark list it cannot read", async () => {
    const sb = makeCase();
    sitting(sb, "echo idle");
    sb.loaded("fake-linux", 4, 0);
    sb.loaded("fake-mac", 2, 400);
    const { stderr } = await sb.passes(["test"], on("auto", { EVAL_RUNNER }));
    expect(stderr).not.toMatch(/1m load a core[^\n]*zbook/u);
    expect(sb.connections().filter(({ host }) => host === "fake-linux")).toEqual([]);
    await sb.ends(2, ["test"], on("zbook", { EVAL_RUNNER: "not a list" }));
  });

  it.each<[string, args: string[], lacks: string[], skips: RegExp | null]>([
    ["a gate and Chrome", ["run", "gate"], ["no-chrome"], /skipping [^\n]*m1 \(no Chrome\)/u],
    [
      "a browser test and Chrome",
      ["test", "packages/ui/test/browser-a.test.ts"],
      ["no-chrome"],
      /skipping [^\n]*m1 \(no Chrome\)/u,
    ],
    ["the tests and git replay", ["test"], ["old-git"], /skipping [^\n]*m1 \(no git replay --ref\)/u],
    ["a static gate and neither", ["run", "gate", "--", "--static"], ["no-chrome", "old-git"], null],
  ])("matches a host to what the task needs: %s", async (_what, args, lacks, skips) => {
    const sb = makeCase();
    sb.spreadLoads();
    sb.mark("fake-mac", ...lacks);
    sb.mark("fake-linux", "has-chrome");
    const { stderr } = await sb.passes(args, on("auto"));
    if (skips === null) {
      expect(stderr).not.toContain("skipping");
      expect(sb.lastCall("fake-mac")?.args).toBe("run gate --static");
      return;
    }
    expect(stderr).toMatch(skips);
    expect(sb.calls("fake-mac")).toEqual([]);
    expect([...sb.calls("fake-linux"), ...sb.calls("local")].length).toBeGreaterThan(0);
  });

  it.each([
    ["garbled", "trying another place"],
    ["drops", "no verdict from m1; trying another place"],
    ["nostart", "no verdict from m1; trying another place"],
  ])("tries another place under auto where a host is %s, and frees its slot", async (state, says) => {
    const sb = makeCase();
    sb.spreadLoads();
    sb.mark("fake-mac", state);
    expect((await sb.passes(["test"], on("auto"))).stderr).toContain(says);
    expect([sb.calls("fake-mac"), sb.held("fake-mac")]).toEqual([[], []]);
    expect(sb.ran("fake-linux") || sb.ran("local")).toBe(true);
  });

  it("ends up on this machine where no host answers, and trims the choice it is given", async () => {
    const sb = makeCase();
    sb.spreadLoads();
    for (const place of ["fake-mac", "fake-linux"] as const) sb.mark(place, "garbled");
    await sb.passes(["test"], on("  auto  "));
    expect(sb.ran("local")).toBe(true);
    const here = makeCase();
    await here.passes(["test"], on("  here  "));
    expect(here.connections()).toEqual([]);
  });

  it.each([0, 69])("shares the only free slot while its host gives a verdict (exit %i)", async (status) => {
    const sb = makeCase({ copySource: true });
    const files = ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts"];
    sb.tests(...files);
    lay(sb.source, { "test/c.test.ts": ["osIsolationSupport", "()"].join("") });
    sb.loaded("fake-mac", 2, 0);
    sb.loaded("fake-linux", 4, 0, "Linux");
    sb.hold("local", [1]);
    sb.hold("fake-mac", [1, 2]);
    lay(sb.at("fake-linux"), { fail: String(status) });
    await sb.ends(status === 0 ? 0 : 75, ["test"], on("all", NO_WAIT));
    sb.hold("fake-linux", [1]);
    await sb.ends(75, ["test"], on("all", NO_WAIT));
    const sent = sb.calls("fake-linux").map(({ args = "" }) => args);
    if (status === 0)
      expect(sent.toSorted()).toEqual([...files, "test/c.test.ts"].map((file) => `run test ${file}`));
    else expect(sent).toHaveLength(1);
    expect([sb.calls("fake-mac"), sb.calls("local")]).toEqual([[], []]);
  });

  describe.concurrent("under all, for a whole test run", () => {
    const FILES = ["a", "b", "c", "d", "e"].map((name) => `test/${name}.test.ts`);
    const PLACES = ["local", "fake-mac", "fake-linux"] as const;
    const everywhere = (sb: Case) => PLACES.flatMap(sb.filesAt).toSorted();
    const setUp = (load = 0) => {
      const sb = makeCase({ copySource: true });
      sb.tests(...FILES);
      sb.loaded("fake-mac", 2, 0);
      sb.loaded("fake-linux", 4, load);
      return sb;
    };

    it("splits the files over the places under half load, each file once, and a name pattern not at all", async () => {
      const sb = setUp(2.4);
      await sb.passes(["test"], on("all"));
      expect(everywhere(sb)).toEqual(FILES);
      expect(sb.filesAt("fake-mac").length).toBeGreaterThan(0);
      expect(sb.filesAt("fake-linux")).toEqual([]);
      await sb.passes(["test", "-t", "one"], on("all"));
      const whole = PLACES.flatMap(sb.calls).filter(({ args }) => args === "run test -t one");
      expect(whole).toHaveLength(1);
    });

    it.each(["drops", "nostart"])(
      "moves the chunk of a place that %s, and keeps a failure",
      async (fault) => {
        const sb = setUp();
        sb.tests("test/fails.test.ts");
        sb.mark("fake-mac", fault);
        const named = [...FILES.slice(0, 3), "test/fails.test.ts"];
        const { stderr } = await sb.ends(3, ["test", ...named], on("all"));
        expect(stderr).toContain("all: no verdict from m1");
        expect(everywhere(sb)).toEqual(named.toSorted());
        expect([sb.filesAt("fake-mac"), sb.held("fake-mac")]).toEqual([[], []]);
      },
    );

    it("takes a folder as its test files, and refuses one that holds none", async () => {
      const sb = setUp();
      const ui = ["packages/ui/test/a.test.ts", "packages/ui/test/deep/b.test.ts"];
      sb.tests(...ui);
      lay(sb.source, { "packages/empty": null });
      await sb.passes(["test", "packages/ui/test"], on("all"));
      expect(everywhere(sb)).toEqual(ui);
      const { stderr } = await sb.ends(2, ["test", "packages/empty"], on("all"));
      expect(stderr).toContain("all: no test files in packages/empty");
    });

    it("gives two chunks to two idle hosts rather than both to one", async () => {
      const sb = makeCase({ copySource: true });
      sb.tests("test/a.test.ts", "test/b.test.ts");
      sb.loaded("fake-mac", 2, 0);
      sb.loaded("fake-linux", 4, 0);
      sb.hold("local", [1]);
      await sb.passes(["test"], on("all", { ANA_HOSTS: JSON.stringify([M1, { ...ZBOOK, checks: 2 }]) }));
      expect(PLACES.map((place) => sb.calls(place).length)).toEqual([0, 1, 1]);
    });
  });

  describe.concurrent("what its test files take", () => {
    const SIZES = { a: 12, b: 10, c: 6, d: 4, e: 2 };
    type Name = keyof typeof SIZES;
    const FIRST: readonly Name[] = ["a", "b", "c", "d"];
    const TIMES = ".git/ana-test-times.json";
    const write = (sb: Case, ...names: readonly Name[]) => {
      for (const name of names) lay(sb.source, { [`test/${name}.test.ts`]: "x".repeat(SIZES[name]) });
    };
    const learned = (sb: Case) =>
      parseJsonAs<Record<string, Record<string, number>>>(readFileSync(join(sb.source, TIMES), "utf8"));
    const means = (times: Partial<Record<Name, number>>) =>
      Object.fromEntries(Object.entries(times).map(([name, ms]) => [`test/${name}.test.ts`, ms]));

    it("is learnt as a running mean, cuts the chunks, and weighs a new file at the median", async () => {
      const sb = makeCase({ copySource: true });
      const chunksOf = async (chunks: number, times?: ReturnType<typeof means>) => {
        const { stderr } = await sb.passes(["test"], on("all", { ANA_HOSTS: "" }));
        expect(stderr).toContain(`4 test files in ${String(chunks)} chunks`);
        if (times !== undefined) expect(learned(sb)).toEqual({ [MACHINE]: times });
      };
      write(sb, ...FIRST);
      await chunksOf(2, means({ a: 12_000, b: 10_000, c: 6000, d: 4000 }));
      lay(sb.home, { speed: "2" });
      await chunksOf(1, means({ a: 15_600, b: 13_000, c: 7800, d: 5200 }));
      rmSync(join(sb.source, "test/d.test.ts"));
      write(sb, "e");
      const kept = means({ a: 18_120, b: 15_100, c: 9060, d: 5200, e: 4000 });
      await chunksOf(2, kept);
      sb.mark("local", "notimes");
      await sb.passes(["test"], on("all", { ANA_HOSTS: "" }));
      expect(learned(sb)).toEqual({ [MACHINE]: kept });
      for (const [e, chunks] of [
        [9999, 1],
        [10_000, 2],
      ] as const) {
        const times = means({ a: 10_000, b: 10_000, c: 10_000, e });
        lay(sb.source, { [TIMES]: JSON.stringify({ [MACHINE]: times }) });
        await chunksOf(chunks);
      }
    });

    it("is kept for each place apart, and stays as it was after a run that measured nothing", async () => {
      const sb = makeCase({ copySource: true });
      write(sb, ...FIRST);
      sb.loaded("fake-mac", 2, 0);
      sb.loaded("fake-linux", 4, 2.4);
      const next = async (file: string, text: string) => {
        for (const place of ["local", "fake-mac"] as const) lay(sb.at(place), { [file]: text });
        await sb.passes(["test"], on("all"));
        return learned(sb);
      };
      const first = await next("speed", "10");
      expect(new Set(["m1", MACHINE]).isSupersetOf(new Set(Object.keys(first)))).toBe(true);
      expect(first.m1 === undefined).toBe(!sb.ran("fake-mac"));
      expect(Object.assign({}, ...Object.values(first))).toEqual(
        means(Object.fromEntries(FIRST.map((name) => [name, SIZES[name] * 10_000]))),
      );
      const second = await next("speed", "20");
      expect(await next("notimes", "")).toEqual(second);
    });
  });

  it("leads a gate and runs the static checks in a short queue of this machine under all", async () => {
    const sb = makeCase();
    for (const [args, active] of [
      ["run gate", ""],
      ["run secrets", "1"],
      ["run typecheck", "1"],
      ["run lint --strict", "1"],
    ] as const) {
      await sb.passes(args.split(" "), on("all"));
      expect(sb.lastCall("local")).toMatchObject({ active, args });
    }
    expect([sb.connections(), sb.held("local")]).toEqual([[], []]);
    const queue = join(sb.home, ".cache/ana-runner/held/local-static");
    const pid = String(runtimeProcess.pid);
    expect(readdirSync(queue).flatMap((slot) => readdirSync(join(queue, slot)))).toEqual([]);
    lay(queue, { [`slot-1/${pid}`]: null, [`slot-2/${pid}`]: null });
    await sb.ends(75, ["run", "lint"], on("all", NO_WAIT));
    expect((await sb.run(["run", "typecheck"], on("all", { ANA_HOSTS: "not json" }))).status).not.toBe(0);
  });

  it("tries a chunk's places under all least busy first, breaking a tie by load rank, whatever the load rank says", async () => {
    const sb = makeCase({ copySource: true });
    sb.tests("test/a.test.ts");
    sb.hold("local", [1]);
    const hosts = { ANA_HOSTS: JSON.stringify(HOSTED.map((ssh) => entry(ssh, ssh, 4))) };
    const rows: readonly {
      busy: number[];
      load: number[];
      runs?: number[];
      takes: (typeof HOSTED)[number];
    }[] = [
      { busy: [0, 1, 2], load: [0.4, 0, 0], takes: "fake-mac" },
      { busy: [2, 0, 1], load: [0, 0.4, 0], takes: "fake-linux" },
      { busy: [1, 2, 0], load: [0, 0, 0.4], takes: "fake-peer" },
      { busy: [2, 1, 0], load: [0, 0, 0.4], takes: "fake-peer" },
      { busy: [1, 1, 3], load: [0.2, 0, 0], takes: "fake-linux" },
      { busy: [0, 0, 2], load: [0, 0.2, 0], takes: "fake-mac" },
      { busy: [0, 0, 1], load: [0.4, 0, 0], runs: [1, 2, 0], takes: "fake-mac" },
      { busy: [1, 0, 3], load: [0, 0, 0.4], runs: [1, 2, 0], takes: "fake-peer" },
    ];
    for (const { busy, load, runs = [], takes } of rows) {
      const slots = runs.length === 0 ? [4, 3, 2, 1] : [1, 2, 3, 4];
      const before = HOSTED.map((place) => sb.calls(place).length);
      for (const [at, place] of HOSTED.entries()) {
        sb.hold(place, slots.slice(0, busy[at] ?? 0));
        sb.loaded(place, 4, 4 * (load[at] ?? 0), "Darwin", runs[at]);
      }
      await sb.passes(["test", "test/a.test.ts"], on("all", hosts));
      const taken = HOSTED.filter((place, at) => sb.calls(place).length > (before[at] ?? 0));
      expect([busy, load, runs, taken]).toEqual([busy, load, runs, [takes]]);
    }
  });

  it("leaves a host with a campaign alone under auto, however idle it looks, while another answers", async () => {
    const sb = makeCase();
    sb.loaded("fake-mac", 2, 0, "Darwin", 1);
    sb.loaded("fake-linux", 4, 40);
    sb.loaded("fake-peer", 1, 0, "Darwin", 2);
    sb.hold("local", [1]);
    await sb.passes(["test"], on("auto", { ANA_HOSTS: JSON.stringify([M1, ZBOOK, PEER]) }));
    expect(HOSTED.filter(sb.ran)).toEqual(["fake-linux"]);
  });

  it("keeps a cool host's second slot ahead of a hot host's first under auto", async () => {
    const sb = makeCase();
    sb.loaded("fake-mac", 2, 0.1);
    sb.loaded("fake-linux", 4, 8);
    sb.hold("local", [1]);
    sb.hold("fake-mac", [1]);
    await sb.passes(["run", "typecheck"], on("auto"));
    expect([sb.calls("fake-mac").length, sb.calls("fake-linux").length]).toEqual([1, 0]);
  });
});

describe.concurrent("what reaches the host", () => {
  it("is the working tree as it stands, on HEAD's own parent, without env files or what git ignores", async () => {
    const sb = makeCase({ copySource: true });
    const target = sb.slot("fake-mac", 1);
    const head = (cwd: string, at = "HEAD") => git(cwd, "rev-parse", at).trim();
    const own = head(sb.source);
    const PRIVATE = [
      ".env",
      ".env.local",
      "nested/.env",
      "ignored/private",
      "node_modules/local",
      "runs/state",
      "nested/tools/runs/state",
    ];
    const caches = ["node_modules/cache", "packages/ui/node_modules/cache", "test/.test-timings.json"];
    const filled = (names: readonly string[], text: string) =>
      Object.fromEntries(names.map((name) => [name, text]));
    lay(sb.source, {
      edited: "unstaged",
      "new file": "new",
      staged: "staged",
      ...filled(PRIVATE, "private"),
    });
    rmSync(join(sb.source, "deleted"));
    git(sb.source, "add", "staged");
    lay(target, {
      ...filled(["stale", ".env", "ignored/old", ...caches], "old"),
      ".scratch/old/workspace": null,
    });
    symlinkSync(join(target, "node_modules"), join(target, ".scratch/old/workspace/node_modules"));
    const status = git(sb.source, "status", "--porcelain");

    const told = { ANA_CLIMB: "1", ANA_LINT_PATHS: "src/a.ts", ANA_TEST_IDLE_SECONDS: "2" };
    await sb.passes(["test", "test/example.test.ts"], on("m1", told));
    for (const [name, content] of Object.entries({
      edited: "unstaged",
      "new file": "new",
      staged: "staged",
      "tools/runs/discover.ts": "tracked",
    })) {
      expect(readFileSync(join(target, name), "utf8")).toBe(content);
      expect(git(target, "show", `HEAD:${name}`)).toBe(content);
    }
    const gone = ["deleted", "stale", ".env", ".env.local", "nested", "ignored", "runs", ".scratch"];
    for (const name of [...gone, "node_modules/local"])
      expect([name, existsSync(join(target, name))]).toEqual([name, false]);
    for (const name of caches) expect(readFileSync(join(target, name), "utf8")).toBe("old");
    expect(git(target, "status", "--porcelain")).toBe("");
    expect(head(target, "HEAD^")).toBe(head(sb.source, "HEAD^"));
    expect([head(sb.source), git(sb.source, "status", "--porcelain")]).toEqual([own, status]);
    expect(sb.lastCall("fake-mac")).toMatchObject({
      args: "run test test/example.test.ts",
      active: "1",
      climb: "1",
      paths: "src/a.ts",
      hostLoad: "2",
    });

    rmSync(join(sb.source, "new file"));
    rmSync(join(target, ".git"), { recursive: true });
    lay(target, { ".git": "gitdir: /nowhere\n" });
    await sb.passes(["test"], on("m1"));
    expect(existsSync(join(target, "new file"))).toBe(false);

    for (const name of PRIVATE) rmSync(join(sb.source, name), { force: true });
    git(sb.source, "add", "-A");
    commit(sb.source, "third");
    await sb.passes(["test"], on("m1"));
    expect(head(target)).toBe(head(sb.source));
  });

  it("is nothing for a checkout it already holds, whose paths it translates, until an edit", async () => {
    const sb = makeCase({ copySource: true });
    const next = async (...args: string[]) => {
      writeFileSync(sb.log, "");
      const { stderr } = await sb.passes(["test", ...args], on("m1"));
      return [/runner: (reused|sent) /u.exec(stderr)?.[1], sb.connections().length];
    };
    await next();
    expect(git(sb.slot("fake-mac", 1), "rev-parse", "HEAD")).toBe(git(sb.source, "rev-parse", "HEAD"));
    const paths = [join(sb.source, "test/example.test.ts"), `${sb.source}/`, "/tmp/outside.test.ts"];
    expect(await next(...paths)).toEqual(["reused", 3]);
    expect(sb.lastCall("fake-mac")?.args).toBe("run test test/example.test.ts . /tmp/outside.test.ts");
    lay(sb.source, { edited: "changed-again" });
    expect(await next()).toEqual(["sent", 4]);
    expect(readFileSync(join(sb.slot("fake-mac", 1), "edited"), "utf8")).toBe("changed-again");
  });

  it.each<[string | null, string[], status: number]>([
    [null, ["exit:3"], 3],
    ["zero", ["exit:3"], 3],
    ["drops", ["exit:3"], 255],
    ["nostart", ["exit:0"], 69],
    [null, ["nostart", "exit:3"], 69],
    [null, ["nostart", "exit:0"], 0],
  ])(
    "answers with the task's own status, or no verdict: a host that %s, a task of %j",
    async (state, args, status) => {
      const sb = makeCase();
      if (state !== null) sb.mark("fake-mac", state);
      await sb.ends(status, ["test", ...args], on("m1"));
      expect(sb.calls("fake-mac")).toHaveLength(state === "nostart" || state === "drops" ? 0 : 1);
    },
  );

  it("travels over the shared connection, also where the temp root holds a space", async () => {
    const sb = makeCase({ copySource: true });
    const spaced = mkdtempSync("/tmp/ana r-");
    cleanups.push(spaced);
    lay(sb.source, { spaced: "carried" });
    await sb.passes(["test"], on("m1", { TMPDIR: spaced, ANA_TEST_TMPDIR: spaced }));
    expect(readFileSync(sb.log, "utf8")).toContain(`ControlPath=${spaced}/`);
    expect(readFileSync(join(sb.slot("fake-mac", 1), "spaced"), "utf8")).toBe("carried");
  });

  it("is sent again after a dropped connection", async () => {
    const sb = makeCase({ copySource: true });
    lay(sb.source, { retried: "after a dropped push" });
    lay(sb.at("fake-mac"), { flaky: "2\n" });
    await sb.passes(["test"], on("m1"));
    expect(sb.connections().filter(({ how }) => how === "dropped")).toHaveLength(1);
    expect(readFileSync(join(sb.slot("fake-mac", 1), "retried"), "utf8")).toBe("after a dropped push");
  });

  it.each<[string, state: string | null, more: Env, tries: number, status: number]>([
    ["does not answer", "down", {}, 3, 69],
    ["says no free space", "garbled", {}, 1, 69],
    ["lacks room", null, { ANA_RUNNER_MIN_FREE_GB: "1000000" }, 1, 69],
    ["is asked for no number", null, { ANA_RUNNER_MIN_FREE_GB: "invalid" }, 1, 2],
  ])("is nothing where the host %s", async (_what, state, more, tries, status) => {
    const sb = makeCase();
    const slot = sb.slot("fake-mac", 1);
    lay(slot, { edited: "untouched" });
    if (state !== null) sb.mark("fake-mac", state);
    await sb.ends(status, ["test"], on("m1", more));
    expect(sb.connections()).toHaveLength(tries);
    expect(readFileSync(join(slot, "edited"), "utf8")).toBe("untouched");
    expect(sb.calls("fake-mac")).toEqual([]);
  });
});

function jobsOf(sb: Case) {
  const jobs: (readonly [Bun.Subprocess, string])[] = [];
  const start = (choice: string, more: Env = {}) => {
    const job = join(sb.dir, `job-${String(jobs.length)}`);
    const child = capturedSpawn([sb.shim, "test", `hold:${job}`], {
      cwd: sb.source,
      env: { ...sb.env, ...on(choice, more) },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    jobs.push([child, job]);
    return [child, job] as const;
  };
  const finish = async ([child, job]: readonly [Bun.Subprocess, string]) => {
    writeFileSync(`${job}.release`, "");
    return await child.exited;
  };
  return {
    start,
    started: async (choice: string, more: Env = {}) => {
      const [child, job] = start(choice, more);
      await waitFor(() => existsSync(`${job}.ready`) || child.exitCode !== null);
      expect(child.exitCode).toBeNull();
      return [child, job] as const;
    },
    finish,
    async [Symbol.asyncDispose]() {
      for (const job of jobs) await finish(job);
    },
  };
}

describe.concurrent("the slots", () => {
  it("fill one on every idle host under auto before a second on any", async () => {
    const sb = makeCase();
    sb.loaded("fake-mac", 2, 0);
    sb.loaded("fake-linux", 4, 0);
    await using jobs = jobsOf(sb);
    await jobs.started("auto");
    await jobs.started("auto");
    expect(sb.held("fake-mac").length).toBeLessThanOrEqual(1);
    await jobs.started("auto");
    expect(sb.held("fake-linux")).toHaveLength(1);
    await jobs.started("auto");
    expect((["fake-mac", "local", "fake-linux"] as const).map((place) => sb.held(place).length)).toEqual([
      2, 1, 1,
    ]);
    await sb.ends(75, ["test"], on("auto", NO_WAIT));
  });

  it("hold one task and its own tree each, up to the host's count, another host unhindered", async () => {
    const sb = makeCase({ copySource: true });
    const edited = (k: number) => readFileSync(join(sb.slot("fake-mac", k), "edited"), "utf8");
    await using jobs = jobsOf(sb);
    const first = await jobs.started("m1");
    lay(sb.source, { edited: "second snapshot" });
    const second = await jobs.started("m1");
    expect([edited(1), edited(2)]).toEqual(["committed", "second snapshot"]);
    const other = await jobs.started("zbook");
    for (const host of ["zbook", "m1"]) await sb.ends(75, ["test"], on(host, NO_WAIT));
    expect(sb.calls("local")).toEqual([]);
    expect(await jobs.finish(first)).toBe(0);
    await sb.passes(["test"], on("m1", { ANA_RUNNER_QUEUE_WAIT: "5" }));
    expect([await jobs.finish(other), await jobs.finish(second)]).toEqual([0, 0]);
    expect(sb.held("fake-mac")).toEqual([]);
  });

  it("pass from a dead or an older runner to the next task, never from a live one", async () => {
    const sb = makeCase();
    await using jobs = jobsOf(sb);
    sb.hold("fake-mac", [1, 2], 99_999_999);
    const taken = [await jobs.started("m1", NO_WAIT), await jobs.started("m1", NO_WAIT)];
    expect(sb.held("fake-mac")).toHaveLength(2);
    for (const job of taken) expect(await jobs.finish(job)).toBe(0);
    sb.hold("fake-mac", [1, 2]);
    await sb.ends(75, ["test"], on("m1", NO_WAIT));
    sb.hold("fake-mac", []);
    lay(sb.queueOf("fake-mac"), { "slot-1": "stray", "slot-2": "stray" });
    await sb.passes(["test"], on("m1", NO_WAIT));
  });

  it("each go to one of the tasks that reach them together", async () => {
    const sb = makeCase();
    await using jobs = jobsOf(sb);
    const together = Array.from({ length: 6 }, () => jobs.start("m1", NO_WAIT));
    await waitFor(() =>
      together.every(([child, job]) => child.exitCode !== null || existsSync(`${job}.ready`)),
    );
    const codes = together.map(([child]) => child.exitCode);
    expect([75, null].map((code) => codes.filter((one) => one === code).length)).toEqual([4, 2]);
    expect(sb.held("fake-mac")).toHaveLength(2);
  });
});

describe("this machine", () => {
  it("reaps an orphaned test worker of the checkout and spares an orphan that only names it", async () => {
    const sb = makeCase({ copySource: true });
    const orphan = (argv0: string): number => {
      const start = 'exec -a "$1" sleep 300 >/dev/null 2>&1 & echo $!';
      return Number(execTextSync("bash", ["-c", start, "orphan", argv0]).trim());
    };
    const simulator = orphan(`${sb.source}/campaigns/c/workspace/.toolchain/qemu/qemu-system-xtensa`);
    const worker = orphan(`stand-in-test-worker ${sb.source}`);
    const filtered = join(sb.dir, "filtered-ps");
    script(
      join(filtered, "ps"),
      `#!/bin/sh
case "$*" in
  *command=*) ${realPs} "$@" | awk -v t='${sb.source}' '{ sub(/stand-in-test-worker/, "bun test --test-worker") } index($0, t) || $1 == 1' ;;
  *) exec ${realPs} "$@" ;;
esac
`,
    );
    const parentOf = (pid: number): string =>
      spawnTextSync(realPs, ["-o", "ppid=", "-p", String(pid)]).stdout.trim();
    try {
      await waitFor(() => parentOf(worker) === "1", 5);
      const local = await sb.passes(["test"], on("here", { PATH: `${filtered}:${sb.env.PATH ?? ""}` }));
      expect(sb.lastCall("local")).toMatchObject({ bun: join(sb.home, PINNED), active: "1" });
      expect(sb.connections()).toEqual([]);
      expect(local.stderr).toContain(String(worker));
      expect(local.stderr).not.toContain(String(simulator));
      expect(parentOf(simulator)).toBe("1");
      await waitFor(() => parentOf(worker) === "", 5);
    } finally {
      spawnTextSync("kill", ["-KILL", String(simulator), String(worker)]);
    }
  });

  it("ends a task at its deadline and returns at once from one that ends before it", async () => {
    const sb = makeCase();
    const timed = async (task: string, wall: string) => {
      const started = performance.now();
      const { status } = await sb.now(["test", task], on("here", { ANA_RUNNER_WALL: wall }));
      return [status, performance.now() - started] as const;
    };
    const [hung, hungFor] = await timed(`hold:${join(sb.dir, "hung")}`, "1");
    expect(hung).not.toBe(0);
    expect(hungFor).toBeLessThan(4000);
    const [quick, quickFor] = await timed("exit:4", "30");
    expect(quick).toBe(4);
    expect(quickFor).toBeLessThan(3000);
    expect(sb.held("local")).toEqual([]);
  });

  it("ends its task and frees the slot when it is told to stop", async () => {
    const sb = makeCase();
    await using jobs = jobsOf(sb);
    const [child] = await jobs.started("here");
    expect(sb.held("local")).toHaveLength(1);
    child.kill("SIGTERM");
    expect(await child.exited).toBe(130);
    expect(sb.held("local")).toEqual([]);
  });
});
