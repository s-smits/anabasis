import { existsSync } from "./filesystem.ts";
import { basename, dirname, join } from "./path.ts";
import { runtimeProcess } from "./process.ts";
import { dlopen, FFIType, ptr } from "bun:ffi";

const DECODER = new TextDecoder();
const answers = new Map<string, string | undefined>();

export function darwinAnswer(...command: string[]): string | undefined {
  const asked = command.join(" ");
  if (runtimeProcess.platform === "darwin" && !answers.has(asked)) {
    const found = Bun.which(command[0] ?? "") === null ? undefined : Bun.spawnSync(command);
    const said = found?.success === true ? found.stdout.toString().trim() : "";
    answers.set(asked, said === "" ? undefined : said);
  }
  return answers.get(asked);
}

export function activeDeveloperBinDirs(): string[] {
  const directory = darwinAnswer("xcode-select", "-p");
  return directory === undefined
    ? []
    : [
        join(directory, "usr", "bin"),
        join(directory, "Toolchains", "XcodeDefault.xctoolchain", "usr", "bin"),
      ];
}

export const developerTool = (found: string): string =>
  (dirname(found) === "/usr/bin" ? activeDeveloperBinDirs() : [])
    .map((dir) => join(dir, basename(found)))
    .find(existsSync) ?? found;

let clone: ((from: string, to: string) => boolean) | undefined;

export function clonedAtOnce(source: string, destination: string): boolean {
  clone ??= (() => {
    const { clonefile } = dlopen("/usr/lib/libSystem.B.dylib", {
      clonefile: { args: [FFIType.cstring, FFIType.cstring, FFIType.u32], returns: FFIType.i32 },
    }).symbols;
    return (from: string, to: string) =>
      clonefile(ptr(Buffer.from(`${from}\0`)), ptr(Buffer.from(`${to}\0`)), 0) === 0;
  })();
  return clone(source, destination);
}

const PROC_ALL_PIDS = 1;
const PROC_RUID_ONLY = 5;
const VNODE_PATH_INFO = 9;
const VNODE_INFO_BYTES = 152;
const PATH_BYTES = 1024;
const VNODE_PATH_INFO_BYTES = 2 * (VNODE_INFO_BYTES + PATH_BYTES);
const SHORT_BSD_INFO = 13;
const SHORT_BSD_INFO_BYTES = 64;
const PROGRAM_BYTES = 4096;
const FIRST_PIDS = 4096;
const SYMBOLS = {
  proc_listpids: { args: [FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  proc_pidinfo: {
    args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32],
    returns: FFIType.i32,
  },
  proc_pidpath: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
  proc_regionfilename: { args: [FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
} as const;
let libproc: ReturnType<typeof dlopen<typeof SYMBOLS>>["symbols"] | null = null;

function cString(buffer: Uint8Array): string | null {
  const end = buffer.indexOf(0);
  const text = DECODER.decode(end === -1 ? buffer : buffer.subarray(0, end));
  return text === "" ? null : text;
}

function listedPids(lib: NonNullable<typeof libproc>): Int32Array {
  const uid = runtimeProcess.getuid?.();
  const type = uid === undefined ? PROC_ALL_PIDS : PROC_RUID_ONLY;
  for (let room = FIRST_PIDS; ; room *= 2) {
    const pids = new Int32Array(room);
    const bytes = lib.proc_listpids(type, uid ?? 0, pids, pids.byteLength);
    if (bytes < 0) throw new Error("libproc could not list the host's processes");
    const count = Math.trunc(bytes / 4);
    if (count < room) return pids.subarray(0, count);
  }
}

export function processTable() {
  libproc ??= dlopen("/usr/lib/libproc.dylib", SYMBOLS).symbols;
  const lib = libproc;
  const info = new Uint8Array(VNODE_PATH_INFO_BYTES);
  const bsd = new DataView(new ArrayBuffer(SHORT_BSD_INFO_BYTES));
  const bsdBytes = new Uint8Array(bsd.buffer);
  const path = new Uint8Array(PROGRAM_BYTES);
  return [...listedPids(lib)].map((pid) => {
    const filled = lib.proc_pidinfo(pid, VNODE_PATH_INFO, 0, info, info.byteLength);
    const cwd =
      filled === info.byteLength
        ? cString(info.subarray(VNODE_INFO_BYTES, VNODE_INFO_BYTES + PATH_BYTES))
        : null;
    const pathLen = lib.proc_pidpath(pid, path, path.byteLength);
    const regionLen = pathLen > 0 ? pathLen : lib.proc_regionfilename(pid, 0, path, path.byteLength);
    const kin =
      lib.proc_pidinfo(pid, SHORT_BSD_INFO, 0, bsdBytes, SHORT_BSD_INFO_BYTES) === SHORT_BSD_INFO_BYTES;
    return {
      pid,
      ppid: kin ? bsd.getUint32(4, true) : 0,
      pgid: kin ? bsd.getUint32(8, true) : 0,
      cwd,
      program: regionLen > 0 ? cString(path.subarray(0, regionLen)) : null,
    };
  });
}
