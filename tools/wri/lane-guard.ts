import { realpathSync } from "../../src/meta/filesystem.ts";
import { capturedJsonParse } from "../../src/meta/json-runtime.ts";
import { isRecord, isString } from "../../src/meta/json-shape.ts";
import { homedir, tmpdir } from "../../src/meta/os.ts";
import { basename, resolve } from "../../src/meta/path.ts";
import { runtimeProcess } from "../../src/meta/process.ts";

interface Input {
  readonly file_path?: unknown;
  readonly notebook_path?: unknown;
  readonly path?: unknown;
  readonly glob?: unknown;
  readonly command?: unknown;
}
interface Scope {
  readonly cwd: string;
  readonly known: ReadonlyMap<string, string>;
}

const WRITABLE = /\/\.ana\/wri\/[^/]+\/(?:lanes\/\d{2}[a-z]?-report\.md|synthesis\.md|cross-domain\.md)$/u;
const INVESTIGATIONS = /\/\.ana\/wri(?:\/|$)/u;
const SCRATCH = [tmpdir(), realpathSync(tmpdir()), "/tmp", "/private/tmp"];
const JOB_SCRATCH = /\/\.claude[^/]*\/jobs\/[^/]+\/tmp\//u;
const CAMPAIGN = new Set([
  "harness-builder.ts",
  "live-seat.ts",
  "signal.ts",
  "promote.ts",
  "settle.ts",
  "accept.ts",
  "round.ts",
  "session.ts",
  "examine.ts",
  "draft.ts",
  "import.ts",
  "prepare.ts",
  "checkpoint.ts",
  "republish.ts",
  "bench.ts",
  "local.ts",
  "score.ts",
]);
const LIFE = new Set([
  "launch",
  "fresh",
  "continue",
  "keep",
  "move",
  "stop",
  "pause",
  "retire",
  "copy",
  "rehearse",
  "seed",
  "fetch",
  "on",
  "bench",
  "local",
]);
const PRIMARY = new Set(["start", "lanes", "collect", "record", "synthesis", "derive", "index"]);
const GIT =
  /^(?:commit|push|pull|checkout|switch|reset|rebase|merge|cherry-pick|revert|am|apply|add|rm|mv|restore|clean|stash|worktree)$/u;
const CAMPAIGN_PATH =
  /(?:^|\/)(?:\.ana\/d2|data\/runs)(?:\/|$)|\/states\/|\/exams\/|\/\.ana\/wri\/[^/]+\/snapshot\//u;
const NAMES_CAMPAIGN =
  /(?:^|[\s"'=(/])(?:\.ana\/d2|data\/runs)(?:[/\s"')]|$)|\/states\/|\/exams\/|\/\.ana\/wri\/[^/]+\/snapshot\//u;
const ENV_FILE = /(?:^|[/=<])\.env(?![^/]*\.example$)[^/]*$/u;
const WRAPPERS = new Set([
  "nohup",
  "time",
  "env",
  "exec",
  "command",
  "timeout",
  "caffeinate",
  "nice",
  "xargs",
  "sudo",
]);
const READS = new Set([
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "grep",
  "jq",
  "cut",
  "diff",
  "stat",
  "readlink",
  "du",
  "find",
]);
const FIND_ACTS = new Set([
  "-delete",
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls",
]);
const INTERPRETER =
  /^(?:python[\d.]*|pypy[\d.]*|pytest|perl[\d.]*|ruby|node|deno|php|Rscript|julia|lua|osascript)$/u;
const PYTHON = /^(?:python[\d.]*|pypy[\d.]*|pytest)$/u;
const SCRIPT = /\.(?:[cm]?[jt]sx?|py|pl|rb|sh|bash|zsh|php|lua|r)$/iu;
const DIR_FLAGS = new Set(["-C", "--cwd", "--directory", "--chdir", "--work-tree", "--git-dir"]);
const CODE_FLAGS = new Set(["-e", "--eval", "-p", "--print", "-E"]);
const ESCAPED = new Set(['"', "\\", "$", "`", "\n"]);
const SED_ACTS = /(?:^|[^A-Za-z0-9])[gpiIMm0-9]*[wWe](?:\s+|$)(?<part>[^;\n}]*)/gu;
const INSTEAD = new Map([
  [
    "a command run inside a campaign",
    "`ls`, `cat`, `grep`, `jq`, `find` and the other plain readers run there; anything else names its files by absolute path from outside it",
  ],
  [
    "the primary's step",
    "check the lane's own report with `bun tools/wri/wri.ts report --out <dir> --lanes <N>`, which writes nothing",
  ],
  [
    "an interpreter naming a campaign",
    "pass a campaign's file on standard input (`python3 -B x.py < <file>`), or read it with `jq`, `grep` or `sed -n`",
  ],
  [
    "a program kept in a campaign",
    "read its source by path with `cat`, `grep` or `sed -n`; it runs only in a solve",
  ],
  ["a write under a campaign", "write scratch under a temporary directory of the lane's own"],
  ["a write to the primary's files", "write scratch under a temporary directory of the lane's own"],
  ["a write outside the lane's report", "write scratch under a temporary directory of the lane's own"],
]);

const pathOf = (word: string, cwd: string) =>
  resolve(cwd, word.startsWith("~") ? `${homedir()}${word.slice(1)}` : word);
const writeRefusal = (path: string) =>
  CAMPAIGN_PATH.test(path)
    ? "a write under a campaign"
    : INVESTIGATIONS.test(path) && !WRITABLE.test(path)
      ? "a write to the primary's files"
      : null;
const inPlaceFiles = (rest: readonly string[], flags: readonly string[]) => {
  const files = rest.filter(
    (w, i) => w !== "" && w !== "inplace" && !w.startsWith("-") && !flags.includes(rest[i - 1] ?? ""),
  );
  return rest.some((w) => flags.includes(w)) ? files : files.slice(1);
};

function quoteEnd(text: string, from: number): number {
  for (let i = from; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (ch === "\\") {
      i += 1;
    } else if (ch === '"') {
      return i;
    } else if (ch === "$" && text.charAt(i + 1) === "(") {
      i = closing(text, i + 2);
    }
  }
  return text.length;
}

function closing(text: string, from: number): number {
  let depth = 1;
  for (let i = from; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (ch === "\\") {
      i += 1;
    } else if (ch === "'") {
      const c = text.indexOf("'", i + 1);
      i = c === -1 ? text.length : c;
    } else if (ch === '"') {
      i = quoteEnd(text, i + 1);
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return text.length;
}

function commandsOf(line: string): string[][] {
  const kept: string[] = [];
  let body: string | null = null;
  for (const row of line.split("\n")) {
    if (body !== null) {
      if (row.trim() === body) {
        body = null;
      }
      continue;
    }
    kept.push(row);
    body = /(?<!<)<<(?!<)-?\s*(?<part>['"]?)(?<part2>[A-Za-z_]\w*)\1/u.exec(row)?.[2] ?? null;
  }
  const text = kept.join("\n");
  const [commands, inner]: [string[][], string[][]] = [[[]], []];
  let word: string | null = null;
  const flush = () => {
    if (word !== null) {
      commands.at(-1)?.push(word);
    }
    word = null;
  };
  const substitute = (from: number) => {
    const close = closing(text, from);
    inner.push(...commandsOf(text.slice(from, close)));
    word = `${word ?? ""}$()`;
    return close;
  };
  for (let i = 0; i < text.length; i += 1) {
    const [ch, next] = [text.charAt(i), text.charAt(i + 1)];
    if (ch === "'") {
      const c = text.indexOf("'", i + 1);
      word = (word ?? "") + text.slice(i + 1, c === -1 ? undefined : c);
      i = c === -1 ? text.length : c;
    } else if (ch === '"') {
      word ??= "";
      for (i += 1; i < text.length && text.charAt(i) !== '"'; i += 1) {
        const inside = text.charAt(i);
        if (inside === "$" && text.charAt(i + 1) === "(") {
          i = substitute(i + 2);
        } else if (inside === "\\" && ESCAPED.has(text.charAt(i + 1))) {
          word += text.charAt(i + 1);
          i += 1;
        } else {
          word += inside;
        }
      }
    } else if (ch === "\\") {
      word = (word ?? "") + next;
      i += 1;
    } else if ((ch === "$" || ch === "<" || ch === ">") && next === "(") {
      i = substitute(i + 2);
    } else if (ch === ">") {
      flush();
      if (text.charAt(i + 1) === ">") {
        i += 1;
      }
      if (text.charAt(i + 1) === "&") {
        i += 2;
      } else {
        commands.at(-1)?.push(">");
      }
    } else if (/[\s;&|()`]/u.test(ch)) {
      flush();
      if (ch !== " " && ch !== "\t") {
        commands.push([]);
      }
    } else {
      word = (word ?? "") + ch;
    }
  }
  flush();
  return [...commands, ...inner].filter((ws) => ws.length > 0);
}

function writesRefusal(
  words: readonly string[],
  tool: string,
  rest: readonly string[],
  cwd: string,
): string | null {
  const writes = words.flatMap((w, i) => (words[i - 1] === ">" ? [w] : []));
  const plain = rest.filter((w) => !w.startsWith("-"));
  if (tool === "tee" || tool === "sponge" || (tool === "find" && rest.includes("-delete"))) {
    writes.push(...plain);
  }
  writes.push(...words.flatMap((w) => (w.startsWith("of=") ? [w.slice(3)] : [])));
  if (["cp", "mv", "ln", "rsync", "install"].includes(tool)) {
    writes.push(...plain.slice(-1));
  }
  if (["rm", "trash", "rmdir", "touch", "mkdir", "truncate"].includes(tool)) {
    writes.push(...plain);
  }
  if (tool === "sed" && rest.some((w) => w.startsWith("-i"))) {
    writes.push(...inPlaceFiles(rest, ["-e", "-f"]));
  }
  if (/^(?:perl[\d.]*|ruby)$/u.test(tool) && rest.some((w) => /^-(?![MmIx])\w*i/u.test(w))) {
    writes.push(...inPlaceFiles(rest, ["-e", "-E"]));
  }
  if (
    (tool === "awk" || tool === "gawk") &&
    rest.some((w, i) => w === "-iinplace" || (w === "inplace" && rest[i - 1] === "-i"))
  ) {
    writes.push(...inPlaceFiles(rest, ["-f"]));
  }
  if (tool === "tar") {
    const letters = rest
      .filter((w, i) => /^-[A-Za-z]+$/u.test(w) || (i === 0 && /^[A-Za-z]+$/u.test(w)))
      .join("");
    const long = rest.filter((w) => w.startsWith("--"));
    if (letters.includes("x") || long.some((w) => /^--(?:extract|get)$/u.test(w))) {
      writes.push(`${pathOf(rest.includes("-C") ? (rest[rest.indexOf("-C") + 1] ?? cwd) : cwd, cwd)}/*`);
    } else if (/[cru]/u.test(letters) || long.some((w) => /^--(?:create|append|update)$/u.test(w))) {
      writes.push(
        ...rest.flatMap((w, i) =>
          w.startsWith("--file=")
            ? [w.slice(7)]
            : /^-?[A-Za-z]*f$/u.test(w) && (i === 0 || w.startsWith("-"))
              ? [rest[i + 1] ?? ""]
              : [],
        ),
      );
    }
  }
  return writes.map((w) => writeRefusal(pathOf(w, cwd))).find((why) => why !== null) ?? null;
}

function runRefusal(
  tool: string,
  name: string,
  prefix: readonly string[],
  rest: readonly string[],
  scope: Scope,
): string | null {
  const kept = (w: string) => CAMPAIGN_PATH.test(pathOf(w, scope.cwd));
  if (name.includes("/") && kept(name)) {
    return "a program kept in a campaign";
  }
  const interpreter = INTERPRETER.test(tool);
  const plain = rest.filter((w) => !w.startsWith("-"));
  const sources = tool === "source" || tool === ".";
  if (
    (interpreter || sources || ["bun", "bash", "sh", "zsh"].includes(tool)) &&
    plain.some((w) => (sources || SCRIPT.test(w)) && kept(w))
  ) {
    return "a program kept in a campaign";
  }
  const named = interpreter
    ? rest.filter((w, i) => !w.startsWith("<") && rest[i - 1] !== "<")
    : rest.filter(
        (w, i) =>
          CODE_FLAGS.has(rest[i - 1] ?? "") ||
          w.startsWith("--eval=") ||
          (tool !== "bun" && /[\s{}()"';]/u.test(w)),
      );
  const acts = (w: string) =>
    interpreter ||
    tool === "bun" ||
    (tool === "sed"
      ? [...w.matchAll(SED_ACTS)].some(([, t = ""]) => NAMES_CAMPAIGN.test(` ${t}`))
      : /[>|]|system\s*\(/u.test(w));
  if (
    (interpreter || ["bun", "sed", "awk", "gawk"].includes(tool)) &&
    named.some((w) => (NAMES_CAMPAIGN.test(w) && acts(w)) || (interpreter && kept(w)))
  ) {
    return "an interpreter naming a campaign";
  }
  if (!PYTHON.test(tool)) {
    return null;
  }
  const first = rest.findIndex((w) => !w.startsWith("-"));
  const flags = first === -1 ? rest : rest.slice(0, first);
  const off =
    prefix.some((w) => /^PYTHONDONTWRITEBYTECODE=./u.test(w)) ||
    (scope.known.get("PYTHONDONTWRITEBYTECODE") ?? "") !== "" ||
    flags.some((w) => /^-[A-Za-z]*B/u.test(w));
  return off ? null : "Python with its bytecode on (pass -B or set PYTHONDONTWRITEBYTECODE=1 on the line)";
}

function commandRefusal(words: readonly string[], scope: Scope): string | null {
  const args = words.filter((w, i) => w !== ">" && words[i - 1] !== ">");
  const head = args.findIndex(
    (w) => !/^\w+=/u.test(w) && !WRAPPERS.has(basename(w)) && !/^-|^\d+[smhd]?$/u.test(w),
  );
  if (
    head === -1 ||
    args.slice(0, head).some((w, i) => w === "command" && /^-[vV]$/u.test(args[i + 1] ?? ""))
  ) {
    return writesRefusal(words, "", [], scope.cwd);
  }
  const [name = "", ...rest] = args.slice(head);
  const [plain, tool] = [rest.filter((w) => !w.startsWith("-")), basename(name)];
  const inside = (d: string) => CAMPAIGN_PATH.test(`${pathOf(d, scope.cwd)}/`);
  const dirs = [
    ...words.flatMap((w, i) =>
      DIR_FLAGS.has(words[i - 1] ?? "")
        ? [w]
        : /^--(?:cwd|directory|chdir|work-tree|git-dir)=(?<rest>.*)$/u.exec(w)?.[1] === undefined
          ? w.startsWith("-C/")
            ? [w.slice(2)]
            : []
          : [w.slice(w.indexOf("=") + 1)],
    ),
    ...(tool === "find" && words.includes("-execdir") ? plain : []),
  ];
  if (
    tool !== "cd" &&
    tool !== "pushd" &&
    !(READS.has(tool) && !rest.some((w) => FIND_ACTS.has(w))) &&
    (inside(scope.cwd) || dirs.some(inside))
  ) {
    return "a command run inside a campaign";
  }
  if (["bash", "sh", "zsh"].includes(tool) && rest.includes("-c")) {
    return refusalOfLine(rest.at(rest.indexOf("-c") + 1) ?? "", scope.cwd);
  }
  if (tool === "claude" || tool === "codex") {
    return "a paid session";
  }
  const act = tool === "find" ? rest.findIndex((w) => /^-(?:exec|ok)(?:dir)?$/u.test(w)) : -1;
  if (act !== -1) {
    const end = rest.findIndex((w) => /^[-(!]/u.test(w));
    const roots = end === 0 ? ["."] : rest.slice(0, end === -1 ? rest.length : end);
    const why = commandRefusal(
      rest.slice(act + 1).flatMap((w) => (w.includes("{}") ? roots.map((r) => w.replaceAll("{}", r)) : [w])),
      scope,
    );
    if (why !== null) {
      return why;
    }
  }
  if (tool === "bun") {
    if (plain.some((w) => CAMPAIGN.has(basename(w)))) {
      return "a campaign command";
    }
    if (plain.some((w) => basename(w).replace(/\.ts$/u, "") === "gpt-sessions")) {
      return "a paid session";
    }
    const runs = plain.findIndex((w) => w === "runs" || w.endsWith("runs/cli.ts"));
    if (runs !== -1 && plain.slice(runs + 1).some((w) => LIFE.has(w))) {
      return "a run's life";
    }
    const wri = plain.findIndex((w) => w === "wri" || basename(w) === "wri.ts");
    if (wri !== -1 && plain.slice(wri + 1).some((w) => PRIMARY.has(w))) {
      return "the primary's step";
    }
    const loop = plain.findIndex((w) => basename(w) === "wri2p2.ts");
    if (loop !== -1 && plain.slice(loop + 1).includes("open")) {
      return "the primary's step";
    }
  }
  if (tool === "git") {
    const verb = rest.find((w, i) => !w.startsWith("-") && !["-C", "-c"].includes(rest[i - 1] ?? ""));
    if (
      verb !== undefined &&
      GIT.test(verb) &&
      !["list", "show"].includes(rest[rest.indexOf(verb) + 1] ?? "")
    ) {
      return "a change to the tree";
    }
  }
  return (
    runRefusal(tool, name, args.slice(0, head), rest, scope) ?? writesRefusal(words, tool, rest, scope.cwd)
  );
}

function refusalOfLine(line: string, start: string): string | null {
  const known = new Map<string, string>();
  const named: string[] = [];
  let cwd = start;
  for (const raw of commandsOf(line)) {
    const words = raw.map((w) =>
      w.replaceAll(
        /\$\{?(?<word>\w+)\}?/gu,
        (whole, k: string) => known.get(k) ?? runtimeProcess.env[k] ?? whole,
      ),
    );
    if (words.some((w) => ENV_FILE.test(w))) {
      return "an env file";
    }
    const assigns = words.length === 1 || (words.length === 2 && words[0] === "export");
    if (assigns) {
      for (const w of words) {
        const [, k, v] = /^(?<k>\w+)=(?<v>.*)$/u.exec(w) ?? [];
        if (k !== undefined && v !== undefined) {
          known.set(k, v);
        }
      }
    }
    const fed = words.some((w) => basename(w) === "xargs")
      ? [...words.filter((_, i) => !["-I", "-J"].includes(words[i - 1] ?? "")), ...named]
      : words;
    const why = commandRefusal(fed, { cwd, known });
    if (why !== null) {
      return why;
    }
    const currentCwd = cwd;
    named.push(...words.filter((w) => CAMPAIGN_PATH.test(`${pathOf(w, currentCwd)}/`)));
    if (words[0] === "cd" || words[0] === "pushd") {
      cwd = pathOf(words[1] ?? "~", cwd);
    }
  }
  return null;
}

export function refusalOf(tool: string, input: Input, cwd = runtimeProcess.cwd()): string | null {
  const path = [input.file_path, input.notebook_path].find(isString);
  if (tool === "Read" || tool === "Grep" || tool === "Glob") {
    return [path, input.path, input.glob].filter(isString).some((e) => ENV_FILE.test(basename(e)))
      ? "an env file"
      : null;
  }
  if (tool === "Write" || tool === "Edit" || tool === "MultiEdit" || tool === "NotebookEdit") {
    const at = path === undefined ? "" : resolve(cwd, path);
    return WRITABLE.test(at) || SCRATCH.some((root) => at.startsWith(`${root}/`)) || JOB_SCRATCH.test(at)
      ? null
      : "a write outside the lane's report";
  }
  return tool === "Bash" && isString(input.command) ? refusalOfLine(input.command, cwd) : null;
}

if (import.meta.main) {
  const call: unknown = capturedJsonParse(await Bun.stdin.text());
  const input = isRecord(call) && isRecord(call.tool_input) ? call.tool_input : {};
  const cwd = isRecord(call) && isString(call.cwd) ? call.cwd : runtimeProcess.cwd();
  const why = isRecord(call) && isString(call.tool_name) ? refusalOf(call.tool_name, input, cwd) : null;
  if (why !== null) {
    const instead = INSTEAD.get(why);
    console.error(
      `wri-lane refuses ${why}: a lane reads, and writes its own report only (whole-run-investigation, "Hard rules").${instead === undefined ? "" : ` What passes: ${instead}.`} Say in the report what this call would have settled.`,
    );
    runtimeProcess.exitCode = 2;
  }
}
