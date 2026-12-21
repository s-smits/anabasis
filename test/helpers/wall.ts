import { runtimeProcess } from "../../src/meta/process.ts";
import { solveIsolationPolicy } from "../../src/sandbox/isolation.ts";

const darwin = runtimeProcess.platform === "darwin";

export const CLOSED = darwin ? "Operation not permitted" : "No such file or directory";

export const CLOSED_CODE = darwin ? "EPERM" : "ENOENT";

export const osIsolationSupport = () => ({
  ok: !("unsupported" in solveIsolationPolicy({ repoRoot: runtimeProcess.cwd() })),
});
