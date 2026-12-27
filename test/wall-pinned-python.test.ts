import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/meta/filesystem.ts";
import { parseJsonAs } from "../src/meta/json-runtime.ts";
import { dirname, join } from "../src/meta/path.ts";
import { capturedExecPath, runtimeProcess } from "../src/meta/process.ts";
import { decodeOutput, runSync } from "../src/meta/subprocess.ts";
import { pinnedPythonDir } from "../src/sandbox/toolchain.ts";
import { toolchainTemp } from "./helpers/toolchain-temp.ts";
import { lay } from "./helpers/lay.ts";

const REPO = realpathSync(join(import.meta.dir, ".."));
const made: string[] = [];
afterAll(() => {
  for (const path of made) rmSync(path, { recursive: true, force: true });
});
function temp(prefix: string): string {
  const dir = toolchainTemp(prefix);
  made.push(dir);
  return dir;
}

function inSeat(home: string, commands: readonly string[]): string[] {
  const { exitCode, stdout, stderr } = runSync(
    [
      capturedExecPath,
      join(import.meta.dir, "helpers/walled-commands.ts"),
      temp("ana-pinned-repo"),
      ...commands,
    ],
    { cwd: REPO, env: { ...runtimeProcess.env, HOME: home }, timeout: 60_000 },
  );
  expect(decodeOutput(stderr)).toBe("");
  expect(exitCode).toBe(0);
  return parseJsonAs<string[]>(decodeOutput(stdout));
}

function wallPath(home: string, cwd = REPO): string[] {
  const script = `import { toolchainPathDirs } from "${join(REPO, "src/sandbox/toolchain.ts")}";
console.log(JSON.stringify(toolchainPathDirs()));`;
  const { stdout } = runSync([capturedExecPath, "-e", script], {
    cwd,
    env: { ...runtimeProcess.env, HOME: home },
  });
  return parseJsonAs<string[]>(decodeOutput(stdout));
}

describe("the pinned Python", () => {
  test("an empty home puts nothing from the working directory on the wall's path", () => {
    const cwd = temp("ana-pinned-cwd");
    mkdirSync(join(cwd, pinnedPythonDir("")), { recursive: true });
    expect(wallPath("", cwd).filter((dir) => !dir.startsWith("/") || dir.startsWith(cwd))).toEqual([]);
  });

  test("a relative home puts nothing from the working directory on the path, and the wall refuses to start", () => {
    const cwd = temp("ana-pinned-cwd");
    mkdirSync(join(cwd, pinnedPythonDir(".")), { recursive: true });
    expect(wallPath(".", cwd).filter((dir) => !dir.startsWith("/") || dir.startsWith(cwd))).toEqual([]);
    const script = `import { solveIsolationPolicy } from "${join(REPO, "src/sandbox/isolation.ts")}";
const policy = solveIsolationPolicy({ repoRoot: "${REPO}" });
console.log(JSON.stringify("unsupported" in policy ? policy.unsupported : policy.deniedReadRoots));`;
    for (const home of [".", "relative/home"]) {
      const { stdout } = runSync([capturedExecPath, "-e", script], {
        cwd,
        env: { ...runtimeProcess.env, HOME: home },
      });
      expect(parseJsonAs<unknown>(decodeOutput(stdout)), home).toBe(
        "HOME is a relative path, so the wall cannot name the home it closes",
      );
    }
  });

  test("the wall's path has the pinned folder first where it exists, and is as it was where it does not", () => {
    const home = temp("ana-pinned-home");
    const without = wallPath(home);
    expect(without).not.toContain(pinnedPythonDir(home));
    const brewed = ["/usr/local/opt", "/opt/homebrew/opt", "/opt/zerobrew/opt"]
      .filter(existsSync)
      .flatMap((opt) => readdirSync(opt).map((name) => join(opt, name, "libexec", "bin")))
      .filter((path) => /\/python[^/]*\/libexec/u.test(path) && existsSync(path));
    expect(brewed.filter((path) => !without.includes(path))).toEqual([]);
    const own = [".cargo/bin", ".pyenv/bin", ".pyenv/shims"].map((name) => join(home, name));
    for (const path of own) mkdirSync(path, { recursive: true });
    expect(wallPath(home).filter((path) => path.startsWith(home))).toEqual(own);
    for (const path of own) rmSync(path, { recursive: true });
    mkdirSync(join(dirname(pinnedPythonDir(home)), "versions", "x", "bin"), { recursive: true });
    symlinkSync("versions/x/bin", pinnedPythonDir(home));
    const withPin = wallPath(home);
    expect(withPin[0]).toBe(pinnedPythonDir(home));
    expect(withPin.slice(1)).toEqual(without);

    const [seatPath = ""] = inSeat(home, ['printf "%s" "$PATH"']);
    const cmdPath = seatPath.split(":");
    expect(cmdPath.indexOf(pinnedPythonDir(home))).toBe(0);
    expect(cmdPath.indexOf(pinnedPythonDir(home))).toBeLessThan(
      cmdPath.indexOf(dirname(realpathSync.native(capturedExecPath))),
    );
  });

  test("a seat runs it first from a home it otherwise cannot read", () => {
    const home = temp("ana-pinned-home");
    const pin = pinnedPythonDir(home);
    const bin = join(dirname(pin), "versions", "stand-in", "bin");
    lay(bin, { "python3": "#!/bin/sh\necho pinned stand-in\n" });
    chmodSync(join(bin, "python3"), 0o755);
    symlinkSync("versions/stand-in/bin", pin);
    writeFileSync(join(home, "held-back"), "the operator's own\n");

    const [path, answer, refused] = inSeat(home, [
      "command -v python3",
      "python3",
      `cat ${join(home, "held-back")} 2>&1 || echo refused`,
    ]);
    expect(path).toBe(join(pin, "python3"));
    expect(answer).toBe("pinned stand-in");
    expect(refused).toContain("refused");
    expect(refused).not.toContain("the operator's own");
  });

  test("a machine with no pin has none on its path, and finds what it always found", () => {
    const home = temp("ana-pinned-home");
    const [path] = inSeat(home, ["command -v python3 || echo none"]);
    expect(path).not.toContain("ana-python");
    expect(path).not.toContain(home);
  });
});
