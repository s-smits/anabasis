import { WITHDRAWN_COMMAND } from "../meta/bundle-layout.ts";
import { asRecord, isNumber, isString, type JsonValue } from "../meta/json-shape.ts";
import { extname } from "../meta/path.ts";

const SHELL_WORDS: ReadonlySet<string> = new Set([
  "if",
  "then",
  "elif",
  "else",
  "fi",
  "while",
  "until",
  "do",
  "done",
  "esac",
  "!",
  "{",
  "}",
]);
const NO_PROGRAM: ReadonlySet<string> = new Set([
  "cd",
  "for",
  "case",
  "select",
  "export",
  "set",
  "source",
  ".",
]);
const PREFIXES: ReadonlySet<string> = new Set([
  "env",
  "time",
  "timeout",
  "nice",
  "nohup",
  "exec",
  "command",
  "xargs",
  "stdbuf",
  "sudo",
]);
const SHELLS: ReadonlySet<string> = new Set(["bash", "sh", "zsh", "dash"]);
const TIMEOUT_VALUE_FLAGS: ReadonlySet<string> = new Set(["-k", "-s", "--kill-after", "--signal"]);
const HELP_FLAGS: ReadonlySet<string> = new Set(["--help", "-h"]);
const SPACE_CHARS = new Set([" ", "\t", "\r", "\f", "\v"]);
const BREAK_CHARS = new Set(["\n", ";", "|", "&", "(", ")", "`"]);
const INTERPRETER = /^(?:python[\d.]*|bun|node|deno|ruby|perl|Rscript|php|tsx)$/u;
const PROGRAM_WORD = /^[\w./+@:-]+$/u;
const NAME = /^(?!-)(?:[\w.@:-]*[A-Za-z_][\w.@:-]*|[\w.-]*[A-Za-z][\w.-]*\+\+)$/u;
const HEREDOC = /(?<!<)<<-?\s*(['"]?)(\w+)\1([^\n]*)(?:\n(?:[^\n]*\n)*?[ \t]*\2[ \t]*(?=\n|$)|[\s\S]*$)/gu;
const REDIRECTION = /^\d*(?:[<>]+|&>>?)&?/u;
const VAR_PATH = /^(?:\$\{\w+\}|[$\w./+@:-])+\/[\w.@:+-]+$/u;

interface SegmentResult {
  readonly programs: readonly string[];
  readonly helpOnly: readonly string[];
  readonly interpreted: readonly string[];
  readonly unshipped: readonly string[];
  readonly compound: boolean;
}
interface CallPrograms extends SegmentResult {
  readonly unattributed: number;
}
interface Word {
  readonly text: string;
  readonly quoted: boolean;
}

const seg = (
  programs: readonly string[],
  extra: Partial<Omit<SegmentResult, "programs">> = {},
): SegmentResult => ({ programs, helpOnly: [], interpreted: [], unshipped: [], compound: false, ...extra });
const EMPTY_SEGMENT = seg([]);
const base = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const named = (word: Word | undefined, fallback: string) =>
  word !== undefined && PROGRAM_WORD.test(word.text) && NAME.test(base(word.text))
    ? base(word.text)
    : fallback;
const isShippedPath = (path: string) => path.includes(".toolchain/") || path.includes("$");
const hasHelpFlag = (words: readonly Word[]) => {
  const stop = words.findIndex(({ text }) => text === "--");
  return (stop === -1 ? words : words.slice(0, stop)).some(({ text }) => HELP_FLAGS.has(text));
};
const targetSeg = (
  target: string,
  help: boolean,
  interpreted: readonly string[],
  unshipped: boolean,
): SegmentResult =>
  seg([target], {
    helpOnly: help ? [target] : [],
    interpreted: help ? [] : interpreted,
    unshipped: unshipped ? [target] : [],
  });

function segmentsOf(command: string): Word[][] {
  const segments: Word[][] = [];
  let current: Word[] = [];
  let [word, quoted, inside] = ["", false, ""];
  const end = () => {
    if (word !== "" || quoted) current.push({ text: word, quoted });
    [word, quoted] = ["", false];
  };
  const flush = () => {
    end();
    if (current.length > 0) {
      segments.push(current);
      current = [];
    }
  };
  for (let at = 0; command[at] !== undefined; at += 1) {
    const char = command[at] ?? "";
    if (char === inside) inside = "";
    else if (inside === "'") word += char;
    else if (char === "\\") word += command[(at += 1)] ?? "";
    else if (inside !== "") word += char;
    else if (char === "#" && word === "" && !quoted) {
      while (command[at + 1] !== undefined && command[at + 1] !== "\n") at += 1;
    } else if (char === "'" || char === '"') [inside, quoted] = [char, true];
    else if (SPACE_CHARS.has(char)) end();
    else if (char === "&" && (/[<>]$/u.test(word) || command[at + 1] === ">")) word += char;
    else if (BREAK_CHARS.has(char) || (char === "$" && command[at + 1] === "(")) flush();
    else word += char;
  }
  flush();
  return segments;
}

function withoutRedirections(words: readonly Word[]): Word[] {
  const kept: Word[] = [];
  let toFile = false;
  for (const word of words) {
    const redirects: boolean = !toFile && !word.quoted && REDIRECTION.test(word.text);
    if (!toFile && !redirects) kept.push(word);
    toFile = redirects && word.text.replace(REDIRECTION, "") === "";
  }
  return kept;
}

function afterPrefixes(words: readonly Word[]): readonly Word[] {
  let at = 0;
  const here = () => words[at]?.text ?? "";
  while (words[at]?.quoted === false && (/^\w+=/u.test(here()) || SHELL_WORDS.has(here()))) at += 1;
  while (PREFIXES.has(here())) {
    const prefix = here();
    at += 1;
    while (/^-|^\w+=/u.test(here())) {
      if (prefix === "command" && /^-[vV]$/u.test(here())) return [];
      at += prefix === "timeout" && TIMEOUT_VALUE_FLAGS.has(here()) ? 2 : 1;
    }
    if (prefix === "timeout" && /^\d/u.test(here())) at += 1;
  }
  return words.slice(at);
}

function interpreterSegment(program: string, rest: readonly Word[]): SegmentResult {
  let at = 0;
  for (; rest[at] !== undefined; at += 1) {
    const text = rest[at]?.text ?? "";
    if (text === "--") {
      at += 1;
      break;
    }
    if (text === "-m" && rest[at + 1] !== undefined)
      return targetSeg(named(rest[at + 1], program), hasHelpFlag(rest.slice(at + 2)), [program], true);
    if (text === "-c" || text === "-e") return seg([program], { interpreted: [program] });
    if (!text.startsWith("-") && text !== "run") break;
  }
  const target = rest[at];
  return target === undefined
    ? targetSeg(program, hasHelpFlag(rest), [program], false)
    : targetSeg(
        named(target, program),
        hasHelpFlag(rest.slice(at + 1)),
        [target.text],
        !isShippedPath(target.text),
      );
}

function segmentPrograms(all: readonly Word[]): SegmentResult | null {
  const [first, ...rest] = afterPrefixes(withoutRedirections(all));
  if (first === undefined) return EMPTY_SEGMENT;
  if (!(VAR_PATH.test(first.text) || (!first.quoted && PROGRAM_WORD.test(first.text)))) return null;
  const program = base(first.text);
  if (NO_PROGRAM.has(program)) return EMPTY_SEGMENT;
  if (!NAME.test(program)) return null;
  if (first.text === WITHDRAWN_COMMAND) {
    const target = rest[0]?.text;
    return target !== undefined && NAME.test(target)
      ? targetSeg(target, hasHelpFlag(rest), [], false)
      : EMPTY_SEGMENT;
  }
  if (SHELLS.has(program)) {
    const inline = rest.findIndex(({ text, quoted }) => !quoted && /^-\w*c\w*$/u.test(text));
    const body = inline === -1 ? undefined : rest[inline + 1];
    if (body !== undefined) {
      const nested = programsIn(body.text);
      return { ...nested, compound: nested.compound || nested.unattributed > 0 };
    }
    const target = rest.find(({ text }) => text !== "" && !text.startsWith("-"));
    return targetSeg(
      named(target, program),
      hasHelpFlag(rest),
      [target?.text ?? program],
      target !== undefined && !isShippedPath(target.text),
    );
  }
  if (INTERPRETER.test(program)) return interpreterSegment(program, rest);
  const local =
    (first.text.startsWith("./") ||
      (!first.text.startsWith("/") && !first.text.startsWith("$") && first.text.includes("/"))) &&
    !first.text.includes(".toolchain/");
  return targetSeg(program, hasHelpFlag(rest), local ? [first.text] : [], local);
}

function programsIn(command: string): CallPrograms {
  const programs: string[] = [];
  const [substantive, helped, direct, unshipped, interpreted] = [
    new Set<string>(),
    new Set<string>(),
    new Set<string>(),
    new Set<string>(),
    new Set<string>(),
  ];
  let unattributed = 0;
  const segments = segmentsOf(command.includes("<<") ? command.replaceAll(HEREDOC, "$3") : command);
  let compound = segments.length > 1;
  for (const segment of segments) {
    const found = segmentPrograms(segment);
    if (found === null) {
      unattributed += 1;
      continue;
    }
    compound ||= found.compound;
    programs.push(...found.programs);
    for (const prog of found.programs) {
      (found.helpOnly.includes(prog) ? helped : substantive).add(prog);
      (found.unshipped.includes(prog) ? unshipped : direct).add(prog);
    }
    for (const prog of found.interpreted) interpreted.add(prog);
  }
  return {
    programs,
    helpOnly: [...helped].filter((prog) => !substantive.has(prog)),
    interpreted: [...interpreted],
    unshipped: [...unshipped].filter((prog) => !direct.has(prog)),
    compound,
    unattributed,
  };
}

export function callPrograms(call: { readonly tool: string; readonly args: JsonValue }): CallPrograms {
  if (call.tool !== "bash") return { ...seg([call.tool]), unattributed: 0 };
  const command = asRecord(call.args)?.command;
  return isString(command) ? programsIn(command) : { ...EMPTY_SEGMENT, unattributed: 1 };
}

export function summarizeSolvePrograms(
  calls: readonly { readonly tool: string; readonly args: JsonValue; readonly isError: boolean }[],
  shipped: readonly string[],
) {
  const counts = new Map(
    shipped.map((name) => [
      name,
      { name, substantiveCalls: 0, helpCalls: 0, failedCalls: 0, ambiguousFailedCalls: 0 },
    ]),
  );
  for (const call of calls) {
    const parsed = callPrograms(call);
    const solo = !parsed.compound && parsed.unattributed === 0 && parsed.programs.length === 1;
    for (const name of new Set(parsed.programs)) {
      const entry = parsed.unshipped.includes(name) ? undefined : counts.get(name);
      if (entry === undefined) continue;
      if (parsed.helpOnly.includes(name)) entry.helpCalls += 1;
      else {
        entry.substantiveCalls += 1;
        if (call.isError) entry[solo ? "failedCalls" : "ambiguousFailedCalls"] += 1;
      }
    }
  }
  return [...counts.values()];
}

const PY_DEF_RE = /^\s*def\s+([A-Za-z][A-Za-z0-9_]{2,})\s*\(/gmu;
const PY_IMPORT_RE =
  /(?:^|;)\s*(?:from\s+(\.*[A-Za-z_][A-Za-z0-9_.]*|\.+)\s+import\s+([^\n;#]+)|import\s+([^\n;#]+))/gu;
const PY_MODULE_FLAG_RE = /\bpython[\d.]*\s+[^\n]*?-m\s+([A-Za-z_][A-Za-z0-9_.]*)/gu;
const INLINE_CODE_RE = /(?:python[\d.]*\s+[^\n]*?-c|bun\s+-e|node\s+-e)\s+(['"])([\s\S]*?)\1/gu;
const HEREDOC_BODY = /(?<!<)<<-?\s*(['"]?)(\w+)\1[^\n]*\n([\s\S]*?)(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/gu;
const WAIT_FLOOR_MS = 5000;
const SKIP_DEFS: ReadonlySet<string> = new Set(["main", "run", "test", "helper", "wrapper"]);
const CODE_EXTS: ReadonlySet<string> = new Set([
  ".py",
  ".sh",
  ".bash",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".r",
  ".sql",
  ".c",
  ".cc",
  ".cpp",
  ".h",
  ".hpp",
  ".rs",
  ".go",
  ".java",
  ".rb",
  ".pl",
  ".awk",
  ".m",
  ".jl",
  ".ipynb",
]);

interface Handwork {
  readonly writtenBytes: number;
  readonly defs: readonly string[];
  readonly longestWait: { readonly ms: number; readonly label: string } | null;
  readonly failedCalls: number;
  readonly totalCalls: number;
  readonly importedModules: readonly string[];
}

const isCodePath = (path: unknown): boolean => isString(path) && CODE_EXTS.has(extname(path).toLowerCase());

function codeBodiesOf(call: { readonly tool: string; readonly args: JsonValue }): string[] {
  const args = asRecord(call.args);
  if (args === null) return [];
  if (call.tool === "write") {
    const content = args.content;
    return isCodePath(args.path ?? args.file_path) && isString(content) ? [content] : [];
  }
  if (call.tool === "edit") {
    if (!isCodePath(args.path ?? args.file_path)) return [];
    if (Array.isArray(args.edits)) {
      return args.edits.flatMap((entry) => {
        const rec = asRecord(entry);
        const text = rec?.newText ?? rec?.new_string ?? rec?.replacement;
        return isString(text) ? [text] : [];
      });
    }
    const body = args.newText ?? args.new_string ?? args.replacement;
    return isString(body) ? [body] : [];
  }
  if (call.tool !== "bash" || !isString(args.command)) return [];
  const bodies: string[] = [];
  for (const match of args.command.matchAll(HEREDOC_BODY)) {
    if (isString(match[3])) bodies.push(match[3]);
  }
  for (const match of args.command.matchAll(INLINE_CODE_RE)) {
    if (isString(match[2])) bodies.push(match[2]);
  }
  return bodies;
}

function stripLineStringsAndComments(line: string): string {
  let out = "";
  let quote = "";
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? "";
    if (quote !== "") {
      if (ch === "\\") {
        i += 1;
      } else if (ch === quote) {
        quote = "";
        out += " ";
      }
      continue;
    }
    if (ch === "#") break;
    if (ch === "'" || ch === '"') quote = ch;
    else out += ch;
  }
  return out;
}

function resolveRelative(rawPkg: string, fromPkg: string | undefined): string | null {
  const dots = /^\.+/u.exec(rawPkg)?.[0].length ?? 0;
  if (dots === 0) return rawPkg;
  if (fromPkg === undefined || fromPkg === "") return null;
  const parts = fromPkg.split(".");
  const up = dots - 1;
  if (up >= parts.length) return null;
  const prefix = parts.slice(0, parts.length - up).join(".");
  const rest = rawPkg.slice(dots);
  return rest === "" ? prefix : `${prefix}.${rest}`;
}

export function importedModulesIn(body: string, modules: readonly string[], fromPkg?: string): string[] {
  if (modules.length === 0) return [];
  const known = new Set(modules);
  const hit = new Set<string>();
  const addHit = (mod: string) => {
    hit.add(mod);
    let dot = mod.lastIndexOf(".");
    while (dot > 0) {
      const parent = mod.slice(0, dot);
      if (known.has(parent)) hit.add(parent);
      dot = parent.lastIndexOf(".");
    }
  };
  const addPrefix = (name: string) => {
    if (known.has(name)) {
      addHit(name);
      return;
    }
    const prefix = `${name}.`;
    for (const mod of modules) if (mod.startsWith(prefix)) addHit(mod);
  };
  const addFrom = (rawPkg: string, rawNames: string) => {
    const pkg = resolveRelative(rawPkg, fromPkg);
    if (pkg === null) return;
    const pkgKnown = known.has(pkg);
    if (pkgKnown) addHit(pkg);
    let matchedSub = false;
    for (const raw of rawNames.replaceAll(/[()]/gu, "").split(",")) {
      const sym = raw.trim().split(/\s+/u)[0] ?? "";
      if (sym === "" || !known.has(`${pkg}.${sym}`)) continue;
      addHit(`${pkg}.${sym}`);
      matchedSub = true;
    }
    if (!pkgKnown && !matchedSub) addPrefix(pkg);
  };
  for (const line of body.split("\n")) {
    const clean = stripLineStringsAndComments(line);
    for (const match of clean.matchAll(PY_IMPORT_RE)) {
      if (isString(match[1])) addFrom(match[1], match[2] ?? "");
      if (!isString(match[3])) continue;
      for (const raw of match[3].split(",")) {
        const modName = raw.trim().split(/\s+/u)[0] ?? "";
        if (modName !== "") addPrefix(modName);
      }
    }
  }
  return [...hit];
}

export function binScriptModules(
  script: string,
  modules: readonly string[],
  byPath: ReadonlyMap<string, string>,
): string[] {
  if (modules.length === 0) return [];
  const hit = new Set(importedModulesIn(script, modules));
  for (const match of script.matchAll(INLINE_CODE_RE)) {
    if (isString(match[2])) {
      for (const mod of importedModulesIn(match[2], modules)) hit.add(mod);
    }
  }
  for (const match of script.matchAll(PY_MODULE_FLAG_RE)) {
    if (isString(match[1])) {
      for (const mod of importedModulesIn(`import ${match[1]}`, modules)) hit.add(mod);
    }
  }
  for (const [rel, name] of byPath) {
    if (script.includes(rel)) {
      for (const mod of importedModulesIn(`import ${name}`, modules)) hit.add(mod);
    }
  }
  return [...hit];
}

export function handworkOf(
  calls: readonly {
    readonly tool: string;
    readonly args: JsonValue;
    readonly isError: boolean;
    readonly ms?: number | null;
  }[],
  modules: readonly string[] = [],
): Handwork {
  let writtenBytes = 0;
  let failedCalls = 0;
  let longestWait: { readonly ms: number; readonly label: string } | null = null;
  const defs = new Set<string>();
  const imported = new Set<string>();
  for (const call of calls) {
    if (call.isError) failedCalls += 1;
    if (isNumber(call.ms) && call.ms >= WAIT_FLOOR_MS && (longestWait === null || call.ms > longestWait.ms)) {
      const parsed = callPrograms(call);
      const label = parsed.interpreted[0] ?? parsed.programs[0] ?? call.tool;
      longestWait = { ms: call.ms, label };
    }
    for (const body of codeBodiesOf(call)) {
      writtenBytes += Buffer.byteLength(body, "utf8");
      for (const match of body.matchAll(PY_DEF_RE)) {
        const name = match[1];
        if (isString(name) && !SKIP_DEFS.has(name) && !name.startsWith("test_")) defs.add(name);
      }
      for (const mod of importedModulesIn(body, modules)) imported.add(mod);
    }
  }
  return {
    writtenBytes,
    defs: [...defs].toSorted(),
    longestWait,
    failedCalls,
    totalCalls: calls.length,
    importedModules: [...imported].toSorted(),
  };
}
