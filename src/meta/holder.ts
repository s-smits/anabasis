import {
  closeSync,
  existsSync,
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

const own = new Map<number, string>();

function recordOf(pid: number, tz: "utc" | "ambient" = "utc"): string | null {
  const env = tz === "utc" ? { ...runtimeProcess.env, TZ: "UTC", LC_ALL: "C" } : runtimeProcess.env;
  const { exitCode, stdout, stderr } = runSync(["/bin/ps", "-o", "lstart=", "-p", String(pid)], { env });
  if (exitCode !== 0 && (exitCode !== 1 || stderr.length > 0)) return null;
  const start = decodeOutput(stdout).trim();
  return start === "" ? "" : `${String(pid)} ${hostname()} ${start}`;
}

function ownRecord(): string {
  const { pid } = runtimeProcess;
  const cached = own.get(pid);
  if (cached !== undefined && cached !== "") return cached;
  const record = recordOf(pid) ?? "";
  if (record !== "") own.set(pid, record);
  return record;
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
  if (record === "") return null;
  const pid = Number.parseInt(record, 10);
  for (const tz of ["utc", "ambient"] as const) {
    const live = recordOf(pid, tz);
    if (live === null) return record.startsWith(`${String(pid)} ${hostname()} `) ? { pid, note: "" } : null;
    if (matchesRecord(record, live)) return { pid, note: record.slice(live.length + 1) };
  }
  return null;
}

export const held = (file: string): boolean => holderOf(file) !== null;

export const hold = (file: string, note = ""): boolean => take(file, note) !== null;

export function take(file: string, note = ""): string | null {
  const mine = ownRecord();
  if (mine === "") return null;
  const guard = openSync(dirname(file), "r");
  try {
    lockExclusiveSync(guard);
    if (held(file)) return null;
    const replaced = recordIn(file);
    const written = `${file}.next`;
    rmSync(written, { force: true });
    symlinkSync([mine, ...(note === "" ? [] : [note])].join(" "), written);
    renameSync(written, file);
    return replaced;
  } finally {
    closeSync(guard);
  }
}

export function release(file: string): void {
  const dir = dirname(file);
  if (!existsSync(dir)) return;
  let guard: number;
  try {
    guard = openSync(dir, "r");
  } catch {
    return;
  }
  try {
    lockExclusiveSync(guard);
    const record = recordIn(file);
    if (matchesRecord(record, ownRecord())) rmSync(file, { force: true });
  } finally {
    closeSync(guard);
  }
}
