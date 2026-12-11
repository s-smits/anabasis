#!/usr/bin/env bun
import { CommandFailure, runCommand } from "#skills/main/cli.ts";
import type { CommandArgs } from "#skills/main/cli.ts";
import { printed } from "#skills/main/print.ts";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "#src/meta/filesystem.ts";
import { gitOutput, gitText, repoRoot } from "#src/meta/git.ts";
import { basename, dirname, extname, join, relative, resolve } from "#src/meta/path.ts";
import { runTextSyncOrThrow } from "#src/meta/subprocess.ts";
import { plural } from "#src/meta/text.ts";
import { onCheckout } from "#tools/runtime/restack.ts";
import { DOCUMENTATION, importsOf, lines, short, testsNear, uiTestsNear } from "#tools/runtime/gate.ts";
import { beneath, chains, openPulls, ranksOf } from "#tools/runtime/pulls.ts";
import type { Pull } from "#tools/runtime/pulls.ts";
import { scanText } from "#tools/secrets/rules.ts";
import { pullTold, tokensOf, webOf } from "./document.ts";
import { fenced } from "./grab-traces.ts";

interface Told {
  readonly web: string;
  readonly at: string;
  readonly told: (number: string) => string;
  readonly code: boolean;
}

const MB = 1024 * 1024;
const nameOf = (pull: Pull): string => `${String(pull.number)}-${basename(pull.headRefName)}`;
const hash = (pull: Pull): string => `#${String(pull.number)}`;

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    const stat = lstatSync(path);
    return stat.isDirectory() ? filesUnder(path) : stat.isFile() ? [path] : [];
  });
}

function zipped(dir: string, maxBytes: number) {
  const files = filesUnder(dir);
  const hits = files
    .filter((file) => !file.endsWith(".zip"))
    .flatMap((file) => scanText(relative(dir, file), readFileSync(file, "utf8")));
  if (hits.length > 0) {
    const shown = hits.map((hit) => `  ${hit.path}:${String(hit.line)} ${hit.what}`);
    throw new CommandFailure(`a credential-shaped line, so nothing was zipped:\n${shown.join("\n")}`);
  }
  const out = `${dir}.zip`;
  rmSync(out, { force: true });
  runTextSyncOrThrow(["zip", "-qr", "-X", out, basename(dir)], { cwd: dirname(dir) });
  runTextSyncOrThrow(["unzip", "-tq", out]);
  const bytes = lstatSync(out).size;
  if (bytes > maxBytes) {
    rmSync(out);
    throw new CommandFailure(
      `${out} would be ${(bytes / MB).toFixed(1)} MB, over its ${(maxBytes / MB).toFixed(0)}: zip fewer runs or a lighter level`,
    );
  }
  return { out, bytes, files: files.length };
}

export function bundle(dir: string, maxBytes: number): { out: string; bytes: number; files: number } {
  if (!existsSync(join(dir, "REVIEW.md"))) {
    throw new CommandFailure(`${dir} holds no REVIEW.md: the task document goes at the root`);
  }
  return zipped(dir, maxBytes);
}

function codeBeside(
  repo: string,
  [into, held]: readonly [string, string],
  sha: string,
  { changed, code }: { readonly changed: ReadonlySet<string>; readonly code: ReadonlySet<string> },
): { said: string; written: string[] } {
  return onCheckout(repo, sha, (tree) => {
    const there = [...changed].filter(
      (file) => existsSync(join(tree, file)) && lstatSync(join(tree, file)).isFile(),
    );
    const imported = new Set(
      there.flatMap((file) => importsOf(tree, file)).filter((file) => !changed.has(file)),
    );
    const tests = [...testsNear(tree, code), ...uiTestsNear(tree, code, "all")].filter(
      (file) => !changed.has(file) && !imported.has(file),
    );
    const files = [...there, ...imported, ...tests];
    for (const file of files) cpSync(join(tree, file), join(into, held, file));
    return {
      said: `the ${plural(there.length, "file")} the chain changed that it still has, the ${plural(imported.size, "other")} one of them imports, and the ${plural(tests.length, "other test file")} near them`,
      written: files.map((file) => join(held, file)),
    };
  });
}

function chainTold(repo: string, into: string, open: readonly Pull[], line: readonly Pull[], how: Told) {
  const [bottom, top] = [line[0], line.at(-1)];
  if (bottom === undefined || top === undefined) return { told: [], written: [] };
  const [changed, code] = [new Set<string>(), new Set<string>()];
  const rows = line.map((pull) => {
    const text = how.told(String(pull.number));
    const range = `${beneath(open, pull).at(-1)?.headRefOid ?? `origin/${pull.baseRefName}`}...${pull.headRefOid}`;
    for (const file of lines(gitText(repo, "diff", "--name-only", range))) changed.add(file);
    for (const file of lines(gitText(repo, "diff", "--name-only", range, "--", ".", ...DOCUMENTATION))) {
      code.add(file);
    }
    writeFileSync(join(into, `${nameOf(pull)}.md`), `# Pull request ${String(pull.number)}: ${text}\n`);
    writeFileSync(join(into, `${nameOf(pull)}.diff`), gitOutput(repo, "diff", range));
    const label = [
      ...ranksOf(pull).map((rank) => rank.slice("importance:".length)),
      ...(pull.isDraft ? ["draft"] : []),
    ];
    return [
      `[${hash(pull)}](${how.web}/pull/${String(pull.number)})`,
      (text.split("\n")[0] ?? "").replaceAll("|", String.raw`\|`),
      `\`${short(pull.headRefOid)}\``,
      label.join(", "),
      `\`${nameOf(pull)}.md\`, \`.diff\``,
    ];
  });
  const held = `code/${String(top.number)}`;
  const beside = how.code ? codeBeside(repo, [into, held], top.headRefOid, { changed, code }) : null;
  return {
    told: [
      `## On \`${bottom.baseRefName}\`: ${line.length === 1 ? hash(top) : `${hash(bottom)} to ${hash(top)}`}`,
      printed(["pull request", "title", "head", "labels", "files"], rows),
      ...(beside === null
        ? []
        : [
            `\`${held}/\` holds the code beside these diffs as it stands at ${hash(top)}'s head, each file under its own path: ${beside.said}. A test is near by the gate's rule: one import from a changed file beyond the documentation, three for a UI test, or its text names such a file that no test imports. A file that imports a changed one and is no test is not held.`,
          ]),
    ],
    written: [
      ...line.flatMap((pull) => [`${nameOf(pull)}.md`, `${nameOf(pull)}.diff`]),
      ...(beside?.written ?? []),
    ],
  };
}

const lowered = (text: string): string => {
  let fence = false;
  return text
    .split("\n")
    .map((line) => {
      if (/^\s*(?:```|~~~)/u.test(line)) fence = !fence;
      return !fence && /^#{1,5} /u.test(line) ? `#${line}` : line;
    })
    .join("\n");
};

export function pasted(into: string, written: readonly string[]): string {
  const parts = written.map((file, index) => {
    const text = readFileSync(join(into, file), "utf8").trim();
    const name = file.replace(/\.(?:md|diff)$/u, "");
    const [, held = "", path = ""] = /^(?<held>code\/\d+)\/(?<path>.*)$/u.exec(file) ?? [];
    if (held !== "") {
      const opening = (written[index - 1] ?? "").startsWith(`${held}/`)
        ? ""
        : `# The code at #${held.slice("code/".length)}'s head\n\nEach file as it stands there, under its path in the repository.\n\n`;
      const lang = extname(path) === ".md" ? "markdown" : extname(path).slice(1);
      return `${opening}## \`${path}\`\n\n${fenced(text, lang)}`;
    }
    if (file === "README.md") return text;
    if (file.endsWith(".md")) return lowered(text);
    const files = text.split(/^(?=diff --git )/mu).map((part) => {
      const after = /^diff --git a\/.* b\/(?<rest>.*)$/mu.exec(part)?.[1] ?? "";
      return `#### \`${after}\`\n\n${fenced(part, "diff")}`;
    });
    return [`### The diff of pull request ${name.split("-")[0] ?? name}`, ...files].join("\n\n");
  });
  return `${parts.join("\n\n")}\n`;
}

export function pullsInto(repo: string, into: string, open: readonly Pull[], how: Told): string[] {
  if (open.length === 0) throw new CommandFailure("no pull request is open");
  mkdirSync(into, { recursive: true });
  const { stacks, sides } = chains(open);
  const each = [...stacks, ...sides.map((side) => [side])].map((line) =>
    chainTold(repo, into, open, line, how),
  );
  const readme = [
    `# The open pull requests of ${how.web}`,
    `GitHub listed ${plural(open.length, "open pull request")} at ${how.at}. Each table is one chain of them, bottom first. A pull request's \`.md\` holds its title, head, base, state, body and changed files as GitHub shows them, and its \`.diff\` is read against the head beneath it, or against its base branch for the bottom one, so a chain's diffs read in order amount to its top against that base. A chain whose base is another pull request's branch forks off the middle of a stack.`,
    ...each.flatMap((chain) => chain.told),
  ];
  writeFileSync(join(into, "README.md"), `${readme.join("\n\n")}\n`);
  return ["README.md", ...each.flatMap((chain) => chain.written)];
}

if (import.meta.main) {
  await runCommand(
    {
      name: "open-pulls",
      usage: "open-pulls.ts <folder> [--diffs] [--bundle] [--max-mb 20]",
      options: { diffs: "flag", bundle: "flag", "max-mb": "int" },
      positionals: 1,
    },
    (args: CommandArgs) => {
      const maxBytes = (args.int("max-mb") ?? 20) * MB;
      const dir = resolve(args.positionals[0] ?? "");
      if (args.flag("bundle")) {
        const made = bundle(dir, maxBytes);
        console.log(`${made.out}  ${(made.bytes / MB).toFixed(1)} MB  ${String(made.files)} files`);
        return;
      }
      const repo = repoRoot();
      const into = join(dir, "pulls");
      if (existsSync(into)) throw new CommandFailure(`${into} is there already: name another folder`);
      const open = openPulls(repo);
      gitText(repo, "fetch", "-q", "origin");
      const written = pullsInto(repo, into, open, {
        web: webOf(repo),
        at: new Date().toISOString(),
        told: (number) => pullTold(repo, number),
        code: !args.flag("diffs"),
      });
      console.log(`${into}: ${plural(open.length, "open pull request")}`);
      const made = zipped(dir, maxBytes);
      console.log(`${made.out}  ${(made.bytes / MB).toFixed(1)} MB  ${String(made.files)} files`);
      const text = pasted(into, written);
      const hits = scanText(`${dir}.md`, text).map((hit) => `  line ${String(hit.line)}: ${hit.what}`);
      if (hits.length > 0) {
        throw new CommandFailure(`a credential-shaped line, so no .md:\n${hits.join("\n")}`);
      }
      writeFileSync(`${dir}.md`, text);
      console.log(`${dir}.md  about ${tokensOf(text).toLocaleString("en-GB")} o200k tokens`);
    },
  );
}
