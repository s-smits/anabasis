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
  if (!record.startsWith(`${String(pid)} ${hostname()} `)) return null;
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

export function take(file: string, note = ""): string | null {
  const mine = ownRecord();
  if (mine === "") return null;
  return locked(file, () => {
    if (held(file)) return null;
    const replaced = recordIn(file);
    const written = `${file}.next`;
    rmSync(written, { force: true });
    symlinkSync(note === "" ? mine : `${mine} ${note}`, written);
    renameSync(written, file);
    return replaced;
  });
}

export function release(file: string): void {
  try {
    locked(file, () => {
      if (matchesRecord(recordIn(file), ownRecord())) rmSync(file);
    });
  } catch {
    // A record left behind reads as free once this process ends.
  }
}
