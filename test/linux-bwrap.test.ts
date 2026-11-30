import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { tmpdir } from "../src/meta/os.ts";
import { join } from "../src/meta/path.ts";
import { afterAll, describe, expect, it } from "bun:test";
import {
  bwrapCommandArgs,
  bwrapTmpfsDenies,
  linuxBwrapSupport,
  nodeRuntimeReadRoots,
} from "../src/sandbox/linux-bwrap.ts";
import { runtimeProcess } from "../src/meta/process.ts";

const root = mkdtempSync(join(tmpdir(), "ana-linux-bwrap-reuse-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("Linux bubblewrap support", () => {
  it("runs the canary once per unchanged bwrap binary and again after the binary is rewritten", () => {
    const bwrap = join(root, "bwrap");
    const log = join(root, "canary.log");
    const script = (marker: string) => `#!/bin/sh\n# ${marker}\necho ran >> "${log}"\nexit 0\n`;
    writeFileSync(bwrap, script("one"));
    chmodSync(bwrap, 0o755);
    const runtime = { platform: "linux" as const, bwrapPath: bwrap, outerSandboxed: false };
    const first = linuxBwrapSupport(runtime);
    expect(first.ok).toBe(true);
    expect(linuxBwrapSupport(runtime)).toEqual(first);
    expect(readFileSync(log, "utf8")).toBe("ran\n");

    writeFileSync(bwrap, script("two-with-more-bytes"));
    const rewritten = linuxBwrapSupport(runtime);
    expect(rewritten.ok).toBe(true);
    expect(rewritten.mechanismDigest).not.toBe(first.mechanismDigest);
    expect(readFileSync(log, "utf8")).toBe("ran\nran\n");
  });
});

describe("the resolver an open network needs", () => {
  const commandArgs = (network: boolean) =>
    bwrapCommandArgs({
      network,
      readDenies: ["/run"],
      readAllowRoots: [],
      scratchRoots: [],
      keptRoots: [],
      remounts: [],
      environment: {},
    });

  // Opening egress is not reaching a name: Ubuntu points /etc/resolv.conf into the closed /run, so a
  // wall binding only /etc leaves the resolver a dangling symlink.
  it("binds nothing extra while the network stays closed", () => {
    const args = commandArgs(false);
    expect(args).toContain("--unshare-net");
    expect(args.filter((arg) => arg.endsWith("resolv.conf"))).toEqual([]);
  });

  // A resolver that is a file under /etc already reads through the root bind, as on GitHub's Ubuntu
  // runner.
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
    const descriptor = Object.getOwnPropertyDescriptor(runtimeProcess, "execPath");
    Object.defineProperty(runtimeProcess, "execPath", {
      ...descriptor,
      value: join(tmpdir(), "ana-absent-runtime", "bin", "bun"),
    });
    try {
      // The controller launches `capturedExecPath`, captured before any generated module ran; read from
      // the live global, the reopened roots would lose the runtime's own prefix and a walled command
      // could not start it.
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
    // A symlink to a file is masked with --ro-bind /dev/null (--tmpfs fails ENOTDIR on Linux), and so
    // is its canonical target outside denied roots.
    expect(args).toContain("/dev/null");
    expect(args.join(" ")).toContain(`--ro-bind /dev/null ${fileLink}`);
    expect(args.join(" ")).toContain(`--ro-bind /dev/null ${realpathSync.native(targetFile)}`);
    expect(args.join(" ")).not.toContain(`--tmpfs ${fileLink}`);
    // Symlink to a directory mounts --tmpfs on both the link and its external target.
    expect(args.join(" ")).toContain(`--tmpfs ${dirLink}`);
    expect(args.join(" ")).toContain(`--tmpfs ${realpathSync.native(targetDir)}`);
  });
});
