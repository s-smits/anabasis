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
const INTERPRETER = /^(?:python[\d.]*|bun|node|deno|ruby|perl|Rscript|php|tsx)$/u;
const PROGRAM_WORD = /^[\w./+@:-]+$/u;
const NAME = /^(?!-)(?:[\w.@:-]*[A-Za-z_][\w.@:-]*|[\w.-]*[A-Za-z][\w.-]*\+\+)$/u;
const ASSIGNMENT = /^\w+=/u;
const HEREDOC = /(?<!<)<<-?\s*(['"]?)(\w+)\1([^\n]*)(?:\n(?:[^\n]*\n)*?[ \t]*\2[ \t]*(?=\n|$)|[\s\S]*$)/gu;
const REDIRECTION = /^\d*(?:[<>]+|&>>?)&?/u;
const FD_DUP = /&\d$/u;
const INLINE_FLAG = /^-\w*c\w*$/u;
const TIMEOUT_VALUE_FLAGS: ReadonlySet<string> = new Set(["-k", "-s", "--kill-after", "--signal"]);
const VAR_PATH = /^(?:\$\{\w+\}|[$\w./+@:-])+\/[\w.@:+-]+$/u;
const DIGIT_START = /^\d/u;
const SPACE_CHARS: ReadonlySet<string> = new Set([" ", "\t", "\r", "\f", "\v"]);
const BREAK_CHARS: ReadonlySet<string> = new Set(["\n", ";", "|", "&", "(", ")", "`"]);

const HELP_FLAGS: ReadonlySet<string> = new Set(["--help", "-h"]);
const COMMAND_LOOKUP_FLAG = /^-[vV]$/u;

interface CallPrograms {
  readonly programs: readonly string[];
  readonly helpOnly: readonly string[];
  readonly interpreted: readonly string[];
  readonly unshipped: readonly string[];
  readonly compound: boolean;
  readonly unattributed: number;
}

interface Word {
  readonly text: string;
  readonly quoted: boolean;
}

const REDIR_END = /[<>]$/u;

function segmentsOf(command: string): Word[][] {
  const segments: Word[][] = [];
  let current: Word[] = [];
  let [word, quoted, inDouble] = ["", false, false];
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
  for (let at = 0; at < command.length; at += 1) {
    const char = command[at] ?? "";
    if (inDouble) {
      if (char === '"') inDouble = false;
      else word += char === "\\" ? (command[(at += 1)] ?? "") : char;
    } else if (char === "'") {
      quoted = true;
      const close = command.indexOf("'", at + 1);
      const stop = close === -1 ? command.length : close;
      word += command.slice(at + 1, stop);
      at = stop;
    } else if (char === '"') [inDouble, quoted] = [true, true];
    else if (char === "\\") word += command[(at += 1)] ?? "";
    else if (SPACE_CHARS.has(char)) end();
    else if (char === "&" && (REDIR_END.test(word) || command[at + 1] === ">")) word += char;
    else if (BREAK_CHARS.has(char) || (char === "$" && command[at + 1] === "(")) {
      if (char === "$") at += 1;
      flush();
    } else word += char;
  }
  flush();
  return segments;
}

const base = (path: string) => path.slice(path.lastIndexOf("/") + 1);

const named = (word: Word | undefined, fallback: string) =>
  word === undefined || !PROGRAM_WORD.test(word.text) || !NAME.test(base(word.text))
    ? fallback
    : base(word.text);

function withoutRedirections(words: readonly Word[]): Word[] {
  const kept: Word[] = [];
  for (let at = 0; at < words.length; at += 1) {
    const word = words[at];
    if (word === undefined) continue;
    if (
      word.quoted ||
      (!word.text.includes(">") && !word.text.includes("<")) ||
      !REDIRECTION.test(word.text)
    ) {
      kept.push(word);
    } else if (word.text.replace(REDIRECTION, "") === "" && !FD_DUP.test(word.text)) {
      at += 1;
    }
  }
  return kept;
}

function afterPrefixes(words: readonly Word[]): number {
  let at = words.findIndex(
    ({ text, quoted }) => quoted || (!ASSIGNMENT.test(text) && !SHELL_WORDS.has(text)),
  );
  while (at >= 0) {
    const prefix = words[at]?.text;
    if (prefix === undefined || !PREFIXES.has(prefix)) return at;
    at += 1;
    while (/^[-]|^\w+=/u.test(words[at]?.text ?? "")) {
      const flag = words[at]?.text ?? "";
      if (prefix === "command" && COMMAND_LOOKUP_FLAG.test(flag)) return -1;
      at += prefix === "timeout" && TIMEOUT_VALUE_FLAGS.has(flag) ? 2 : 1;
    }
    if (prefix === "timeout" && DIGIT_START.test(words[at]?.text ?? "")) at += 1;
  }
  return -1;
}

interface SegmentResult {
  readonly programs: readonly string[];
  readonly helpOnly: readonly string[];
  readonly interpreted: readonly string[];
  readonly unshipped: readonly string[];
  readonly compound: boolean;
}

const seg = (
  programs: readonly string[],
  extra: Partial<Omit<SegmentResult, "programs">> = {},
): SegmentResult => ({
  programs,
  helpOnly: [],
  interpreted: [],
  unshipped: [],
  compound: false,
  ...extra,
});
const EMPTY_SEGMENT = seg([]);
const isShippedPath = (path: string): boolean => path.includes(".toolchain/") || path.includes("$");
const isWorkspaceRelative = (path: string): boolean =>
  (path.startsWith("./") || (!path.startsWith("/") && !path.startsWith("$") && path.includes("/"))) &&
  !path.includes(".toolchain/");

function hasHelpFlag(words: readonly Word[]): boolean {
  for (const { text } of words) {
    if (text === "--") return false;
    if (HELP_FLAGS.has(text)) return true;
  }
  return false;
}

function interpreterSegment(program: string, rest: readonly Word[]): SegmentResult {
  let at = 0;
  while (at < rest.length) {
    const text = rest[at]?.text;
    if (text === undefined) break;
    if (text === "--") {
      at += 1;
      break;
    }
    if (text === "-m" && rest[at + 1] !== undefined) {
      const target = named(rest[at + 1], program);
      const help = hasHelpFlag(rest.slice(at + 2));
      return seg([target], {
        helpOnly: help ? [target] : [],
        interpreted: help ? [] : [program],
        unshipped: [target],
      });
    }
    if (text === "-c" || text === "-e") return seg([program], { interpreted: [program] });
    if (!text.startsWith("-") && text !== "run") break;
    at += 1;
  }
  const targetWord = rest[at];
  if (targetWord === undefined) {
    const help = hasHelpFlag(rest);
    return seg([program], { helpOnly: help ? [program] : [], interpreted: help ? [] : [program] });
  }
  const target = named(targetWord, program);
  const help = hasHelpFlag(rest.slice(at + 1));
  return seg([target], {
    helpOnly: help ? [target] : [],
    interpreted: help ? [] : [targetWord.text],
    unshipped: isShippedPath(targetWord.text) ? [] : [target],
  });
}

function segmentPrograms(all: readonly Word[]): SegmentResult | null {
  const words = withoutRedirections(all);
  const at = afterPrefixes(words);
  const first = words[at];
  if (first === undefined) return EMPTY_SEGMENT;
  const validHead = first.quoted
    ? VAR_PATH.test(first.text)
    : PROGRAM_WORD.test(first.text) || VAR_PATH.test(first.text);
  if (!validHead) return null;
  const program = base(first.text);
  if (NO_PROGRAM.has(program)) return EMPTY_SEGMENT;
  if (!NAME.test(program)) return null;
  const rest = words.slice(at + 1);
  if (first.text === "ana-tool") {
    const target = rest[0]?.text;
    if (target === undefined || !NAME.test(target)) return EMPTY_SEGMENT;
    return seg([target], { helpOnly: hasHelpFlag(rest) ? [target] : [] });
  }
  if (SHELLS.has(program)) {
    const inline = rest.findIndex(({ text, quoted }) => !quoted && INLINE_FLAG.test(text));
    const body = inline === -1 ? undefined : rest[inline + 1];
    if (body !== undefined) {
      const nested = programsIn(body.text);
      return { ...nested, compound: nested.compound || nested.unattributed > 0 };
    }
    const targetWord = rest.find(({ text }) => text !== "" && !text.startsWith("-"));
    const target = named(targetWord, program);
    const help = hasHelpFlag(rest);
    return seg([target], {
      helpOnly: help ? [target] : [],
      interpreted: help ? [] : [targetWord?.text ?? program],
      unshipped: targetWord !== undefined && !isShippedPath(targetWord.text) ? [target] : [],
    });
  }
  if (INTERPRETER.test(program)) return interpreterSegment(program, rest);
  const help = hasHelpFlag(rest);
  const local = isWorkspaceRelative(first.text);
  return seg([program], {
    helpOnly: help ? [program] : [],
    interpreted: !help && local ? [first.text] : [],
    unshipped: local ? [program] : [],
  });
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
  const body = command.includes("<<") ? command.replaceAll(HEREDOC, "$3") : command;
  const segments = segmentsOf(body);
  let compound = segments.length > 1;
  for (const segment of segments) {
    const found = segmentPrograms(segment);
    if (found === null) unattributed += 1;
    else {
      compound ||= found.compound;
      programs.push(...found.programs);
      const helpSet = new Set(found.helpOnly);
      const unshippedSet = new Set(found.unshipped);
      for (const prog of found.programs) {
        (helpSet.has(prog) ? helped : substantive).add(prog);
        (unshippedSet.has(prog) ? unshipped : direct).add(prog);
      }
      for (const prog of found.interpreted) interpreted.add(prog);
    }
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

interface SolveProgramSummary {
  readonly name: string;
  readonly substantiveCalls: number;
  readonly helpCalls: number;
  readonly failedCalls: number;
  readonly ambiguousFailedCalls: number;
}

export function summarizeSolvePrograms(
  calls: readonly { readonly tool: string; readonly args: JsonValue; readonly isError: boolean }[],
  shipped: readonly string[],
): SolveProgramSummary[] {
  const counts = new Map(
    shipped.map((name) => [
      name,
      { name, substantiveCalls: 0, helpCalls: 0, failedCalls: 0, ambiguousFailedCalls: 0 },
    ]),
  );
  for (const call of calls) {
    const parsed = callPrograms(call);
    const unique = new Set(parsed.programs);
    const [helpOnly, unshipped] = [new Set(parsed.helpOnly), new Set(parsed.unshipped)];
    const solo = !parsed.compound && parsed.unattributed === 0 && parsed.programs.length === 1;
    for (const name of unique) {
      if (unshipped.has(name)) continue;
      const entry = counts.get(name);
      if (entry === undefined) continue;
      if (helpOnly.has(name)) {
        entry.helpCalls += 1;
        continue;
      }
      entry.substantiveCalls += 1;
      if (call.isError) {
        if (solo) entry.failedCalls += 1;
        else entry.ambiguousFailedCalls += 1;
      }
    }
  }
  return [...counts.values()];
}
