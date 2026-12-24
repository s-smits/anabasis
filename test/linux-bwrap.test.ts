import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { capturedExecPath, runtimeProcess } from "../src/meta/process.ts";
import { join } from "../src/meta/path.ts";
import { afterAll, describe, expect, it } from "bun:test";
import {
  bwrapCommandArgs,
  bwrapTmpfsDenies,
  linuxBwrapSupport,
  nodeRuntimeReadRoots,
} from "../src/sandbox/linux-bwrap.ts";
import { surroundingSandbox } from "../src/sandbox/policy.ts";

const root = mkdtempSync(join(tmpdir(), "ana-linux-bwrap-reuse-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("Linux bubblewrap support", () => {
  it("sees either sign of a sandbox around this process", () => {
    const signs = ["CODEX_SANDBOX", "HARNESS_INNER_UNSANDBOXED", "PATH"];
    expect(signs.map((sign) => surroundingSandbox({ [sign]: "" }))).toEqual([true, true, false]);
  });

  it("runs the canary once per unchanged bwrap binary and again after the binary is rewritten", () => {
    const bwrap = join(root, "bwrap");
    const log = join(root, "canary.log");
    const script = (marker: string) => `#!/bin/sh\n# ${marker}\necho ran >> "${log}"\nexit 0\n`;
    writeFileSync(bwrap, script("one"));
    chmodSync(bwrap, 0o755);
    const runtime = { bwrapPath: bwrap, outerSandboxed: false };
    const first = linuxBwrapSupport(runtime);
    expect(first).toMatchObject({ mechanismId: "linux-bwrap/v1", mechanismPath: bwrap });
    expect(linuxBwrapSupport(runtime)).toEqual(first);
    expect(readFileSync(log, "utf8")).toBe("ran\n");

    writeFileSync(bwrap, script("two-with-more-bytes"));
    const rewritten = linuxBwrapSupport(runtime);
    expect(rewritten).toHaveProperty("mechanismDigest");
    expect(rewritten).not.toEqual(first);
    expect(readFileSync(log, "utf8")).toBe("ran\nran\n");
  });

  it("attests real --overlay mounts on scratch dirs, cleans up mode-0000 workdirs, and refuses overlay failures", () => {
    const argsFile = join(root, "overlay-args.txt");
    const probePath = join(root, "probe-dir.txt");
    const bwrapOk = join(root, "bwrap-overlay-ok");
    writeFileSync(
      bwrapOk,
      `#!/bin/sh
printf '%s\\n' "$@" > "${argsFile}"
prev=""
work=""
for arg in "$@"; do
  if [ "$prev" = "--overlay" ]; then
    prev="upper"
  elif [ "$prev" = "upper" ]; then
    work="$arg"
    prev=""
  elif [ "$arg" = "--overlay" ]; then
    prev="--overlay"
  fi
done
if [ -n "$work" ] && [ -d "$work" ]; then
  mkdir -p "$work/work"
  chmod 000 "$work/work"
  dirname "$work" > "${probePath}"
fi
exit 0
`,
    );
    chmodSync(bwrapOk, 0o755);
    const ok = linuxBwrapSupport({ bwrapPath: bwrapOk, outerSandboxed: false });
    expect(ok).toHaveProperty("mechanismDigest");
    const seen = readFileSync(argsFile, "utf8").trim().split("\n");
    expect(seen).toContain("--overlay-src");
    expect(seen).toContain("--overlay");
    expect(seen).not.toContain("--tmp-overlay");
    const staged = readFileSync(probePath, "utf8").trim();
    expect(staged).toContain("bwrap-attest-");
    expect(existsSync(staged)).toBe(false);
    expect(seen).toContain("--unshare-net");

    const bwrapFail = join(root, "bwrap-overlay-einval");
    writeFileSync(bwrapFail, '#!/bin/sh\necho "bwrap: Can\'t mount overlay: Invalid argument" >&2\nexit 1\n');
    chmodSync(bwrapFail, 0o755);
    const refused = linuxBwrapSupport({ bwrapPath: bwrapFail, outerSandboxed: false });
    expect(refused).toHaveProperty("unsupported");
    expect(JSON.stringify(refused)).toContain("Invalid argument");
  });

  it("refuses inside another sandbox, without bubblewrap, and with one that cannot start", () => {
    const broken = join(root, "bwrap-not-executable");
    writeFileSync(broken, "");
    for (const [runtime, told] of [
      [{ bwrapPath: broken, outerSandboxed: true }, "refuses to nest"],
      [{ bwrapPath: join(root, "absent"), outerSandboxed: false }, "is not installed"],
      [{ bwrapPath: broken, outerSandboxed: false }, "refused its baseline policy"],
    ] as const) {
      expect(JSON.stringify(linuxBwrapSupport(runtime))).toContain(told);
    }
  });

  it("classifies unknown option, user-namespace, and generic bwrap canary refusals", () => {
    const cases: readonly (readonly [string, string, string, string])[] = [
      [
        "unknown-opt",
        'if [ "$1" = "--version" ]; then echo "bubblewrap 0.7.0"; exit 0; fi\necho "bwrap: Unknown option --clearenv" >&2\nexit 1\n',
        "--clearenv",
        "installed bubblewrap 0.7.0",
      ],
      [
        "userns",
        'echo "bwrap: No permissions to create a new namespace" >&2\nexit 1\n',
        "unprivileged user namespace",
        "user namespaces disabled",
      ],
      [
        "generic",
        'echo "bwrap: setting up uid map failed" >&2\nexit 1\n',
        "refused its baseline policy",
        "setting up uid map failed",
      ],
    ];
    for (const [name, body, wantA, wantB] of cases) {
      const bwrap = join(root, `bwrap-${name}`);
      writeFileSync(bwrap, `#!/bin/sh\n${body}`);
      chmodSync(bwrap, 0o755);
      const res = linuxBwrapSupport({ bwrapPath: bwrap, outerSandboxed: false });
      for (const want of ["unsupported", wantA, wantB]) expect(JSON.stringify(res)).toContain(want);
    }
  });
});

describe("the resolver an open network needs", () => {
  const commandArgs = (network: boolean) =>
    bwrapCommandArgs({
      network,
      readDenies: ["/run"],
      readAllowRoots: [],
      scratchRoots: [],
      stagedRoots: [],
      remounts: [],
      environment: {},
    });

  it("binds nothing extra while the network stays closed", () => {
    const args = commandArgs(false);
    expect(args).toContain("--unshare-net");
    expect(args.filter((arg) => arg.endsWith("resolv.conf"))).toEqual([]);
    for (const environment of [{ "": "1" }, { "A=B": "1" }, { "A\0B": "1" }, { A: "1\0" }]) {
      expect(() =>
        bwrapCommandArgs({
          network: false,
          readDenies: [],
          readAllowRoots: [],
          scratchRoots: [],
          stagedRoots: [],
          remounts: [],
          environment,
        }),
      ).toThrow("explicit Bubblewrap environment is invalid");
    }
  });

  it.if(runtimeProcess.platform === "linux")(
    "binds the resolved resolver over the closed /run when the network is open",
    () => {
      const args = commandArgs(true);
      expect(args).not.toContain("--unshare-net");
      const resolver = realpathSync("/etc/resolv.conf");
      const own = resolver.startsWith("/run/") ? [resolver, resolver] : [];
      expect(args.filter((arg) => arg === resolver)).toEqual(own);
      if (own.length > 0) expect(args.lastIndexOf(resolver)).toBeGreaterThan(args.indexOf("/run"));
    },
  );
});

describe("the runtime prefix a wall reopens", () => {
  it("holds the captured executable's prefix when generated code reassigns process.execPath", () => {
    const honest = nodeRuntimeReadRoots();
    const ofSystem = /^\/(?:usr|opt)\//u.test(capturedExecPath);
    expect(honest.some((path) => capturedExecPath.startsWith(`${path}/`))).toBe(!ofSystem);
    const descriptor = Object.getOwnPropertyDescriptor(runtimeProcess, "execPath");
    Object.defineProperty(runtimeProcess, "execPath", {
      ...descriptor,
      value: join(tmpdir(), "ana-absent-runtime", "bin", "bun"),
    });
    try {
      expect(nodeRuntimeReadRoots()).toEqual(honest);
    } finally {
      if (descriptor) Object.defineProperty(runtimeProcess, "execPath", descriptor);
    }
  });

  it("masks symlinked denied regular files with /dev/null rather than --tmpfs and hides external targets", () => {
    const dir = join(root, "denies");
    const targetFile = join(root, "real-secret.json");
    const targetDir = join(root, "real-secret-dir");
    mkdirSync(dir, { recursive: true });
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(targetFile, '{"token":"secret"}\n');
    const fileLink = join(dir, "secret.json");
    const dirLink = join(dir, "secret-dir");
    symlinkSync(targetFile, fileLink);
    symlinkSync(targetDir, dirLink);

    const args = bwrapTmpfsDenies([fileLink, dirLink]);
    expect(args).toContain("/dev/null");
    expect(args.join(" ")).toContain(`--ro-bind /dev/null ${fileLink}`);
    expect(args.join(" ")).toContain(`--ro-bind /dev/null ${realpathSync.native(targetFile)}`);
    expect(args.join(" ")).not.toContain(`--tmpfs ${fileLink}`);
    expect(args.join(" ")).toContain(`--tmpfs ${dirLink}`);
    expect(args.join(" ")).toContain(`--tmpfs ${realpathSync.native(targetDir)}`);
  });
});
