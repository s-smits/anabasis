import { hashJsonBytes } from "../meta/json-runtime.ts";
import { tmpdir } from "../meta/os.ts";
import { runtimeProcess } from "../meta/process.ts";
import { LINUX_BWRAP_ID, linuxBwrapSupport, nodeRuntimeReadRoots } from "./linux-bwrap.ts";
import type { LinuxBwrapRuntime } from "./linux-bwrap.ts";
import { covers, DARWIN_SEATBELT_ID, darwinSeatbeltSupport } from "./darwin-seatbelt.ts";
import type { DarwinSeatbeltRuntime } from "./darwin-seatbelt.ts";
import { canonicalRoots, closedHome, userTempRules } from "./policy.ts";

export type OsIsolationRuntime = DarwinSeatbeltRuntime & LinuxBwrapRuntime;

interface OsIsolationSupport {
  ok: boolean;
  reason: string | null;
  mechanismId: string;
  mechanismPath: string;
  mechanismDigest: string | null;
}

export function osIsolationSupport(runtime: OsIsolationRuntime = {}): OsIsolationSupport {
  const platform = runtime.platform ?? runtimeProcess.platform;
  if (platform === "darwin") return { mechanismId: DARWIN_SEATBELT_ID, ...darwinSeatbeltSupport(runtime) };
  if (platform === "linux") return { mechanismId: LINUX_BWRAP_ID, ...linuxBwrapSupport(runtime) };
  return {
    ok: false,
    reason: "no OS isolation mechanism is available on this platform",
    mechanismId: "none",
    mechanismPath: "",
    mechanismDigest: null,
  };
}

export const HOST_SOLVE_ISOLATION_PROFILE_ID = "harness-host-solve-isolated";

export interface SolveIsolationPolicy {
  profileId: typeof HOST_SOLVE_ISOLATION_PROFILE_ID;
  policyHash: string;
  deniedReadRoots: string[];
  allowedReadRoots: string[];
  mechanismPath: string;
  mechanismId: string;
  network: boolean;
}

export function solveIsolationPolicy(input: {
  repoRoot: string;
  otherTrees?: readonly string[];
  packRoots?: readonly string[];
  runtime?: OsIsolationRuntime;
  readAllowRoots?: readonly string[];
  network?: boolean;
}): SolveIsolationPolicy | { unsupported: string } {
  const support = osIsolationSupport(input.runtime);
  if (!support.ok || support.mechanismDigest === null) {
    return { unsupported: support.reason ?? "the OS isolation mechanism is unavailable" };
  }
  const home = closedHome();
  if (home === undefined) {
    return { unsupported: "HOME is a relative path, so the wall cannot name the home it closes" };
  }
  const reads = canonicalRoots([
    input.repoRoot,
    ...(input.otherTrees ?? []),
    ...(input.packRoots ?? []),
    home,
  ]);
  const sharedTmp = canonicalRoots([tmpdir(), ...userTempRules().shared]);
  const allowedReads = canonicalRoots([...nodeRuntimeReadRoots(), ...(input.readAllowRoots ?? [])]).filter(
    (path) => reads.some((root) => covers(root, path)) || sharedTmp.some((root) => covers(root, path)),
  );
  const network = input.network ?? true;
  const identity = {
    profileId: HOST_SOLVE_ISOLATION_PROFILE_ID,
    mechanism: { path: support.mechanismPath, sha256: support.mechanismDigest },
    default: support.mechanismId === DARWIN_SEATBELT_ID ? "deny" : "allow",
    deniedReads: reads,
    deniedWrites: reads,
    allowedReads,
  };
  return {
    profileId: HOST_SOLVE_ISOLATION_PROFILE_ID,
    policyHash: hashJsonBytes(network ? identity : { ...identity, network }),
    deniedReadRoots: reads,
    allowedReadRoots: allowedReads,
    mechanismPath: support.mechanismPath,
    mechanismId: support.mechanismId,
    network,
  };
}
