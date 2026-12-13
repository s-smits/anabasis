import { existsSync, lstatSync, readFileSync, readHeadSync, readlinkSync } from "#src/meta/filesystem.ts";
import { TOOL_TREE_DIR, TOOL_TREE_ENV } from "#src/meta/bundle-layout.ts";
import { dirname, isAbsolute, join, normalize } from "#src/meta/path.ts";
import { decodeOutput, runSync } from "#src/meta/subprocess.ts";
import { textOr } from "#src/meta/text.ts";
import { pathsUnder } from "../meta/digest.ts";

const MACOS_HOST_ROOT =
  /(?:^|[\s"'=:(]|-[IL])(\/(?:Users|opt\/homebrew|usr\/local\/Cellar|Library|Applications|Volumes|System|var\/folders|private\/(?:var|tmp))\/[^\s"'`:;)]*)/gu;
const OS_GUARD = /\b(?:uname|OSTYPE|Darwin)\b/u;
const PATH_GUARD = /\[\s*-[defx]\s+["']?(\/[^\s"'\]]+)/gu;

export const UNAME_PLACES = new Map([
  ["Linux x86_64", "linux-x64"],
  ["Linux aarch64", "linux-arm64"],
  ["Darwin arm64", "darwin-arm64"],
  ["Darwin x86_64", "darwin-x64"],
]);

const X86_64 = 62;
export const AARCH64 = 183;

export type Place = Readonly<{
  name: string;
  mac: boolean;
  machine: number;
  roots: readonly string[] | null;
  python?: string;
}>;

const CONTAINER: Place = {
  name: "a Linux x86-64 container",
  mac: false,
  machine: X86_64,
  roots: ["/usr/", "/bin/"],
};

export function placeOf(named: string, name = named): Place {
  const [platform = "", arch = ""] = named.split("-");
  if (!["darwin", "linux"].includes(platform) || !["arm64", "x64"].includes(arch)) {
    throw new Error(`'${named}' names no machine: darwin or linux, then arm64 or x64, as linux-x64`);
  }
  return { name, mac: platform === "darwin", machine: arch === "arm64" ? AARCH64 : X86_64, roots: null };
}

export async function foreignPrograms(tree: string, place: Place = CONTAINER): Promise<void> {
  const foreign = (await foreignFiles(tree, place)).map(({ path, why }) => `${path} (${why})`);
  if (foreign.length > 0) {
    const shown = foreign.slice(0, 5).join(", ");
    throw new Error(
      `the harness's ${TOOL_TREE_DIR} holds ${String(foreign.length)} programs ${place.name} cannot run: ${shown}${foreign.length > 5 ? ", and more" : ""}`,
    );
  }
}

export function foreignTreeFiles(tree: string, place: Place = CONTAINER): { path: string; why: string }[] {
  if (!existsSync(tree)) return [];
  const foreign: { path: string; why: string }[] = [];
  for (const path of pathsUnder(tree)) {
    const full = join(tree, path);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) {
      const target = readlinkSync(full);
      const to = normalize(join(dirname(path), target));
      if (isAbsolute(target) || to === ".." || to.startsWith("../")) {
        foreign.push({ path, why: `a link to ${target}, outside the tree` });
      } else if (path === TOOL_TREE_ENV) {
        foreign.push({ path, why: `${TOOL_TREE_ENV} must be a regular file` });
      }
    } else if (stat.isFile()) {
      const why = path === TOOL_TREE_ENV ? foreignEnv(full, place) : foreignHead(readBinaryHead(full), place);
      if (why !== null) foreign.push({ path, why });
    }
  }
  return foreign;
}

export function foreignFiles(tree: string, place: Place): Promise<{ path: string; why: string }[]> {
  return Promise.resolve(foreignTreeFiles(tree, place));
}

function stripShellComment(line: string): string {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === null && ch === "\\") i += 1;
    else if (quote === null && (ch === "'" || ch === '"')) quote = ch;
    else if (ch === quote) quote = null;
    else if (quote === null && ch === "#" && (i === 0 || /\s/u.test(line[i - 1] ?? ""))) {
      return line.slice(0, i);
    }
  }
  return line;
}

export function bashSyntaxFault(file: string): string | null {
  const parsed = runSync(["/bin/bash", "-n", file], { timeout: 5000 });
  if (parsed.exitCode === null || parsed.signal !== null) return "could not check bash syntax";
  if (parsed.exitCode === 0) return null;
  const detail = textOr(decodeOutput(parsed.stderr).trim().split("\n").at(0), "syntax error");
  return `a bash syntax error: ${detail}`;
}

function foreignEnv(full: string, place: Place): string | null {
  const syntax = bashSyntaxFault(full);
  if (syntax !== null || place.mac) return syntax;
  const active = readFileSync(full, "utf8").split("\n").map(stripShellComment).join("\n");
  if (OS_GUARD.test(active)) return null;
  const guarded = [...active.matchAll(PATH_GUARD)].map((match) => (match[1] ?? "").replace(/\/+$/u, ""));
  const unguarded = [...active.matchAll(MACOS_HOST_ROOT)]
    .map((match) => (match[1] ?? "").replace(/\/+$/u, ""))
    .some((path) => !guarded.some((root) => path === root || path.startsWith(`${root}/`)));
  return unguarded ? "references a macOS host path" : null;
}

const MACHO_X86_64 = 0x01_00_00_07;
const MACHO_ARM64 = 0x01_00_00_0c;
const MAX_FAT_ARCHS = 32;

function readBinaryHead(full: string): Buffer {
  const head = readHeadSync(full, 128);
  if (head.length < 8) return head;
  const magic = head.readUInt32BE(0);
  if (magic !== 0xca_fe_ba_be && magic !== 0xca_fe_ba_bf) return head;
  const count = head.readUInt32BE(4);
  if (count === 0 || count > MAX_FAT_ARCHS) return head;
  const stride = magic === 0xca_fe_ba_bf ? 32 : 20;
  const needed = 8 + count * stride;
  return needed > head.length ? readHeadSync(full, needed) : head;
}

function machoFault(head: Buffer, magic: number, place: Place): string | null {
  if (magic === 0xca_fe_ba_be || magic === 0xca_fe_ba_bf) {
    if (head.length < 8) return null;
    const count = head.readUInt32BE(4);
    const stride = magic === 0xca_fe_ba_bf ? 32 : 20;
    if (count === 0 || count > MAX_FAT_ARCHS) return null;
    if (head.length < 8 + count * stride) return null;
    if (!place.mac) return "a Mach-O binary";
    const wantCpu = place.machine === AARCH64 ? MACHO_ARM64 : MACHO_X86_64;
    for (let i = 0; i < count; i += 1) {
      if (head.readUInt32BE(8 + i * stride) === wantCpu) return null;
    }
    return "a Mach-O binary for another architecture";
  }
  if (!place.mac) return "a Mach-O binary";
  const wantCpu = place.machine === AARCH64 ? MACHO_ARM64 : MACHO_X86_64;
  if (magic === 0xcf_fa_ed_fe || magic === 0xfe_ed_fa_cf) {
    if (head.length < 8) return "a Mach-O binary for another architecture";
    const cpu = magic === 0xcf_fa_ed_fe ? head.readUInt32LE(4) : head.readUInt32BE(4);
    return cpu === wantCpu ? null : "a Mach-O binary for another architecture";
  }
  if (magic === 0xce_fa_ed_fe || magic === 0xfe_ed_fa_ce) {
    return "a Mach-O binary for another architecture";
  }
  return null;
}

export function isAuthenticForeignBinaryHead(head: Buffer, place: Place): boolean {
  if (head.length < 20) return false;
  const magic = head.readUInt32BE(0);
  if (magic === 0xfe_ed_fa_ce || magic === 0xce_fa_ed_fe) {
    return head.length >= 28;
  }
  if (magic === 0xfe_ed_fa_cf || magic === 0xcf_fa_ed_fe) {
    if (head.length < 32) return false;
    if (!place.mac) return true;
    const wantCpu = place.machine === AARCH64 ? MACHO_ARM64 : MACHO_X86_64;
    const cpu = magic === 0xcf_fa_ed_fe ? head.readUInt32LE(4) : head.readUInt32BE(4);
    return cpu !== wantCpu;
  }
  if (magic === 0xca_fe_ba_be || magic === 0xca_fe_ba_bf) {
    const count = head.readUInt32BE(4);
    const stride = magic === 0xca_fe_ba_bf ? 32 : 20;
    if (count === 0 || count > MAX_FAT_ARCHS || head.length < 8 + count * stride) return false;
    if (!place.mac) return true;
    const wantCpu = place.machine === AARCH64 ? MACHO_ARM64 : MACHO_X86_64;
    for (let i = 0; i < count; i += 1) {
      if (head.readUInt32BE(8 + i * stride) === wantCpu) return false;
    }
    return true;
  }
  if (magic === 0x7f_45_4c_46) {
    const eiClass = head[4];
    const eiData = head[5];
    if ((eiClass !== 1 && eiClass !== 2) || (eiData !== 1 && eiData !== 2)) return false;
    const machine = eiData === 2 ? head.readUInt16BE(18) : head.readUInt16LE(18);
    return place.mac || machine !== place.machine;
  }
  return false;
}

export function foreignHead(head: Buffer, place: Place = CONTAINER): string | null {
  const magic = head.length >= 4 ? head.readUInt32BE(0) : 0;
  if (
    [0xfe_ed_fa_ce, 0xfe_ed_fa_cf, 0xce_fa_ed_fe, 0xcf_fa_ed_fe, 0xca_fe_ba_be, 0xca_fe_ba_bf].includes(magic)
  ) {
    return machoFault(head, magic, place);
  }
  if (magic === 0x7f_45_4c_46 && head.length >= 20) {
    const machine = head.readUInt16LE(18);
    return place.mac || machine !== place.machine ? `an ELF binary for machine ${String(machine)}` : null;
  }
  const text = head.toString("latin1");
  if (place.roots === null || !text.startsWith("#!")) return null;
  const interpreter = text.slice(2).trimStart().split(/\s/u, 1)[0] ?? "";
  return place.roots.some((root) => interpreter.startsWith(root))
    ? null
    : `its interpreter ${interpreter} is a host path`;
}
