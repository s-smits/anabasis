import {
  closeSync,
  lockExclusiveSync,
  openSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "./filesystem.ts";
import { hostname } from "./os.ts";
import { dirname } from "./path.ts";
import { runtimeProcess } from "./process.ts";
import { decodeOutput, runSync } from "./subprocess.ts";

let own = "";
const MAX_PID = runtimeProcess.platform === "darwin" ? 99_998 : 4_194_304;

function recordOf(pid: number): string | null {
  const { exitCode, stdout, stderr } = runSync(["/bin/ps", "-o", "lstart=", "-p", String(pid)], {
    env: { ...runtimeProcess.env, TZ: "UTC", LC_ALL: "C" },
  });
  if (exitCode !== 0 && (exitCode !== 1 || stderr.length > 0)) return null;
  const start = decodeOutput(stdout).trim();
  return start === "" ? "" : `${String(pid)} ${hostname()} ${start}`;
}

function ownRecord(): string {
  if (own === "") own = recordOf(runtimeProcess.pid) ?? "";
  return own;
}

const matchesRecord = (record: string, live: string): boolean =>
  live !== "" && (record === live || record.startsWith(`${live} `));

export function recordIn(file: string): string {
  try {
    return readlinkSync(file);
  } catch {
    return "";
  }
}

export function holderOf(file: string): { readonly pid: number; readonly note: string } | null {
  const record = recordIn(file);
  const pid = Number.parseInt(record, 10);
  if (!(pid > 0 && pid <= MAX_PID) || !record.startsWith(`${String(pid)} ${hostname()} `)) return null;
  const live = recordOf(pid);
  if (live === null) return { pid, note: "" };
  return matchesRecord(record, live) ? { pid, note: record.slice(live.length + 1) } : null;
}

export const held = (file: string): boolean => holderOf(file) !== null;

export const hold = (file: string, note = ""): boolean => take(file, note) !== null;

function locked<T>(file: string, act: () => T): T {
  const guard = openSync(dirname(file), "r");
  try {
    lockExclusiveSync(guard);
    return act();
  } finally {
    closeSync(guard);
  }
}

function writeLink(file: string, target: string): void {
  const written = `${file}.next`;
  rmSync(written, { force: true });
  symlinkSync(target, written);
  renameSync(written, file);
}

export function take(
  file: string,
  note = "",
  allow: (replaced: string) => boolean = () => true,
): string | null {
  const mine = ownRecord();
  if (mine === "") throw new Error("cannot identify current process for lock");
  return locked(file, () => {
    if (held(file)) return null;
    const replaced = recordIn(file);
    if (!allow(replaced)) return null;
    writeLink(file, note === "" ? mine : `${mine} ${note}`);
    return replaced;
  });
}

export function release(file: string, restore = ""): void {
  try {
    locked(file, () => {
      if (!matchesRecord(recordIn(file), ownRecord())) return;
      if (restore === "") rmSync(file);
      else writeLink(file, restore);
    });
  } catch {
    // A record left behind reads as free once this process ends.
  }
}
