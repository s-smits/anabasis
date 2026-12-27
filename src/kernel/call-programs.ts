import { WITHDRAWN_COMMAND } from "../meta/bundle-layout.ts";
import { asRecord, isString, type JsonValue } from "../meta/json-shape.ts";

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

const SLEEP_ARG = /^(?:\d+(?:\.\d+)?|\.\d+)([smhd]?)$/u;
const SLEEP_SCALE: Readonly<Record<string, number>> = { "": 1, s: 1, m: 60, h: 3600, d: 86_400 };

export function hasLongSleep(command: string): boolean {
  const segments = segmentsOf(command.includes("<<") ? command.replaceAll(HEREDOC, "$3") : command);
  let total = 0;
  for (const segment of segments) {
    const [head, ...rest] = afterPrefixes(withoutRedirections(segment));
    if (head === undefined || head.quoted || base(head.text) !== "sleep") continue;
    for (const arg of rest) {
      const match = SLEEP_ARG.exec(arg.text);
      if (match === null) continue;
      const suffix = match[1] ?? "";
      total += Number(suffix === "" ? match[0] : match[0].slice(0, -1)) * (SLEEP_SCALE[suffix] ?? 1);
      if (total >= 30) return true;
    }
  }
  return false;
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
